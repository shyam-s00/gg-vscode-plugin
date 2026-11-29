import * as assert from 'assert';

import {
  CommandIdGenerator,
  encodeAutopilotStart,
  encodeAutopilotStop,
  encodeBias,
  encodeHold,
  encodeMark,
  encodeRelease,
  encodeStop,
  exceedsLineLimit,
  isValidBiasAmount,
  isValidHoldRps,
  isValidMarkLabel,
  MAX_COMMAND_LINE_BYTES,
} from '../run/controlCommands';

suite('control command encoding', () => {
  test('matches gg\'s documented examples byte for byte', () => {
    assert.strictEqual(encodeBias('b_1', 5), '{"id":"b_1","command":"bias","amount":5}\n');
    assert.strictEqual(encodeBias('b_2', -10), '{"id":"b_2","command":"bias","amount":-10}\n');
    assert.strictEqual(encodeMark('m_1', 'cache-warm'), '{"id":"m_1","command":"mark","label":"cache-warm"}\n');
    assert.strictEqual(encodeStop('s_1'), '{"id":"s_1","command":"stop"}\n');
    assert.strictEqual(encodeHold('h_1', 250), '{"id":"h_1","command":"hold","rps":250}\n');
    assert.strictEqual(encodeRelease('r_1'), '{"id":"r_1","command":"release"}\n');
    assert.strictEqual(
      encodeAutopilotStart('a_1', 'slo-guard', 250, 0.01),
      '{"id":"a_1","command":"autopilot","action":"start","mode":"slo-guard","max_p99_ms":250,"max_error_rate":0.01}\n',
    );
    assert.strictEqual(encodeAutopilotStop('a_2'), '{"id":"a_2","command":"autopilot","action":"stop"}\n');
  });

  test('encodeMark includes elapsed_s only when finite and >= 0', () => {
    assert.strictEqual(encodeMark('m_1', 'click', 18.25), '{"id":"m_1","command":"mark","label":"click","elapsed_s":18.25}\n');
    assert.strictEqual(encodeMark('m_2', 'zero', 0), '{"id":"m_2","command":"mark","label":"zero","elapsed_s":0}\n');
    assert.strictEqual(encodeMark('m_3', 'neg-zero', -0), '{"id":"m_3","command":"mark","label":"neg-zero","elapsed_s":0}\n');
    for (const bad of [undefined, -1, -0.01, NaN, Infinity, -Infinity]) {
      assert.strictEqual(encodeMark('m_4', 'omit', bad), '{"id":"m_4","command":"mark","label":"omit"}\n', String(bad));
    }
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

  test('hold RPS validation: positive safe integers >= 1 only', () => {
    for (const ok of [1, 25, 1000]) {
      assert.strictEqual(isValidHoldRps(ok), true, String(ok));
    }
    for (const bad of [0, -1, -10, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, '10', null, undefined]) {
      assert.strictEqual(isValidHoldRps(bad), false, String(bad));
    }
  });

  test('ids count per command type, from 1', () => {
    const ids = new CommandIdGenerator();
    assert.deepStrictEqual(
      [ids.next('bias'), ids.next('bias'), ids.next('mark'), ids.next('stop'), ids.next('hold'), ids.next('release'), ids.next('autopilot'), ids.next('bias'), ids.next('mark')],
      ['b_1', 'b_2', 'm_1', 's_1', 'h_1', 'r_1', 'a_1', 'b_3', 'm_2'],
    );
    assert.strictEqual(new CommandIdGenerator().next('bias'), 'b_1', 'each run starts fresh');
  });
});
