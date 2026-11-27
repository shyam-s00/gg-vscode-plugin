// ─────────────────────────────────────────────────────────────────────────────
// Types matching the .snap JSON format produced by `gg --snap`.
// All optional fields are absent in older snaps or runs without body-sampling.
// Field names follow the CLI's snake_case JSON output exactly.
// ─────────────────────────────────────────────────────────────────────────────

export interface SnapLatency {
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface SnapPayloadSize {
  avg?: number;
  p95?: number;
  max?: number;
}

export interface SnapFieldSchema {
  type: string;
  /** Fraction of sampled responses that included this field (0–1). */
  presence: number;
  stability?: string;
}

export interface SnapSchema {
  sample_count: number;
  fields: Record<string, SnapFieldSchema>;
}

export interface SnapEndpoint {
  /** "METHOD:url", e.g. "GET:http://localhost:8080/api/users" */
  id: string;
  /** Status code → fraction of responses (e.g. "200": 0.99, "500": 0.01) */
  status_dist: Record<string, number>;
  latency: SnapLatency;
  payload_size?: SnapPayloadSize;
  error_rate: number;
  /** Number of requests sampled for this endpoint (field name in gg v1). */
  sample_count?: number;
  /** Alias used in some gg versions — callers should prefer sample_count. */
  request_count?: number;
  body_samples_observed?: number;
  body_samples_stored?: number;
  schema?: SnapSchema;
}

export interface SnapSettings {
  sample_rate?: number;
  max_samples?: number;
  max_body_kb?: number;
}

/** A `mark` command recorded during the run (gg v1.3+). `elapsed_s` is seconds since the run started. */
export interface SnapMark {
  label: string;
  elapsed_s: number;
  /** Event origin (`"user"` | `"agent"` | `"autopilot"`), gg v1.5+. */
  source?: string;
}

/** A `bias` command recorded during the run (gg v1.3+). */
export interface SnapBiasEvent {
  /** The delta this command applied. */
  amount: number;
  /** The cumulative bias after it. */
  cumulative: number;
  elapsed_s: number;
  /** Event origin (`"user"` | `"agent"` | `"autopilot"`), gg v1.5+. */
  source?: string;
}

/** A `hold` or `release` command recorded during the run (gg v1.5+). */
export interface SnapHoldEvent {
  /** Held RPS; omitted when `released` is true. */
  rps?: number;
  released?: boolean;
  elapsed_s: number;
  source?: string;
}

/** One state transition recorded inside `meta.autopilot.events` (gg v1.5+). */
export interface SnapAutopilotEvent {
  state: string;
  hold_rps?: number;
  reason?: string;
  outcome?: string;
  elapsed_s: number;
}

/** Autopilot summary recorded in `meta.autopilot` (gg v1.5+). */
export interface SnapAutopilot {
  mode: string;
  outcome: string;
  ceiling_rps?: number;
  params?: Record<string, unknown>;
  events?: SnapAutopilotEvent[];
}

export interface SnapMeta {
  tag: string;
  start_time: string;
  end_time: string;
  peak_rps: number;
  total_requests: number;
  config_hash?: string;
  snap_settings?: SnapSettings;
  /** Simulation profile name used for the run, if the gg CLI recorded one. */
  profile_name?: string;
  profile_scale?: number;
  /**
   * Cumulative live-control bias at the end of the run. gg v1.3+ always writes
   * it (even `0`); older snapshots never have it — which is how "no manual
   * changes" is told apart from "not recorded". Read via `readControlData`.
   */
  final_bias?: number | null;
  /** Omitted when no marks were dropped; treat `null`/`[]` as absent. */
  marks?: SnapMark[] | null;
  /** Omitted when bias was never touched; treat `null`/`[]` as absent. */
  bias_events?: SnapBiasEvent[] | null;
  /** Rate hold / release events recorded during the run (gg v1.5+). */
  hold_events?: SnapHoldEvent[] | null;
  /** Built-in autopilot run summary (gg v1.5+). */
  autopilot?: SnapAutopilot | null;
  /** Run initiator (`"user"` | `"agent"`), gg v1.5+. */
  origin?: string;
}

export interface SnapModel {
  version: number;
  meta: SnapMeta;
  endpoints: SnapEndpoint[];
}

/** `SnapModel` enriched with file-system metadata added by `SnapDataManager`. */
export interface LoadedSnap extends SnapModel {
  /** Absolute path to the `.snap` file on disk. */
  filePath: string;
  /**
   * Stable 1-based numeric index used by the CLI `--ids` flag.
   * Oldest snap = 1, newest snap = N (regardless of display order).
   */
  internalIndex: number;
}

/** Helper: returns the request count for an endpoint regardless of field name. */
export function endpointRequestCount(ep: SnapEndpoint): number {
  return ep.sample_count ?? ep.request_count ?? 0;
}
