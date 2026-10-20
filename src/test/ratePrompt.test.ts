import * as assert from 'assert';
import * as vscode from 'vscode';

import { isSuccessfulRun, RatePrompter } from '../run/ratePrompt';
import { GgRunner } from '../run/runner';
import { ALL_CAPS, startFakeGg } from './fakeGg';

const nonWindows = process.platform === 'win32' ? suite.skip : suite;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

suite('isSuccessfulRun', () => {
  test('only a clean exit that nobody cut short counts', () => {
    assert.strictEqual(isSuccessfulRun({ code: 0, signal: null, stopRequested: false }), true);
    assert.strictEqual(isSuccessfulRun({ code: 0, signal: null, stopRequested: true }), false, 'a clean stop exits 0 too');
    assert.strictEqual(isSuccessfulRun({ code: 1, signal: null, stopRequested: false }), false);
    assert.strictEqual(isSuccessfulRun({ code: null, signal: 'SIGKILL', stopRequested: false }), false);
    assert.strictEqual(isSuccessfulRun({ code: null, signal: 'SIGINT', stopRequested: true }), false);
  });
});

const COUNT_KEY = 'gg.successfulRunCount';

/** A stand-in ExtensionContext with just an in-memory globalState. */
function fakeContext() {
  const store = new Map<string, unknown>();
  const context = {
    globalState: {
      get: <T>(key: string, fallback: T): T => (store.has(key) ? (store.get(key) as T) : fallback),
      update: async (key: string, value: unknown) => { store.set(key, value); },
    },
  } as unknown as vscode.ExtensionContext;
  return { context, store };
}

nonWindows('RatePrompter run counting', () => {
  test('a run that finishes on its own is counted; a user-stopped run is not', async function () {
    this.timeout(10_000);
    const { context, store } = fakeContext();
    const runner = new GgRunner({ ackTimeoutMs: 200, gracefulStopTimeoutMs: 200 });
    const prompter = new RatePrompter(context, runner);
    try {
      // 1) finishes by itself
      await new Promise<void>((resolve) => {
        const off = runner.onExit(() => { off(); resolve(); });
        runner.start(process.execPath, ['-e', 'console.log(JSON.stringify({ time: "t", event: "finished" }))']);
      });
      await sleep(30);
      assert.strictEqual(store.get(COUNT_KEY), 1);

      // 2) stopped cleanly by the user: exits 0, but must not count
      const run = startFakeGg({ capabilities: ALL_CAPS }, runner);
      await run.waitForEvents(1);
      runner.stop();
      const info = await run.exited;
      run.cleanup();
      assert.strictEqual(info.code, 0);
      await sleep(30);
      assert.strictEqual(store.get(COUNT_KEY), 1, 'the stopped run was not counted');

      // 3) stopped by signal on a legacy binary: also not counted
      const legacy = startFakeGg({}, runner);
      await legacy.waitForEvents(1);
      runner.stop();
      await legacy.exited;
      legacy.cleanup();
      await sleep(30);
      assert.strictEqual(store.get(COUNT_KEY), 1);

      // 4) another natural finish counts again
      await new Promise<void>((resolve) => {
        const off = runner.onExit(() => { off(); resolve(); });
        runner.start(process.execPath, ['-e', 'console.log(JSON.stringify({ time: "t", event: "finished" }))']);
      });
      await sleep(30);
      assert.strictEqual(store.get(COUNT_KEY), 2);
    } finally {
      prompter.dispose();
    }
  });
});
