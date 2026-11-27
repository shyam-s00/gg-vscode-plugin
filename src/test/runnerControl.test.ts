import * as assert from 'assert';

import { GgRunner } from '../run/runner';
import { ALL_CAPS, ALL_V15_CAPS, startFakeGg } from './fakeGg';

const nonWindows = process.platform === 'win32' ? suite.skip : suite;

nonWindows('GgRunner stdin control', () => {
  suite('before there is anything to talk to', () => {
    test('every send is a no-op when nothing is running', () => {
      const runner = new GgRunner();
      assert.strictEqual(runner.sendBias(5), undefined);
      assert.strictEqual(runner.sendMark('x'), undefined);
      assert.strictEqual(runner.sendStop(), undefined);
    });

    test('nothing is sent before the started handshake', async function () {
      this.timeout(5000);
      // The call is made synchronously after start(), before gg could possibly have answered.
      const run = startFakeGg({ capabilities: ALL_CAPS });
      try {
        assert.strictEqual(run.runner.sendBias(5), undefined);
        assert.strictEqual(run.runner.sendMark('x'), undefined);
        assert.strictEqual(run.runner.sendStop(), undefined);
        await run.waitForEvents(1);
        assert.deepStrictEqual(run.received(), []);
      } finally {
        run.cleanup();
      }
    });
  });

  suite('with a v1.3 binary advertising everything', () => {
    test('sends the documented bytes and returns the ids gg echoes back', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ALL_CAPS });
      try {
        await run.waitForEvents(1);
        assert.deepStrictEqual(run.runner.capabilities, ALL_CAPS);

        assert.strictEqual(run.runner.sendBias(5), 'b_1');
        assert.strictEqual(run.runner.sendMark('cache-warm'), 'm_1');
        await run.waitFor(() => run.events.length >= 3);

        assert.deepStrictEqual(run.received(), [
          '{"id":"b_1","command":"bias","amount":5}\n',
          '{"id":"m_1","command":"mark","label":"cache-warm"}\n',
        ]);
        const [, ack, mark] = run.events;
        assert.deepStrictEqual([ack.event, ack.id, ack.bias], ['ack', 'b_1', 5]);
        assert.deepStrictEqual([mark.event, mark.id, mark.label], ['mark', 'm_1', 'cache-warm']);
      } finally {
        run.cleanup();
      }
    });

    test('rapid clicks keep wire order == call order, so cumulative bias follows it', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ALL_CAPS });
      try {
        await run.waitForEvents(1);
        const amounts = [5, -3, 10, -10, 5, 5, -5];
        const ids = amounts.map((a) => run.runner.sendBias(a));
        assert.deepStrictEqual(ids, ['b_1', 'b_2', 'b_3', 'b_4', 'b_5', 'b_6', 'b_7']);
        await run.waitFor(() => run.events.filter((e) => e.event === 'ack').length === amounts.length);

        assert.deepStrictEqual(
          run.received().map((l) => (JSON.parse(l) as { amount: number }).amount),
          amounts,
        );
        const acked = run.events.filter((e) => e.event === 'ack');
        assert.deepStrictEqual(acked.map((e) => e.id), ids);
        assert.deepStrictEqual(acked.map((e) => e.bias), [5, 2, 12, 2, 7, 12, 7]);
      } finally {
        run.cleanup();
      }
    });

    test('a hostile label arrives intact on one line', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ALL_CAPS });
      try {
        await run.waitForEvents(1);
        const label = 'deploy "v2"\nline two \\ 🚀 ünï\ttab';
        assert.strictEqual(run.runner.sendMark(label), 'm_1');
        await run.waitFor(() => run.events.some((e) => e.event === 'mark'));
        assert.strictEqual(run.events.find((e) => e.event === 'mark')?.label, label);
        assert.strictEqual(run.received().length, 1);
      } finally {
        run.cleanup();
      }
    });

    test('invalid arguments are rejected locally and never written', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ALL_CAPS });
      try {
        await run.waitForEvents(1);
        for (const bad of [0, 1.5, NaN, Infinity]) {
          assert.strictEqual(run.runner.sendBias(bad), undefined, String(bad));
        }
        for (const bad of ['', '   ', '\n']) {
          assert.strictEqual(run.runner.sendMark(bad), undefined, JSON.stringify(bad));
        }
        assert.strictEqual(run.runner.sendMark('x'.repeat(70_000)), undefined, 'over gg\'s 64 KB line limit');

        // Rejected calls don't burn ids: the next real command is still b_1.
        assert.strictEqual(run.runner.sendBias(5), 'b_1');
        await run.waitFor(() => run.events.some((e) => e.event === 'ack'));
        assert.strictEqual(run.received().length, 1);
      } finally {
        run.cleanup();
      }
    });

    test('a command gg rejects comes back as an error carrying our id (the run continues)', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ALL_CAPS });
      try {
        await run.waitForEvents(1);
        // Bypass local validation to exercise gg's side: write a bad line through the same pipe.
        (run.runner as unknown as { _session: { proc: { stdin: NodeJS.WritableStream } } })._session.proc.stdin
          .write('{"id":"x_1","command":"bias","amount":0}\n');
        await run.waitFor(() => run.events.some((e) => e.event === 'error'));
        const err = run.events.find((e) => e.event === 'error');
        assert.deepStrictEqual([err?.id, err?.reason], ['x_1', 'invalid_argument']);
        assert.strictEqual(run.runner.isRunning, true);
      } finally {
        run.cleanup();
      }
    });
  });

  suite('capability gating', () => {
    test('only the advertised commands go out', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ['control.mark'] });
      try {
        await run.waitForEvents(1);
        assert.strictEqual(run.runner.sendBias(5), undefined);
        assert.strictEqual(run.runner.sendStop(), undefined);
        assert.strictEqual(run.runner.sendMark('ok'), 'm_1');
        await run.waitFor(() => run.events.some((e) => e.event === 'mark'));
        assert.strictEqual(run.received().length, 1);
      } finally {
        run.cleanup();
      }
    });

    test('sendMark includes elapsed_s only when control.mark.elapsed is advertised', async function () {
      this.timeout(8000);
      const v13 = startFakeGg({ capabilities: ALL_CAPS });
      try {
        await v13.waitForEvents(1);
        assert.strictEqual(v13.runner.sendMark('v13-mark', 18.5), 'm_1');
        await v13.waitFor(() => v13.events.some((e) => e.event === 'mark'));
        assert.deepStrictEqual(v13.received(), ['{"id":"m_1","command":"mark","label":"v13-mark"}\n']);
      } finally {
        v13.cleanup();
      }

      const v15 = startFakeGg({ capabilities: ALL_V15_CAPS });
      try {
        await v15.waitForEvents(1);
        assert.strictEqual(v15.runner.sendMark('v15-mark', 18.5), 'm_1');
        await v15.waitFor(() => v15.events.some((e) => e.event === 'mark'));
        assert.deepStrictEqual(v15.received(), ['{"id":"m_1","command":"mark","label":"v15-mark","elapsed_s":18.5}\n']);
        assert.strictEqual(v15.events.find((e) => e.event === 'mark')?.elapsed_s, 18.5);
      } finally {
        v15.cleanup();
      }
    });

    test('hold, release, autopilot start/stop are capability-gated and tracked by ownsCommand', async function () {
      this.timeout(8000);
      const v13 = startFakeGg({ capabilities: ALL_CAPS });
      try {
        await v13.waitForEvents(1);
        assert.strictEqual(v13.runner.sendHold(100), undefined);
        assert.strictEqual(v13.runner.sendRelease(), undefined);
        assert.strictEqual(v13.runner.sendAutopilotStart({ mode: 'slo-guard', maxP99Ms: 250, maxErrorRate: 0.01 }), undefined);
        assert.strictEqual(v13.runner.sendAutopilotStop(), undefined);
      } finally {
        v13.cleanup();
      }

      const v15 = startFakeGg({ capabilities: ALL_V15_CAPS });
      try {
        await v15.waitForEvents(1);
        assert.strictEqual(v15.runner.sendHold(0), undefined, 'invalid hold RPS rejected');
        const hId = v15.runner.sendHold(120);
        const rId = v15.runner.sendRelease();
        const aStart = v15.runner.sendAutopilotStart({ mode: 'slo-guard', maxP99Ms: 250, maxErrorRate: 0.01 });
        const aStop = v15.runner.sendAutopilotStop();
        assert.deepStrictEqual([hId, rId, aStart, aStop], ['h_1', 'r_1', 'a_1', 'a_2']);
        assert.strictEqual(v15.runner.ownsCommand(hId), true);
        assert.strictEqual(v15.runner.ownsCommand(aStart), true);
        assert.strictEqual(v15.runner.ownsCommand('c1'), false);
        assert.strictEqual(v15.runner.ownsCommand(undefined), false);
        await v15.waitFor(() => v15.events.filter((e) => e.event === 'ack').length === 4);
        assert.deepStrictEqual(v15.received(), [
          '{"id":"h_1","command":"hold","rps":120}\n',
          '{"id":"r_1","command":"release"}\n',
          '{"id":"a_1","command":"autopilot","action":"start","mode":"slo-guard","max_p99_ms":250,"max_error_rate":0.01}\n',
          '{"id":"a_2","command":"autopilot","action":"stop"}\n',
        ]);
      } finally {
        v15.cleanup();
      }
    });

    test('--control none (capabilities: []) sends nothing', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: [] });
      try {
        await run.waitForEvents(1);
        assert.deepStrictEqual(run.runner.capabilities, []);
        assert.strictEqual(run.runner.sendBias(5), undefined);
        assert.strictEqual(run.runner.sendMark('x'), undefined);
        assert.strictEqual(run.runner.sendStop(), undefined);
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepStrictEqual(run.received(), []);
      } finally {
        run.cleanup();
      }
    });

    test('a pre-1.3 binary (no capabilities field) is never written to', async function () {
      this.timeout(5000);
      const run = startFakeGg({});
      try {
        await run.waitForEvents(1);
        assert.strictEqual(run.runner.capabilities, undefined);
        assert.strictEqual(run.runner.sendBias(5), undefined);
        assert.strictEqual(run.runner.sendMark('x'), undefined);
        assert.strictEqual(run.runner.sendStop(), undefined);
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepStrictEqual(run.received(), []);
      } finally {
        run.cleanup();
      }
    });

    test('capabilities are per run: a new run starts with none until its own started', async function () {
      this.timeout(8000);
      const run = startFakeGg({ capabilities: ALL_CAPS });
      try {
        await run.waitForEvents(1);
        assert.deepStrictEqual(run.runner.capabilities, ALL_CAPS);
        run.runner.start(process.execPath, ['-e', 'setTimeout(() => {}, 500)']);
        assert.strictEqual(run.runner.capabilities, undefined);
        assert.strictEqual(run.runner.sendBias(5), undefined);
      } finally {
        run.cleanup();
      }
    });
  });

  suite('stop', () => {
    test('sendStop ends the run cleanly and blocks any further commands', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ALL_CAPS });
      try {
        await run.waitForEvents(1);
        assert.strictEqual(run.runner.sendStop(), 's_1');
        assert.strictEqual(run.runner.sendBias(5), undefined, 'bias after stop');
        assert.strictEqual(run.runner.sendMark('late'), undefined, 'mark after stop');
        assert.strictEqual(run.runner.sendStop(), undefined, 'only the first stop goes out');

        const info = await run.exited;
        assert.strictEqual(info.code, 0);
        assert.deepStrictEqual(run.events.map((e) => e.event), ['started', 'ack', 'stopped']);
        assert.deepStrictEqual(run.received(), ['{"id":"s_1","command":"stop"}\n']);
        assert.strictEqual(run.runner.sendBias(5), undefined, 'after exit');
      } finally {
        run.cleanup();
      }
    });

    test('a signal stop() also blocks control commands', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ALL_CAPS });
      try {
        await run.waitForEvents(1);
        run.runner.stop();
        assert.strictEqual(run.runner.sendBias(5), undefined);
        await run.exited;
      } finally {
        run.cleanup();
      }
    });

    test('commands stop once a terminal event has been seen', async function () {
      this.timeout(5000);
      const runner = new GgRunner();
      const events: string[] = [];
      let afterFinished: string | undefined = 'unset';
      runner.onHeartbeat((p) => {
        events.push(p.event);
        if (p.event === 'finished') {
          afterFinished = runner.sendBias(5); // process may not have exited yet
        }
      });
      const exited = new Promise((resolve) => runner.onExit(resolve));
      runner.start(process.execPath, ['-e', `
        const emit = (o) => console.log(JSON.stringify({ time: 't', ...o }));
        emit({ event: 'started', protocol_version: 1, capabilities: ['control.bias'] });
        emit({ event: 'finished' });
        setTimeout(() => {}, 300);
      `]);
      await exited;
      assert.deepStrictEqual(events, ['started', 'finished']);
      assert.strictEqual(afterFinished, undefined);
    });
  });

  suite('a stdin that has gone away', () => {
    test('EPIPE is contained: no unhandled error, a failure event with the command id, and the run carries on', async function () {
      this.timeout(8000);
      const run = startFakeGg({ capabilities: ALL_CAPS, closeStdin: true });
      try {
        await run.waitForEvents(1);
        await new Promise((resolve) => setTimeout(resolve, 50)); // let the child close fd 0

        const id = run.runner.sendBias(5);
        assert.strictEqual(id, 'b_1', 'accepted: the break is only discoverable by writing');
        await run.waitFor(() => run.failures.length === 1);

        assert.strictEqual(run.failures[0].id, 'b_1');
        assert.strictEqual(run.failures[0].command, 'bias');
        assert.ok(run.failures[0].error instanceof Error);
        assert.strictEqual(run.runner.isRunning, true, 'the run itself is unaffected');

        // Once known broken, everything is refused up front — no more writes, no more failures.
        assert.strictEqual(run.runner.sendBias(5), undefined);
        assert.strictEqual(run.runner.sendMark('x'), undefined);
        assert.strictEqual(run.runner.sendStop(), undefined);
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.strictEqual(run.failures.length, 1);

        // And the signal path still works.
        run.runner.stop();
        await run.exited;
      } finally {
        run.cleanup();
      }
    });

    test('a write that fails for a stop reports it so the stop ladder can fall back', async function () {
      this.timeout(8000);
      const run = startFakeGg({ capabilities: ALL_CAPS, closeStdin: true });
      try {
        await run.waitForEvents(1);
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.strictEqual(run.runner.sendStop(), 's_1');
        await run.waitFor(() => run.failures.length === 1);
        assert.deepStrictEqual([run.failures[0].id, run.failures[0].command], ['s_1', 'stop']);
        run.runner.stop();
        await run.exited;
      } finally {
        run.cleanup();
      }
    });

    test('a process that exited between the click and the write does not throw', async function () {
      this.timeout(5000);
      const runner = new GgRunner();
      const failures: string[] = [];
      runner.onCommandFailed((f) => failures.push(f.id));
      const started = new Promise<void>((resolve) => runner.onHeartbeat(() => resolve()));
      const exited = new Promise((resolve) => runner.onExit(resolve));
      runner.start(process.execPath, ['-e', `
        console.log(JSON.stringify({ time: 't', event: 'started', protocol_version: 1, capabilities: ['control.bias'] }));
        setTimeout(() => process.exit(0), 20);
      `]);
      await started;
      await new Promise((resolve) => setTimeout(resolve, 80)); // child is gone; 'close' may or may not have landed
      assert.doesNotThrow(() => runner.sendBias(5));
      await exited;
      assert.strictEqual(runner.sendBias(5), undefined);
    });
  });
});
