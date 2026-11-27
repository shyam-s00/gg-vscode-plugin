// ─────────────────────────────────────────────────────────────────────────────
// Pure gg v1.5+ Autopilot argv-building & validation helpers (no vscode/I/O).
// ─────────────────────────────────────────────────────────────────────────────

import { appendSnapAndReportingArgs, type SnapOptions } from './runArgs';

export const MIN_FIND_CEILING_DURATION_SEC = 30;

const DURATION_TOKEN_RE = /(\d+)(ms|h|m|s)/g;
const DURATION_FULL_RE = /^(\d+(ms|h|m|s))+$/;

export interface SloGuardOptions {
  /** Rolling p99 latency limit in milliseconds (e.g. 250 -> `--max-p99 250ms`). */
  maxP99Ms: number;
  /** Error-rate limit as a UI percentage (e.g. 1.0 -> `--max-error-rate 0.01`). */
  maxErrorRatePct: number;
}

export interface FindCeilingOptions {
  httpFilePath: string;
  startRps: number;
  maxRps: number;
  maxP99Ms: number;
  /** Error-rate limit as a UI percentage (e.g. 1.0 -> `--max-error-rate 0.01`). */
  maxErrorRatePct: number;
  /** Max run duration (Go-style duration string, must be >= 30s). */
  maxDuration: string;
  snap?: SnapOptions;
  heartbeatIntervalSeconds?: number;
}

/**
 * Parses a Go-style duration (`30s`, `2m`, `1m30s`, `1h`, `500ms`) into seconds.
 * Returns `undefined` for empty or malformed strings.
 */
export function parseDurationToSeconds(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed || !DURATION_FULL_RE.test(trimmed)) {
    return undefined;
  }
  let totalSec = 0;
  for (const match of trimmed.matchAll(DURATION_TOKEN_RE)) {
    const val = Number(match[1]);
    const unit = match[2];
    if (!Number.isSafeInteger(val)) {
      return undefined;
    }
    switch (unit) {
      case 'h': totalSec += val * 3600; break;
      case 'm': totalSec += val * 60; break;
      case 's': totalSec += val; break;
      case 'ms': totalSec += val / 1000; break;
    }
  }
  return totalSec;
}

/** Validates a Find Ceiling `maxDuration` input (`>= 30s`). Returns an error message or `undefined` when valid. */
export function validateFindCeilingDuration(raw: string): string | undefined {
  const sec = parseDurationToSeconds(raw);
  if (sec === undefined) {
    return 'Enter a Go-style duration (e.g. 30s, 5m, 10m)';
  }
  if (sec < MIN_FIND_CEILING_DURATION_SEC) {
    return `Max duration must be at least ${MIN_FIND_CEILING_DURATION_SEC}s`;
  }
  return undefined;
}

/** Converts a UI percentage (e.g. `1.0`) to a gg `--max-error-rate` fraction (`0.01`) without float noise. */
export function percentToFraction(pct: number): number {
  return Math.round(pct * 1e6) / 1e8;
}

/**
 * Appends built-in `slo-guard` autopilot flags to an existing argv array (returns a new array).
 */
export function appendSloGuardArgs(args: readonly string[], opts: SloGuardOptions): string[] {
  if (!Number.isFinite(opts.maxP99Ms) || opts.maxP99Ms <= 0) {
    throw new Error('maxP99Ms must be a positive number');
  }
  if (!Number.isFinite(opts.maxErrorRatePct) || opts.maxErrorRatePct < 0 || opts.maxErrorRatePct > 100) {
    throw new Error('maxErrorRatePct must be between 0 and 100');
  }
  return [
    ...args,
    '--autopilot', 'slo-guard',
    '--max-p99', `${Math.round(opts.maxP99Ms)}ms`,
    '--max-error-rate', String(percentToFraction(opts.maxErrorRatePct)),
  ];
}

/**
 * Builds the argv for `gg --autopilot find-ceiling` (never includes `--profile`).
 * Throws if `maxDuration` is invalid or `< 30s`, or if RPS bounds are invalid.
 */
export function buildFindCeilingArgs(opts: FindCeilingOptions): string[] {
  const durErr = validateFindCeilingDuration(opts.maxDuration);
  if (durErr) {
    throw new Error(durErr);
  }
  if (!Number.isSafeInteger(opts.startRps) || opts.startRps < 1) {
    throw new Error('startRps must be a positive integer');
  }
  if (!Number.isSafeInteger(opts.maxRps) || opts.maxRps < opts.startRps) {
    throw new Error('maxRps must be an integer >= startRps');
  }
  if (!Number.isFinite(opts.maxP99Ms) || opts.maxP99Ms <= 0) {
    throw new Error('maxP99Ms must be a positive number');
  }
  if (!Number.isFinite(opts.maxErrorRatePct) || opts.maxErrorRatePct < 0 || opts.maxErrorRatePct > 100) {
    throw new Error('maxErrorRatePct must be between 0 and 100');
  }

  const args = [
    '--autopilot', 'find-ceiling',
    '--http-file', opts.httpFilePath,
    '--start-rps', String(opts.startRps),
    '--max-rps', String(opts.maxRps),
    '--max-p99', `${Math.round(opts.maxP99Ms)}ms`,
    '--max-error-rate', String(percentToFraction(opts.maxErrorRatePct)),
    '--duration', opts.maxDuration.trim(),
  ];

  appendSnapAndReportingArgs(args, opts.snap, opts.heartbeatIntervalSeconds);
  return args;
}
