import * as assert from 'assert';

import { StopLadder, StopLadderConfig, StopLadderHost, StopPhase, Timers } from '../run/stopLadder';

/** A manual clock: timers fire only when the test advances time. */
class FakeClock implements Timers {
  private _now = 1_000_000;
  private _next = 1;
  private readonly _timers = new Map<number, { at: number; fn: () => void }>();

  now(): number { return this._now; }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this._next++;
    this._timers.set(id, { at: this._now + ms, fn });
    return id;
  }
  clearTimeout(handle: unknown): void { this._timers.delete(handle as number); }
  get pendingTimers(): number { return this._timers.size; }

  advance(ms: number): void {
    const target = this._now + ms;
    for (;;) {
      const due = [...this._timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) { break; }
      this._timers.delete(due[0]);
      this._now = due[1].at;
      due[1].fn();
    }
    this._now = target;
  }
}

const CONFIG: StopLadderConfig = { ackTimeoutMs: 2500, gracefulStopTimeoutMs: 3000, forceGuardMs: 1000 };

function setup(canSendStop = true) {
  const clock = new FakeClock();
  const calls: string[] = [];
  const phases: StopPhase[] = [];
  const host: StopLadderHost = {
    sendStop: () => { calls.push('sendStop'); return canSendStop; },
    signal: (sig) => { calls.push(sig); },
    phaseChanged: (p) => { phases.push(p); },
  };
  const ladder = new StopLadder(host, clock, CONFIG);
  return { clock, calls, phases, ladder };
}

suite('StopLadder', () => {
  suite('clean stop', () => {
    test('click 1 writes stop and waits for the ack; nothing is signalled', () => {
      const { ladder, calls, phases } = setup();
      assert.strictEqual(ladder.request(), 'started');
      assert.deepStrictEqual(calls, ['sendStop']);
      assert.deepStrictEqual(phases, ['awaitingAck']);
      assert.strictEqual(ladder.phase, 'awaitingAck');
    });

    test('an ack moves to finalizing, and from then on gg is never killed automatically', () => {
      const { ladder, clock, calls, phases } = setup();
      ladder.request();
      clock.advance(100);
      ladder.onAck();
      assert.deepStrictEqual(phases, ['awaitingAck', 'finalizing']);

      clock.advance(60 * 60 * 1000); // a very slow snapshot flush
      assert.deepStrictEqual(calls, ['sendStop']);
      assert.strictEqual(clock.pendingTimers, 0);
      assert.strictEqual(ladder.phase, 'finalizing');
    });

    test('the ack timer is exact: nothing at 2499 ms, SIGINT at 2500 ms', () => {
      const { ladder, clock, calls } = setup();
      ladder.request();
      clock.advance(2499);
      assert.deepStrictEqual(calls, ['sendStop']);
      clock.advance(1);
      assert.deepStrictEqual(calls, ['sendStop', 'SIGINT']);
    });
  });

  suite('fallback to signals', () => {
    test('no ack in time: phase signalled, SIGINT, then SIGTERM after the graceful window', () => {
      const { ladder, clock, calls, phases } = setup();
      ladder.request();
      clock.advance(2500);
      assert.deepStrictEqual(phases, ['awaitingAck', 'signalled']);
      assert.deepStrictEqual(calls, ['sendStop', 'SIGINT']);

      clock.advance(2999);
      assert.deepStrictEqual(calls, ['sendStop', 'SIGINT']);
      clock.advance(1);
      assert.deepStrictEqual(calls, ['sendStop', 'SIGINT', 'SIGTERM']);
      assert.strictEqual(clock.pendingTimers, 0);
    });

    test('a failed stop write falls back at once, not after the ack timeout', () => {
      const { ladder, clock, calls, phases } = setup();
      ladder.request();
      clock.advance(10);
      ladder.onStopWriteFailed();
      assert.deepStrictEqual(calls, ['sendStop', 'SIGINT']);
      assert.deepStrictEqual(phases, ['awaitingAck', 'signalled']);
      clock.advance(10_000);
      assert.deepStrictEqual(calls, ['sendStop', 'SIGINT', 'SIGTERM'], 'one SIGTERM, and no second ack-timeout fallback');
    });

    test('a legacy binary (stop cannot be sent) goes straight to signals', () => {
      const { ladder, clock, calls, phases } = setup(false);
      assert.strictEqual(ladder.request(), 'started');
      assert.deepStrictEqual(calls, ['sendStop', 'SIGINT']);
      assert.deepStrictEqual(phases, ['signalled'], 'never shows an ack wait it cannot get');
      clock.advance(3000);
      assert.deepStrictEqual(calls, ['sendStop', 'SIGINT', 'SIGTERM']);
    });

    test('a late ack after the fallback changes nothing', () => {
      const { ladder, clock, calls, phases } = setup();
      ladder.request();
      clock.advance(2500);
      ladder.onAck();
      assert.strictEqual(ladder.phase, 'signalled');
      assert.deepStrictEqual(phases, ['awaitingAck', 'signalled']);
      clock.advance(3000);
      assert.deepStrictEqual(calls, ['sendStop', 'SIGINT', 'SIGTERM']);
    });

    test('a write failure after the ack arrived is ignored (already finalizing)', () => {
      const { ladder, calls } = setup();
      ladder.request();
      ladder.onAck();
      ladder.onStopWriteFailed();
      assert.deepStrictEqual(calls, ['sendStop']);
    });
  });

  suite('second click', () => {
    test('inside the double-click guard it is ignored, in every phase', () => {
      for (const prepare of [
        (l: StopLadder, c: FakeClock) => { void l; void c; },                            // awaitingAck
        (l: StopLadder, c: FakeClock) => { void c; l.onAck(); },                          // finalizing
        (l: StopLadder, c: FakeClock) => { void c; l.onStopWriteFailed(); },              // signalled
      ]) {
        const { ladder, clock, calls } = setup();
        ladder.request();
        prepare(ladder, clock);
        clock.advance(999);
        const before = [...calls];
        assert.strictEqual(ladder.request(), 'ignored');
        assert.deepStrictEqual(calls, before, 'no extra signal');
      }
    });

    test('after the guard it force-kills, from awaitingAck, finalizing and signalled alike', () => {
      for (const [name, prepare] of [
        ['awaitingAck', (l: StopLadder) => { void l; }],
        ['finalizing', (l: StopLadder) => l.onAck()],
        ['signalled', (l: StopLadder) => l.onStopWriteFailed()],
      ] as Array<[string, (l: StopLadder) => void]>) {
        const { ladder, clock, calls } = setup();
        ladder.request();
        prepare(ladder);
        clock.advance(1000);
        assert.strictEqual(ladder.request(), 'forced', name);
        assert.strictEqual(calls[calls.length - 1], 'SIGKILL', name);
      }
    });

    test('the guard is measured from the first click only', () => {
      const { ladder, clock, calls } = setup();
      ladder.request();
      clock.advance(600);
      assert.strictEqual(ladder.request(), 'ignored');
      clock.advance(399);
      assert.strictEqual(ladder.request(), 'ignored', 'the ignored click did not restart the guard');
      clock.advance(1);
      assert.strictEqual(ladder.request(), 'forced');
      assert.strictEqual(calls.filter((c) => c === 'SIGKILL').length, 1);
    });

    test('forcing cancels the pending timers, so nothing else fires afterwards', () => {
      const { ladder, clock, calls } = setup();
      ladder.request();
      clock.advance(1000);
      ladder.request();
      clock.advance(60_000);
      assert.deepStrictEqual(calls, ['sendStop', 'SIGKILL']);
      assert.strictEqual(clock.pendingTimers, 0);
    });
  });

  suite('the run ends by itself', () => {
    test('dispose() while waiting for the ack cancels the fallback (natural finish racing a stop)', () => {
      const { ladder, clock, calls } = setup();
      ladder.request();
      ladder.dispose();
      clock.advance(60_000);
      assert.deepStrictEqual(calls, ['sendStop']);
      assert.strictEqual(clock.pendingTimers, 0);
    });

    test('dispose() while signalled cancels the pending SIGTERM', () => {
      const { ladder, clock, calls } = setup(false);
      ladder.request();
      ladder.dispose();
      clock.advance(60_000);
      assert.deepStrictEqual(calls, ['sendStop', 'SIGINT']);
    });

    test('after the run is over, Stop does nothing', () => {
      const { ladder, calls } = setup();
      ladder.dispose();
      assert.strictEqual(ladder.request(), undefined);
      assert.deepStrictEqual(calls, []);
    });

    test('events after dispose are harmless', () => {
      const { ladder, calls, clock } = setup();
      ladder.request();
      ladder.dispose();
      ladder.onAck();
      ladder.onStopWriteFailed();
      clock.advance(10_000);
      assert.deepStrictEqual(calls, ['sendStop']);
    });
  });

  suite('signalOnly (replacing a run, shutting down)', () => {
    test('SIGINT now, SIGTERM later, and no phase is announced', () => {
      const { ladder, clock, calls, phases } = setup();
      ladder.signalOnly();
      assert.deepStrictEqual(calls, ['SIGINT']);
      clock.advance(3000);
      assert.deepStrictEqual(calls, ['SIGINT', 'SIGTERM']);
      assert.deepStrictEqual(phases, []);
    });

    test('does not interrupt a stop that is already under way', () => {
      const { ladder, clock, calls } = setup();
      ladder.request();
      ladder.onAck();
      ladder.signalOnly();
      clock.advance(60_000);
      assert.deepStrictEqual(calls, ['sendStop'], 'a finalizing snapshot is left alone');
    });

    test('is idempotent', () => {
      const { ladder, calls } = setup();
      ladder.signalOnly();
      ladder.signalOnly();
      assert.deepStrictEqual(calls, ['SIGINT']);
    });
  });
});
