import * as assert from 'assert';

import { UpgradeAction } from '../installer/binarySource';
import { MAX_BIAS_STEP } from '../run/panel/panel';
import { GgRunner } from '../run/runner';
import { ALL_CAPS, ALL_V15_CAPS, startFakeGg } from './fakeGg';
import { createPanelWithFakeView } from './panelHarness';

const nonWindows = process.platform === 'win32' ? suite.skip : suite;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const newRunner = (): GgRunner => new GgRunner({ ackTimeoutMs: 200, gracefulStopTimeoutMs: 200, forceGuardMs: 100 });

nonWindows('run panel: messages from the webview', () => {
  suite('stop', () => {
    test('"stop" drives the runner\'s ladder and the panel shows stopping, then stopped', async function () {
      this.timeout(8000);
      const runner = newRunner();
      const { panel, sendFromWebview } = createPanelWithFakeView(runner);
      const run = startFakeGg({ capabilities: ALL_CAPS, stopFinalizeMs: 300 }, runner);
      try {
        await run.waitForEvents(1);
        await sendFromWebview({ command: 'stop' });
        assert.strictEqual(panel.state.status, 'stopping');
        await run.exited;
        assert.strictEqual(panel.state.status, 'stopped');
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });

    test('a second "stop" after the guard force-kills a hung finalize', async function () {
      this.timeout(8000);
      const runner = newRunner();
      const { panel, sendFromWebview } = createPanelWithFakeView(runner);
      const run = startFakeGg({ capabilities: ALL_CAPS, stopFinalizeMs: 60_000 }, runner);
      try {
        await run.waitForEvents(1);
        await sendFromWebview({ command: 'stop' });
        await sleep(150);
        await sendFromWebview({ command: 'stop' });
        const info = await run.exited;
        assert.strictEqual(info.signal, 'SIGKILL');
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });
  });

  suite('bias', () => {
    test('a stepper click is relayed and shows up in the panel immediately, before gg replies', async function () {
      this.timeout(8000);
      const runner = newRunner();
      const { panel, posted, sendFromWebview } = createPanelWithFakeView(runner);
      const run = startFakeGg({ capabilities: ALL_CAPS, processDelayMs: 200 }, runner);
      try {
        await run.waitForEvents(1);
        await sendFromWebview({ command: 'bias', amount: 5 });
        await sendFromWebview({ command: 'bias', amount: 10 });
        assert.strictEqual(panel.state.bias, 15, 'optimistic');
        assert.strictEqual(posted[posted.length - 1].bias, 15, 'the webview was told');

        await run.waitFor(() => run.events.filter((e) => e.event === 'ack').length === 2);
        assert.strictEqual(panel.state.bias, 15, 'gg agrees');
        assert.deepStrictEqual(run.received().map((l) => JSON.parse(l).amount), [5, 10]);
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });

    test('garbage amounts are ignored', async function () {
      this.timeout(8000);
      const runner = newRunner();
      const { panel, sendFromWebview } = createPanelWithFakeView(runner);
      const run = startFakeGg({ capabilities: ALL_CAPS }, runner);
      try {
        await run.waitForEvents(1);
        for (const amount of [0, 1.5, NaN, Infinity, '5', null, undefined, {}, [5], MAX_BIAS_STEP + 1, -(MAX_BIAS_STEP + 1)]) {
          await sendFromWebview({ command: 'bias', amount });
        }
        await sendFromWebview({ command: 'bias' });
        await sleep(100);
        assert.deepStrictEqual(run.received(), []);

        await sendFromWebview({ command: 'bias', amount: MAX_BIAS_STEP });
        await sendFromWebview({ command: 'bias', amount: -MAX_BIAS_STEP });
        await run.waitFor(() => run.received().length === 2);
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });

    test('"biasReset" returns the display to 0, and does nothing at 0', async function () {
      this.timeout(8000);
      const runner = newRunner();
      const { panel, sendFromWebview } = createPanelWithFakeView(runner);
      const run = startFakeGg({ capabilities: ALL_CAPS }, runner);
      try {
        await run.waitForEvents(1);
        await sendFromWebview({ command: 'biasReset' });
        assert.deepStrictEqual(run.received(), [], 'at 0 nothing is sent');

        await sendFromWebview({ command: 'bias', amount: 10 });
        await sendFromWebview({ command: 'bias', amount: 5 });
        await sendFromWebview({ command: 'biasReset' });
        assert.strictEqual(panel.state.bias, 0);
        await run.waitFor(() => run.events.filter((e) => e.event === 'ack').length === 3);
        assert.deepStrictEqual(run.received().map((l) => JSON.parse(l).amount), [10, 5, -15]);
        assert.strictEqual(panel.state.bias, 0);
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });

    test('bias messages with no run, or on a binary without control, are harmless', async function () {
      this.timeout(8000);
      const runner = newRunner();
      const { panel, sendFromWebview } = createPanelWithFakeView(runner);
      await sendFromWebview({ command: 'bias', amount: 5 });
      await sendFromWebview({ command: 'biasReset' });

      const run = startFakeGg({}, runner); // pre-1.3: no capabilities
      try {
        await run.waitForEvents(1);
        await sendFromWebview({ command: 'bias', amount: 5 });
        await sendFromWebview({ command: 'biasReset' });
        await sleep(100);
        assert.deepStrictEqual(run.received(), []);
        assert.strictEqual(panel.state.status, 'running');
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });
  });

  suite('marks', () => {
    test('prompts, trims, and sends the label', async function () {
      this.timeout(8000);
      const runner = newRunner();
      let prompts = 0;
      const { panel, sendFromWebview } = createPanelWithFakeView(runner, {
        promptForMarkLabel: async () => { prompts++; return '  cache-warm \n'; },
      });
      const run = startFakeGg({ capabilities: ALL_CAPS }, runner);
      try {
        await run.waitForEvents(1);
        await sendFromWebview({ command: 'requestMark' });
        assert.strictEqual(prompts, 1);
        await run.waitFor(() => panel.state.marks.length === 1);
        assert.deepStrictEqual(panel.state.marks, [{ label: 'cache-warm', elapsedSec: 1.5 }]);
        assert.deepStrictEqual(run.received(), ['{"id":"m_1","command":"mark","label":"cache-warm"}\n']);
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });

    test('a cancelled or blank prompt sends nothing', async function () {
      this.timeout(8000);
      const runner = newRunner();
      const answers: Array<string | undefined> = [undefined, '', '   '];
      const { panel, sendFromWebview } = createPanelWithFakeView(runner, { promptForMarkLabel: async () => answers.shift() });
      const run = startFakeGg({ capabilities: ALL_CAPS }, runner);
      try {
        await run.waitForEvents(1);
        for (let i = 0; i < 3; i++) { await sendFromWebview({ command: 'requestMark' }); }
        await sleep(100);
        assert.deepStrictEqual(run.received(), []);
        assert.strictEqual(panel.state.controlNote, undefined);
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });

    test('labels are capped at 200 characters', async function () {
      this.timeout(8000);
      const runner = newRunner();
      const { panel, sendFromWebview } = createPanelWithFakeView(runner, { promptForMarkLabel: async () => 'x'.repeat(500) });
      const run = startFakeGg({ capabilities: ALL_CAPS }, runner);
      try {
        await run.waitForEvents(1);
        await sendFromWebview({ command: 'requestMark' });
        await run.waitFor(() => run.received().length === 1);
        assert.strictEqual(JSON.parse(run.received()[0]).label.length, 200);
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });

    test('no prompt at all when there is no run', async () => {
      let prompts = 0;
      const { sendFromWebview, panel } = createPanelWithFakeView(newRunner(), { promptForMarkLabel: async () => { prompts++; return 'x'; } });
      await sendFromWebview({ command: 'requestMark' });
      assert.strictEqual(prompts, 0);
      panel.dispose();
    });

    test('captures click-time elapsed_s before awaiting the prompt (v1.5+)', async function () {
      this.timeout(8000);
      const runner = newRunner();
      let clockMs = 1_000;
      const { panel, sendFromWebview } = createPanelWithFakeView(runner, {
        now: () => clockMs,
        promptForMarkLabel: async () => {
          // User takes 24 seconds to finish typing.
          clockMs = 43_000;
          return 'slow-typed-mark';
        },
      });
      const run = startFakeGg({ capabilities: ALL_V15_CAPS }, runner);
      try {
        await run.waitForEvents(1);
        // Click Drop Mark at 00:18 (19_000 - 1_000 = 18_000ms).
        clockMs = 19_000;
        await sendFromWebview({ command: 'requestMark' });
        await run.waitFor(() => panel.state.marks.length === 1);
        assert.deepStrictEqual(run.received(), ['{"id":"m_1","command":"mark","label":"slow-typed-mark","elapsed_s":18}\n']);
        assert.deepStrictEqual(panel.state.marks, [{ label: 'slow-typed-mark', elapsedSec: 18 }]);
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });

    test('the run ends while the prompt is open: nothing is sent and the user is told', async function () {
      this.timeout(8000);
      const runner = newRunner();
      let answer!: (label: string) => void;
      const { panel, sendFromWebview } = createPanelWithFakeView(runner, {
        promptForMarkLabel: () => new Promise<string>((resolve) => { answer = resolve; }),
      });
      const run = startFakeGg({ capabilities: ALL_CAPS }, runner);
      try {
        await run.waitForEvents(1);
        const pending = sendFromWebview({ command: 'requestMark' });
        runner.stop();
        await run.exited;
        answer('too late');
        await pending;
        assert.strictEqual(panel.state.controlNote, 'Mark not sent — the run is no longer accepting commands');
        assert.ok(!run.received().some((l) => l.includes('too late')));
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });
  });

  suite('hold & autopilot', () => {
    test('requestHold, releaseHold, requestGuardSlo, and stopAutopilot relay to gg and update panel state', async function () {
      this.timeout(8000);
      const runner = newRunner();
      const { panel, sendFromWebview } = createPanelWithFakeView(runner, {
        promptForHoldRps: async () => 280,
        promptForSloGuard: async () => ({ maxP99Ms: 200, maxErrorRate: 0.02 }),
      });
      const run = startFakeGg({ capabilities: ALL_V15_CAPS }, runner);
      try {
        await run.waitForEvents(1);
        await sendFromWebview({ command: 'requestHold' });
        await run.waitFor(() => panel.state.holdRps === 280);
        assert.strictEqual(panel.state.holdEvents.length, 1);

        await sendFromWebview({ command: 'requestGuardSlo' });
        await run.waitFor(() => panel.state.autopilotMode === 'slo-guard' && panel.state.autopilotState === 'watching');

        // Bias while autopilot is active returns autopilot_active error note without drifting state
        await sendFromWebview({ command: 'bias', amount: 5 });
        await run.waitFor(() => (panel.state.controlNote ?? '').includes('locked'));

        // Stop autopilot preserves the active holdRps (280)
        await sendFromWebview({ command: 'stopAutopilot' });
        await run.waitFor(() => panel.state.autopilotState === 'done');
        assert.strictEqual(panel.state.holdRps, 280, 'hold stays after autopilot stop');

        // Release clears holdRps
        await sendFromWebview({ command: 'releaseHold' });
        await run.waitFor(() => panel.state.holdRps === undefined);
        assert.strictEqual(panel.state.holdEvents.length, 2);
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });
  });

  suite('upgrade', () => {
    const action = (over: Partial<UpgradeAction> = {}): UpgradeAction => ({
      kind: 'update', source: 'managed', label: 'Update gg', command: 'gg.checkForUpdates',
      binaryPath: '/x/gg', blockedWhileRunning: true, hint: 'h', ...over,
    });

    async function legacyPanel(upgradeAction: UpgradeAction | undefined, ran: string[]) {
      const runner = newRunner();
      const harness = createPanelWithFakeView(runner, {
        resolveUpgradeAction: () => upgradeAction as UpgradeAction,
        runCommand: async (c) => { ran.push(c); },
      });
      const run = startFakeGg({}, runner);
      await run.waitForEvents(1);
      return { ...harness, run };
    }

    test('runs the command from the host\'s own state — never one the webview names', async function () {
      this.timeout(8000);
      const ran: string[] = [];
      const { panel, sendFromWebview, run } = await legacyPanel(action({ kind: 'installManaged', blockedWhileRunning: false }), ran);
      try {
        await sendFromWebview({ command: 'upgrade', commandToRun: 'workbench.action.quit', cmd: 'rm -rf', action: { command: 'evil' } });
        assert.deepStrictEqual(ran, ['gg.checkForUpdates']);
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });

    test('an in-place update is refused while the run is live and allowed after it ends', async function () {
      this.timeout(8000);
      const ran: string[] = [];
      const { panel, sendFromWebview, run } = await legacyPanel(action(), ran);
      try {
        await sendFromWebview({ command: 'upgrade' });
        assert.deepStrictEqual(ran, [], 'blocked mid-run');

        run.runner.stop();
        await run.exited;
        await sendFromWebview({ command: 'upgrade' });
        assert.deepStrictEqual(ran, ['gg.checkForUpdates']);
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });

    test('Open Settings actions are allowed mid-run', async function () {
      this.timeout(8000);
      const ran: string[] = [];
      const { panel, sendFromWebview, run } = await legacyPanel(
        action({ kind: 'openSettings', command: 'gg.openSettings', blockedWhileRunning: false }), ran);
      try {
        await sendFromWebview({ command: 'upgrade' });
        assert.deepStrictEqual(ran, ['gg.openSettings']);
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });

    test('with no action for the binary, nothing runs', async () => {
      const ran: string[] = [];
      const { sendFromWebview, panel } = createPanelWithFakeView(newRunner(), { runCommand: async (c) => { ran.push(c); } });
      await sendFromWebview({ command: 'upgrade' });
      assert.deepStrictEqual(ran, []);
      panel.dispose();
    });
  });

  suite('malformed messages', () => {
    test('anything that is not a known command is ignored without throwing', async function () {
      this.timeout(8000);
      const runner = newRunner();
      const ran: string[] = [];
      const { panel, sendFromWebview } = createPanelWithFakeView(runner, {
        promptForMarkLabel: async () => 'x', runCommand: async (c) => { ran.push(c); },
      });
      const run = startFakeGg({ capabilities: ALL_CAPS }, runner);
      try {
        await run.waitForEvents(1);
        for (const msg of [undefined, null, 5, 'stop', [], {}, { command: 5 }, { command: null }, { command: 'rm -rf' },
          { command: 'Stop' }, { command: ['stop'] }, { type: 'stop' }]) {
          await sendFromWebview(msg);
        }
        await sleep(100);
        assert.deepStrictEqual(run.received(), []);
        assert.deepStrictEqual(ran, []);
        assert.strictEqual(panel.state.status, 'running');
      } finally {
        run.cleanup();
        panel.dispose();
      }
    });
  });
});
