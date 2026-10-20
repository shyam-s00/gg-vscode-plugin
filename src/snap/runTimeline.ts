import type { SnapMeta } from './snapModel';

// ─────────────────────────────────────────────────────────────────────────────
// What a snapshot recorded about live control during its run (marks and bias
// changes), and the words/figures the Snap View and Snap Diff show for it.
// Pure (no vscode, no DOM) so it is unit-testable. Behaviour and wording match
// the JetBrains plugin's `RunTimeline` / `ManualChanges`.
//
// A snapshot has no RPS time series, so this is an event list on a time axis,
// never a redrawn RPS curve.
// ─────────────────────────────────────────────────────────────────────────────

/** "+5", "−5" (a true minus sign), "0". */
export function formatSigned(value: number): string {
  if (value > 0) {
    return `+${value}`;
  }
  if (value < 0) {
    return `−${Math.abs(value)}`;
  }
  return '0';
}

/** "m:ss", e.g. 106.4 -> "1:46". */
export function formatElapsed(seconds: number): string {
  const total = Math.max(0, Math.trunc(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export interface TimelineMark {
  kind: 'mark';
  label: string;
  elapsedSec: number;
}

export interface TimelineBiasChange {
  kind: 'bias';
  amount: number;
  cumulative: number;
  elapsedSec: number;
}

export type TimelineEvent = TimelineMark | TimelineBiasChange;

/** The control data in a snapshot, with anything malformed dropped. `finalBias` is `undefined` for pre-1.3 snapshots. */
export interface ControlData {
  marks: TimelineMark[];
  biasChanges: TimelineBiasChange[];
  finalBias: number | undefined;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/**
 * Reads `marks`, `bias_events` and `final_bias` defensively: absent, `null`
 * and `[]` all mean "none"; entries that are not well-formed are skipped
 * rather than failing the whole view.
 */
export function readControlData(meta: Pick<SnapMeta, 'marks' | 'bias_events' | 'final_bias'> | undefined): ControlData {
  const marks: TimelineMark[] = [];
  for (const m of Array.isArray(meta?.marks) ? meta.marks : []) {
    if (m && typeof m.label === 'string' && finite(m.elapsed_s)) {
      marks.push({ kind: 'mark', label: m.label, elapsedSec: m.elapsed_s });
    }
  }
  const biasChanges: TimelineBiasChange[] = [];
  for (const b of Array.isArray(meta?.bias_events) ? meta.bias_events : []) {
    if (b && finite(b.amount) && finite(b.cumulative) && finite(b.elapsed_s)) {
      biasChanges.push({ kind: 'bias', amount: b.amount, cumulative: b.cumulative, elapsedSec: b.elapsed_s });
    }
  }
  marks.sort((a, b) => a.elapsedSec - b.elapsedSec);
  biasChanges.sort((a, b) => a.elapsedSec - b.elapsedSec);
  return { marks, biasChanges, finalBias: finite(meta?.final_bias) ? meta.final_bias : undefined };
}

export interface RunTimeline {
  /** The run's length: wall clock between start and end, or the latest event if that is longer/unknown. */
  durationSeconds: number;
  marks: TimelineMark[];
  biasChanges: TimelineBiasChange[];
  /** Every event in time order; at the same instant a mark comes before a bias change. */
  events: TimelineEvent[];
  finalBias: number | undefined;
}

function wallClockSeconds(meta: Pick<SnapMeta, 'start_time' | 'end_time'>): number | undefined {
  const start = Date.parse(meta.start_time);
  const end = Date.parse(meta.end_time);
  if (Number.isNaN(start) || Number.isNaN(end)) {
    return undefined;
  }
  const seconds = (end - start) / 1000;
  return seconds > 0 ? seconds : undefined;
}

/** `undefined` when the snapshot has no marks or bias events. */
export function buildRunTimeline(meta: SnapMeta | undefined): RunTimeline | undefined {
  if (!meta) {
    return undefined;
  }
  const data = readControlData(meta);
  if (!data.marks.length && !data.biasChanges.length) {
    return undefined;
  }
  const events: TimelineEvent[] = [...data.marks, ...data.biasChanges].sort((a, b) => a.elapsedSec - b.elapsedSec);
  const latest = events.reduce((m, e) => Math.max(m, e.elapsedSec), 0);
  const lastChange = data.biasChanges[data.biasChanges.length - 1];
  return {
    durationSeconds: Math.max(wallClockSeconds(meta) ?? 0, latest),
    marks: data.marks,
    biasChanges: data.biasChanges,
    events,
    finalBias: data.finalBias ?? lastChange?.cumulative,
  };
}

/** "3 bias changes (final +15) · 2 marks · 0:14 run" */
export function summarizeTimeline(t: RunTimeline): string {
  const parts: string[] = [];
  if (t.biasChanges.length) {
    const count = `${t.biasChanges.length} bias ${t.biasChanges.length === 1 ? 'change' : 'changes'}`;
    parts.push(t.finalBias !== undefined ? `${count} (final ${formatSigned(t.finalBias)})` : count);
  }
  if (t.marks.length) {
    parts.push(`${t.marks.length} ${t.marks.length === 1 ? 'mark' : 'marks'}`);
  }
  if (t.durationSeconds > 0) {
    parts.push(`${formatElapsed(t.durationSeconds)} run`);
  }
  return parts.join(' · ');
}

/** What the bias amounted to over the run. */
export interface ChangeStats {
  finalBias: number;
  peakBias: number;
  peakAtSeconds: number;
  /** Time spent with a non-zero bias. */
  activeSeconds: number;
  firstChangeSeconds: number;
}

/** `undefined` without bias changes or a known run length — there is nothing to total up. */
export function changeStats(t: RunTimeline): ChangeStats | undefined {
  if (!t.biasChanges.length || t.durationSeconds <= 0) {
    return undefined;
  }
  let level = 0;
  let since: number | undefined;
  let active = 0;
  let peak = 0;
  let peakAt = 0;
  for (const change of t.biasChanges) {
    const at = change.elapsedSec;
    if (level === 0 && change.cumulative !== 0) {
      since = at;
    }
    if (level !== 0 && change.cumulative === 0) {
      active += at - (since ?? at);
      since = undefined;
    }
    level = change.cumulative;
    if (Math.abs(level) > Math.abs(peak)) {
      peak = level;
      peakAt = at;
    }
  }
  if (since !== undefined) {
    active += Math.max(0, t.durationSeconds - since);
  }
  return {
    finalBias: t.finalBias ?? level,
    peakBias: peak,
    peakAtSeconds: peakAt,
    activeSeconds: Math.min(active, t.durationSeconds),
    firstChangeSeconds: t.biasChanges[0].elapsedSec,
  };
}

export interface ChangeTile {
  label: string;
  value: string;
  detail: string;
}

export function changeTiles(stats: ChangeStats, durationSeconds: number): ChangeTile[] {
  const percent = (seconds: number): number => Math.round((seconds / durationSeconds) * 100);
  return [
    { label: 'FINAL BIAS', value: formatSigned(stats.finalBias), detail: 'at the end of the run' },
    { label: 'PEAK BIAS', value: formatSigned(stats.peakBias), detail: `reached at ${formatElapsed(stats.peakAtSeconds)}` },
    { label: 'BIAS ACTIVE', value: formatElapsed(stats.activeSeconds), detail: `${percent(stats.activeSeconds)}% of the run` },
    { label: 'FIRST CHANGE', value: formatElapsed(stats.firstChangeSeconds), detail: `${percent(stats.firstChangeSeconds)}% into the run` },
  ];
}

/** One line of the event list. `total` is the running bias after a bias change, empty for marks. */
export interface TimelineRow {
  time: string;
  kind: 'mark' | 'bias';
  detail: string;
  total: string;
}

export function timelineRows(t: RunTimeline): TimelineRow[] {
  return t.events.map((e) =>
    e.kind === 'mark'
      ? { time: formatElapsed(e.elapsedSec), kind: 'mark', detail: e.label, total: '' }
      : { time: formatElapsed(e.elapsedSec), kind: 'bias', detail: `${formatSigned(e.amount)} RPS`, total: `total ${formatSigned(e.cumulative)}` },
  );
}

/**
 * The one-line row for a snapshot without a timeline. Only gg v1.3+ writes
 * `final_bias` (even when 0), so its absence means the events were never
 * recorded rather than that there were none. `undefined` when events exist.
 */
export function absenceNote(meta: SnapMeta | undefined): string | undefined {
  if (!meta) {
    return undefined;
  }
  const data = readControlData(meta);
  if (data.marks.length || data.biasChanges.length) {
    return undefined;
  }
  return data.finalBias !== undefined
    ? 'No marks or bias changes during this run'
    : 'Marks and bias changes: not recorded (needs gg v1.3.0+)';
}

// ── Snap Diff notice ─────────────────────────────────────────────────────────

interface Counts {
  marks: number;
  bias: number;
  finalBias: number;
}

function counts(meta: SnapMeta | undefined): Counts {
  const data = readControlData(meta);
  const last = data.biasChanges[data.biasChanges.length - 1];
  return { marks: data.marks.length, bias: data.biasChanges.length, finalBias: data.finalBias ?? last?.cumulative ?? 0 };
}

function phrase(c: Counts): string {
  if (c.bias === 0 && c.marks === 0) {
    return 'no bias changes or marks';
  }
  const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);
  const bias = c.bias > 0 ? `${c.bias} bias ${plural(c.bias, 'change', 'changes')} (final ${formatSigned(c.finalBias)})` : 'no bias changes';
  const marks = c.marks > 0 ? `${c.marks} ${plural(c.marks, 'mark', 'marks')}` : 'no marks';
  return `${bias} and ${marks}`;
}

export interface ManualChangesNotice {
  summary: string;
  /** Present when bias may have skewed the numbers being compared. */
  caveat?: string;
}

/**
 * What each compared snapshot recorded. `undefined` when neither had marks or
 * bias changes. Manual bias matters to a diff because it changes the load, so
 * peak RPS and latency may not be like for like.
 */
export function describeManualChanges(baseline: SnapMeta | undefined, target: SnapMeta | undefined): ManualChangesNotice | undefined {
  const a = counts(baseline);
  const b = counts(target);
  if (a.marks + a.bias + b.marks + b.bias === 0) {
    return undefined;
  }
  return {
    summary: `baseline had ${phrase(a)}; target had ${phrase(b)}.`,
    caveat: a.bias + b.bias > 0 ? 'Peak RPS and latency may not be like for like.' : undefined,
  };
}
