import * as assert from 'assert';

import {
  CONTROL_CAPABILITY,
  consumeHeartbeatLines,
  GgRunner,
  HeartbeatPayload,
  isCommandError,
  isTerminal,
  RunExitInfo,
} from '../run/runner';
import { loadStream } from './streamFixtures';

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

suite('consumeHeartbeatLines', () => {
  test('parses complete JSON lines and buffers the trailing incomplete one', () => {
    const { payloads, remainder } = consumeHeartbeatLines(
      '{"time":"t1","event":"started"}\n{"time":"t2","event":"heartbe',
    );
    assert.strictEqual(payloads.length, 1);
    assert.strictEqual(payloads[0].event, 'started');
    assert.strictEqual(remainder, '{"time":"t2","event":"heartbe');
  });

  test('ignores non-JSON lines', () => {
    const { payloads } = consumeHeartbeatLines('not json at all\n{"time":"t","event":"finished"}\n');
    assert.strictEqual(payloads.length, 1);
    assert.strictEqual(payloads[0].event, 'finished');
  });

  test('ignores JSON lines without a string event field', () => {
    const { payloads } = consumeHeartbeatLines('{"time":"t"}\n{"event":123}\n[1,2,3]\n');
    assert.strictEqual(payloads.length, 0);
  });

  test('handles an empty buffer', () => {
    const { payloads, remainder } = consumeHeartbeatLines('');
    assert.deepStrictEqual(payloads, []);
    assert.strictEqual(remainder, '');
  });

  test('reassembles a payload split across two chunks', () => {
    const first = consumeHeartbeatLines('{"time":"t1","event":"sta');
    assert.strictEqual(first.payloads.length, 0);

    const second = consumeHeartbeatLines(`${first.remainder}rted"}\n`);
    assert.strictEqual(second.payloads.length, 1);
    assert.strictEqual(second.payloads[0].event, 'started');
  });
});

suite('GgRunner', () => {
  test('isRunning is false before the first start()', () => {
    const runner = new GgRunner();
    assert.strictEqual(runner.isRunning, false);
  });

  test('stop() is a safe no-op when nothing is running', () => {
    const runner = new GgRunner();
    assert.doesNotThrow(() => runner.stop());
  });

  test('streams parsed heartbeat payloads from a spawned process, ignoring non-JSON lines', async function () {
    this.timeout(5000);
    const runner = new GgRunner();
    const script = [
      'console.log(JSON.stringify({ time: "t1", event: "started", profile: "smoke" }));',
      'console.log("not json, should be ignored");',
      'console.log(JSON.stringify({ time: "t2", event: "heartbeat", actual_rps: 9.5 }));',
      'console.log(JSON.stringify({ time: "t3", event: "finished" }));',
    ].join('\n');

    const received: HeartbeatPayload[] = [];
    runner.onHeartbeat((p) => received.push(p));

    const exitInfo = await new Promise<RunExitInfo>((resolve) => {
      runner.onExit(resolve);
      runner.start(process.execPath, ['-e', script]);
    });

    assert.strictEqual(exitInfo.code, 0);
    assert.strictEqual(received.length, 3);
    assert.strictEqual(received[0].event, 'started');
    assert.strictEqual(received[0].profile, 'smoke');
    assert.strictEqual(received[1].event, 'heartbeat');
    assert.strictEqual(received[1].actual_rps, 9.5);
    assert.strictEqual(received[2].event, 'finished');
    assert.strictEqual(runner.isRunning, false);
  });

  test('isRunning is true while a process is active', async function () {
    this.timeout(5000);
    const runner = new GgRunner();
    const exitPromise = new Promise<void>((resolve) => runner.onExit(() => resolve()));

    runner.start(process.execPath, ['-e', 'console.log("hi")']);
    assert.strictEqual(runner.isRunning, true);

    await exitPromise;
    assert.strictEqual(runner.isRunning, false);
  });

  test('stop() terminates a running process and reports a non-clean exit', async function () {
    this.timeout(5000);
    const runner = new GgRunner();
    const exitPromise = new Promise<RunExitInfo>((resolve) => runner.onExit(resolve));

    runner.start(process.execPath, ['-e', 'setInterval(() => {}, 1000);']);
    await waitFor(() => runner.isRunning);

    runner.stop();
    const info = await exitPromise;

    // A process kept alive by setInterval only ever exits because we killed it.
    assert.ok(info.code !== 0 || info.signal !== null);
  });

  test('starting a new run stops the previous process and reports only the new run\'s exit', async function () {
    this.timeout(8000);
    const runner = new GgRunner();
    const exits: RunExitInfo[] = [];
    const pids: number[] = [];
    runner.onExit((info) => exits.push(info));
    runner.onHeartbeat((p) => { if (p.profile) { pids.push(Number(p.profile)); } });

    // Reports its pid, then idles until signalled.
    runner.start(process.execPath, ['-e',
      'console.log(JSON.stringify({ time: "t", event: "started", profile: String(process.pid) })); setInterval(() => {}, 1000);']);
    await waitFor(() => pids.length === 1);

    runner.start(process.execPath, ['-e', 'console.log(JSON.stringify({ time: "t", event: "finished" }));']);
    await waitFor(() => exits.length >= 1, 8000);

    // The first process never exits on its own: it only dies because the new run stopped it.
    await waitFor(() => !isAlive(pids[0]), 8000);
    // Its exit is the old run's business, not the new run's: exactly one exit is reported.
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.strictEqual(exits.length, 1);
    assert.strictEqual(exits[0].code, 0);
  });

  test('emits a spawnError when the binary cannot be found', async function () {
    this.timeout(5000);
    const runner = new GgRunner();
    const error = await new Promise<Error>((resolve) => {
      runner.onSpawnError(resolve);
      runner.start('/definitely/not/a/real/gg-binary-xyz', []);
    });
    assert.ok(error.message.length > 0);
    assert.strictEqual(runner.isRunning, false);
  });

  test('captures a stderr tail and includes it in the exit info', async function () {
    this.timeout(5000);
    const runner = new GgRunner();
    const script = 'console.error("boom: something broke"); process.exit(1);';

    const exitInfo = await new Promise<RunExitInfo>((resolve) => {
      runner.onExit(resolve);
      runner.start(process.execPath, ['-e', script]);
    });

    assert.strictEqual(exitInfo.code, 1);
    assert.ok(exitInfo.stderrTail.some((line) => line.includes('boom: something broke')));
  });

  test('unsubscribe functions stop further delivery', async function () {
    this.timeout(5000);
    const runner = new GgRunner();
    let count = 0;
    const unsubscribe = runner.onHeartbeat(() => { count++; });
    unsubscribe();

    await new Promise<void>((resolve) => {
      runner.onExit(() => resolve());
      runner.start(process.execPath, ['-e', 'console.log(JSON.stringify({ time: "t", event: "started" }));']);
    });

    assert.strictEqual(count, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Live Control Protocol payloads — parsed from real gg v1.2.0 / v1.3.0 output
// (src/test/fixtures, copied to out/ by scripts/copy-webview-assets.js).
// ─────────────────────────────────────────────────────────────────────────────

function first(payloads: HeartbeatPayload[], event: HeartbeatPayload['event']): HeartbeatPayload {
  const found = payloads.find((p) => p.event === event);
  assert.ok(found, `no ${event} event in stream`);
  return found;
}

suite('LCP payload parsing', () => {
  test('v1.3 started advertises protocol_version and all three capabilities', () => {
    const started = first(loadStream('stream-v130-control'), 'started');
    assert.strictEqual(started.protocol_version, 1);
    assert.deepStrictEqual(started.capabilities, [
      CONTROL_CAPABILITY.bias,
      CONTROL_CAPABILITY.mark,
      CONTROL_CAPABILITY.stop,
    ]);
  });

  test('--control none: capabilities is an empty array, not absent', () => {
    const started = first(loadStream('stream-v130-control-none'), 'started');
    assert.deepStrictEqual(started.capabilities, []);
    assert.strictEqual(started.protocol_version, 1);
  });

  test('pre-1.3 started has neither capabilities nor protocol_version (null ≠ empty)', () => {
    const started = first(loadStream('stream-v120'), 'started');
    assert.strictEqual(started.capabilities, undefined);
    assert.strictEqual(started.protocol_version, undefined);
  });

  test('v1.3 heartbeats always carry bias (0 is real); v1.2 heartbeats have none', () => {
    const v13 = loadStream('stream-v130-natural').filter((p) => p.event === 'heartbeat');
    assert.ok(v13.length > 0);
    v13.forEach((p) => assert.strictEqual(p.bias, 0));

    const v12 = loadStream('stream-v120').filter((p) => p.event === 'heartbeat');
    assert.ok(v12.length > 0);
    v12.forEach((p) => assert.strictEqual(p.bias, undefined));
  });

  test('bias ack carries id, command and the new cumulative bias', () => {
    const acks = loadStream('stream-v130-control').filter((p) => p.event === 'ack' && p.command === 'bias');
    assert.deepStrictEqual(acks.map((a) => [a.id, a.bias]), [['b_1', 10], ['b_2', 20], ['b_3', 15]]);
  });

  test('stop ack has no bias; stopped is the terminal event with final totals', () => {
    const stream = loadStream('stream-v130-control');
    const stopAck = stream.find((p) => p.event === 'ack' && p.command === 'stop');
    assert.ok(stopAck);
    assert.strictEqual(stopAck.id, 's_1');
    assert.strictEqual(stopAck.bias, undefined);

    const last = stream[stream.length - 1];
    assert.strictEqual(last.event, 'stopped');
    assert.strictEqual(last.total_requests, 318);
    assert.strictEqual(last.success_count, 318);
  });

  test('mark carries id, label and gg-clock elapsed_s, and no command field', () => {
    const marks = loadStream('stream-v130-control').filter((p) => p.event === 'mark');
    assert.deepStrictEqual(marks.map((m) => [m.id, m.label]), [['m_1', 'cache-warm'], ['m_3', 'canary-deploy']]);
    marks.forEach((m) => {
      assert.strictEqual(typeof m.elapsed_s, 'number');
      assert.strictEqual(m.command, undefined);
    });
  });

  test('command errors carry a reason; parse_error has no id/command', () => {
    const errors = loadStream('stream-v130-control').filter((p) => p.event === 'error');
    assert.deepStrictEqual(errors.map((e) => e.reason), [
      'invalid_argument',
      'invalid_argument',
      'unknown_command',
      'parse_error',
    ]);
    const parseError = errors[errors.length - 1];
    assert.strictEqual(parseError.id, undefined);
    assert.strictEqual(parseError.command, undefined);
  });

  test('non-heartbeat events carry zeroed metrics (consumers must not read them as samples)', () => {
    const ack = first(loadStream('stream-v130-control'), 'ack');
    assert.strictEqual(ack.target_rps, 0);
    assert.strictEqual(ack.actual_rps, 0);
  });
});

suite('isCommandError / isTerminal', () => {
  const at = (event: HeartbeatPayload['event'], extra: Partial<HeartbeatPayload> = {}): HeartbeatPayload =>
    ({ time: 't', event, ...extra });

  test('error with a reason is a command error and not terminal', () => {
    const e = at('error', { reason: 'invalid_argument', message: 'amount must be a non-zero integer' });
    assert.strictEqual(isCommandError(e), true);
    assert.strictEqual(isTerminal(e), false);
  });

  test('error without a reason is fatal and terminal', () => {
    const e = at('error', { message: 'boom' });
    assert.strictEqual(isCommandError(e), false);
    assert.strictEqual(isTerminal(e), true);
  });

  test('an unknown future reason is still a command error; empty/non-string reason is not', () => {
    assert.strictEqual(isCommandError(at('error', { reason: 'rate_limited' })), true);
    assert.strictEqual(isCommandError(at('error', { reason: '' })), false);
    assert.strictEqual(isCommandError({ time: 't', event: 'error', reason: 5 } as unknown as HeartbeatPayload), false);
  });

  test('non-error events are never command errors', () => {
    assert.strictEqual(isCommandError(at('ack', { reason: 'x' })), false);
  });

  test('finished and stopped are terminal; interrupted, heartbeat, ack, mark, snap, started are not', () => {
    assert.strictEqual(isTerminal(at('finished')), true);
    assert.strictEqual(isTerminal(at('stopped')), true);
    for (const e of ['interrupted', 'heartbeat', 'ack', 'mark', 'snap', 'started'] as const) {
      assert.strictEqual(isTerminal(at(e)), false, e);
    }
  });

  test('over the real v1.3 stream: only the last event is terminal, and the 4 command errors are not', () => {
    const stream = loadStream('stream-v130-control');
    assert.deepStrictEqual(stream.map(isTerminal).lastIndexOf(true), stream.length - 1);
    assert.strictEqual(stream.filter(isTerminal).length, 1);
    assert.strictEqual(stream.filter(isCommandError).length, 4);
  });
});

suite('GgRunner.onStarting', () => {
  test('fires once per start with the binary path, before the process spawns or emits anything', async function () {
    this.timeout(5000);
    const runner = new GgRunner();
    const log: string[] = [];
    runner.onStarting((info) => log.push(`starting:${info.binaryPath}`));
    runner.onHeartbeat((p) => log.push(`heartbeat:${p.event}`));

    const exited = new Promise<RunExitInfo>((resolve) => runner.onExit(resolve));
    runner.start(process.execPath, ['-e', 'console.log(JSON.stringify({ time: "t", event: "started" }))']);
    assert.deepStrictEqual(log, [`starting:${process.execPath}`], 'emitted synchronously, before any output');
    await exited;
    assert.deepStrictEqual(log, [`starting:${process.execPath}`, 'heartbeat:started']);
  });

  test('fires for a binary that cannot be spawned, before the spawn error', async function () {
    this.timeout(5000);
    const runner = new GgRunner();
    const log: string[] = [];
    runner.onStarting((info) => log.push(`starting:${info.binaryPath}`));
    const failed = new Promise<void>((resolve) => runner.onSpawnError(() => { log.push('spawnError'); resolve(); }));
    runner.start('/definitely/not/a/gg', []);
    await failed;
    assert.deepStrictEqual(log, ['starting:/definitely/not/a/gg', 'spawnError']);
  });

  test('fires again for a restart, and stops after unsubscribe', async function () {
    this.timeout(5000);
    const runner = new GgRunner();
    const seen: string[] = [];
    const off = runner.onStarting((info) => seen.push(info.binaryPath));
    const idle = ['-e', 'setTimeout(() => {}, 30000)'];

    runner.start(process.execPath, idle);
    runner.start(process.execPath, idle);
    assert.strictEqual(seen.length, 2);

    off();
    runner.start(process.execPath, idle);
    assert.strictEqual(seen.length, 2);
    runner.stop();
  });
});

suite('GgRunner run isolation', () => {
  /**
   * Run A: reports its pid, then on SIGINT/SIGTERM keeps running (ignoring both,
   * so its own escalation timer fires), emits a late event, and exits with code 7
   * ~1s later. If anything from A leaked into B's run it would show up as a
   * "late" heartbeat, an exit with code 7, or B being killed.
   */
  const RUN_A = `
    const emit = (o) => console.log(JSON.stringify({ time: 't', ...o }));
    process.on('SIGINT', () => setTimeout(() => emit({ event: 'heartbeat', profile: 'A-late' }), 250));
    process.on('SIGTERM', () => {});
    setTimeout(() => process.exit(7), 1200);
    setInterval(() => {}, 1000);
    emit({ event: 'started', profile: 'A' });
  `;
  /** Run B: alive for ~1.6s (longer than everything A does), then finishes cleanly. */
  const RUN_B = `
    const emit = (o) => console.log(JSON.stringify({ time: 't', ...o }));
    emit({ event: 'started', profile: 'B' });
    setTimeout(() => { emit({ event: 'finished' }); }, 1600);
  `;

  test('a superseded run\'s late output and exit never reach subscribers, and its kill timer never touches the new run', async function () {
    this.timeout(10_000);
    // 100 ms escalation: A's SIGTERM timer fires well inside B's lifetime.
    const runner = new GgRunner({ gracefulStopTimeoutMs: 100 });
    const profiles: Array<string | undefined> = [];
    const exits: RunExitInfo[] = [];
    runner.onHeartbeat((p) => profiles.push(`${p.event}:${p.profile ?? ''}`));
    runner.onExit((info) => exits.push(info));

    runner.start(process.execPath, ['-e', RUN_A]);
    await waitFor(() => profiles.includes('started:A'));

    runner.start(process.execPath, ['-e', RUN_B]);
    await waitFor(() => profiles.includes('started:B'));

    // Let A's SIGTERM timer (100 ms), its late event (~250 ms) and its exit (1.2 s) all happen.
    await new Promise((resolve) => setTimeout(resolve, 1400));
    assert.strictEqual(runner.isRunning, true, 'B must still be running — A\'s timer/exit must not have touched it');
    assert.strictEqual(exits.length, 0, 'A\'s exit (code 7) must not be reported');
    assert.ok(!profiles.includes('heartbeat:A-late'), 'A\'s late output must be dropped');

    await waitFor(() => exits.length === 1, 5000);
    assert.strictEqual(exits[0].code, 0, 'the only exit is B\'s clean one');
    assert.deepStrictEqual(profiles, ['started:A', 'started:B', 'finished:']);
    assert.strictEqual(runner.isRunning, false);
  });

  test('a superseded run\'s spawn error is dropped', async function () {
    this.timeout(5000);
    const runner = new GgRunner();
    const errors: Error[] = [];
    runner.onSpawnError((e) => errors.push(e));
    const exited = new Promise<RunExitInfo>((resolve) => runner.onExit(resolve));

    // The second start() stops the first run in the same tick, before its spawn
    // error is delivered. Signalling a never-spawned child must not reach kill(0, sig),
    // which would signal this whole process group.
    runner.start('/definitely/not/a/real/gg-binary-xyz', []);
    runner.start(process.execPath, ['-e', 'setTimeout(() => {}, 300)']);
    const info = await exited;

    assert.strictEqual(info.code, 0);
    assert.deepStrictEqual(errors, []);
  });

  test('stop() on the current run still delivers its remaining output and its exit', async function () {
    this.timeout(8000);
    const runner = new GgRunner();
    const events: string[] = [];
    runner.onHeartbeat((p) => events.push(`${p.event}`));
    const exited = new Promise<RunExitInfo>((resolve) => runner.onExit(resolve));

    runner.start(process.execPath, ['-e', `
      process.on('SIGINT', () => { console.log(JSON.stringify({ time: 't', event: 'interrupted' })); process.exit(0); });
      setInterval(() => {}, 1000);
      console.log(JSON.stringify({ time: 't', event: 'started' }));
    `]);
    await waitFor(() => events.includes('started'));
    runner.stop();

    const info = await exited;
    assert.strictEqual(info.code, 0);
    assert.deepStrictEqual(events, ['started', 'interrupted']);
    assert.strictEqual(runner.isRunning, false);
  });

  test('stop() escalates to SIGTERM after the configured timeout, on its own process only', async function () {
    this.timeout(8000);
    const runner = new GgRunner({ gracefulStopTimeoutMs: 150 });
    const started = new Promise<void>((resolve) => runner.onHeartbeat(() => resolve()));
    const exited = new Promise<RunExitInfo>((resolve) => runner.onExit(resolve));

    // Ignores SIGINT; dies on the SIGTERM escalation.
    runner.start(process.execPath, ['-e', `
      process.on('SIGINT', () => {});
      setInterval(() => {}, 1000);
      console.log(JSON.stringify({ time: 't', event: 'started' }));
    `]);
    await started;
    const t0 = Date.now();
    runner.stop();
    const info = await exited;

    assert.strictEqual(info.signal, 'SIGTERM');
    assert.ok(Date.now() - t0 >= 100, 'waited for the graceful window before escalating');
  });

  test('a stop timer is released when the process exits on its own', async function () {
    this.timeout(5000);
    const runner = new GgRunner({ gracefulStopTimeoutMs: 100 });
    const exited = new Promise<RunExitInfo>((resolve) => runner.onExit(resolve));
    runner.start(process.execPath, ['-e', 'process.on("SIGINT", () => process.exit(0)); setInterval(() => {}, 1000); console.log("{}")']);
    await new Promise((resolve) => setTimeout(resolve, 300));
    runner.stop();
    await exited;

    // Start a second run right after; a leaked timer from the first would SIGTERM it.
    const second = new Promise<RunExitInfo>((resolve) => runner.onExit(resolve));
    runner.start(process.execPath, ['-e', 'setTimeout(() => {}, 400)']);
    const info = await second;
    assert.strictEqual(info.code, 0);
    assert.strictEqual(info.signal, null);
  });
});
