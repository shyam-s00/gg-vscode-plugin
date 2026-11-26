import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

import { GgVersion } from '../installer/version';
import { GgVersionProbe } from '../installer/versionProbe';
import { buildProfileRunArgs } from '../run/runArgs';
import { GgRunner, HeartbeatPayload, RunExitInfo, StopPhase } from '../run/runner';
import { absenceNote, buildRunTimeline, summarizeTimeline } from '../snap/runTimeline';
import { parseSnapFile } from '../snap/snapDataManager';
import type { SnapModel } from '../snap/snapModel';
import { createPanelWithFakeView } from './panelHarness';

// ─────────────────────────────────────────────────────────────────────────────
// Live integration against real `gg` binaries. Skipped unless pointed at them:
//
//   GG_V13=/path/to/gg-v1.3+   GG_V12=/path/to/gg-older   pnpm test
//
// Each run drives the same code the extension uses (GgRunner + RunPanel +
// buildProfileRunArgs) against a throwaway local HTTP server, with snapshots
// redirected to a temp dir via GG_SNAP_DIR so nothing lands in your real one.
// ─────────────────────────────────────────────────────────────────────────────

const GG_V13 = process.env['GG_V13'];
const GG_V15 = process.env['GG_V15'];
const GG_V12 = process.env['GG_V12'];
const live = (bin: string | undefined) => (bin && process.platform !== 'win32' ? suite : suite.skip);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await sleep(20);
  }
}

interface LiveRun {
  runner: GgRunner;
  panel: ReturnType<typeof createPanelWithFakeView>['panel'];
  send: ReturnType<typeof createPanelWithFakeView>['sendFromWebview'];
  events: HeartbeatPayload[];
  phases: StopPhase[];
  exited: Promise<RunExitInfo>;
  snapDir: string;
  snaps: () => SnapModel[];
  cleanup: () => Promise<void>;
}

/** Starts a real gg run exactly as the extension would, against a local server, with snapshots in a temp dir. */
async function startLive(bin: string, extraArgs: string[] = []): Promise<LiveRun> {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end('{"ok":true,"items":[1,2,3]}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-live-'));
  const snapDir = path.join(dir, 'snaps');
  const httpFile = path.join(dir, 'live.http');
  fs.writeFileSync(httpFile, `### ping\nGET http://127.0.0.1:${port}/ping\nAccept: application/json\n`);

  const savedSnapDir = process.env['GG_SNAP_DIR'];
  process.env['GG_SNAP_DIR'] = snapDir;

  const runner = new GgRunner();
  const { panel, sendFromWebview } = createPanelWithFakeView(runner, { promptForMarkLabel: async () => 'cache-warm' });
  const events: HeartbeatPayload[] = [];
  const phases: StopPhase[] = [];
  runner.onHeartbeat((p) => events.push(p));
  runner.onStopPhase((p) => phases.push(p));
  const exited = new Promise<RunExitInfo>((resolve) => runner.onExit(resolve));

  const args = buildProfileRunArgs({
    profileName: 'soak', httpFilePath: httpFile, peakRps: 10, duration: '60s',
    snap: { enabled: true, tag: 'live-test' }, heartbeatIntervalSeconds: 1,
  });
  runner.start(bin, [...args, ...extraArgs]);

  return {
    runner, panel, send: sendFromWebview, events, phases, exited, snapDir,
    snaps: () => (fs.existsSync(snapDir) ? fs.readdirSync(snapDir).filter((f) => f.endsWith('.snap')) : [])
      .map((f) => parseSnapFile(fs.readFileSync(path.join(snapDir, f), 'utf-8')))
      .filter((s): s is SnapModel => s !== undefined),
    cleanup: async () => {
      runner.dispose();
      panel.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (savedSnapDir === undefined) {
        delete process.env['GG_SNAP_DIR'];
      } else {
        process.env['GG_SNAP_DIR'] = savedSnapDir;
      }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    },
  };
}

const heartbeats = (events: HeartbeatPayload[]): HeartbeatPayload[] => events.filter((e) => e.event === 'heartbeat');
const acks = (events: HeartbeatPayload[]): HeartbeatPayload[] => events.filter((e) => e.event === 'ack');

live(GG_V13)('live gg v1.3+ (GG_V13)', () => {
  test('the installed version reads as live-control capable', async function () {
    this.timeout(20_000);
    const version = await new GgVersionProbe().get(GG_V13!);
    assert.ok(version, 'gg --version should parse');
    assert.ok(version.isAtLeast(GgVersion.MIN_CONTROL_VERSION), `${version} should be >= v1.3.0`);
  });

  test('handshake, bias, mark, reset and a clean stop that keeps the snapshot', async function () {
    this.timeout(60_000);
    const run = await startLive(GG_V13!);
    try {
      // Handshake
      await waitFor(() => run.events.some((e) => e.event === 'started'), 'started');
      const started = run.events.find((e) => e.event === 'started')!;
      assert.deepStrictEqual(started.capabilities, ['control.bias', 'control.mark', 'control.stop']);
      assert.strictEqual(started.protocol_version, 1);
      assert.strictEqual(run.panel.state.legacyMode, false);
      await waitFor(() => heartbeats(run.events).length > 0, 'first heartbeat');
      const baseline = heartbeats(run.events)[0].target_rps ?? 0;

      // Bias: optimistic immediately, then gg's own cumulative
      await run.send({ command: 'bias', amount: 5 });
      await run.send({ command: 'bias', amount: 10 });
      assert.strictEqual(run.panel.state.bias, 15, 'optimistic display');
      await waitFor(() => acks(run.events).length === 2, 'two bias acks');
      assert.deepStrictEqual(acks(run.events).map((a) => a.bias), [5, 15]);

      // ...and it really moves the target rate
      const seen = heartbeats(run.events).length;
      await waitFor(() => heartbeats(run.events).length >= seen + 2, 'heartbeats after the bias');
      const biased = heartbeats(run.events).pop()!;
      assert.strictEqual(biased.bias, 15);
      assert.ok((biased.target_rps ?? 0) > baseline, `target ${biased.target_rps} should exceed baseline ${baseline}`);

      // Mark (gg stamps it with its own clock)
      await run.send({ command: 'requestMark' });
      await waitFor(() => run.events.some((e) => e.event === 'mark'), 'mark');
      const mark = run.events.find((e) => e.event === 'mark')!;
      assert.strictEqual(mark.label, 'cache-warm');
      assert.ok((mark.elapsed_s ?? -1) > 0);
      assert.deepStrictEqual(run.panel.state.marks.map((m) => m.label), ['cache-warm']);

      // Reset returns to 0 (-15), then leave a non-zero final bias in the snapshot
      await run.send({ command: 'biasReset' });
      await waitFor(() => acks(run.events).length === 3, 'reset ack');
      assert.strictEqual(acks(run.events)[2].bias, 0);
      assert.strictEqual(run.panel.state.bias, 0);
      await run.send({ command: 'bias', amount: 5 });
      await waitFor(() => acks(run.events).length === 4, 'final bias ack');

      // A command gg rejects does not end the run
      (run.runner as unknown as { _session: { proc: { stdin: NodeJS.WritableStream } } })._session.proc.stdin
        .write('{"id":"x_1","command":"bias","amount":0}\n');
      await waitFor(() => run.events.some((e) => e.event === 'error'), 'command error');
      assert.strictEqual(run.events.find((e) => e.event === 'error')?.reason, 'invalid_argument');
      assert.strictEqual(run.panel.state.status, 'running');

      // Clean stop
      await run.send({ command: 'stop' });
      assert.strictEqual(run.panel.state.status, 'stopping');
      const info = await run.exited;
      assert.strictEqual(info.code, 0);
      assert.strictEqual(info.signal, null);
      assert.strictEqual(info.stopRequested, true);
      assert.deepStrictEqual(run.phases, ['awaitingAck', 'finalizing']);
      assert.deepStrictEqual(run.events.slice(-2).map((e) => e.event), ['ack', 'stopped']);
      assert.strictEqual(run.panel.state.status, 'stopped');

      // The snapshot survived and recorded everything
      const [snap] = run.snaps();
      assert.ok(snap, 'a snapshot should have been written');
      assert.strictEqual(snap.meta.final_bias, 5);
      assert.deepStrictEqual(snap.meta.marks?.map((m) => m.label), ['cache-warm']);
      assert.deepStrictEqual(snap.meta.bias_events?.map((b) => [b.amount, b.cumulative]), [[5, 5], [10, 15], [-15, 0], [5, 5]]);
      const timeline = buildRunTimeline(snap.meta)!;
      assert.ok(summarizeTimeline(timeline).startsWith('4 bias changes (final +5) · 1 mark'));
    } finally {
      await run.cleanup();
    }
  });

  test('--control none: capabilities is [], controls stay off, and Stop falls back to signals', async function () {
    this.timeout(60_000);
    const run = await startLive(GG_V13!, ['--control', 'none']);
    try {
      await waitFor(() => run.events.some((e) => e.event === 'started'), 'started');
      assert.deepStrictEqual(run.events.find((e) => e.event === 'started')!.capabilities, []);
      assert.strictEqual(run.panel.state.legacyMode, false);
      assert.strictEqual(run.runner.sendBias(5), undefined);
      assert.strictEqual(run.runner.sendMark('x'), undefined);

      await run.send({ command: 'stop' });
      const info = await run.exited;
      assert.strictEqual(info.code, 0, 'gg finalizes on SIGINT');
      assert.deepStrictEqual(run.phases, ['signalled']);
      assert.ok(run.events.some((e) => e.event === 'interrupted'));
    } finally {
      await run.cleanup();
    }
  });
});

live(GG_V15)('live gg v1.5+ (GG_V15)', () => {
  test('advertises v1.5 capabilities, honors click-time elapsed_s, and clamps future timestamps', async function () {
    this.timeout(60_000);
    const run = await startLive(GG_V15!);
    try {
      await waitFor(() => run.events.some((e) => e.event === 'started'), 'started');
      const started = run.events.find((e) => e.event === 'started')!;
      for (const cap of ['control.bias', 'control.mark', 'control.mark.elapsed', 'control.stop', 'control.hold', 'control.autopilot']) {
        assert.ok(started.capabilities?.includes(cap), `expected ${cap} in ${JSON.stringify(started.capabilities)}`);
      }
      await waitFor(() => heartbeats(run.events).length >= 2, 'two heartbeats');

      // Click-time mark in the past (0.5s) is recorded at 0.5s, not clamped
      assert.ok(run.runner.sendMark('clicked-early', 0.5));
      await waitFor(() => run.events.some((e) => e.event === 'mark' && e.label === 'clicked-early'), 'early mark');
      const early = run.events.find((e) => e.event === 'mark' && e.label === 'clicked-early')!;
      assert.strictEqual(early.elapsed_s, 0.5);
      assert.ok(!early.clamped);

      // Future timestamp is clamped by gg to current run clock
      assert.ok(run.runner.sendMark('future-clamped', 9999));
      await waitFor(() => run.events.some((e) => e.event === 'mark' && e.label === 'future-clamped'), 'clamped mark');
      const clamped = run.events.find((e) => e.event === 'mark' && e.label === 'future-clamped')!;
      assert.strictEqual(clamped.clamped, true);
      assert.ok((clamped.elapsed_s ?? 9999) < 60, `expected clamped elapsed_s, got ${clamped.elapsed_s}`);

      await run.send({ command: 'stop' });
      const info = await run.exited;
      assert.strictEqual(info.code, 0);
    } finally {
      await run.cleanup();
    }
  });
});

live(GG_V12)('live gg older than v1.3 (GG_V12)', () => {
  test('the installed version reads as too old for live control', async function () {
    this.timeout(20_000);
    const version = await new GgVersionProbe().get(GG_V12!);
    assert.ok(version, 'gg --version should parse');
    assert.ok(!version.isAtLeast(GgVersion.MIN_CONTROL_VERSION), `${version} should be < v1.3.0`);
  });

  test('legacy mode: nothing is ever written to gg, and Stop is a signal stop that keeps the snapshot', async function () {
    this.timeout(60_000);
    const run = await startLive(GG_V12!);
    try {
      await waitFor(() => run.events.some((e) => e.event === 'started'), 'started');
      const started = run.events.find((e) => e.event === 'started')!;
      assert.strictEqual(started.capabilities, undefined);
      assert.strictEqual(run.panel.state.legacyMode, true);
      await waitFor(() => heartbeats(run.events).length > 0, 'first heartbeat');
      assert.strictEqual(heartbeats(run.events)[0].bias, undefined);

      assert.strictEqual(run.runner.sendBias(5), undefined);
      assert.strictEqual(run.runner.sendMark('x'), undefined);
      assert.strictEqual(run.runner.resetBias(), undefined);
      await run.send({ command: 'bias', amount: 5 });
      await run.send({ command: 'requestMark' });
      assert.strictEqual(run.panel.state.bias, undefined);

      await run.send({ command: 'stop' });
      assert.strictEqual(run.panel.state.stopPhase, 'signalled');
      const info = await run.exited;
      assert.strictEqual(info.code, 0);
      assert.deepStrictEqual(run.phases, ['signalled']);
      assert.deepStrictEqual(run.events.slice(-2).map((e) => e.event), ['interrupted', 'finished']);
      assert.strictEqual(run.panel.state.status, 'interrupted');

      const [snap] = run.snaps();
      assert.ok(snap, 'SIGINT still finalizes the snapshot');
      assert.strictEqual(snap.meta.final_bias, undefined);
      assert.strictEqual(absenceNote(snap.meta), 'Marks and bias changes: not recorded (needs gg v1.3.0+)');
    } finally {
      await run.cleanup();
    }
  });
});
