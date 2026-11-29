// ─────────────────────────────────────────────────────────────────────────────
// Pure Server-Sent Events (SSE) parser & deduplicator for `gg mcp`'s
// `/plugin/events` bridge. Zero vscode / Node I/O dependencies.
// ─────────────────────────────────────────────────────────────────────────────

import type { HeartbeatPayload } from '../run/runner';

export type PluginOrigin = 'user' | 'agent';

export interface PluginEnvelope {
  session_id: string;
  origin: PluginOrigin;
  autopilot?: string;
  lcp: HeartbeatPayload;
}

export interface ParsedSseFrame {
  event?: string;
  data?: string;
  comment?: string;
}

export type PluginBridgeEvent =
  | { kind: 'connected' }
  | { kind: 'lagged'; dropped: number }
  | { kind: 'envelope'; eventName: string; envelope: PluginEnvelope };

/**
 * Splits an accumulated SSE text buffer into complete frames (delimited by a
 * blank line `\n\n` or `\r\n\r\n`) and returns the remaining incomplete tail.
 */
export function consumeSseChunk(buffer: string): { frames: ParsedSseFrame[]; remainder: string } {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const blocks = normalized.split('\n\n');
  const remainder = blocks.pop() ?? '';
  const frames: ParsedSseFrame[] = [];

  for (const block of blocks) {
    if (!block.trim()) {
      continue;
    }
    let event: string | undefined;
    const dataLines: string[] = [];
    const comments: string[] = [];

    for (const rawLine of block.split('\n')) {
      if (rawLine.startsWith(':')) {
        comments.push(rawLine.slice(1).trim());
      } else if (rawLine.startsWith('event:')) {
        event = rawLine.slice('event:'.length).trim();
      } else if (rawLine.startsWith('data:')) {
        dataLines.push(rawLine.slice('data:'.length).replace(/^ /, ''));
      }
    }

    const frame: ParsedSseFrame = {};
    if (event !== undefined) {
      frame.event = event;
    }
    if (dataLines.length > 0) {
      frame.data = dataLines.join('\n');
    }
    if (comments.length > 0) {
      frame.comment = comments.join('\n');
    }
    if (frame.event !== undefined || frame.data !== undefined || frame.comment !== undefined) {
      frames.push(frame);
    }
  }

  return { frames, remainder };
}

/** Interprets one SSE frame from `/plugin/events`. Returns `undefined` for unrecognized/malformed frames. */
export function parsePluginEventFrame(frame: ParsedSseFrame): PluginBridgeEvent | undefined {
  if (!frame.data) {
    if (frame.comment === 'connected') {
      return { kind: 'connected' };
    }
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.data);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;

  if (frame.event === 'lagged' || obj.event === 'lagged') {
    const dropped = typeof obj.dropped === 'number' && Number.isFinite(obj.dropped) ? obj.dropped : 0;
    return { kind: 'lagged', dropped };
  }

  if (
    typeof obj.session_id === 'string'
    && (obj.origin === 'user' || obj.origin === 'agent')
    && obj.lcp
    && typeof obj.lcp === 'object'
    && typeof (obj.lcp as Record<string, unknown>).event === 'string'
  ) {
    const lcp = obj.lcp as HeartbeatPayload;
    const eventName = frame.event || lcp.event;
    const envelope: PluginEnvelope = {
      session_id: obj.session_id,
      origin: obj.origin,
      ...(typeof obj.autopilot === 'string' ? { autopilot: obj.autopilot } : {}),
      lcp,
    };
    return { kind: 'envelope', eventName, envelope };
  }

  return undefined;
}

/**
 * Deduplicates replayed SSE events after a reconnect by `(session_id, event, id)`.
 * Events without an `id` (such as heartbeats or id-less unsolicited autopilot marks)
 * are never suppressed, except we don't dedupe heartbeats anyway.
 */
export class PluginEventDeduper {
  private readonly _seen = new Set<string>();

  constructor(private readonly maxEntries = 2000) {}

  /** Returns `true` if this envelope has already been seen and should be dropped. */
  isDuplicate(envelope: PluginEnvelope): boolean {
    const id = envelope.lcp.id;
    if (typeof id !== 'string' || id.length === 0) {
      return false;
    }
    const key = `${envelope.session_id}\0${envelope.lcp.event}\0${id}`;
    if (this._seen.has(key)) {
      return true;
    }
    this._seen.add(key);
    if (this._seen.size > this.maxEntries) {
      const oldest = this._seen.values().next().value;
      if (oldest !== undefined) {
        this._seen.delete(oldest);
      }
    }
    return false;
  }

  clear(): void {
    this._seen.clear();
  }
}
