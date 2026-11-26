// ─────────────────────────────────────────────────────────────────────────────
// Live Control Protocol (gg v1.3+) command encoding — pure, no I/O.
// Wire format: one JSON object per line on gg's stdin, `\n`-terminated.
// See gg's docs/protocol/control-protocol.md.
// ─────────────────────────────────────────────────────────────────────────────

export type ControlCommandName = 'bias' | 'mark' | 'stop' | 'hold' | 'release' | 'autopilot';

/** gg rejects (parse_error) any command line longer than this, newline included. */
export const MAX_COMMAND_LINE_BYTES = 64 * 1024;

/** Longest label we ever send. Far under gg's line limit; keeps marks readable on the chart. */
export const MAX_MARK_LABEL_CHARS = 200;

/** `{"id":"b_1","command":"bias","amount":5}\n` */
export function encodeBias(id: string, amount: number): string {
  return `${JSON.stringify({ id, command: 'bias', amount })}\n`;
}

/**
 * `{"id":"m_1","command":"mark","label":"cache-warm"}\n` (or with `"elapsed_s"` when finite and `>= 0`).
 * `JSON.stringify` escapes quotes, newlines and control characters, so the result is always exactly one line.
 */
export function encodeMark(id: string, label: string, elapsedS?: number): string {
  if (typeof elapsedS === 'number' && Number.isFinite(elapsedS) && elapsedS >= 0) {
    return `${JSON.stringify({ id, command: 'mark', label, elapsed_s: elapsedS === 0 ? 0 : elapsedS })}\n`;
  }
  return `${JSON.stringify({ id, command: 'mark', label })}\n`;
}

/** `{"id":"s_1","command":"stop"}\n` */
export function encodeStop(id: string): string {
  return `${JSON.stringify({ id, command: 'stop' })}\n`;
}

/** `{"id":"h_1","command":"hold","rps":250}\n` */
export function encodeHold(id: string, rps: number): string {
  return `${JSON.stringify({ id, command: 'hold', rps })}\n`;
}

/** `{"id":"r_1","command":"release"}\n` */
export function encodeRelease(id: string): string {
  return `${JSON.stringify({ id, command: 'release' })}\n`;
}

/** `{"id":"a_1","command":"autopilot","action":"start","mode":"slo-guard","max_p99_ms":250,"max_error_rate":0.01}\n` */
export function encodeAutopilotStart(id: string, mode: string, maxP99Ms?: number, maxErrorRate?: number): string {
  const payload: Record<string, unknown> = { id, command: 'autopilot', action: 'start', mode };
  if (typeof maxP99Ms === 'number' && Number.isFinite(maxP99Ms) && maxP99Ms > 0) {
    payload.max_p99_ms = maxP99Ms;
  }
  if (typeof maxErrorRate === 'number' && Number.isFinite(maxErrorRate) && maxErrorRate >= 0) {
    payload.max_error_rate = maxErrorRate;
  }
  return `${JSON.stringify(payload)}\n`;
}

/** `{"id":"a_2","command":"autopilot","action":"stop"}\n` */
export function encodeAutopilotStop(id: string): string {
  return `${JSON.stringify({ id, command: 'autopilot', action: 'stop' })}\n`;
}

/** gg accepts only a non-zero integer `amount`; anything else would just come back as `invalid_argument`. */
export function isValidBiasAmount(amount: unknown): amount is number {
  return typeof amount === 'number' && Number.isSafeInteger(amount) && amount !== 0;
}

/** Rate hold requires a positive safe integer RPS (`>= 1`). */
export function isValidHoldRps(rps: unknown): rps is number {
  return typeof rps === 'number' && Number.isSafeInteger(rps) && rps >= 1;
}

/** A mark needs a non-blank string label. */
export function isValidMarkLabel(label: unknown): label is string {
  return typeof label === 'string' && label.trim().length > 0;
}

export function exceedsLineLimit(line: string): boolean {
  return Buffer.byteLength(line, 'utf-8') > MAX_COMMAND_LINE_BYTES;
}

/** Per-run id source: `b_1`, `b_2`, `m_1`, `s_1`, `h_1`, `r_1`, `a_1`, … (a counter per command type, matching gg's own examples). */
export class CommandIdGenerator {
  private readonly _counters: Record<ControlCommandName, number> = {
    bias: 0,
    mark: 0,
    stop: 0,
    hold: 0,
    release: 0,
    autopilot: 0,
  };

  next(command: ControlCommandName): string {
    this._counters[command] += 1;
    return `${command[0]}_${this._counters[command]}`;
  }
}
