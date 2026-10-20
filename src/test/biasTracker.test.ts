import * as assert from 'assert';

import { BiasTracker } from '../run/biasTracker';

suite('BiasTracker', () => {
  test('starts at 0 with nothing in flight', () => {
    const t = new BiasTracker();
    assert.deepStrictEqual([t.acked, t.displayed, t.inFlightCount], [0, 0, 0]);
  });

  test('a sent delta shows immediately and is replaced by gg\'s value on its ack', () => {
    const t = new BiasTracker();
    t.sent('b_1', 5);
    assert.strictEqual(t.displayed, 5);
    assert.strictEqual(t.acked, 0, 'gg has not confirmed anything yet');
    t.ack('b_1', 5);
    assert.deepStrictEqual([t.acked, t.displayed, t.inFlightCount], [5, 5, 0]);
  });

  test('several in flight add up; each ack retires only its own delta', () => {
    const t = new BiasTracker();
    t.sent('b_1', 5);
    t.sent('b_2', 5);
    t.sent('b_3', -10);
    assert.strictEqual(t.displayed, 0);
    t.ack('b_1', 5);
    assert.strictEqual(t.displayed, 0, '5 acked + 5 and -10 still in flight');
    t.ack('b_2', 10);
    t.ack('b_3', 0);
    assert.deepStrictEqual([t.acked, t.displayed, t.inFlightCount], [0, 0, 0]);
  });

  test('a rejected command stops counting: the display converges to gg\'s cumulative', () => {
    const t = new BiasTracker();
    t.sent('b_1', 5);
    t.sent('b_2', 5);
    t.sent('b_3', 7);
    assert.strictEqual(t.displayed, 17);
    t.ack('b_1', 5);
    t.ack('b_2', 10);
    t.dropped('b_3');
    assert.strictEqual(t.displayed, 10);
  });

  test('gg\'s value wins over drift: a heartbeat replaces the base, in-flight deltas still count', () => {
    const t = new BiasTracker();
    t.sent('b_1', 5);
    t.heartbeat(20);
    assert.strictEqual(t.displayed, 25);
    t.ack('b_1', 25);
    assert.strictEqual(t.displayed, 25);
  });

  test('a heartbeat that already includes a delta does not double count once its ack was seen', () => {
    const t = new BiasTracker();
    t.sent('b_1', 5);
    t.ack('b_1', 5); // ack arrives before any heartbeat that reflects it (one ordered stream)
    t.heartbeat(5);
    assert.strictEqual(t.displayed, 5);
  });

  test('replies for unknown ids, or with no id, leave in-flight deltas alone', () => {
    const t = new BiasTracker();
    t.sent('b_1', 5);
    t.dropped('b_99');
    t.dropped(undefined);
    assert.strictEqual(t.displayed, 5);
    t.ack(undefined, 3);
    assert.deepStrictEqual([t.acked, t.displayed], [3, 8]);
  });

  test('acking or dropping the same id twice is harmless', () => {
    const t = new BiasTracker();
    t.sent('b_1', 5);
    t.ack('b_1', 5);
    t.ack('b_1', 5);
    t.dropped('b_1');
    assert.strictEqual(t.displayed, 5);
  });

  test('clear() forgets in-flight deltas but keeps gg\'s last value', () => {
    const t = new BiasTracker();
    t.heartbeat(10);
    t.sent('b_1', 5);
    t.clear();
    assert.deepStrictEqual([t.acked, t.displayed, t.inFlightCount], [10, 10, 0]);
  });
});
