import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { ControlCommandFailure, GgRunner, HeartbeatPayload, RunExitInfo } from '../run/runner';

/**
 * A stand-in for `gg --headless` that speaks the Live Control Protocol: it
 * announces `capabilities`, appends every command line it receives to
 * `rawFile` (byte-for-byte), and replies like gg does — `ack` for bias/stop,
 * the `mark` event for marks, `error` for bad commands, then `stopped` + exit 0
 * on stop. Config arrives as a JSON argv string (the runner spawns without env).
 */
const FAKE_GG_SCRIPT = `
const fs = require('fs');
const cfg = JSON.parse(process.argv[1]);
const emit = (o) => console.log(JSON.stringify({ time: 't', ...o }));
const started = { event: 'started', total_stages: 1 };
if (cfg.capabilities) { started.protocol_version = 1; started.capabilities = cfg.capabilities; }
emit(started);

let bias = 0;
let holdRps = undefined;
let autopilotActive = false;
if (cfg.heartbeatMs) {
  setInterval(() => emit({
    event: 'heartbeat', stage: 1, total_stages: 1, target_rps: (holdRps ?? (10 + bias)), actual_rps: 10, total_requests: 1, bias,
    ...(holdRps !== undefined ? { hold_rps: holdRps } : {}),
    ...(autopilotActive ? { autopilot: { mode: 'slo-guard', state: 'watching' } } : {}),
  }), cfg.heartbeatMs);
}

if (cfg.closeStdin) {
  fs.closeSync(0);
} else {
  let buf = '';
  const handle = (line) => {
    let c;
    try { c = JSON.parse(line); } catch { emit({ event: 'error', reason: 'parse_error', message: 'bad line' }); return; }
    if (c.command === 'bias') {
      if (autopilotActive) { emit({ event: 'error', id: c.id, command: 'bias', reason: 'autopilot_active', message: 'bias is locked while autopilot is running' }); return; }
      if (!Number.isInteger(c.amount) || c.amount === 0 || (cfg.rejectAmounts || []).includes(c.amount)) { emit({ event: 'error', id: c.id, command: 'bias', reason: 'invalid_argument', message: 'amount must be a non-zero integer' }); return; }
      bias += c.amount;
      emit({ event: 'ack', id: c.id, command: 'bias', bias });
    } else if (c.command === 'hold') {
      if (autopilotActive) { emit({ event: 'error', id: c.id, command: 'hold', reason: 'autopilot_active', message: 'hold is locked while autopilot is running' }); return; }
      if (!Number.isInteger(c.rps) || c.rps < 1) { emit({ event: 'error', id: c.id, command: 'hold', reason: 'invalid_argument', message: 'rps must be >= 1' }); return; }
      holdRps = c.rps;
      emit({ event: 'ack', id: c.id, command: 'hold', hold_rps: holdRps, elapsed_s: 2.0 });
    } else if (c.command === 'release') {
      holdRps = undefined;
      emit({ event: 'ack', id: c.id, command: 'release', elapsed_s: 3.0 });
    } else if (c.command === 'autopilot') {
      if (c.action === 'start') {
        autopilotActive = true;
        emit({ event: 'ack', id: c.id, command: 'autopilot', mode: c.mode, state: 'watching', elapsed_s: 2.5 });
      } else if (c.action === 'stop') {
        autopilotActive = false;
        emit({ event: 'ack', id: c.id, command: 'autopilot', message: 'autopilot stopped; the current hold stays until released', elapsed_s: 4.0 });
      }
    } else if (c.command === 'mark') {
      const hasElapsed = typeof c.elapsed_s === 'number';
      const clamped = hasElapsed && c.elapsed_s > 100;
      const elapsed_s = clamped ? 100 : (hasElapsed ? c.elapsed_s : 1.5);
      emit({ event: 'mark', id: c.id, label: c.label, elapsed_s, ...(clamped ? { clamped: true } : {}) });
    } else if (c.command === 'stop') {
      if (cfg.ignoreStop) { return; }
      emit({ event: 'ack', id: c.id, command: 'stop' });
      const finish = () => { emit({ event: 'stopped', total_requests: 1 }); setTimeout(() => process.exit(0), 20); };
      if (cfg.stopFinalizeMs) { setTimeout(finish, cfg.stopFinalizeMs); } else { finish(); }
    }
  };
  process.stdin.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (cfg.rawFile) { fs.appendFileSync(cfg.rawFile, line + '\\n'); }
      // A delay models gg's processing latency; equal delays keep commands in order,
      // and replies still share one ordered stream with heartbeats, as in real gg.
      if (cfg.processDelayMs) { setTimeout(() => handle(line), cfg.processDelayMs); } else { handle(line); }
    }
  });
}
setInterval(() => {}, 1000);
`;

export interface FakeGgOptions {
  /** `started.capabilities`; omit for a pre-1.3 binary (field absent). */
  capabilities?: string[];
  /** Close fd 0 after `started`, so the next write hits a broken pipe. */
  closeStdin?: boolean;
  /** Emit a `heartbeat` (carrying gg's current cumulative `bias`) at this interval. */
  heartbeatMs?: number;
  /** Bias amounts gg answers with `invalid_argument` instead of applying. */
  rejectAmounts?: number[];
  /** Never answer a `stop` command (an unresponsive gg). */
  ignoreStop?: boolean;
  /** After acking `stop`, take this long to "write the snapshot" before `stopped` + exit. */
  stopFinalizeMs?: number;
  /** Delay before gg processes each command, so replies are visibly in flight. */
  processDelayMs?: number;
}

export interface FakeGgRun {
  runner: GgRunner;
  events: HeartbeatPayload[];
  failures: ControlCommandFailure[];
  exited: Promise<RunExitInfo>;
  /** Command lines gg actually received (each with its trailing `\n`), in order. */
  received: () => string[];
  /** Resolves once `n` events (any kind) have been seen. */
  waitForEvents: (n: number) => Promise<void>;
  waitFor: (predicate: () => boolean, timeoutMs?: number) => Promise<void>;
  cleanup: () => void;
}

export function startFakeGg(options: FakeGgOptions = {}, runner = new GgRunner({ gracefulStopTimeoutMs: 200 })): FakeGgRun {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-gg-'));
  const rawFile = path.join(dir, 'received.txt');
  const events: HeartbeatPayload[] = [];
  const failures: ControlCommandFailure[] = [];
  runner.onHeartbeat((p) => events.push(p));
  runner.onCommandFailed((f) => failures.push(f));
  const exited = new Promise<RunExitInfo>((resolve) => runner.onExit(resolve));

  const waitFor = async (predicate: () => boolean, timeoutMs = 5000): Promise<void> => {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) {
        throw new Error('waitFor timed out');
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  runner.start(process.execPath, ['-e', FAKE_GG_SCRIPT, JSON.stringify({ ...options, rawFile })]);
  return {
    runner,
    events,
    failures,
    exited,
    received: () => (fs.existsSync(rawFile) ? fs.readFileSync(rawFile, 'utf-8').split('\n').filter(Boolean).map((l) => `${l}\n`) : []),
    waitForEvents: (n) => waitFor(() => events.length >= n),
    waitFor,
    cleanup: () => {
      runner.stop();
      // The fake may still be appending to its log as it dies; retry, and never fail a test over a temp dir.
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
      } catch {
        // best effort
      }
    },
  };
}

export const ALL_CAPS = ['control.bias', 'control.mark', 'control.stop'];
export const ALL_V15_CAPS = ['control.bias', 'control.mark', 'control.mark.elapsed', 'control.stop', 'control.hold', 'control.autopilot'];
