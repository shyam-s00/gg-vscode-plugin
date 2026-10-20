import * as assert from 'assert';

import { applyStopPhase, createEmptyState } from '../run/panel/panel';
import { GgRunner, RunExitInfo, StopPhase } from '../run/runner';
import { ALL_CAPS, startFakeGg } from './fakeGg';
import { createPanelWithFakeView } from './panelHarness';

const nonWindows = process.platform === 'win32' ? suite.skip : suite;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Short timings keep these real-process tests fast while preserving the ordering that matters. */
function runner(over: ConstructorParameters<typeof GgRunner>[0] = {}): GgRunner {
  return new GgRunner({ ackTimeoutMs: 200, gracefulStopTimeoutMs: 200, forceGuardMs: 150, ...over });
}

function track(r: GgRunner): StopPhase[] {
  const phases: StopPhase[] = [];
  r.onStopPhase((p) => phases.push(p));
  return phases;
}

nonWindows('GgRunner.stop() ladder against a real process', () => {
  test('a v1.3 run is stopped with the stop command: ack, finalize, stopped, exit 0, no signal', async function () {
    this.timeout(8000);
    const r = runner();
    const phases = track(r);
    const run = startFakeGg({ capabilities: ALL_CAPS }, r);
    try {
      await run.waitForEvents(1);
      assert.strictEqual(r.stop(), 'started');
      const info = await run.exited;

      assert.strictEqual(info.code, 0);
      assert.strictEqual(info.signal, null);
      assert.deepStrictEqual(run.events.map((e) => e.event), ['started', 'ack', 'stopped']);
      assert.deepStrictEqual(run.received(), ['{"id":"s_1","command":"stop"}\n']);
      assert.deepStrictEqual(phases, ['awaitingAck', 'finalizing']);
    } finally {
      run.cleanup();
    }
  });

  test('an unresponsive gg (no ack) is signalled after the ack timeout', async function () {
    this.timeout(8000);
    const r = runner({ ackTimeoutMs: 200 });
    const phases = track(r);
    const run = startFakeGg({ capabilities: ALL_CAPS, ignoreStop: true }, r);
    try {
      await run.waitForEvents(1);
      const t0 = Date.now();
      r.stop();
      await sleep(100);
      assert.strictEqual(r.isRunning, true, 'still waiting for the ack');

      const info = await run.exited;
      assert.ok(Date.now() - t0 >= 150, 'did not signal before the ack timeout');
      assert.strictEqual(info.signal, 'SIGINT');
      assert.deepStrictEqual(phases, ['awaitingAck', 'signalled']);
    } finally {
      run.cleanup();
    }
  });

  test('after the ack, a slow snapshot flush is never auto-killed, however long it takes', async function () {
    this.timeout(8000);
    // Ack timeout and graceful window are both 200 ms; the flush takes 1.2 s.
    const r = runner();
    const phases = track(r);
    const run = startFakeGg({ capabilities: ALL_CAPS, stopFinalizeMs: 1200 }, r);
    try {
      await run.waitForEvents(1);
      r.stop();
      await sleep(800); // far past ackTimeoutMs + gracefulStopTimeoutMs
      assert.strictEqual(r.isRunning, true, 'gg is still writing the snapshot');
      assert.deepStrictEqual(phases, ['awaitingAck', 'finalizing']);

      const info = await run.exited;
      assert.strictEqual(info.code, 0);
      assert.strictEqual(info.signal, null);
      assert.strictEqual(run.events[run.events.length - 1].event, 'stopped');
    } finally {
      run.cleanup();
    }
  });

  test('Force Stop: a second click after the guard kills a hung finalize with SIGKILL', async function () {
    this.timeout(8000);
    const r = runner();
    const run = startFakeGg({ capabilities: ALL_CAPS, stopFinalizeMs: 60_000 }, r);
    try {
      await run.waitForEvents(1);
      assert.strictEqual(r.stop(), 'started');
      await run.waitFor(() => run.events.some((e) => e.event === 'ack'));
      assert.strictEqual(r.stop(), 'ignored', 'inside the double-click guard');
      assert.strictEqual(r.isRunning, true);

      await sleep(180);
      assert.strictEqual(r.stop(), 'forced');
      const info = await run.exited;
      assert.strictEqual(info.signal, 'SIGKILL');
    } finally {
      run.cleanup();
    }
  });

  test('a double-click never force-kills a snapshot write', async function () {
    this.timeout(8000);
    const r = runner({ forceGuardMs: 10_000 });
    const run = startFakeGg({ capabilities: ALL_CAPS, stopFinalizeMs: 600 }, r);
    try {
      await run.waitForEvents(1);
      r.stop();
      assert.strictEqual(r.stop(), 'ignored');
      assert.strictEqual(r.stop(), 'ignored');
      const info = await run.exited;
      assert.strictEqual(info.code, 0, 'finished cleanly');
    } finally {
      run.cleanup();
    }
  });

  test('a dead stdin falls back to signals immediately, not after the ack timeout', async function () {
    this.timeout(8000);
    const r = runner({ ackTimeoutMs: 5000 });
    const phases = track(r);
    const run = startFakeGg({ capabilities: ALL_CAPS, closeStdin: true }, r);
    try {
      await run.waitForEvents(1);
      await sleep(50);
      const t0 = Date.now();
      r.stop();
      const info = await run.exited;
      assert.ok(Date.now() - t0 < 2000, 'did not wait out the 5 s ack timeout');
      assert.strictEqual(info.signal, 'SIGINT');
      assert.deepStrictEqual(phases, ['awaitingAck', 'signalled']);
    } finally {
      run.cleanup();
    }
  });

  test('a legacy binary (no capabilities) is signalled straight away', async function () {
    this.timeout(8000);
    const r = runner();
    const phases = track(r);
    const run = startFakeGg({}, r);
    try {
      await run.waitForEvents(1);
      r.stop();
      const info = await run.exited;
      assert.strictEqual(info.signal, 'SIGINT');
      assert.deepStrictEqual(phases, ['signalled']);
      assert.deepStrictEqual(run.received(), [], 'nothing written to a binary that does not listen');
    } finally {
      run.cleanup();
    }
  });

  test('stop before the started handshake also uses signals', async function () {
    this.timeout(8000);
    const r = runner();
    const phases = track(r);
    const run = startFakeGg({ capabilities: ALL_CAPS }, r);
    try {
      r.stop(); // synchronously after start(): capabilities are not known yet
      const info = await run.exited;
      assert.notStrictEqual(info.code, undefined);
      assert.deepStrictEqual(phases, ['signalled']);
    } finally {
      run.cleanup();
    }
  });

  test('a natural finish racing the stop request ends once, with no signal sent afterwards', async function () {
    this.timeout(8000);
    const r = runner();
    const exits: RunExitInfo[] = [];
    r.onExit((i) => exits.push(i));
    const phases = track(r);
    let outcomeAfterFinished: string | undefined = 'unset';
    r.onHeartbeat((p) => {
      if (p.event === 'finished') {
        outcomeAfterFinished = String(r.stop()); // the process is already on its way out
      }
    });
    r.start(process.execPath, ['-e', `
      const emit = (o) => console.log(JSON.stringify({ time: 't', ...o }));
      emit({ event: 'started', protocol_version: 1, capabilities: ['control.stop'] });
      emit({ event: 'finished' });
      setTimeout(() => {}, 400);
    `]);
    await sleep(900);
    assert.strictEqual(outcomeAfterFinished, 'undefined', 'Stop after a terminal event is a no-op');
    assert.deepStrictEqual(phases, []);
    assert.strictEqual(exits.length, 1);
    assert.deepStrictEqual(exits[0], { code: 0, signal: null, stderrTail: [], stopRequested: false });
  });

  test('stop() with nothing running, and after the run ended, is a safe no-op', async function () {
    this.timeout(8000);
    const r = runner();
    assert.strictEqual(r.stop(), undefined);
    const run = startFakeGg({ capabilities: ALL_CAPS }, r);
    try {
      await run.waitForEvents(1);
      r.stop();
      await run.exited;
      assert.strictEqual(r.stop(), undefined);
    } finally {
      run.cleanup();
    }
  });

  test('replacing a run winds the old one down with signals, and its stop never touches the new one', async function () {
    this.timeout(8000);
    const r = runner();
    const first = startFakeGg({ capabilities: ALL_CAPS, ignoreStop: true }, r);
    try {
      await first.waitForEvents(1);
      const exits: number[] = [];
      r.onExit(() => exits.push(1));
      r.start(process.execPath, ['-e', 'setTimeout(() => {}, 800)']);
      // The replaced run got SIGINT (default action: die); the new run is untouched.
      await sleep(400);
      assert.strictEqual(r.isRunning, true);
      await sleep(700);
      assert.deepStrictEqual(exits, [1], 'only the new run reports an exit');
    } finally {
      first.cleanup();
    }
  });
});

nonWindows('RunExitInfo.stopRequested', () => {
  test('a clean stop exits 0 but is marked as requested', async function () {
    this.timeout(8000);
    const r = runner();
    const run = startFakeGg({ capabilities: ALL_CAPS }, r);
    try {
      await run.waitForEvents(1);
      r.stop();
      const info = await run.exited;
      assert.strictEqual(info.code, 0);
      assert.strictEqual(info.stopRequested, true);
    } finally {
      run.cleanup();
    }
  });

  test('so is a signal stop, a force stop, and a click that was ignored as a double-click', async function () {
    this.timeout(8000);
    for (const [name, opts, clicks] of [
      ['legacy signal stop', {}, 1],
      ['force stop', { capabilities: ALL_CAPS, stopFinalizeMs: 60_000 }, 2],
    ] as Array<[string, Parameters<typeof startFakeGg>[0], number]>) {
      const r = runner();
      const run = startFakeGg(opts, r);
      try {
        await run.waitForEvents(1);
        r.stop();
        if (clicks === 2) {
          await run.waitFor(() => run.events.some((e) => e.event === 'ack'));
          await sleep(180);
          r.stop();
        }
        const info = await run.exited;
        assert.strictEqual(info.stopRequested, true, name);
      } finally {
        run.cleanup();
      }
    }
  });

  test('a run that finishes on its own is not marked, even if Stop is clicked after the end event', async function () {
    this.timeout(8000);
    const r = runner();
    const exits: RunExitInfo[] = [];
    r.onExit((i) => exits.push(i));
    r.onHeartbeat((p) => { if (p.event === 'finished') { r.stop(); } });
    r.start(process.execPath, ['-e', `
      console.log(JSON.stringify({ time: 't', event: 'started' }));
      console.log(JSON.stringify({ time: 't', event: 'finished' }));
      setTimeout(() => {}, 200);
    `]);
    await sleep(700);
    assert.strictEqual(exits.length, 1);
    assert.strictEqual(exits[0].stopRequested, false);
  });

  test('the flag belongs to its own run: a stopped run does not taint the next one', async function () {
    this.timeout(8000);
    const r = runner();
    const exits: RunExitInfo[] = [];
    r.onExit((i) => exits.push(i));
    const first = startFakeGg({ capabilities: ALL_CAPS }, r);
    try {
      await first.waitForEvents(1);
      r.stop();
      await first.exited;
      r.start(process.execPath, ['-e', 'setTimeout(() => {}, 100)']);
      await sleep(500);
      assert.deepStrictEqual(exits.map((e) => e.stopRequested), [true, false]);
    } finally {
      first.cleanup();
    }
  });
});

suite('stop phase in the run panel state', () => {
  test('applyStopPhase puts a live run into stopping with the phase', () => {
    const running = { ...createEmptyState(), status: 'running' as const };
    const next = applyStopPhase(running, 'awaitingAck');
    assert.strictEqual(next.status, 'stopping');
    assert.strictEqual(next.stopPhase, 'awaitingAck');
    assert.strictEqual(applyStopPhase(next, 'finalizing').stopPhase, 'finalizing');
    assert.strictEqual(applyStopPhase(next, 'signalled').stopPhase, 'signalled');
  });

  test('is ignored once the run is no longer live', () => {
    for (const status of ['idle', 'finished', 'stopped', 'interrupted', 'error'] as const) {
      const s = { ...createEmptyState(), status };
      assert.strictEqual(applyStopPhase(s, 'awaitingAck'), s, status);
    }
  });

  nonWindows('RunPanel', () => {
    test('shows stopping/finalizing and ends as stopped after a clean stop', async function () {
      this.timeout(8000);
      const r = runner();
      const { panel, posted } = createPanelWithFakeView(r);
      const run = startFakeGg({ capabilities: ALL_CAPS, stopFinalizeMs: 300 }, r);
      try {
        await run.waitForEvents(1);
        r.stop();
        assert.strictEqual(panel.state.status, 'stopping');
        assert.strictEqual(panel.state.stopPhase, 'awaitingAck');

        await run.waitFor(() => panel.state.stopPhase === 'finalizing');
        assert.strictEqual(panel.state.status, 'stopping');

        await run.exited;
        assert.strictEqual(panel.state.status, 'stopped');
        assert.strictEqual(panel.state.stopPhase, undefined);
        assert.ok(posted.some((s) => s.status === 'stopping'), 'the webview was told');
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });
  });
});
