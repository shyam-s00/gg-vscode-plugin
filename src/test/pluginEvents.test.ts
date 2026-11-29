import * as assert from 'assert';

import {
  consumeSseChunk,
  parsePluginEventFrame,
  PluginEventDeduper,
  type PluginEnvelope,
} from '../mcp/pluginEvents';

suite('pluginEvents (SSE parser & deduper)', () => {
  test('parses : connected comment, lagged notice, and envelope frames across chunk boundaries', () => {
    const part1 = ': connected\n\nevent: lagged\ndata: {"event":"lagged","dropped":7}\n\nevent: mark\ndata: {"session_id":"s1","origin":"agent",';
    const part2 = '"lcp":{"time":"t","event":"mark","id":"c1","label":"step-1","elapsed_s":5.2,"source":"agent"}}\n\n';

    const r1 = consumeSseChunk(part1);
    assert.strictEqual(r1.frames.length, 2);
    assert.deepStrictEqual(parsePluginEventFrame(r1.frames[0]), { kind: 'connected' });
    assert.deepStrictEqual(parsePluginEventFrame(r1.frames[1]), { kind: 'lagged', dropped: 7 });

    const r2 = consumeSseChunk(r1.remainder + part2);
    assert.strictEqual(r2.remainder, '');
    assert.strictEqual(r2.frames.length, 1);
    const parsed = parsePluginEventFrame(r2.frames[0]);
    assert.ok(parsed && parsed.kind === 'envelope');
    assert.strictEqual(parsed.eventName, 'mark');
    assert.strictEqual(parsed.envelope.session_id, 's1');
    assert.strictEqual(parsed.envelope.origin, 'agent');
    assert.strictEqual(parsed.envelope.lcp.label, 'step-1');
  });

  test('handles CRLF frames and ignores malformed JSON safely', () => {
    const { frames } = consumeSseChunk('event: heartbeat\r\ndata: {not-json}\r\n\r\n');
    assert.strictEqual(frames.length, 1);
    assert.strictEqual(parsePluginEventFrame(frames[0]), undefined);
  });

  test('PluginEventDeduper dedupes replayed (session_id, event, id) while letting id-less events through', () => {
    const deduper = new PluginEventDeduper();
    const mark: PluginEnvelope = {
      session_id: 's1',
      origin: 'user',
      lcp: { time: 't', event: 'mark', id: 'm_1', label: 'a', elapsed_s: 1 },
    };
    assert.strictEqual(deduper.isDuplicate(mark), false);
    assert.strictEqual(deduper.isDuplicate(mark), true, 'replayed mark dropped');
    assert.strictEqual(deduper.isDuplicate({ ...mark, session_id: 's2' }), false, 'different session allowed');

    const hb: PluginEnvelope = {
      session_id: 's1',
      origin: 'user',
      lcp: { time: 't', event: 'heartbeat', actual_rps: 10 },
    };
    assert.strictEqual(deduper.isDuplicate(hb), false);
    assert.strictEqual(deduper.isDuplicate(hb), false, 'id-less heartbeats never suppressed');
  });
});
