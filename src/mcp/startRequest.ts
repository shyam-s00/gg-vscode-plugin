// ─────────────────────────────────────────────────────────────────────────────
// Pure `/plugin/start` request builders for the shared `gg mcp` daemon.
// Zero vscode / I/O dependencies.
// ─────────────────────────────────────────────────────────────────────────────

import {
  percentToFraction,
  type FindCeilingOptions,
  type SloGuardOptions,
  validateFindCeilingDuration,
} from '../run/autopilotArgs';
import type { ConfigRunOptions, ProfileRunOptions } from '../run/runArgs';

export interface PluginStartAutopilot {
  mode: string;
  max_p99_ms?: number;
  max_error_rate?: number;
  start_rps?: number;
  max_rps?: number;
  max_duration?: string;
}

export interface PluginStartRequest {
  http_path?: string;
  http_content?: string;
  config_path?: string;
  profile?: string;
  peak_rps?: number;
  duration?: string;
  snap?: boolean;
  snap_tag?: string;
  allow_agent_steer?: boolean;
  autopilot?: PluginStartAutopilot;
}

export function buildProfileStartRequest(
  opts: ProfileRunOptions & { sloGuard?: SloGuardOptions; allowAgentSteer?: boolean },
): PluginStartRequest {
  const req: PluginStartRequest = {
    http_path: opts.httpFilePath,
    profile: opts.profileName,
    allow_agent_steer: opts.allowAgentSteer ?? false,
  };
  if (opts.peakRps !== undefined) {
    req.peak_rps = opts.peakRps;
  }
  if (opts.duration) {
    req.duration = opts.duration;
  }
  if (opts.snap?.enabled) {
    req.snap = true;
    if (opts.snap.tag) {
      req.snap_tag = opts.snap.tag;
    }
  }
  if (opts.sloGuard) {
    req.autopilot = {
      mode: 'slo-guard',
      max_p99_ms: Math.round(opts.sloGuard.maxP99Ms),
      max_error_rate: percentToFraction(opts.sloGuard.maxErrorRatePct),
    };
  }
  return req;
}

/**
 * Maps a `.gg.yaml` run to `/plugin/start` using `config_path` so relative
 * `httpFile` paths resolve against the config's folder.
 */
export function buildConfigStartRequest(
  opts: ConfigRunOptions & { sloGuard?: SloGuardOptions; allowAgentSteer?: boolean },
): PluginStartRequest {
  const req: PluginStartRequest = {
    config_path: opts.configPath,
    allow_agent_steer: opts.allowAgentSteer ?? false,
  };
  if (opts.snap?.enabled) {
    req.snap = true;
    if (opts.snap.tag) {
      req.snap_tag = opts.snap.tag;
    }
  }
  if (opts.sloGuard) {
    req.autopilot = {
      mode: 'slo-guard',
      max_p99_ms: Math.round(opts.sloGuard.maxP99Ms),
      max_error_rate: percentToFraction(opts.sloGuard.maxErrorRatePct),
    };
  }
  return req;
}

export function buildFindCeilingStartRequest(
  opts: FindCeilingOptions & { allowAgentSteer?: boolean },
): PluginStartRequest {
  const durErr = validateFindCeilingDuration(opts.maxDuration);
  if (durErr) {
    throw new Error(durErr);
  }
  const req: PluginStartRequest = {
    http_path: opts.httpFilePath,
    allow_agent_steer: opts.allowAgentSteer ?? false,
    autopilot: {
      mode: 'find-ceiling',
      start_rps: opts.startRps,
      max_rps: opts.maxRps,
      max_p99_ms: Math.round(opts.maxP99Ms),
      max_error_rate: percentToFraction(opts.maxErrorRatePct),
      max_duration: opts.maxDuration.trim(),
    },
  };
  if (opts.snap?.enabled) {
    req.snap = true;
    if (opts.snap.tag) {
      req.snap_tag = opts.snap.tag;
    }
  }
  return req;
}
