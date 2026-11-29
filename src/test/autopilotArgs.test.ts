import * as assert from 'assert';

import {
  appendSloGuardArgs,
  buildFindCeilingArgs,
  MIN_FIND_CEILING_DURATION_SEC,
  parseDurationToSeconds,
  percentToFraction,
  validateFindCeilingDuration,
} from '../run/autopilotArgs';

suite('autopilotArgs', () => {
  suite('parseDurationToSeconds & validateFindCeilingDuration', () => {
    test('parses Go-style durations into seconds', () => {
      assert.strictEqual(parseDurationToSeconds('30s'), 30);
      assert.strictEqual(parseDurationToSeconds('2m'), 120);
      assert.strictEqual(parseDurationToSeconds('1m30s'), 90);
      assert.strictEqual(parseDurationToSeconds('1h'), 3600);
      assert.strictEqual(parseDurationToSeconds('500ms'), 0.5);
      assert.strictEqual(parseDurationToSeconds('  5m  '), 300);
    });

    test('returns undefined for empty or invalid durations', () => {
      for (const bad of ['', '   ', '30', 'abc', '-30s', '5d']) {
        assert.strictEqual(parseDurationToSeconds(bad), undefined, JSON.stringify(bad));
      }
    });

    test('rejects durations shorter than 30s and accepts >= 30s', () => {
      assert.strictEqual(MIN_FIND_CEILING_DURATION_SEC, 30);
      assert.ok(validateFindCeilingDuration('29s'));
      assert.ok(validateFindCeilingDuration('500ms'));
      assert.ok(validateFindCeilingDuration('0s'));
      assert.ok(validateFindCeilingDuration('invalid'));
      assert.strictEqual(validateFindCeilingDuration('30s'), undefined);
      assert.strictEqual(validateFindCeilingDuration('5m'), undefined);
      assert.strictEqual(validateFindCeilingDuration('1m30s'), undefined);
    });
  });

  suite('percentToFraction', () => {
    test('converts UI percentages to clean fractions without float noise', () => {
      assert.strictEqual(percentToFraction(1.0), 0.01);
      assert.strictEqual(percentToFraction(0.5), 0.005);
      assert.strictEqual(percentToFraction(5), 0.05);
      assert.strictEqual(percentToFraction(0), 0);
      assert.strictEqual(percentToFraction(100), 1);
    });
  });

  suite('appendSloGuardArgs', () => {
    test('appends slo-guard flags with percentage converted to fraction without mutating input', () => {
      const base = ['--profile', 'soak', '--http-file', '/tmp/a.http', '--headless', '--reporter', 'json'];
      const out = appendSloGuardArgs(base, { maxP99Ms: 250, maxErrorRatePct: 1.0 });
      assert.deepStrictEqual(out, [
        ...base,
        '--autopilot', 'slo-guard',
        '--max-p99', '250ms',
        '--max-error-rate', '0.01',
      ]);
      assert.strictEqual(base.length, 7, 'original array untouched');
    });

    test('validates thresholds', () => {
      assert.throws(() => appendSloGuardArgs([], { maxP99Ms: 0, maxErrorRatePct: 1 }));
      assert.throws(() => appendSloGuardArgs([], { maxP99Ms: 250, maxErrorRatePct: -1 }));
      assert.throws(() => appendSloGuardArgs([], { maxP99Ms: 250, maxErrorRatePct: 101 }));
    });
  });

  suite('buildFindCeilingArgs', () => {
    test('builds complete find-ceiling argv without --profile', () => {
      const args = buildFindCeilingArgs({
        httpFilePath: '/tmp/api.http',
        startRps: 20,
        maxRps: 1000,
        maxP99Ms: 250,
        maxErrorRatePct: 1.0,
        maxDuration: '5m',
        snap: { enabled: true, tag: 'ceil-v1' },
        heartbeatIntervalSeconds: 2,
      });
      assert.ok(!args.includes('--profile'), 'find-ceiling must never pass --profile');
      assert.deepStrictEqual(args, [
        '--autopilot', 'find-ceiling',
        '--http-file', '/tmp/api.http',
        '--start-rps', '20',
        '--max-rps', '1000',
        '--max-p99', '250ms',
        '--max-error-rate', '0.01',
        '--duration', '5m',
        '--snap', '--snap-tag', 'ceil-v1',
        '--headless', '--reporter', 'json',
        '--heartbeat-interval', '2s',
      ]);
    });

    test('rejects duration < 30s and invalid RPS bounds', () => {
      const valid = {
        httpFilePath: '/tmp/api.http',
        startRps: 20,
        maxRps: 100,
        maxP99Ms: 250,
        maxErrorRatePct: 1,
        maxDuration: '30s',
      };
      assert.doesNotThrow(() => buildFindCeilingArgs(valid));
      assert.throws(() => buildFindCeilingArgs({ ...valid, maxDuration: '15s' }));
      assert.throws(() => buildFindCeilingArgs({ ...valid, startRps: 0 }));
      assert.throws(() => buildFindCeilingArgs({ ...valid, startRps: 200, maxRps: 100 }));
    });
  });
});
