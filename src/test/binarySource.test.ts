import * as assert from 'assert';

import { BinarySourceInputs, classifyBinarySource, describeUpgradeAction } from '../installer/binarySource';

const STORAGE = '/home/u/.config/Code/globalStorage/gopherglide.gg-plugin/gg';

function inputs(over: Partial<BinarySourceInputs> = {}): BinarySourceInputs {
  return {
    effectivePath: STORAGE,
    storageBinPath: STORAGE,
    binaryPathSetting: STORAGE,
    managedFlag: true,
    platform: 'linux',
    ...over,
  };
}

suite('classifyBinarySource', () => {
  test('the extension\'s own storage copy is managed', () => {
    assert.strictEqual(classifyBinarySource(inputs()), 'managed');
  });

  test('storage copy is managed even if the managed flag was cleared', () => {
    assert.strictEqual(classifyBinarySource(inputs({ managedFlag: false })), 'managed');
  });

  test('a gg.binaryPath picked by hand (flag cleared) is custom', () => {
    const i = inputs({ effectivePath: '/opt/gg/bin/gg', binaryPathSetting: '/opt/gg/bin/gg', managedFlag: false });
    assert.strictEqual(classifyBinarySource(i), 'custom');
  });

  test('a gg.binaryPath the installer owns but that is stale (flag set, different location) is managed — the next install repoints it', () => {
    const i = inputs({ effectivePath: '/old/storage/gg', binaryPathSetting: '/old/storage/gg', managedFlag: true });
    assert.strictEqual(classifyBinarySource(i), 'managed');
  });

  test('GG_PATH is env', () => {
    const i = inputs({ effectivePath: '/usr/local/bin/gg', binaryPathSetting: '', ggPathEnv: '/usr/local/bin/gg' });
    assert.strictEqual(classifyBinarySource(i), 'env');
  });

  test('a bare gg is path', () => {
    assert.strictEqual(classifyBinarySource(inputs({ effectivePath: 'gg', binaryPathSetting: '' })), 'path');
  });

  test('gg.binaryPath outranks GG_PATH when both name the same file', () => {
    const i = inputs({
      effectivePath: '/opt/gg', binaryPathSetting: '/opt/gg', ggPathEnv: '/opt/gg', managedFlag: false,
    });
    assert.strictEqual(classifyBinarySource(i), 'custom');
  });

  test('paths are compared after normalisation', () => {
    const i = inputs({ effectivePath: `${STORAGE.replace('/gg', '')}/./gg`, binaryPathSetting: '' });
    assert.strictEqual(classifyBinarySource(i), 'managed');
  });

  test('Windows comparison ignores case; POSIX does not', () => {
    const win = inputs({
      platform: 'win32', effectivePath: '/Gg', storageBinPath: '/gg', binaryPathSetting: '',
    });
    assert.strictEqual(classifyBinarySource(win), 'managed');
    const posix = { ...win, platform: 'linux' as const };
    assert.strictEqual(classifyBinarySource(posix), 'path');
  });

  test('an empty setting never matches an empty/odd effective path', () => {
    assert.strictEqual(classifyBinarySource(inputs({ effectivePath: '', binaryPathSetting: '', storageBinPath: STORAGE })), 'path');
  });
});

suite('describeUpgradeAction', () => {
  const act = (over: Partial<BinarySourceInputs>, installationMode: 'auto' | 'manual' | 'pathOnly' = 'auto') =>
    describeUpgradeAction({ ...inputs(over), installationMode });

  test('managed -> in-place update through the update flow, blocked while a run is active', () => {
    const a = act({});
    assert.strictEqual(a.kind, 'update');
    assert.strictEqual(a.source, 'managed');
    assert.strictEqual(a.command, 'gg.checkForUpdates');
    assert.strictEqual(a.blockedWhileRunning, true);
    assert.strictEqual(a.binaryPath, STORAGE);
  });

  test('custom path -> open settings, no download, path shown', () => {
    const a = act({ effectivePath: '/opt/gg', binaryPathSetting: '/opt/gg', managedFlag: false });
    assert.strictEqual(a.kind, 'openSettings');
    assert.strictEqual(a.command, 'gg.openSettings');
    assert.strictEqual(a.blockedWhileRunning, false);
    assert.ok(a.hint.includes('/opt/gg'));
  });

  test('PATH and GG_PATH -> install a managed copy; allowed mid-run (different file)', () => {
    const onPath = act({ effectivePath: 'gg', binaryPathSetting: '' });
    assert.strictEqual(onPath.kind, 'installManaged');
    assert.strictEqual(onPath.source, 'path');
    assert.strictEqual(onPath.command, 'gg.checkForUpdates');
    assert.strictEqual(onPath.blockedWhileRunning, false);

    const env = act({ effectivePath: '/usr/local/bin/gg', binaryPathSetting: '', ggPathEnv: '/usr/local/bin/gg' });
    assert.strictEqual(env.kind, 'installManaged');
    assert.strictEqual(env.source, 'env');
  });

  test('"PATH only" installation mode never offers a download, for any source', () => {
    for (const over of [
      {},
      { effectivePath: 'gg', binaryPathSetting: '' },
      { effectivePath: '/opt/gg', binaryPathSetting: '/opt/gg', managedFlag: false },
    ]) {
      const a = act(over, 'pathOnly');
      assert.strictEqual(a.kind, 'openSettings');
      assert.strictEqual(a.command, 'gg.openSettings');
      assert.strictEqual(a.blockedWhileRunning, false);
    }
  });

  test('"manual" and "auto" modes behave the same here (the update flow asks for confirmation itself)', () => {
    assert.deepStrictEqual(act({}, 'manual'), act({}, 'auto'));
  });

  test('is plain JSON-safe data (it is sent to the webview)', () => {
    const a = act({});
    assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), a);
  });
});
