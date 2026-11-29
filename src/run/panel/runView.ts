// ─────────────────────────────────────────────────────────────────────────────
// Everything the Run dashboard decides, as pure functions of `RunPanelState`.
// `client.ts` only paints these results into the DOM, so the logic that matters
// (what is enabled, what the buttons say, where chart annotations land) is
// unit-testable without a webview. No DOM, no vscode, no node APIs.
// ─────────────────────────────────────────────────────────────────────────────

import { GgVersion, supportsV15 } from '../../installer/version';
import { DEFAULT_STOP_LADDER_CONFIG } from '../stopLadder';
import type { ChartPoint, EventSource, RunPanelState } from './panel';

const CAP_BIAS = 'control.bias';
const CAP_MARK = 'control.mark';
const CAP_STOP = 'control.stop';
const CAP_HOLD = 'control.hold';
const CAP_AUTOPILOT = 'control.autopilot';

const V15_UPGRADE_HINT = 'v1.5.0 adds Autopilot, Rate Hold & click-time marks';
const AUTOPILOT_LOCK_TITLE = 'Locked while Autopilot is active (autopilot_active)';

export function sourcePrefix(source: EventSource | undefined): string {
  if (source === 'autopilot') {
    return '⚡ ';
  }
  if (source === 'agent') {
    return '🤖 ';
  }
  return '';
}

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
  const outcomeSuffix = (): string => {
    if (s.ceilingRps !== undefined) {
      return ` — ceiling ${s.ceilingRps} RPS`;
    }
    if (s.autopilotOutcome) {
      return ` — ${s.autopilotOutcome}`;
    }
    return '';
  };
  switch (s.status) {
    case 'running': return 'RUNNING';
    case 'stopping':
      switch (s.stopPhase) {
        case 'finalizing': return 'STOPPING — finalizing…';
        case 'signalled': return 'STOPPING — signalling gg…';
        default: return 'STOPPING';
      }
    case 'stopped': return `STOPPED${outcomeSuffix()}`;
    case 'finished': return `FINISHED${outcomeSuffix()}`;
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
  /** Rate Hold controls (v1.5+). */
  showHold: boolean;
  holdRps: number | undefined;
  holdBadgeText: string;
  holdEnabled: boolean;
  releaseEnabled: boolean;
  /** Tooltip explaining why bias/hold controls are locked while autopilot runs. */
  lockTitle: string;
  /** Autopilot controls & pill (v1.5+). */
  showAutopilot: boolean;
  autopilotActive: boolean;
  autopilotPillText: string;
  guardSloEnabled: boolean;
  stopAutopilotEnabled: boolean;
  /** Daemon-routed user runs expose an `Allow AI Steer` toggle (default off). */
  showAllowAiSteer: boolean;
  allowAiSteerChecked: boolean;
}

function formatBias(bias: number): string {
  return `${bias > 0 ? '+' : ''}${bias} RPS`;
}

export function buildControlBar(s: RunPanelState): ControlBarModel {
  const caps = s.capabilities ?? [];
  const hasBias = caps.includes(CAP_BIAS);
  const hasMark = caps.includes(CAP_MARK);
  const hasHold = caps.includes(CAP_HOLD);
  const hasAutopilot = caps.includes(CAP_AUTOPILOT);
  const showBar = hasBias || hasMark || hasHold || hasAutopilot || caps.includes(CAP_STOP);
  const running = s.status === 'running';
  const bias = s.bias ?? 0;

  const autopilotActive = isLive(s)
    && s.autopilotMode !== undefined
    && s.autopilotState !== undefined
    && s.autopilotState !== 'done'
    && s.autopilotState !== 'stopped';

  let autopilotPillText = '';
  if (s.autopilotMode) {
    if (autopilotActive) {
      autopilotPillText = `⚡ ${s.autopilotMode}: ${s.autopilotState}`;
    } else if (s.ceilingRps !== undefined) {
      autopilotPillText = `⚡ ${s.autopilotMode}: ceiling ${s.ceilingRps} RPS`;
    } else if (s.autopilotOutcome) {
      autopilotPillText = `⚡ ${s.autopilotMode}: ${s.autopilotOutcome}`;
    }
  }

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
    steppersEnabled: hasBias && running && !autopilotActive,
    resetEnabled: hasBias && running && !autopilotActive && bias !== 0,
    markEnabled: hasMark && running,
    lastMarkText: lastMark ? `Last mark: “${sourcePrefix(lastMark.source)}${lastMark.label}” at ${formatClock(lastMark.elapsedSec)}` : '',
    lastMarkTitle: s.marks.map((m) => `${formatClock(m.elapsedSec)}  ${sourcePrefix(m.source)}${m.label}`).join('\n'),
    noteText: s.controlNote ?? '',
    v15HintText,
    showHold: hasHold || s.holdRps !== undefined,
    holdRps: s.holdRps,
    holdBadgeText: s.holdRps !== undefined ? `📌 Hold ${s.holdRps} RPS` : '',
    holdEnabled: hasHold && running && !autopilotActive,
    releaseEnabled: hasHold && running && !autopilotActive && s.holdRps !== undefined,
    lockTitle: autopilotActive ? AUTOPILOT_LOCK_TITLE : '',
    showAutopilot: hasAutopilot || autopilotPillText.length > 0,
    autopilotActive,
    autopilotPillText,
    guardSloEnabled: hasAutopilot && running && !autopilotActive,
    stopAutopilotEnabled: hasAutopilot && running && autopilotActive,
    showAllowAiSteer: s.viaDaemon === true && s.origin !== 'agent' && isLive(s),
    allowAiSteerChecked: s.allowAgentSteer === true,
  };
}

// ── Live Error Mix strip & rolling window tooltips (gg v1.5+) ────────────────

export interface ErrorMixStripModel {
  visible: boolean;
  clean: boolean;
  text: string;
  title: string;
}

export function buildErrorMixStrip(s: RunPanelState): ErrorMixStripModel {
  if (!s.windowHealth) {
    return { visible: false, clean: true, text: '', title: '' };
  }
  const mix = s.errorMix;
  if (!mix || mix.sampled === 0) {
    const winSec = mix?.window_s ?? 10;
    return { visible: true, clean: true, text: `✓ No errors in the last ${winSec}s`, title: '' };
  }

  const parts: string[] = [];
  if (mix.http_5xx > 0) { parts.push(`5xx: ${mix.http_5xx}`); }
  if (mix.http_4xx > 0) { parts.push(`4xx: ${mix.http_4xx}`); }
  if (mix.transport > 0) { parts.push(`transport: ${mix.transport}`); }
  if (mix.extract > 0) { parts.push(`extract: ${mix.extract}`); }

  const topCodes = (mix.top_codes ?? []).slice(0, 3).map((c) => `${c.code}×${c.n}`).join(', ');
  const topEndpoints = (mix.top_endpoints ?? [])
    .slice(0, 2)
    .map((e) => `${e.endpoint} (${e.code ?? e.kind} ×${e.n})`)
    .join(', ');

  const summary = parts.length ? parts.join(' · ') : `${mix.sampled} errors`;
  const suffix = [topCodes, topEndpoints].filter(Boolean).join(' · ');
  const text = `Last ${mix.window_s}s: ${summary}${suffix ? ` — ${suffix}` : ''}${mix.capped ? ' (capped)' : ''}`;
  const titleLines = (mix.top_endpoints ?? []).map((e) => `${e.endpoint}: ${e.n} (${e.code ?? e.kind})`);
  return { visible: true, clean: false, text, title: titleLines.join('\n') };
}

export interface WindowTooltips {
  errorRateTitle: string;
  latencyTitle: string;
}

export function buildWindowTooltips(s: RunPanelState): WindowTooltips {
  const w = s.windowHealth;
  if (!w) {
    return { errorRateTitle: '', latencyTitle: '' };
  }
  return {
    errorRateTitle: `Last ${w.seconds}s window: ${(w.error_rate * 100).toFixed(2)}% errors (${w.samples} samples)`,
    latencyTitle: `Last ${w.seconds}s window: p99 ${w.p99_ms.toFixed(2)} ms (${w.samples} samples)`,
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

export interface XAxisTick {
  elapsedSec: number;
  label: string;
  /** Position along the plot width in `[0, 1]`. */
  frac: number;
}

const NICE_TIME_STEPS_SEC = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];

/**
 * Computes human-friendly `mm:ss` X-axis ticks spaced to avoid label overlap
 * at the current `plotWidth`.
 */
export function computeXAxisTicks(axis: ChartAxis, plotWidth: number): XAxisTick[] {
  if (plotWidth <= 0 || axis.xMax <= 0) {
    return [];
  }
  const maxTicks = Math.max(2, Math.floor(plotWidth / 75) + 1);
  const rawStep = axis.xMax / Math.max(1, maxTicks - 1);
  const step = NICE_TIME_STEPS_SEC.find((s) => s >= rawStep) ?? (Math.ceil(rawStep / 60) * 60);

  const end = axis.xOffset + axis.xMax;
  const ticks: XAxisTick[] = [];
  const first = Math.ceil(axis.xOffset / step) * step;
  for (let t = first; t <= end + 1e-6; t += step) {
    const clamped = Math.min(end, t);
    const frac = Math.min(1, Math.max(0, (clamped - axis.xOffset) / axis.xMax));
    ticks.push({ elapsedSec: clamped, label: formatClock(clamped), frac });
  }

  if (!ticks.length || ticks[0].frac > 0.12) {
    ticks.unshift({ elapsedSec: axis.xOffset, label: formatClock(axis.xOffset), frac: 0 });
  }
  if (ticks[ticks.length - 1].frac < 0.88) {
    ticks.push({ elapsedSec: end, label: formatClock(end), frac: 1 });
  }
  return ticks;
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

export interface PlacedHoldTick {
  x: number;
  text: string;
  released: boolean;
  clamped: boolean;
  full: string;
}

export interface AnnotationLayoutInput {
  marks: RunPanelState['marks'];
  biasEvents: RunPanelState['biasEvents'];
  holdEvents?: RunPanelState['holdEvents'];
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
export function layoutAnnotations(input: AnnotationLayoutInput): { marks: PlacedMark[]; ticks: PlacedTick[]; holds: PlacedHoldTick[] } {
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
    const prefixed = `${sourcePrefix(m.source)}${m.label}`;
    const text = prefixed.length > LABEL_MAX_CHARS ? `${prefixed.slice(0, LABEL_MAX_CHARS - 1)}…` : prefixed;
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
    marks.push({ x: at.x, row, text, full: `${formatClock(m.elapsedSec)}  ${prefixed}`, labelOnLeft, labelWidth: width, clamped: at.clamped });
  }

  const ticks: PlacedTick[] = [];
  for (const b of input.biasEvents) {
    const at = place(b.elapsedSec);
    if (!at) {
      continue;
    }
    const prefix = sourcePrefix(b.source);
    ticks.push({
      x: at.x,
      amount: b.amount,
      cumulative: b.cumulative,
      clamped: at.clamped,
      full: `${prefix}${b.amount > 0 ? '+' : ''}${b.amount} RPS (bias now ${b.cumulative > 0 ? '+' : ''}${b.cumulative}) at ${formatClock(b.elapsedSec)}`,
    });
  }

  const holds: PlacedHoldTick[] = [];
  for (const h of input.holdEvents ?? []) {
    const at = place(h.elapsedSec);
    if (!at) {
      continue;
    }
    const prefix = sourcePrefix(h.source);
    const released = h.released === true || h.rps === undefined;
    holds.push({
      x: at.x,
      text: released ? '📌 rel' : `📌 ${h.rps}`,
      released,
      clamped: at.clamped,
      full: released
        ? `${prefix}Hold released at ${formatClock(h.elapsedSec)}`
        : `${prefix}Hold ${h.rps} RPS at ${formatClock(h.elapsedSec)}`,
    });
  }
  return { marks, ticks, holds };
}

/** Tooltip text for the annotation nearest `x` within `tolerance` px, preferring marks over ticks. */
export function annotationAt(
  placed: { marks: PlacedMark[]; ticks: PlacedTick[]; holds?: PlacedHoldTick[] },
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
  (placed.holds ?? []).forEach((h) => consider(h.x, h.full, 0.25));
  placed.marks.forEach((m) => consider(m.x, m.full, 0));
  return best?.text;
}
