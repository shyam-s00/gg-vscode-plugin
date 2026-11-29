import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

import { GgVersion, isUpdateAvailable, supportsV15 } from '../installer/version';

// Real `gg --version` output, captured from release/dev builds (src/test/fixtures).
const fixture = (name: string): string => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf-8');
const OUTPUT_V120 = fixture('version-v120.txt');
const OUTPUT_V130 = fixture('version-v130.txt');
const OUTPUT_V150 = fixture('version-v150.txt');
const OUTPUT_DEV = fixture('version-dev.txt');

function v(raw: string): GgVersion {
  const parsed = GgVersion.parse(raw);
  assert.ok(parsed, `expected "${raw}" to parse`);
  return parsed;
}

suite('GgVersion.parse', () => {
  test('parses bare and v-prefixed versions', () => {
    for (const raw of ['1.3.0', 'v1.3.0']) {
      const parsed = v(raw);
      assert.deepStrictEqual([parsed.major, parsed.minor, parsed.patch], [1, 3, 0]);
      assert.strictEqual(parsed.prerelease, undefined);
    }
  });

  test('captures prerelease suffix', () => {
    assert.strictEqual(v('v1.3.0-dev').prerelease, 'dev');
    assert.strictEqual(v('v1.4.0-rc1').prerelease, 'rc1');
    assert.strictEqual(v('v1.4.0-rc.1').prerelease, 'rc.1');
  });

  test('parses real multi-line --version output without picking up the build date', () => {
    assert.strictEqual(v(OUTPUT_V120).toString(), 'v1.2.0');
    assert.strictEqual(v(OUTPUT_V130).toString(), 'v1.3.0');
    assert.strictEqual(v(OUTPUT_DEV).toString(), 'v1.2.9-dev');
  });

  test('parses sentences and GitHub tags', () => {
    assert.strictEqual(v('gg version 1.2.3').toString(), 'v1.2.3');
    assert.strictEqual(v('  v10.20.30\n').toString(), 'v10.20.30');
  });

  test('returns undefined for empty or unrecognised input', () => {
    for (const raw of [undefined, '', '   ', 'garbage', 'dev', 'v1.3', '1.3', '2026-10-11T01:00:27Z']) {
      assert.strictEqual(GgVersion.parse(raw), undefined, `"${raw}"`);
    }
  });

  test('does not throw on absurd input', () => {
    assert.strictEqual(GgVersion.parse('v99999999999999999999.0.0'), undefined);
    assert.doesNotThrow(() => GgVersion.parse('\u0000\n\r{"event":"started"}'));
  });

  test('keeps the trimmed raw string', () => {
    assert.strictEqual(v('  v1.3.0 \n').raw, 'v1.3.0');
  });
});

suite('GgVersion.compare / isAtLeast', () => {
  const min = GgVersion.MIN_CONTROL_VERSION;

  test('MIN_CONTROL_VERSION is 1.3.0', () => {
    assert.strictEqual(min.toString(), 'v1.3.0');
  });

  test('orders by major, then minor, then patch', () => {
    assert.strictEqual(v('2.0.0').compare(v('1.9.9')), 1);
    assert.strictEqual(v('1.2.9').compare(v('1.3.0')), -1);
    assert.strictEqual(v('1.3.1').compare(v('1.3.0')), 1);
    assert.strictEqual(v('1.10.0').compare(v('1.9.0')), 1, 'numeric, not lexicographic');
    assert.strictEqual(v('1.3.0').compare(v('v1.3.0')), 0);
  });

  test('boundaries around the live-control minimum', () => {
    assert.strictEqual(v('1.2.9').isAtLeast(min), false);
    assert.strictEqual(v('1.2.0').isAtLeast(min), false);
    assert.strictEqual(v('1.3.0').isAtLeast(min), true);
    assert.strictEqual(v('1.3.1').isAtLeast(min), true);
    assert.strictEqual(v('2.0.0').isAtLeast(min), true);
  });

  test('a prerelease of X counts as X (gg dev builds already have LCP)', () => {
    assert.strictEqual(v('v1.3.0-dev').isAtLeast(min), true);
    assert.strictEqual(v('v1.3.0-dev').compare(v('v1.3.0')), 0);
    assert.strictEqual(v('v1.2.9-dev').isAtLeast(min), false);
    assert.strictEqual(v('v1.4.0-rc1').isAtLeast(min), true);
  });

  test('real --version outputs against the minimum', () => {
    assert.strictEqual(v(OUTPUT_V120).isAtLeast(min), false);
    assert.strictEqual(v(OUTPUT_V130).isAtLeast(min), true);
    assert.strictEqual(v(OUTPUT_DEV).isAtLeast(min), false);
  });
});

suite('isUpdateAvailable', () => {
  test('true only when latest is strictly newer', () => {
    assert.strictEqual(isUpdateAvailable(v('1.2.0'), v('1.3.0')), true);
    assert.strictEqual(isUpdateAvailable(v('1.2.9'), v('1.3.0')), true);
    assert.strictEqual(isUpdateAvailable(v('1.3.0'), v('1.3.1')), true);
    assert.strictEqual(isUpdateAvailable(v('1.9.0'), v('1.10.0')), true, 'numeric, not string, comparison');
  });

  test('equal versions are up to date, regardless of a v prefix or prerelease suffix', () => {
    assert.strictEqual(isUpdateAvailable(v('1.3.0'), v('v1.3.0')), false);
    assert.strictEqual(isUpdateAvailable(v('v1.3.0-dev'), v('v1.3.0')), false);
  });

  test('a local build newer than the latest release is never "updated" back', () => {
    assert.strictEqual(isUpdateAvailable(v('1.4.0'), v('1.3.0')), false);
    assert.strictEqual(isUpdateAvailable(v('v1.4.0-dev'), v('1.3.0')), false);
    assert.strictEqual(isUpdateAvailable(v('2.0.0'), v('1.10.0')), false);
  });

  test('an older dev build is still outdated', () => {
    assert.strictEqual(isUpdateAvailable(v('v1.2.9-dev'), v('v1.3.0')), true);
  });
});

suite('MIN_V15_VERSION & supportsV15', () => {
  test('MIN_V15_VERSION is v1.5.0', () => {
    assert.strictEqual(GgVersion.MIN_V15_VERSION.toString(), 'v1.5.0');
  });

  test('supportsV15 boundaries', () => {
    assert.strictEqual(supportsV15(undefined), false);
    assert.strictEqual(supportsV15(v('1.2.0')), false);
    assert.strictEqual(supportsV15(v('1.3.0')), false);
    assert.strictEqual(supportsV15(v('1.4.9')), false);
    assert.strictEqual(supportsV15(v('1.5.0')), true);
    assert.strictEqual(supportsV15(v('v1.5.0-dev')), true);
    assert.strictEqual(supportsV15(v('2.0.0')), true);
    assert.strictEqual(supportsV15(v(OUTPUT_V150)), true);
  });
});
