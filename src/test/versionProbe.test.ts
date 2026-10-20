import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { FileStamp, GgVersionProbe, resolveBinaryFile } from '../installer/versionProbe';

const OUTPUT_V130 = 'gg (Gopher Glide)\n  Version:    1.3.0\n  Commit:     b16c0ab\n  Built:      2026-10-11T01:00:27Z';
const OUTPUT_V120 = 'gg (Gopher Glide)\n  Version:    1.2.0\n  Commit:     e509936\n  Built:      2026-07-22T02:42:24Z';

/** A probe wired to fakes: `stamps` is mutable per path, `outputs` is what `--version` prints. */
function fakeProbe() {
  const stamps = new Map<string, FileStamp>();
  const outputs = new Map<string, string | Error>();
  const calls: Array<{ bin: string; args: string[] }> = [];
  const probe = new GgVersionProbe({
    stamp: async (bin) => stamps.get(bin),
    exec: async (bin, args) => {
      calls.push({ bin, args });
      const out = outputs.get(bin);
      if (out instanceof Error) {
        throw out;
      }
      if (out === undefined) {
        throw new Error('ENOENT');
      }
      return out;
    },
  });
  return { probe, stamps, outputs, calls };
}

suite('GgVersionProbe', () => {
  test('parses the version from `gg --version` output', async () => {
    const { probe, stamps, outputs, calls } = fakeProbe();
    stamps.set('/bin/gg', { mtimeMs: 1, size: 10 });
    outputs.set('/bin/gg', OUTPUT_V130);

    const v = await probe.get('/bin/gg');
    assert.strictEqual(v?.toString(), 'v1.3.0');
    assert.deepStrictEqual(calls, [{ bin: '/bin/gg', args: ['--version'] }]);
  });

  test('repeated calls on an unchanged binary spawn nothing more', async () => {
    const { probe, stamps, outputs, calls } = fakeProbe();
    stamps.set('/bin/gg', { mtimeMs: 1, size: 10 });
    outputs.set('/bin/gg', OUTPUT_V130);

    await probe.get('/bin/gg');
    await probe.get('/bin/gg');
    const third = await probe.get('/bin/gg');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(third?.toString(), 'v1.3.0');
  });

  test('a changed mtime or size invalidates the cache (binary replaced by an update)', async () => {
    const { probe, stamps, outputs, calls } = fakeProbe();
    stamps.set('/bin/gg', { mtimeMs: 1, size: 10 });
    outputs.set('/bin/gg', OUTPUT_V120);
    assert.strictEqual((await probe.get('/bin/gg'))?.toString(), 'v1.2.0');

    outputs.set('/bin/gg', OUTPUT_V130);
    stamps.set('/bin/gg', { mtimeMs: 2, size: 10 });
    assert.strictEqual((await probe.get('/bin/gg'))?.toString(), 'v1.3.0');
    assert.strictEqual(calls.length, 2);

    outputs.set('/bin/gg', OUTPUT_V120);
    stamps.set('/bin/gg', { mtimeMs: 2, size: 11 });
    assert.strictEqual((await probe.get('/bin/gg'))?.toString(), 'v1.2.0');
    assert.strictEqual(calls.length, 3);
  });

  test('different paths are cached independently', async () => {
    const { probe, stamps, outputs, calls } = fakeProbe();
    stamps.set('/a/gg', { mtimeMs: 1, size: 1 });
    stamps.set('/b/gg', { mtimeMs: 1, size: 1 });
    outputs.set('/a/gg', OUTPUT_V120);
    outputs.set('/b/gg', OUTPUT_V130);

    assert.strictEqual((await probe.get('/a/gg'))?.toString(), 'v1.2.0');
    assert.strictEqual((await probe.get('/b/gg'))?.toString(), 'v1.3.0');
    await probe.get('/a/gg');
    await probe.get('/b/gg');
    assert.strictEqual(calls.length, 2);
  });

  test('concurrent first calls share one spawn', async () => {
    const { probe, stamps, outputs, calls } = fakeProbe();
    stamps.set('/bin/gg', { mtimeMs: 1, size: 10 });
    outputs.set('/bin/gg', OUTPUT_V130);

    const results = await Promise.all([probe.get('/bin/gg'), probe.get('/bin/gg'), probe.get('/bin/gg')]);
    assert.strictEqual(calls.length, 1);
    results.forEach((r) => assert.strictEqual(r?.toString(), 'v1.3.0'));
  });

  test('exec failure resolves undefined (never throws) and is not cached', async () => {
    const { probe, stamps, outputs, calls } = fakeProbe();
    stamps.set('/bin/gg', { mtimeMs: 1, size: 10 });
    outputs.set('/bin/gg', new Error('timed out'));
    assert.strictEqual(await probe.get('/bin/gg'), undefined);

    outputs.set('/bin/gg', OUTPUT_V130);
    assert.strictEqual((await probe.get('/bin/gg'))?.toString(), 'v1.3.0');
    assert.strictEqual(calls.length, 2);
  });

  test('unparseable output gives undefined, cached while the file is unchanged', async () => {
    const { probe, stamps, outputs, calls } = fakeProbe();
    stamps.set('/bin/gg', { mtimeMs: 1, size: 10 });
    outputs.set('/bin/gg', 'something else entirely');
    assert.strictEqual(await probe.get('/bin/gg'), undefined);
    assert.strictEqual(await probe.get('/bin/gg'), undefined);
    assert.strictEqual(calls.length, 1);
  });

  test('a binary that cannot be found is probed every time and resolves undefined', async () => {
    const { probe, calls } = fakeProbe();
    assert.strictEqual(await probe.get('/nope/gg'), undefined);
    assert.strictEqual(await probe.get('/nope/gg'), undefined);
    assert.strictEqual(calls.length, 2);
  });

  test('a stamp lookup that throws is treated as not found', async () => {
    const probe = new GgVersionProbe({
      stamp: async () => { throw new Error('EACCES'); },
      exec: async () => OUTPUT_V130,
    });
    assert.strictEqual((await probe.get('gg'))?.toString(), 'v1.3.0');
  });

  test('clear() forces a re-probe', async () => {
    const { probe, stamps, outputs, calls } = fakeProbe();
    stamps.set('/bin/gg', { mtimeMs: 1, size: 10 });
    outputs.set('/bin/gg', OUTPUT_V130);
    await probe.get('/bin/gg');
    probe.clear('/bin/gg');
    await probe.get('/bin/gg');
    assert.strictEqual(calls.length, 2);
  });
});

suite('resolveBinaryFile', () => {
  let dir: string;
  setup(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-probe-')); });
  teardown(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  test('returns an existing path as-is and undefined for a missing one', async () => {
    const file = path.join(dir, 'gg');
    fs.writeFileSync(file, '');
    assert.strictEqual(await resolveBinaryFile(file), file);
    assert.strictEqual(await resolveBinaryFile(path.join(dir, 'missing')), undefined);
  });

  test('does not treat a directory as a binary', async () => {
    assert.strictEqual(await resolveBinaryFile(dir), undefined);
  });

  test('searches PATH for a bare name, first match wins', async () => {
    const first = path.join(dir, 'first');
    const second = path.join(dir, 'second');
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    fs.writeFileSync(path.join(second, 'gg'), '');
    assert.strictEqual(await resolveBinaryFile('gg', { PATH: [first, second].join(':') }, 'linux'), path.join(second, 'gg'));

    fs.writeFileSync(path.join(first, 'gg'), '');
    assert.strictEqual(await resolveBinaryFile('gg', { PATH: [first, second].join(':') }, 'linux'), path.join(first, 'gg'));
  });

  test('bare name not on PATH (or empty PATH) is undefined', async () => {
    assert.strictEqual(await resolveBinaryFile('gg', { PATH: dir }, 'linux'), undefined);
    assert.strictEqual(await resolveBinaryFile('gg', {}, 'linux'), undefined);
  });

  test('Windows: tries PATHEXT extensions', async () => {
    fs.writeFileSync(path.join(dir, 'gg.exe'), '');
    assert.strictEqual(await resolveBinaryFile('gg', { PATH: dir, PATHEXT: '.COM;.exe' }, 'win32'), path.join(dir, 'gg.exe'));
  });
});

// End to end with a real child process, so the default exec/stamp wiring is exercised too.
(process.platform === 'win32' ? suite.skip : suite)('GgVersionProbe (real process)', () => {
  let dir: string;
  setup(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-probe-')); });
  teardown(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  function writeFakeGg(version: string, counterFile: string): string {
    const bin = path.join(dir, 'gg');
    fs.writeFileSync(bin, `#!/bin/sh\necho x >> "${counterFile}"\nprintf 'gg (Gopher Glide)\\n  Version:    ${version}\\n  Commit:     abc\\n'\n`, { mode: 0o755 });
    return bin;
  }
  const spawnCount = (counterFile: string): number =>
    fs.existsSync(counterFile) ? fs.readFileSync(counterFile, 'utf-8').split('\n').filter(Boolean).length : 0;

  test('spawns once per unchanged binary and re-reads after it is replaced', async function () {
    this.timeout(10_000);
    const counter = path.join(dir, 'count');
    const bin = writeFakeGg('1.2.0', counter);
    const probe = new GgVersionProbe();

    assert.strictEqual((await probe.get(bin))?.toString(), 'v1.2.0');
    assert.strictEqual((await probe.get(bin))?.toString(), 'v1.2.0');
    assert.strictEqual(spawnCount(counter), 1);

    writeFakeGg('1.3.0', counter);
    fs.utimesSync(bin, new Date(), new Date(Date.now() + 5_000)); // guarantee an mtime change on coarse filesystems
    assert.strictEqual((await probe.get(bin))?.toString(), 'v1.3.0');
    assert.strictEqual(spawnCount(counter), 2);
  });

  test('resolves a bare name through PATH', async function () {
    this.timeout(10_000);
    const counter = path.join(dir, 'count');
    writeFakeGg('1.3.0', counter);
    const saved = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${saved ?? ''}`;
    try {
      const probe = new GgVersionProbe();
      assert.strictEqual((await probe.get('gg'))?.toString(), 'v1.3.0');
      await probe.get('gg');
      assert.strictEqual(spawnCount(counter), 1);
    } finally {
      process.env.PATH = saved;
    }
  });

  test('a missing binary resolves undefined', async function () {
    this.timeout(10_000);
    assert.strictEqual(await new GgVersionProbe().get(path.join(dir, 'does-not-exist')), undefined);
  });
});
