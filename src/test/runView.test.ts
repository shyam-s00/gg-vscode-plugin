import * as assert from 'assert';

import { UpgradeAction } from '../installer/binarySource';
import { createEmptyState, RunPanelState } from '../run/panel/panel';
import {
  annotationAt,
  buildControlBar,
  buildErrorMixStrip,
  buildStatusText,
  buildStopButton,
  buildWindowTooltips,
  chartPeak,
  computeAxis,
  computeXAxisTicks,
  formatClock,
  layoutAnnotations,
} from '../run/panel/runView';
import { DEFAULT_STOP_LADDER_CONFIG } from '../run/stopLadder';

const ALL = ['control.bias', 'control.mark', 'control.stop'];
const ALL_V15 = ['control.bias', 'control.mark', 'control.mark.elapsed', 'control.stop', 'control.hold', 'control.autopilot'];
const st = (over: Partial<RunPanelState>): RunPanelState => ({ ...createEmptyState(), ...over });

suite('formatClock', () => {
  test('mm:ss, flooring and never negative', () => {
    assert.strictEqual(formatClock(0), '00:00');
    assert.strictEqual(formatClock(18.9), '00:18');
    assert.strictEqual(formatClock(61), '01:01');
    assert.strictEqual(formatClock(3600), '60:00');
    assert.strictEqual(formatClock(-5), '00:00');
  });
});

suite('status text & Stop button', () => {
  test('status text per status and stop phase', () => {
    assert.strictEqual(buildStatusText(st({})), 'IDLE');
    assert.strictEqual(buildStatusText(st({ status: 'running' })), 'RUNNING');
    assert.strictEqual(buildStatusText(st({ status: 'stopping', stopPhase: 'awaitingAck' })), 'STOPPING');
    assert.strictEqual(buildStatusText(st({ status: 'stopping', stopPhase: 'finalizing' })), 'STOPPING — finalizing…');
    assert.strictEqual(buildStatusText(st({ status: 'stopping', stopPhase: 'signalled' })), 'STOPPING — signalling gg…');
    assert.strictEqual(buildStatusText(st({ status: 'stopped' })), 'STOPPED');
    assert.strictEqual(buildStatusText(st({ status: 'finished' })), 'FINISHED');
    assert.strictEqual(buildStatusText(st({ status: 'finished', ceilingRps: 420, autopilotOutcome: 'ceiling_found' })), 'FINISHED — ceiling 420 RPS');
    assert.strictEqual(buildStatusText(st({ status: 'stopped', autopilotOutcome: 'stopped' })), 'STOPPED — stopped');
    assert.strictEqual(buildStatusText(st({ status: 'interrupted' })), 'INTERRUPTED');
    assert.strictEqual(buildStatusText(st({ status: 'error' })), 'ERROR');
  });

  test('running: an enabled "Stop"', () => {
    const b = buildStopButton(st({ status: 'running' }), 0);
    assert.deepStrictEqual([b.label, b.enabled], ['Stop', true]);
  });

  test('stopping: inert "Stopping…" inside the double-click guard, then an enabled "Force Stop"', () => {
    const guard = DEFAULT_STOP_LADDER_CONFIG.forceGuardMs;
    for (const phase of ['awaitingAck', 'finalizing', 'signalled'] as const) {
      const s = st({ status: 'stopping', stopPhase: phase });
      assert.deepStrictEqual(
        [buildStopButton(s, 0), buildStopButton(s, guard - 1)].map((b) => [b.label, b.enabled]),
        [['Stopping…', false], ['Stopping…', false]],
        phase,
      );
      const force = buildStopButton(s, guard);
      assert.deepStrictEqual([force.label, force.enabled], ['Force Stop', true], phase);
      assert.ok(force.title && /snapshot/i.test(force.title), 'warns about losing the snapshot');
    }
  });

  test('not live: a disabled "Stop"', () => {
    for (const status of ['idle', 'finished', 'stopped', 'interrupted', 'error'] as const) {
      const b = buildStopButton(st({ status }), 99_999);
      assert.deepStrictEqual([b.label, b.enabled], ['Stop', false], status);
    }
  });
});

suite('control bar', () => {
  test('before any run: nothing shown', () => {
    const m = buildControlBar(st({}));
    assert.deepStrictEqual([m.showBar, m.showLegacyBanner], [false, false]);
    assert.strictEqual(m.upgrade, undefined);
  });

  test('v1.3 run: bar shown, every control enabled while running', () => {
    const m = buildControlBar(st({ status: 'running', capabilities: ALL, legacyMode: false, bias: 10 }));
    assert.deepStrictEqual(
      [m.showBar, m.showLegacyBanner, m.steppersEnabled, m.resetEnabled, m.markEnabled],
      [true, false, true, true, true],
    );
    assert.deepStrictEqual([m.biasText, m.biasClass], ['+10 RPS', 'positive']);
  });

  test('bias badge text and class for negative, zero and unknown bias', () => {
    const neg = buildControlBar(st({ status: 'running', capabilities: ALL, bias: -5 }));
    assert.deepStrictEqual([neg.biasText, neg.biasClass], ['-5 RPS', 'negative']);
    const zero = buildControlBar(st({ status: 'running', capabilities: ALL, bias: 0 }));
    assert.deepStrictEqual([zero.biasText, zero.biasClass], ['0 RPS', 'neutral']);
    const unknown = buildControlBar(st({ status: 'running', capabilities: ALL }));
    assert.deepStrictEqual([unknown.biasText, unknown.biasClass], ['0 RPS', 'neutral']);
  });

  test('Reset is disabled at 0 (gg rejects an amount of 0)', () => {
    const m = buildControlBar(st({ status: 'running', capabilities: ALL, bias: 0 }));
    assert.deepStrictEqual([m.steppersEnabled, m.resetEnabled], [true, false]);
  });

  test('stepper and mark buttons are disabled as soon as a stop is under way, and once the run is over', () => {
    for (const status of ['stopping', 'finished', 'stopped', 'interrupted', 'error'] as const) {
      const m = buildControlBar(st({ status, capabilities: ALL, bias: 5 }));
      assert.deepStrictEqual([m.showBar, m.steppersEnabled, m.resetEnabled, m.markEnabled], [true, false, false, false], status);
      assert.strictEqual(m.biasText, '+5 RPS', 'the final bias stays visible');
    }
  });

  test('enables exactly the controls whose capability was advertised', () => {
    const onlyMark = buildControlBar(st({ status: 'running', capabilities: ['control.mark'], bias: 5 }));
    assert.deepStrictEqual([onlyMark.showBar, onlyMark.steppersEnabled, onlyMark.resetEnabled, onlyMark.markEnabled], [true, false, false, true]);
    const onlyBias = buildControlBar(st({ status: 'running', capabilities: ['control.bias'], bias: 5 }));
    assert.deepStrictEqual([onlyBias.steppersEnabled, onlyBias.resetEnabled, onlyBias.markEnabled], [true, true, false]);
  });

  test('--control none (capabilities: []) shows neither bar nor banner', () => {
    const m = buildControlBar(st({ status: 'running', capabilities: [], legacyMode: false }));
    assert.deepStrictEqual([m.showBar, m.showLegacyBanner], [false, false]);
  });

  test('unknown future capabilities alone do not produce a bar', () => {
    const m = buildControlBar(st({ status: 'running', capabilities: ['control.future'], legacyMode: false }));
    assert.strictEqual(m.showBar, false);
  });

  test('last mark and its tooltip list', () => {
    const m = buildControlBar(st({
      status: 'running', capabilities: ALL,
      marks: [{ label: 'cache-warm', elapsedSec: 6.01 }, { label: 'canary', elapsedSec: 71 }],
    }));
    assert.strictEqual(m.lastMarkText, 'Last mark: “canary” at 01:11');
    assert.strictEqual(m.lastMarkTitle, '00:06  cache-warm\n01:11  canary');
    assert.strictEqual(buildControlBar(st({ status: 'running', capabilities: ALL })).lastMarkText, '');
  });

  test('a command note is surfaced', () => {
    assert.strictEqual(buildControlBar(st({ status: 'running', capabilities: ALL, controlNote: 'nope' })).noteText, 'nope');
  });

  suite('v1.5 quiet upgrade hint', () => {
    test('shown on v1.3.x–v1.4.x runs with live control', () => {
      for (const installedVersion of ['v1.3.0', 'v1.3.2', 'v1.4.0', 'v1.4.9']) {
        const m = buildControlBar(st({ status: 'running', capabilities: ALL, legacyMode: false, installedVersion }));
        assert.strictEqual(m.v15HintText, 'v1.5.0 adds Autopilot, Rate Hold & click-time marks', installedVersion);
      }
    });

    test('hidden on v1.5.0+, pre-1.3 legacy, --control none, and unknown version', () => {
      assert.strictEqual(buildControlBar(st({ status: 'running', capabilities: ALL, legacyMode: false, installedVersion: 'v1.5.0' })).v15HintText, '');
      assert.strictEqual(buildControlBar(st({ status: 'running', capabilities: ALL, legacyMode: false, installedVersion: 'v1.5.0-dev' })).v15HintText, '');
      assert.strictEqual(buildControlBar(st({ status: 'running', legacyMode: true, installedVersion: 'v1.2.0' })).v15HintText, '');
      assert.strictEqual(buildControlBar(st({ status: 'running', capabilities: [], legacyMode: false, installedVersion: 'v1.3.0' })).v15HintText, '');
      assert.strictEqual(buildControlBar(st({ status: 'running', capabilities: ALL, legacyMode: false })).v15HintText, '');
    });
  });

  suite('v1.5 hold & autopilot controls', () => {
    test('v1.3 binary hides hold and autopilot groups', () => {
      const m = buildControlBar(st({ status: 'running', capabilities: ALL }));
      assert.deepStrictEqual([m.showHold, m.showAutopilot], [false, false]);
    });

    test('autopilot active locks bias & hold controls and shows Stop Autopilot', () => {
      const m = buildControlBar(st({
        status: 'running', capabilities: ALL_V15, bias: 10, holdRps: 280,
        autopilotMode: 'slo-guard', autopilotState: 'clamped',
      }));
      assert.strictEqual(m.autopilotActive, true);
      assert.strictEqual(m.autopilotPillText, '⚡ slo-guard: clamped');
      assert.strictEqual(m.steppersEnabled, false);
      assert.strictEqual(m.resetEnabled, false);
      assert.strictEqual(m.holdEnabled, false);
      assert.strictEqual(m.releaseEnabled, false);
      assert.ok(m.lockTitle.includes('autopilot_active'));
      assert.strictEqual(m.guardSloEnabled, false);
      assert.strictEqual(m.stopAutopilotEnabled, true);
    });

    test('after autopilot stop, hold badge and Release Hold remain visible while holdRps is set', () => {
      const m = buildControlBar(st({
        status: 'running', capabilities: ALL_V15, holdRps: 280,
        autopilotMode: 'slo-guard', autopilotState: 'done', autopilotOutcome: 'stopped',
      }));
      assert.strictEqual(m.autopilotActive, false);
      assert.strictEqual(m.holdBadgeText, '📌 Hold 280 RPS');
      assert.strictEqual(m.releaseEnabled, true);
      assert.strictEqual(m.holdEnabled, true);
      assert.strictEqual(m.guardSloEnabled, true);
      assert.strictEqual(m.stopAutopilotEnabled, false);
    });

    test('Allow AI Steer toggle appears only on live daemon-routed user runs', () => {
      const direct = buildControlBar(st({ status: 'running', capabilities: ALL_V15, viaDaemon: false, origin: 'user' }));
      assert.strictEqual(direct.showAllowAiSteer, false);

      const agent = buildControlBar(st({ status: 'running', capabilities: ALL_V15, viaDaemon: true, origin: 'agent' }));
      assert.strictEqual(agent.showAllowAiSteer, false);

      const daemonUser = buildControlBar(st({ status: 'running', capabilities: ALL_V15, viaDaemon: true, origin: 'user', allowAgentSteer: false }));
      assert.deepStrictEqual([daemonUser.showAllowAiSteer, daemonUser.allowAiSteerChecked], [true, false]);

      const enabled = buildControlBar(st({ status: 'running', capabilities: ALL_V15, viaDaemon: true, origin: 'user', allowAgentSteer: true }));
      assert.deepStrictEqual([enabled.showAllowAiSteer, enabled.allowAiSteerChecked], [true, true]);

      const finished = buildControlBar(st({ status: 'finished', capabilities: ALL_V15, viaDaemon: true, origin: 'user', allowAgentSteer: true }));
      assert.strictEqual(finished.showAllowAiSteer, false);
    });
  });

  suite('errorMixStrip & window tooltips', () => {
    test('hidden until a heartbeat carries windowHealth', () => {
      assert.strictEqual(buildErrorMixStrip(st({ status: 'running' })).visible, false);
      assert.deepStrictEqual(buildWindowTooltips(st({ status: 'running' })), { errorRateTitle: '', latencyTitle: '' });
    });

    test('shows clean message when windowHealth exists and errorMix is absent', () => {
      const s = st({ status: 'running', windowHealth: { seconds: 5, p99_ms: 12.34, error_rate: 0, samples: 100 } });
      const strip = buildErrorMixStrip(s);
      assert.deepStrictEqual([strip.visible, strip.clean, strip.text], [true, true, '✓ No errors in the last 10s']);
      const tips = buildWindowTooltips(s);
      assert.ok(tips.errorRateTitle.includes('0.00%'));
      assert.ok(tips.latencyTitle.includes('12.34 ms'));
    });

    test('shows error breakdown and top endpoints when errorMix.sampled > 0', () => {
      const strip = buildErrorMixStrip(st({
        status: 'running',
        windowHealth: { seconds: 5, p99_ms: 80, error_rate: 0.25, samples: 100 },
        errorMix: {
          window_s: 10, sampled: 25, transport: 0, http_4xx: 10, http_5xx: 15, extract: 0, capped: false,
          top_codes: [{ code: 503, n: 15 }, { code: 404, n: 10 }],
          top_endpoints: [{ endpoint: 'GET /api/items', n: 15, code: 503, kind: 'http_5xx' }],
        },
      }));
      assert.strictEqual(strip.visible, true);
      assert.strictEqual(strip.clean, false);
      assert.ok(strip.text.includes('5xx: 15'));
      assert.ok(strip.text.includes('4xx: 10'));
      assert.ok(strip.text.includes('GET /api/items'));
    });
  });

  suite('legacy banner', () => {
    const action = (over: Partial<UpgradeAction> = {}): UpgradeAction => ({
      kind: 'update', source: 'managed', label: 'Update gg', command: 'gg.checkForUpdates',
      binaryPath: '/x/gg', blockedWhileRunning: true, hint: 'Downloads the latest gg release.', ...over,
    });

    test('pre-1.3: banner (no bar) with the installed version', () => {
      const m = buildControlBar(st({ status: 'running', legacyMode: true, installedVersion: 'v1.2.0' }));
      assert.deepStrictEqual([m.showBar, m.showLegacyBanner], [false, true]);
      assert.strictEqual(m.legacyVersionText, ' (installed: v1.2.0)');
    });

    test('unknown installed version: no parenthetical', () => {
      assert.strictEqual(buildControlBar(st({ status: 'running', legacyMode: true })).legacyVersionText, '');
    });

    test('no action known for the binary: no button', () => {
      assert.strictEqual(buildControlBar(st({ status: 'running', legacyMode: true })).upgrade, undefined);
    });

    test('an in-place update is blocked while the run is live and available once it ends', () => {
      const live = buildControlBar(st({ status: 'running', legacyMode: true, upgradeAction: action() })).upgrade;
      assert.deepStrictEqual([live?.label, live?.enabled], ['Update gg', false]);
      assert.ok(live?.title?.includes('once this run ends'));
      const stopping = buildControlBar(st({ status: 'stopping', legacyMode: true, upgradeAction: action() })).upgrade;
      assert.strictEqual(stopping?.enabled, false);
      const done = buildControlBar(st({ status: 'finished', legacyMode: true, upgradeAction: action() })).upgrade;
      assert.deepStrictEqual([done?.enabled, done?.title], [true, 'Downloads the latest gg release.']);
    });

    test('actions that do not replace the running binary are available mid-run', () => {
      const install = action({ kind: 'installManaged', label: 'Install managed gg', blockedWhileRunning: false });
      const m = buildControlBar(st({ status: 'running', legacyMode: true, upgradeAction: install })).upgrade;
      assert.deepStrictEqual([m?.label, m?.enabled], ['Install managed gg', true]);
    });
  });
});

suite('chart axis', () => {
  const pt = (elapsedSec: number, actualRps: number, targetRps: number) => ({ elapsedSec, actualRps, targetRps });

  test('stage targets set the axis when the data stays below them', () => {
    const s = { stages: [{ target_rps: 10 }, { target_rps: 50 }], points: [pt(1, 20, 25)] };
    assert.strictEqual(chartPeak(s), 50);
  });

  test('positive bias past the stage peak grows the axis instead of clipping', () => {
    const s = { stages: [{ target_rps: 50 }], points: [pt(1, 48, 50), pt(2, 70, 80)] };
    assert.strictEqual(chartPeak(s), 80);
    const actualHigher = { stages: [{ target_rps: 50 }], points: [pt(1, 95, 60)] };
    assert.strictEqual(chartPeak(actualHigher), 95);
  });

  test('without stages the axis is at least 10 and follows the data', () => {
    assert.strictEqual(chartPeak({ stages: [], points: [pt(1, 3, 4)] }), 10);
    assert.strictEqual(chartPeak({ stages: [], points: [pt(1, 3, 40)] }), 40);
    assert.strictEqual(chartPeak({ stages: [{}], points: [] }), 10);
  });

  test('a known run length gives a fixed axis from 0', () => {
    const axis = computeAxis({ points: [pt(5, 1, 1)], totalDurationSec: 120 });
    assert.deepStrictEqual([axis?.fixed, axis?.xOffset, axis?.xMax], [true, 0, 120]);
  });

  test('otherwise a sliding window over the last 60 samples', () => {
    const points = Array.from({ length: 100 }, (_, i) => pt(i * 2, 1, 1));
    const axis = computeAxis({ points, totalDurationSec: undefined });
    assert.strictEqual(axis?.fixed, false);
    assert.strictEqual(axis?.visible.length, 60);
    assert.strictEqual(axis?.xOffset, 80);
    assert.strictEqual(axis?.xMax, 118);
  });

  test('no samples, no axis; a single sample still has a non-zero span', () => {
    assert.strictEqual(computeAxis({ points: [], totalDurationSec: undefined }), undefined);
    assert.strictEqual(computeAxis({ points: [pt(3, 1, 1)], totalDurationSec: undefined })?.xMax, 1);
  });

  test('computeXAxisTicks produces spaced mm:ss ticks scaled to plotWidth', () => {
    const axis = { visible: [], xOffset: 0, xMax: 60, fixed: true };
    const wide = computeXAxisTicks(axis, 600);
    assert.ok(wide.length >= 4 && wide.length <= 9, `got ${wide.length} ticks`);
    assert.strictEqual(wide[0].label, '00:00');
    assert.strictEqual(wide[wide.length - 1].label, '01:00');

    const narrow = computeXAxisTicks(axis, 150);
    assert.ok(narrow.length <= 4, `narrow plot should have fewer ticks, got ${narrow.length}`);
    assert.deepStrictEqual(computeXAxisTicks(axis, 0), []);
  });
});

suite('annotation layout', () => {
  const fixed = { visible: [], xOffset: 0, xMax: 100, fixed: true };
  const sliding = { visible: [], xOffset: 50, xMax: 50, fixed: false };
  const base = { plotLeft: 40, plotWidth: 400, measure: (t: string) => t.length * 6 };

  test('x follows the same time→pixel mapping as the chart', () => {
    const { marks, ticks } = layoutAnnotations({
      ...base, axis: fixed,
      marks: [{ label: 'a', elapsedSec: 25 }],
      biasEvents: [{ amount: 5, cumulative: 5, elapsedSec: 50 }],
    });
    assert.strictEqual(marks[0].x, 140);
    assert.strictEqual(ticks[0].x, 240);
    assert.deepStrictEqual([marks[0].clamped, ticks[0].clamped], [false, false]);
  });

  test('on a fixed axis, annotations at/before 0 or past the end are clamped to the edge, not dropped', () => {
    const { marks, ticks } = layoutAnnotations({
      ...base, axis: fixed,
      marks: [{ label: 'early', elapsedSec: -3 }, { label: 'zero', elapsedSec: 0 }, { label: 'late', elapsedSec: 130 }],
      biasEvents: [{ amount: 5, cumulative: 5, elapsedSec: 500 }],
    });
    assert.deepStrictEqual(marks.map((m) => [m.x, m.clamped]), [[40, true], [40, false], [440, true]]);
    assert.deepStrictEqual([ticks[0].x, ticks[0].clamped], [440, true]);
  });

  test('on the sliding window, annotations older than its left edge have scrolled off', () => {
    const { marks, ticks } = layoutAnnotations({
      ...base, axis: sliding,
      marks: [{ label: 'old', elapsedSec: 10 }, { label: 'edge', elapsedSec: 50 }, { label: 'new', elapsedSec: 75 }],
      biasEvents: [{ amount: 5, cumulative: 5, elapsedSec: 20 }, { amount: 5, cumulative: 10, elapsedSec: 60 }],
    });
    assert.deepStrictEqual(marks.map((m) => m.full.split('  ')[1]), ['edge', 'new']);
    assert.strictEqual(ticks.length, 1);
    assert.strictEqual(ticks[0].cumulative, 10);
  });

  test('labels that would overlap are staggered onto different rows; distant ones share row 0', () => {
    const close = layoutAnnotations({
      ...base, axis: fixed, biasEvents: [],
      marks: [{ label: 'deploy-a', elapsedSec: 10 }, { label: 'deploy-b', elapsedSec: 11 }, { label: 'deploy-c', elapsedSec: 12 }],
    }).marks;
    assert.deepStrictEqual(close.map((m) => m.row), [0, 1, 2]);

    const far = layoutAnnotations({
      ...base, axis: fixed, biasEvents: [],
      marks: [{ label: 'a', elapsedSec: 10 }, { label: 'b', elapsedSec: 60 }],
    }).marks;
    assert.deepStrictEqual(far.map((m) => m.row), [0, 0]);
  });

  test('a row is reused once earlier labels have ended', () => {
    const { marks } = layoutAnnotations({
      ...base, axis: fixed, biasEvents: [],
      marks: [{ label: 'aaaaaaaa', elapsedSec: 10 }, { label: 'bbbbbbbb', elapsedSec: 11 }, { label: 'cccccccc', elapsedSec: 40 }],
    });
    assert.deepStrictEqual(marks.map((m) => m.row), [0, 1, 0]);
  });

  test('when every row is busy, all lines are still produced (the text lives in the tooltip)', () => {
    const marks = layoutAnnotations({
      ...base, axis: fixed, biasEvents: [],
      marks: Array.from({ length: 8 }, (_, i) => ({ label: `m${i}`, elapsedSec: 10 + i * 0.1 })),
    }).marks;
    assert.strictEqual(marks.length, 8);
    assert.ok(marks.every((m) => m.row >= 0 && m.row < 3));
  });

  test('a label near the right edge is drawn on the left of its line', () => {
    const { marks } = layoutAnnotations({
      ...base, axis: fixed, biasEvents: [],
      marks: [{ label: 'late-mark', elapsedSec: 99 }, { label: 'early', elapsedSec: 1 }],
    });
    const byLabel = Object.fromEntries(marks.map((m) => [m.full.split('  ')[1], m]));
    assert.strictEqual(byLabel['late-mark'].labelOnLeft, true);
    assert.strictEqual(byLabel['early'].labelOnLeft, false);
  });

  test('long labels are truncated for drawing but kept whole in the tooltip text', () => {
    const label = 'x'.repeat(60);
    const { marks } = layoutAnnotations({ ...base, axis: fixed, biasEvents: [], marks: [{ label, elapsedSec: 5 }] });
    assert.strictEqual(marks[0].text.length, 24);
    assert.ok(marks[0].text.endsWith('…'));
    assert.strictEqual(marks[0].full, `00:05  ${label}`);
  });

  test('marks given out of order are laid out in time order', () => {
    const { marks } = layoutAnnotations({
      ...base, axis: fixed, biasEvents: [],
      marks: [{ label: 'second', elapsedSec: 50 }, { label: 'first', elapsedSec: 5 }],
    });
    assert.deepStrictEqual(marks.map((m) => m.full.split('  ')[1]), ['first', 'second']);
  });

  test('tick tooltips show the change, the new bias and the time', () => {
    const { ticks } = layoutAnnotations({
      ...base, axis: fixed, marks: [],
      biasEvents: [{ amount: 10, cumulative: 15, elapsedSec: 72 }, { amount: -5, cumulative: 10, elapsedSec: 80 }],
    });
    assert.strictEqual(ticks[0].full, '+10 RPS (bias now +15) at 01:12');
    assert.strictEqual(ticks[1].full, '-5 RPS (bias now +10) at 01:20');
  });

  test('nothing to place gives empty results', () => {
    assert.deepStrictEqual(layoutAnnotations({ ...base, axis: fixed, marks: [], biasEvents: [] }), { marks: [], ticks: [], holds: [] });
  });

  test('prefixes autopilot and agent marks and lays out hold/release ticks', () => {
    const placed = layoutAnnotations({
      ...base, axis: fixed, biasEvents: [],
      marks: [
        { label: 'clamped', elapsedSec: 20, source: 'autopilot' },
        { label: 'step', elapsedSec: 40, source: 'agent' },
      ],
      holdEvents: [
        { rps: 250, elapsedSec: 60 },
        { released: true, elapsedSec: 80 },
      ],
    });
    assert.strictEqual(placed.marks[0].text, '⚡ clamped');
    assert.strictEqual(placed.marks[1].text, '🤖 step');
    assert.deepStrictEqual(placed.holds.map((h) => [h.text, h.released]), [['📌 250', false], ['📌 rel', true]]);
    assert.strictEqual(annotationAt(placed, placed.holds[0].x), 'Hold 250 RPS at 01:00');
  });

  test('annotationAt finds the nearest annotation within tolerance, preferring marks', () => {
    const placed = layoutAnnotations({
      ...base, axis: fixed,
      marks: [{ label: 'deploy', elapsedSec: 25 }],
      biasEvents: [{ amount: 5, cumulative: 5, elapsedSec: 25 }, { amount: 5, cumulative: 10, elapsedSec: 75 }],
    });
    assert.strictEqual(annotationAt(placed, 142), '00:25  deploy');
    assert.strictEqual(annotationAt(placed, 339), '+5 RPS (bias now +10) at 01:15');
    assert.strictEqual(annotationAt(placed, 200), undefined);
  });
});
