import * as assert from 'assert';

import { applyCommandFailed, createEmptyState } from '../run/panel/panel';
import { GgRunner } from '../run/runner';
import { ALL_CAPS, startFakeGg } from './fakeGg';
import { createPanelWithFakeView } from './panelHarness';

const nonWindows = process.platform === 'win32' ? suite.skip : suite;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const acksSeen = (events: Array<{ event: string }>): number => events.filter((e) => e.event === 'ack' || e.event === 'error').length;

nonWindows('GgRunner reply correlation and bias reconciliation', () => {
  suite('displayedBias availability', () => {
    test('undefined with no run', () => {
      assert.strictEqual(new GgRunner().displayedBias, undefined);
    });

    test('0 once a bias-capable run has started; undefined when bias is not advertised', async function () {
      this.timeout(5000);
      const withBias = startFakeGg({ capabilities: ALL_CAPS });
      const noBias = startFakeGg({ capabilities: ['control.mark'] });
      const none = startFakeGg({ capabilities: [] });
      const legacy = startFakeGg({});
      try {
        for (const r of [withBias, noBias, none, legacy]) {
          await r.waitForEvents(1);
        }
        assert.strictEqual(withBias.runner.displayedBias, 0);
        assert.strictEqual(noBias.runner.displayedBias, undefined);
        assert.strictEqual(none.runner.displayedBias, undefined);
        assert.strictEqual(legacy.runner.displayedBias, undefined);
      } finally {
        [withBias, noBias, none, legacy].forEach((r) => r.cleanup());
      }
    });
  });

  suite('optimistic display that always converges to gg', () => {
    test('clicks show instantly and settle on gg\'s cumulative once the acks arrive', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ALL_CAPS, processDelayMs: 150 });
      try {
        await run.waitForEvents(1);
        run.runner.sendBias(5);
        run.runner.sendBias(5);
        assert.strictEqual(run.runner.displayedBias, 10, 'optimistic, before any reply');
        assert.strictEqual(run.runner.pendingCommandCount, 2);

        await run.waitFor(() => acksSeen(run.events) === 2);
        assert.strictEqual(run.runner.displayedBias, 10);
        assert.strictEqual(run.runner.pendingCommandCount, 0);
      } finally {
        run.cleanup();
      }
    });

    test('+5 +5 then a rejected command converges to gg\'s value, not the optimistic sum', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ALL_CAPS, rejectAmounts: [7], processDelayMs: 100 });
      try {
        await run.waitForEvents(1);
        run.runner.sendBias(5);
        run.runner.sendBias(5);
        run.runner.sendBias(7);
        assert.strictEqual(run.runner.displayedBias, 17);

        await run.waitFor(() => acksSeen(run.events) === 3);
        assert.strictEqual(run.runner.displayedBias, 10, 'the rejected +7 stopped counting');
        assert.strictEqual(run.runner.pendingCommandCount, 0);
        const error = run.events.find((e) => e.event === 'error');
        assert.deepStrictEqual([error?.id, error?.reason], ['b_3', 'invalid_argument']);
        assert.strictEqual(run.runner.isRunning, true);
      } finally {
        run.cleanup();
      }
    });

    test('a heartbeat while a command is in flight neither loses it nor counts it twice', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ALL_CAPS, heartbeatMs: 25, processDelayMs: 200 });
      try {
        await run.waitForEvents(1);
        run.runner.sendBias(5);
        const beatsBefore = run.events.filter((e) => e.event === 'heartbeat').length;
        await run.waitFor(() => run.events.filter((e) => e.event === 'heartbeat').length >= beatsBefore + 2);
        assert.strictEqual(run.events[run.events.length - 1].bias, 0, 'gg has not applied it yet');
        assert.strictEqual(run.runner.displayedBias, 5, 'heartbeat base 0 + in-flight 5');

        await run.waitFor(() => run.events.some((e) => e.event === 'ack'));
        await run.waitFor(() => run.events.filter((e) => e.event === 'heartbeat' && e.bias === 5).length >= 2);
        assert.strictEqual(run.runner.displayedBias, 5, 'applied: heartbeat base 5 + nothing in flight');
      } finally {
        run.cleanup();
      }
    });

    test('many rapid clicks with heartbeats running end exactly on gg\'s cumulative', async function () {
      this.timeout(10_000);
      const run = startFakeGg({ capabilities: ALL_CAPS, heartbeatMs: 15, processDelayMs: 20 });
      try {
        await run.waitForEvents(1);
        const amounts = Array.from({ length: 40 }, (_, i) => [5, -5, 10, -10, 5][i % 5]);
        amounts.forEach((a) => run.runner.sendBias(a));
        const expected = amounts.reduce((sum, a) => sum + a, 0);

        await run.waitFor(() => acksSeen(run.events) === amounts.length);
        await run.waitFor(() => run.events.filter((e) => e.event === 'heartbeat' && e.bias === expected).length >= 2);
        assert.strictEqual(run.runner.displayedBias, expected);
        assert.strictEqual(run.runner.pendingCommandCount, 0);
      } finally {
        run.cleanup();
      }
    });

    test('gg\'s heartbeat value replaces whatever we had, even with no command involved', async function () {
      this.timeout(5000);
      const runner = new GgRunner();
      const seen: number[] = [];
      runner.onHeartbeat((p) => { if (p.event === 'heartbeat') { seen.push(runner.displayedBias ?? -1); } });
      const exited = new Promise((resolve) => runner.onExit(resolve));
      runner.start(process.execPath, ['-e', `
        const emit = (o) => console.log(JSON.stringify({ time: 't', ...o }));
        emit({ event: 'started', protocol_version: 1, capabilities: ['control.bias'] });
        emit({ event: 'heartbeat', bias: 12 });
        emit({ event: 'heartbeat', bias: 0 });
        emit({ event: 'heartbeat', bias: -7 });
        emit({ event: 'heartbeat' });
        emit({ event: 'finished' });
      `]);
      await exited;
      assert.deepStrictEqual(seen, [12, 0, -7, -7], 'a heartbeat without bias leaves the last value');
    });

    test('a reply without an id (parse_error) cannot be tied to a command and leaves in-flight deltas alone', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ALL_CAPS, processDelayMs: 150 });
      try {
        await run.waitForEvents(1);
        run.runner.sendBias(5);
        (run.runner as unknown as { _session: { proc: { stdin: NodeJS.WritableStream } } })._session.proc.stdin.write('not json\n');
        await run.waitFor(() => run.events.some((e) => e.event === 'error'));
        assert.strictEqual(run.events.find((e) => e.event === 'error')?.reason, 'parse_error');
        assert.strictEqual(run.runner.displayedBias, 5, 'still awaiting its own ack');
        await run.waitFor(() => run.events.some((e) => e.event === 'ack'));
        assert.strictEqual(run.runner.displayedBias, 5);
      } finally {
        run.cleanup();
      }
    });
  });

  suite('resetBias', () => {
    test('sends the delta that returns the displayed bias to 0', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ALL_CAPS });
      try {
        await run.waitForEvents(1);
        run.runner.sendBias(10);
        run.runner.sendBias(5);
        await run.waitFor(() => acksSeen(run.events) === 2);

        assert.strictEqual(run.runner.resetBias(), 'b_3');
        await run.waitFor(() => acksSeen(run.events) === 3);
        assert.strictEqual(JSON.parse(run.received()[2]).amount, -15);
        assert.strictEqual(run.runner.displayedBias, 0);
      } finally {
        run.cleanup();
      }
    });

    test('a negative bias is reset with a positive delta', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ALL_CAPS });
      try {
        await run.waitForEvents(1);
        run.runner.sendBias(-15);
        await run.waitFor(() => acksSeen(run.events) === 1);
        run.runner.resetBias();
        await run.waitFor(() => acksSeen(run.events) === 2);
        assert.strictEqual(JSON.parse(run.received()[1]).amount, 15);
        assert.strictEqual(run.runner.displayedBias, 0);
      } finally {
        run.cleanup();
      }
    });

    test('counts deltas still in flight, so clicking Reset right after a stepper lands on 0', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ALL_CAPS, processDelayMs: 100 });
      try {
        await run.waitForEvents(1);
        run.runner.sendBias(5);
        run.runner.sendBias(5);
        run.runner.resetBias(); // displayed is 10 although gg has acked nothing yet
        assert.strictEqual(run.runner.displayedBias, 0);
        await run.waitFor(() => acksSeen(run.events) === 3);
        assert.deepStrictEqual(run.received().map((l) => JSON.parse(l).amount), [5, 5, -10]);
        assert.strictEqual(run.runner.displayedBias, 0);
        assert.strictEqual(run.events.filter((e) => e.event === 'ack').pop()?.bias, 0, 'gg agrees');
      } finally {
        run.cleanup();
      }
    });

    test('at 0 nothing is sent — gg rejects an amount of 0', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ALL_CAPS });
      try {
        await run.waitForEvents(1);
        assert.strictEqual(run.runner.resetBias(), undefined);

        // ...including when the display returns to 0 through clicks.
        run.runner.sendBias(5);
        run.runner.sendBias(-5);
        assert.strictEqual(run.runner.displayedBias, 0);
        assert.strictEqual(run.runner.resetBias(), undefined);
        await run.waitFor(() => acksSeen(run.events) === 2);
        assert.ok(run.received().every((l) => JSON.parse(l).amount !== 0));
        assert.strictEqual(run.received().length, 2);
      } finally {
        run.cleanup();
      }
    });

    test('is a no-op when bias is not available', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ['control.mark'] });
      try {
        await run.waitForEvents(1);
        assert.strictEqual(run.runner.resetBias(), undefined);
      } finally {
        run.cleanup();
      }
    });
  });

  suite('failures and teardown', () => {
    test('a write that fails stops counting its delta and leaves nothing pending', async function () {
      this.timeout(8000);
      const run = startFakeGg({ capabilities: ALL_CAPS, closeStdin: true });
      try {
        await run.waitForEvents(1);
        await sleep(50);
        run.runner.sendBias(5);
        assert.strictEqual(run.runner.displayedBias, 5, 'optimistic until the write fails');
        assert.strictEqual(run.runner.pendingCommandCount, 1);

        await run.waitFor(() => run.failures.length === 1);
        assert.strictEqual(run.runner.displayedBias, 0);
        assert.strictEqual(run.runner.pendingCommandCount, 0);
      } finally {
        run.cleanup();
      }
    });

    test('pending commands are forgotten when the run ends', async function () {
      this.timeout(5000);
      const run = startFakeGg({ capabilities: ALL_CAPS, processDelayMs: 300 });
      try {
        await run.waitForEvents(1);
        run.runner.sendBias(5);
        run.runner.stop();
        await run.exited;
        assert.strictEqual(run.runner.pendingCommandCount, 0);
        assert.strictEqual(run.runner.displayedBias, undefined);
      } finally {
        run.cleanup();
      }
    });

    test('a new run starts from 0: nothing carries over from the previous one', async function () {
      this.timeout(8000);
      const run = startFakeGg({ capabilities: ALL_CAPS, processDelayMs: 300 });
      try {
        await run.waitForEvents(1);
        run.runner.sendBias(5);
        assert.strictEqual(run.runner.displayedBias, 5);
        run.runner.start(process.execPath, ['-e', 'setTimeout(() => {}, 400)']);
        assert.strictEqual(run.runner.displayedBias, undefined);
        assert.strictEqual(run.runner.pendingCommandCount, 0);
      } finally {
        run.cleanup();
      }
    });
  });

  suite('the run panel shows the reconciled value', () => {
    test('panel bias follows acks and heartbeats, and ends on gg\'s cumulative', async function () {
      this.timeout(8000);
      const runner = new GgRunner({ gracefulStopTimeoutMs: 200 });
      const { panel } = createPanelWithFakeView(runner);
      const run = startFakeGg({ capabilities: ALL_CAPS, heartbeatMs: 20, rejectAmounts: [7] }, runner);
      try {
        await run.waitForEvents(1);
        run.runner.sendBias(5);
        run.runner.sendBias(-2);
        run.runner.sendBias(7); // rejected; its note stays because nothing succeeds after it
        await run.waitFor(() => acksSeen(run.events) === 3);
        await run.waitFor(() => run.events.filter((e) => e.event === 'heartbeat' && e.bias === 3).length >= 1);
        assert.strictEqual(panel.state.bias, 3);
        assert.strictEqual(panel.state.controlNote, 'amount must be a non-zero integer');
        assert.strictEqual(panel.state.status, 'running');
        assert.deepStrictEqual(panel.state.biasEvents.map((e) => [e.amount, e.cumulative]), [[5, 5], [-2, 3]]);
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });

    test('a command that never reached gg is reported on the panel and its delta is dropped', async function () {
      this.timeout(8000);
      const runner = new GgRunner({ gracefulStopTimeoutMs: 200 });
      const { panel } = createPanelWithFakeView(runner);
      const run = startFakeGg({ capabilities: ALL_CAPS, closeStdin: true }, runner);
      try {
        await run.waitForEvents(1);
        await sleep(50);
        runner.sendBias(5);
        await run.waitFor(() => run.failures.length === 1);
        assert.strictEqual(panel.state.bias, 0);
        assert.strictEqual(panel.state.controlNote, 'Couldn\'t send bias — gg is no longer accepting commands');
        assert.strictEqual(panel.state.status, 'running');
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });

    test('applyCommandFailed names the command', () => {
      assert.strictEqual(
        applyCommandFailed(createEmptyState(), { command: 'mark' }).controlNote,
        'Couldn\'t send mark — gg is no longer accepting commands',
      );
    });
  });
});
