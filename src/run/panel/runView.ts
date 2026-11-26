// ─────────────────────────────────────────────────────────────────────────────
// Everything the Run dashboard decides, as pure functions of `RunPanelState`.
// `client.ts` only paints these results into the DOM, so the logic that matters
// (what is enabled, what the buttons say, where chart annotations land) is
// unit-testable without a webview. No DOM, no vscode, no node APIs.
// ─────────────────────────────────────────────────────────────────────────────

import { GgVersion, supportsV15 } from '../../installer/version';
import { DEFAULT_STOP_LADDER_CONFIG } from '../stopLadder';
import type { ChartPoint, RunPanelState } from './panel';

const CAP_BIAS = 'control.bias';
const CAP_MARK = 'control.mark';
const CAP_STOP = 'control.stop';

const V15_UPGRADE_HINT = 'v1.5.0 adds Autopilot, Rate Hold & click-time marks';

/** mm:ss, e.g. 18.4 -> "00:18". */
export function formatClock(totalSec: number): string {
  const sec = Math.max(0, Math.floor(totalSec));
  const m = Math.floor(sec / 60).toString().padStart(2, '0');
  const s = (sec % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}

function isLive(s: RunPanelState): boolean {
  return s.status === 'running' || s.status === 'stopping';
}

// ── Status & Stop button ─────────────────────────────────────────────────────

export function buildStatusText(s: RunPanelState): string {
  switch (s.status) {
    case 'running': return 'RUNNING';
    case 'stopping':
      switch (s.stopPhase) {
        case 'finalizing': return 'STOPPING — finalizing…';
        case 'signalled': return 'STOPPING — signalling gg…';
        default: return 'STOPPING';
      }
    case 'stopped': return 'STOPPED';
    case 'finished': return 'FINISHED';
    case 'interrupted': return 'INTERRUPTED';
    case 'error': return 'ERROR';
    default: return 'IDLE';
  }
}

export interface ButtonModel {
  label: string;
  enabled: boolean;
  title?: string;
}

/**
 * Stop → Stopping… → Force Stop. Right after the first click the button reads
 * "Stopping…" and is inert for the double-click guard window, so a second
 * click of a double-click can never force-kill a snapshot write; after that it
 * becomes "Force Stop".
 */
export function buildStopButton(s: RunPanelState, stoppingForMs: number): ButtonModel {
  if (s.status === 'running') {
    return { label: 'Stop', enabled: true, title: 'Stop the run and keep its results' };
  }
  if (s.status === 'stopping') {
    if (stoppingForMs < DEFAULT_STOP_LADDER_CONFIG.forceGuardMs) {
      return { label: 'Stopping…', enabled: false };
    }
    return {
      label: 'Force Stop',
      enabled: true,
      title: 'Kill gg now. A snapshot being written is lost.',
    };
  }
  return { label: 'Stop', enabled: false };
}

// ── Live control bar ─────────────────────────────────────────────────────────

export interface ControlBarModel {
  /** The bias/mark bar (some known control capability is advertised). */
  showBar: boolean;
  /** The "needs gg v1.3.0+" banner (pre-1.3 binary). */
  showLegacyBanner: boolean;
  /** " (installed: v1.2.0)", or "" when unknown. */
  legacyVersionText: string;
  /** The banner's button; absent when the extension has no action for this binary. */
  upgrade?: ButtonModel;
  biasText: string;
  biasClass: 'positive' | 'negative' | 'neutral';
  steppersEnabled: boolean;
  resetEnabled: boolean;
  markEnabled: boolean;
  lastMarkText: string;
  lastMarkTitle: string;
  /** Transient note about a rejected/undelivered command. */
  noteText: string;
  /** Quiet upgrade hint on v1.3.x–v1.4.x binaries (`""` on v1.5+, pre-1.3, or unknown). */
  v15HintText: string;
}

function formatBias(bias: number): string {
  return `${bias > 0 ? '+' : ''}${bias} RPS`;
}

export function buildControlBar(s: RunPanelState): ControlBarModel {
  const caps = s.capabilities ?? [];
  const hasBias = caps.includes(CAP_BIAS);
  const hasMark = caps.includes(CAP_MARK);
  const showBar = hasBias || hasMark || caps.includes(CAP_STOP);
  const running = s.status === 'running';
  const bias = s.bias ?? 0;

  const lastMark = s.marks.length ? s.marks[s.marks.length - 1] : undefined;

  let upgrade: ButtonModel | undefined;
  if (s.legacyMode && s.upgradeAction) {
    const blocked = s.upgradeAction.blockedWhileRunning && isLive(s);
    upgrade = {
      label: s.upgradeAction.label,
      enabled: !blocked,
      title: blocked ? `${s.upgradeAction.hint} (available once this run ends)` : s.upgradeAction.hint,
    };
  }

  const parsedVersion = GgVersion.parse(s.installedVersion);
  const v15HintText = showBar
    && s.legacyMode !== true
    && parsedVersion !== undefined
    && parsedVersion.isAtLeast(GgVersion.MIN_CONTROL_VERSION)
    && !supportsV15(parsedVersion)
    ? V15_UPGRADE_HINT
    : '';

  return {
    showBar,
    showLegacyBanner: s.legacyMode === true,
    legacyVersionText: s.installedVersion ? ` (installed: ${s.installedVersion})` : '',
    upgrade,
    biasText: formatBias(bias),
    biasClass: bias > 0 ? 'positive' : bias < 0 ? 'negative' : 'neutral',
    steppersEnabled: hasBias && running,
    resetEnabled: hasBias && running && bias !== 0,
    markEnabled: hasMark && running,
    lastMarkText: lastMark ? `Last mark: “${lastMark.label}” at ${formatClock(lastMark.elapsedSec)}` : '',
    lastMarkTitle: s.marks.map((m) => `${formatClock(m.elapsedSec)}  ${m.label}`).join('\n'),
    noteText: s.controlNote ?? '',
    v15HintText,
  };
}

// ── Chart ────────────────────────────────────────────────────────────────────

/**
 * Top of the Y axis. A profile's highest stage target sets it, but live bias
 * can push the target (and actual) rate past that, so the data always wins.
 */
export function chartPeak(state: Pick<RunPanelState, 'stages' | 'points'>): number {
  const stagePeak = (state.stages || []).reduce((m, st) => Math.max(m, st.target_rps || 0), 0);
  const dataPeak = state.points.reduce((m, p) => Math.max(m, p.actualRps, p.targetRps), 0);
  return stagePeak > 0 ? Math.max(stagePeak, dataPeak) : Math.max(10, dataPeak);
}

export interface ChartAxis {
  visible: ChartPoint[];
  /** Seconds at the left edge. */
  xOffset: number;
  /** Seconds spanned by the plot. */
  xMax: number;
  /** True for a known run length (whole run on screen); false for the sliding last-60-samples window. */
  fixed: boolean;
}

export function computeAxis(state: Pick<RunPanelState, 'points' | 'totalDurationSec'>): ChartAxis | undefined {
  const points = state.points;
  if (!points.length) {
    return undefined;
  }
  if (state.totalDurationSec) {
    return { visible: points, xOffset: 0, xMax: state.totalDurationSec, fixed: true };
  }
  const visible = points.slice(-60);
  const xOffset = visible[0].elapsedSec;
  return { visible, xOffset, xMax: Math.max(1, visible[visible.length - 1].elapsedSec - xOffset), fixed: false };
}

export interface PlacedMark {
  x: number;
  /** Stagger row, 0 = top. */
  row: number;
  /** Truncated text to draw. */
  text: string;
  /** Full text for the tooltip. */
  full: string;
  /** Draw the label to the left of the line (it would overflow the right edge). */
  labelOnLeft: boolean;
  /** Pixel width of the drawn label. */
  labelWidth: number;
  clamped: boolean;
}

export interface PlacedTick {
  x: number;
  amount: number;
  cumulative: number;
  clamped: boolean;
  full: string;
}

export interface AnnotationLayoutInput {
  marks: RunPanelState['marks'];
  biasEvents: RunPanelState['biasEvents'];
  axis: ChartAxis;
  plotLeft: number;
  plotWidth: number;
  /** Pixel width of a label; defaults to a rough per-character estimate (canvas `measureText` in the real chart). */
  measure?: (text: string) => number;
  maxRows?: number;
}

const LABEL_MAX_CHARS = 24;
const LABEL_GAP_PX = 6;
const LABEL_PAD_PX = 4;

function roughWidth(text: string): number {
  return text.length * 6;
}

/**
 * Pixel placement for mark lines/labels and bias ticks.
 *
 *  - Positions use the same time→x mapping as the chart. On a fixed axis an
 *    annotation at or before 0, or past the end, is clamped to the edge rather
 *    than dropped; on the sliding window, ones older than its left edge have
 *    scrolled off and are omitted.
 *  - Labels are staggered over `maxRows` rows (left to right) so nearby marks
 *    don't print over each other. The lines are always all drawn; the full
 *    text is the tooltip.
 */
export function layoutAnnotations(input: AnnotationLayoutInput): { marks: PlacedMark[]; ticks: PlacedTick[] } {
  const { axis, plotLeft, plotWidth } = input;
  const measure = input.measure ?? roughWidth;
  const maxRows = Math.max(1, input.maxRows ?? 3);

  const place = (elapsedSec: number): { x: number; clamped: boolean } | undefined => {
    if (!axis.fixed && elapsedSec < axis.xOffset) {
      return undefined;
    }
    const raw = (elapsedSec - axis.xOffset) / axis.xMax;
    const clampedRaw = Math.min(1, Math.max(0, raw));
    return { x: plotLeft + clampedRaw * plotWidth, clamped: clampedRaw !== raw };
  };

  const marks: PlacedMark[] = [];
  const sorted = [...input.marks].sort((a, b) => a.elapsedSec - b.elapsedSec);
  // End (px) of the last label placed in each row, tracked per side so far.
  const rowEnd: number[] = Array.from({ length: maxRows }, () => -Infinity);
  const plotRight = plotLeft + plotWidth;

  for (const m of sorted) {
    const at = place(m.elapsedSec);
    if (!at) {
      continue;
    }
    const text = m.label.length > LABEL_MAX_CHARS ? `${m.label.slice(0, LABEL_MAX_CHARS - 1)}…` : m.label;
    const width = measure(text);
    const labelOnLeft = at.x + LABEL_PAD_PX + width > plotRight;
    const start = labelOnLeft ? at.x - LABEL_PAD_PX - width : at.x + LABEL_PAD_PX;
    const end = start + width;

    let row = rowEnd.findIndex((e) => e + LABEL_GAP_PX <= start);
    if (row === -1) {
      // Every row is busy: reuse the one that frees up first (the line is still drawn, the tooltip has the text).
      row = rowEnd.indexOf(Math.min(...rowEnd));
    }
    rowEnd[row] = end;
    marks.push({ x: at.x, row, text, full: `${formatClock(m.elapsedSec)}  ${m.label}`, labelOnLeft, labelWidth: width, clamped: at.clamped });
  }

  const ticks: PlacedTick[] = [];
  for (const b of input.biasEvents) {
    const at = place(b.elapsedSec);
    if (!at) {
      continue;
    }
    ticks.push({
      x: at.x,
      amount: b.amount,
      cumulative: b.cumulative,
      clamped: at.clamped,
      full: `${b.amount > 0 ? '+' : ''}${b.amount} RPS (bias now ${b.cumulative > 0 ? '+' : ''}${b.cumulative}) at ${formatClock(b.elapsedSec)}`,
    });
  }
  return { marks, ticks };
}

/** Tooltip text for the annotation nearest `x` within `tolerance` px, preferring marks over ticks. */
export function annotationAt(
  placed: { marks: PlacedMark[]; ticks: PlacedTick[] },
  x: number,
  tolerance = 5,
): string | undefined {
  let best: { dist: number; text: string } | undefined;
  const consider = (px: number, text: string, bias: number): void => {
    const dist = Math.abs(px - x) + bias;
    if (Math.abs(px - x) <= tolerance && (!best || dist < best.dist)) {
      best = { dist, text };
    }
  };
  placed.ticks.forEach((t) => consider(t.x, t.full, 0.5));
  placed.marks.forEach((m) => consider(m.x, m.full, 0));
  return best?.text;
}
