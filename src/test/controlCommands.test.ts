import * as assert from 'assert';

import {
  CommandIdGenerator,
  encodeBias,
  encodeMark,
  encodeStop,
  exceedsLineLimit,
  isValidBiasAmount,
  isValidMarkLabel,
  MAX_COMMAND_LINE_BYTES,
} from '../run/controlCommands';

suite('control command encoding', () => {
  test('matches gg\'s documented examples byte for byte', () => {
    assert.strictEqual(encodeBias('b_1', 5), '{"id":"b_1","command":"bias","amount":5}\n');
    assert.strictEqual(encodeBias('b_2', -10), '{"id":"b_2","command":"bias","amount":-10}\n');
    assert.strictEqual(encodeMark('m_1', 'cache-warm'), '{"id":"m_1","command":"mark","label":"cache-warm"}\n');
    assert.strictEqual(encodeStop('s_1'), '{"id":"s_1","command":"stop"}\n');
  });

  test('every encoded command is exactly one line, however nasty the label', () => {
    for (const label of ['a "quoted" label', 'two\nlines', 'tab\there', 'cr\r\nlf', 'back\\slash', 'emoji 🚀 ünï', ' sep', '\u0000nul']) {
      const line = encodeMark('m_1', label);
      assert.strictEqual(line.indexOf('\n'), line.length - 1, JSON.stringify(label));
      const parsed = JSON.parse(line) as { command: string; label: string };
      assert.strictEqual(parsed.command, 'mark');
      assert.strictEqual(parsed.label, label, 'round-trips exactly');
    }
  });

  test('amount validation: non-zero safe integers only', () => {
    for (const ok of [1, -1, 5, -10, 1000]) {
      assert.strictEqual(isValidBiasAmount(ok), true, String(ok));
    }
    for (const bad of [0, -0, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, '5', null, undefined, {}]) {
      assert.strictEqual(isValidBiasAmount(bad), false, String(bad));
    }
  });

  test('label validation: non-blank strings only', () => {
    assert.strictEqual(isValidMarkLabel('deploy'), true);
    assert.strictEqual(isValidMarkLabel(' x '), true);
    for (const bad of ['', '   ', '\n\t', 5, null, undefined]) {
      assert.strictEqual(isValidMarkLabel(bad), false, String(bad));
    }
  });

  test('line limit counts bytes, not characters', () => {
    assert.strictEqual(exceedsLineLimit(encodeMark('m_1', 'x'.repeat(1000))), false);
    assert.strictEqual(exceedsLineLimit(encodeMark('m_1', 'x'.repeat(MAX_COMMAND_LINE_BYTES))), true);
    // 3-byte characters: 30k chars is ~90 KB.
    assert.strictEqual(exceedsLineLimit(encodeMark('m_1', '€'.repeat(30_000))), true);
  });

  test('ids count per command type, from 1', () => {
    const ids = new CommandIdGenerator();
    assert.deepStrictEqual(
      [ids.next('bias'), ids.next('bias'), ids.next('mark'), ids.next('stop'), ids.next('bias'), ids.next('mark')],
      ['b_1', 'b_2', 'm_1', 's_1', 'b_3', 'm_2'],
    );
    assert.strictEqual(new CommandIdGenerator().next('bias'), 'b_1', 'each run starts fresh');
  });
});
