// ─────────────────────────────────────────────────────────────────────────────
// Model A shared `gg mcp` daemon supervisor & HTTP/SSE client.
// Zero vscode dependencies — directly unit-testable with Node's http module
// and real `gg` v1.5.0+ binaries.
// ─────────────────────────────────────────────────────────────────────────────

import { ChildProcess, spawn } from 'child_process';
import { randomBytes } from 'crypto';
import * as http from 'http';

import {
  consumeSseChunk,
  parsePluginEventFrame,
  PluginEventDeduper,
  type PluginBridgeEvent,
} from './pluginEvents';
import type { PluginStartRequest } from './startRequest';

// ─────────────────────────────────────────────────────────────────────────────
// Pure helpers — exported for unit testing
// ─────────────────────────────────────────────────────────────────────────────

export interface DaemonStartOptions {
  binaryPath: string;
  workspaceRoot: string;
  snapshotsDir?: string;
  maxRps?: number;
  maxDuration?: string;
  maxSessions?: number;
  allowHosts?: string[];
  /** Override token (mainly for tests); defaults to 16 random bytes as hex (32 chars). */
  token?: string;
}

export interface DaemonEndpoint {
  baseUrl: string;
  mcpUrl: string;
  token: string;
  pid?: number;
  workspaceRoot: string;
  binaryPath: string;
}

export interface ListeningAnnouncement {
  pid?: number;
  mcpUrl: string;
  baseUrl: string;
}

/** Builds argv for `gg mcp --port 0 --exit-on-stdin-eof ...`. */
export function buildDaemonArgs(opts: Pick<DaemonStartOptions, 'maxRps' | 'maxDuration' | 'maxSessions' | 'allowHosts'>): string[] {
  const args = ['mcp', '--port', '0', '--exit-on-stdin-eof'];
  if (typeof opts.maxRps === 'number' && Number.isFinite(opts.maxRps) && opts.maxRps >= 1) {
    args.push('--max-rps', String(Math.round(opts.maxRps)));
  }
  if (opts.maxDuration?.trim()) {
    args.push('--max-duration', opts.maxDuration.trim());
  }
  if (typeof opts.maxSessions === 'number' && Number.isFinite(opts.maxSessions) && opts.maxSessions >= 1) {
    args.push('--max-sessions', String(Math.round(opts.maxSessions)));
  }
  for (const host of opts.allowHosts ?? []) {
    const trimmed = host.trim();
    if (trimmed) {
      args.push('--allow-host', trimmed);
    }
  }
  return args;
}

/**
 * Parses `{"event":"listening","pid":...,"url":"http://127.0.0.1:<port>/mcp"}`
 * emitted on stdout by `gg mcp --port 0` and strips `/mcp` for `/plugin/*`.
 */
export function parseListeningLine(line: string): ListeningAnnouncement | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.event !== 'listening' || typeof obj.url !== 'string' || !obj.url) {
    return undefined;
  }
  const mcpUrl = obj.url;
  const baseUrl = mcpUrl.replace(/\/mcp\/?$/, '');
  const pid = typeof obj.pid === 'number' ? obj.pid : undefined;
  return { pid, mcpUrl, baseUrl };
}

// ─────────────────────────────────────────────────────────────────────────────
// Bridge interface (allows unit tests to plug in a fake HTTP server directly)
// ─────────────────────────────────────────────────────────────────────────────

export type DaemonUnsubscribe = () => void;

export interface DaemonBridge {
  readonly endpoint: DaemonEndpoint | undefined;
  readonly isRunning: boolean;
  ensureStarted(opts: DaemonStartOptions): Promise<DaemonEndpoint>;
  postStart(req: PluginStartRequest): Promise<{ session_id: string }>;
  postControl(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  onEvent(listener: (ev: PluginBridgeEvent) => void): DaemonUnsubscribe;
  onStateChange(listener: (endpoint: DaemonEndpoint | undefined) => void): DaemonUnsubscribe;
}

// ─────────────────────────────────────────────────────────────────────────────
// GgMcpDaemonService
// ─────────────────────────────────────────────────────────────────────────────

const STARTUP_TIMEOUT_MS = 10_000;
const SHUTDOWN_KILL_MS = 2_000;
const SSE_MIN_BACKOFF_MS = 250;
const SSE_MAX_BACKOFF_MS = 5_000;

export class GgMcpDaemonService implements DaemonBridge {
  private _proc: ChildProcess | undefined;
  private _endpoint: DaemonEndpoint | undefined;
  private _starting: Promise<DaemonEndpoint> | undefined;
  private _activeSessions = new Set<string>();
  private _sseReq: http.ClientRequest | undefined;
  private _sseRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private _sseBackoffMs = SSE_MIN_BACKOFF_MS;
  private _deduper = new PluginEventDeduper();
  private _disposed = false;

  private readonly _eventListeners = new Set<(ev: PluginBridgeEvent) => void>();
  private readonly _stateListeners = new Set<(endpoint: DaemonEndpoint | undefined) => void>();
  private readonly _logListeners = new Set<(line: string) => void>();

  onLog(listener: (line: string) => void): DaemonUnsubscribe {
    this._logListeners.add(listener);
    return () => this._logListeners.delete(listener);
  }

  private _log(line: string): void {
    for (const listener of this._logListeners) {
      listener(line);
    }
  }

  get endpoint(): DaemonEndpoint | undefined {
    return this._endpoint;
  }

  get isRunning(): boolean {
    return this._endpoint !== undefined;
  }

  get activeSessionCount(): number {
    return this._activeSessions.size;
  }

  onEvent(listener: (ev: PluginBridgeEvent) => void): DaemonUnsubscribe {
    this._eventListeners.add(listener);
    return () => this._eventListeners.delete(listener);
  }

  onStateChange(listener: (endpoint: DaemonEndpoint | undefined) => void): DaemonUnsubscribe {
    this._stateListeners.add(listener);
    return () => this._stateListeners.delete(listener);
  }

  /**
   * Lazily spawns `gg mcp --port 0 --exit-on-stdin-eof` if not already running
   * for `opts.workspaceRoot`. Concurrent calls share a single startup promise.
   */
  async ensureStarted(opts: DaemonStartOptions): Promise<DaemonEndpoint> {
    if (this._disposed) {
      throw new Error('GgMcpDaemonService has been disposed');
    }
    if (this._endpoint && this._endpoint.workspaceRoot === opts.workspaceRoot) {
      return this._endpoint;
    }
    if (this._endpoint && this._endpoint.workspaceRoot !== opts.workspaceRoot && this._activeSessions.size === 0) {
      await this.stop();
    }
    if (this._starting) {
      return this._starting;
    }
    this._starting = this._spawnDaemon(opts).finally(() => {
      this._starting = undefined;
    });
    return this._starting;
  }

  /**
   * Restarts the daemon if it is currently running and has zero active sessions
   * (e.g., after `gg.snapshotsDir` or `gg.daemon.*` settings change).
   */
  async restartIfIdle(nextOpts?: DaemonStartOptions): Promise<boolean> {
    if (!this._endpoint || this._activeSessions.size > 0) {
      return false;
    }
    await this.stop();
    if (nextOpts) {
      await this.ensureStarted(nextOpts);
    }
    return true;
  }

  /**
   * Connects directly to an already-listening HTTP bridge (for unit tests using
   * Node's `http.createServer` without spawning a real `gg` process).
   */
  attachExternal(endpoint: DaemonEndpoint): void {
    this._disconnectSse();
    this._deduper.clear();
    this._activeSessions.clear();
    this._endpoint = endpoint;
    this._emitState(endpoint);
    this._connectSse(endpoint);
  }

  async postStart(req: PluginStartRequest): Promise<{ session_id: string }> {
    const ep = this._endpoint;
    if (!ep) {
      throw new Error('Daemon is not running');
    }
    const res = await this._postJson(`${ep.baseUrl}/plugin/start`, ep.token, req);
    const sessionId = typeof res.session_id === 'string' ? res.session_id : '';
    if (!sessionId) {
      throw new Error('Daemon /plugin/start response missing session_id');
    }
    this._activeSessions.add(sessionId);
    return { session_id: sessionId };
  }

  async postControl(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const ep = this._endpoint;
    if (!ep) {
      throw new Error('Daemon is not running');
    }
    return this._postJson(`${ep.baseUrl}/plugin/control`, ep.token, body);
  }

  /**
   * Stops the supervised daemon cleanly by closing its stdin (triggering
   * `--exit-on-stdin-eof`), falling back to SIGTERM after 2s.
   */
  async stop(): Promise<void> {
    this._disconnectSse();
    this._activeSessions.clear();
    this._deduper.clear();

    const proc = this._proc;
    this._proc = undefined;
    const hadEndpoint = this._endpoint !== undefined;
    this._endpoint = undefined;
    if (hadEndpoint) {
      this._emitState(undefined);
    }

    if (!proc || proc.exitCode !== null || proc.killed) {
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };
      const timer = setTimeout(() => {
        try {
          if (proc.pid !== undefined) {
            proc.kill('SIGTERM');
          }
        } catch {
          // ignore
        }
        done();
      }, SHUTDOWN_KILL_MS);

      proc.once('close', done);
      proc.once('exit', done);
      try {
        proc.stdin?.end();
      } catch {
        try {
          if (proc.pid !== undefined) {
            proc.kill('SIGTERM');
          }
        } catch {
          // ignore
        }
        done();
      }
    });
  }

  /** Synchronous VS Code `Disposable` entry point — closes stdin immediately on deactivation. */
  dispose(): void {
    this._disposed = true;
    this._disconnectSse();
    this._eventListeners.clear();
    this._stateListeners.clear();
    this._logListeners.clear();
    const proc = this._proc;
    this._proc = undefined;
    this._endpoint = undefined;
    if (proc && proc.exitCode === null) {
      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }
    }
  }

  // ── Internal: spawn & listening handshake ──────────────────────────────────

  private _spawnDaemon(opts: DaemonStartOptions): Promise<DaemonEndpoint> {
    const token = opts.token ?? randomBytes(16).toString('hex');
    const args = buildDaemonArgs(opts);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GG_MCP_TOKEN: token,
      ...(opts.snapshotsDir ? { GG_SNAP_DIR: opts.snapshotsDir } : {}),
    };

    return new Promise<DaemonEndpoint>((resolve, reject) => {
      this._log(`[daemon] starting in ${opts.workspaceRoot}: ${opts.binaryPath} ${args.join(' ')}`);
      const proc = spawn(opts.binaryPath, args, {
        cwd: opts.workspaceRoot,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this._proc = proc;

      let settled = false;
      let stdoutBuf = '';
      const stderrTail: string[] = [];

      const fail = (err: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (this._proc === proc) {
          this._proc = undefined;
        }
        try {
          proc.stdin?.end();
        } catch {
          // ignore
        }
        reject(err);
      };

      const timer = setTimeout(() => {
        fail(new Error(`Timed out waiting for gg mcp daemon to listen (${stderrTail.slice(-3).join(' | ')})`));
      }, STARTUP_TIMEOUT_MS);

      proc.stdin?.on('error', () => {
        // prevent unhandled stream error on exit
      });

      proc.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf-8');
        const lines = stdoutBuf.split('\n');
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (settled) {
            continue;
          }
          const ann = parseListeningLine(line);
          if (ann) {
            settled = true;
            clearTimeout(timer);
            const endpoint: DaemonEndpoint = {
              baseUrl: ann.baseUrl,
              mcpUrl: ann.mcpUrl,
              token,
              pid: ann.pid ?? proc.pid,
              workspaceRoot: opts.workspaceRoot,
              binaryPath: opts.binaryPath,
            };
            this._endpoint = endpoint;
            this._deduper.clear();
            this._log(`[daemon] listening at ${endpoint.mcpUrl} (pid=${endpoint.pid ?? '?'})`);
            this._emitState(endpoint);
            this._connectSse(endpoint);
            resolve(endpoint);
          }
        }
      });

      proc.stderr?.on('data', (chunk: Buffer) => {
        const lines = chunk.toString('utf-8').split('\n').filter(Boolean);
        lines.forEach((l) => this._log(`[daemon stderr] ${l}`));
        stderrTail.push(...lines);
        if (stderrTail.length > 20) {
          stderrTail.splice(0, stderrTail.length - 20);
        }
      });

      proc.on('error', (err: Error) => {
        fail(err);
      });

      proc.on('close', (code: number | null) => {
        if (!settled) {
          fail(new Error(`gg mcp exited before listening (code ${code}): ${stderrTail.slice(-3).join(' | ')}`));
          return;
        }
        if (this._proc === proc) {
          this._proc = undefined;
          this._disconnectSse();
          this._activeSessions.clear();
          this._endpoint = undefined;
          this._emitState(undefined);
        }
      });
    });
  }

  // ── Internal: SSE client with backoff reconnect ────────────────────────────

  private _connectSse(endpoint: DaemonEndpoint): void {
    this._disconnectSse();
    if (this._disposed || this._endpoint !== endpoint) {
      return;
    }

    const url = new URL(`${endpoint.baseUrl}/plugin/events`);
    this._log(`[daemon] SSE connecting to ${url.toString()}`);
    // Explicit direct agent bypasses VS Code's proxy-patched http.globalAgent for 127.0.0.1.
    const directAgent = new http.Agent({ keepAlive: false });
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        agent: directAgent,
        headers: {
          Authorization: `Bearer ${endpoint.token}`,
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
        },
      },
      (res) => {
        try {
          if (res.statusCode !== 200) {
            this._log(`[daemon] SSE HTTP ${res.statusCode} — retrying in ${this._sseBackoffMs}ms`);
            res.resume();
            this._scheduleSseReconnect(endpoint);
            return;
          }
          this._sseBackoffMs = SSE_MIN_BACKOFF_MS;
          this._log(`[daemon] SSE stream open (HTTP 200)`);
          let buf = '';
          res.on('data', (chunk: Buffer | string) => {
            try {
              buf += Buffer.isBuffer(chunk) ? chunk.toString('utf-8') : String(chunk);
              const { frames, remainder } = consumeSseChunk(buf);
              buf = remainder;
              for (const frame of frames) {
                const parsed = parsePluginEventFrame(frame);
                if (!parsed) {
                  continue;
                }
                if (parsed.kind === 'connected') {
                  this._log(`[daemon] SSE connected to ${endpoint.baseUrl}/plugin/events`);
                  continue;
                }
                if (parsed.kind === 'envelope') {
                  if (this._deduper.isDuplicate(parsed.envelope)) {
                    continue;
                  }
                  const ev = parsed.envelope.lcp.event;
                  if (ev === 'started') {
                    this._activeSessions.add(parsed.envelope.session_id);
                    this._log(`[daemon] SSE started session=${parsed.envelope.session_id} origin=${parsed.envelope.origin}`);
                  } else if (ev === 'finished' || ev === 'stopped') {
                    this._activeSessions.delete(parsed.envelope.session_id);
                    this._log(`[daemon] SSE ${ev} session=${parsed.envelope.session_id}`);
                  }
                }
                this._emitEvent(parsed);
              }
            } catch (err) {
              const stack = err instanceof Error ? (err.stack ?? err.message) : String(err);
              this._log(`[daemon] SSE data handler error: ${stack}`);
            }
          });
          res.on('end', () => {
            this._log(`[daemon] SSE stream ended — retrying in ${this._sseBackoffMs}ms`);
            this._scheduleSseReconnect(endpoint);
          });
          res.on('error', (err: Error) => {
            this._log(`[daemon] SSE response error: ${err.message} — retrying in ${this._sseBackoffMs}ms`);
            this._scheduleSseReconnect(endpoint);
          });
        } catch (err) {
          const stack = err instanceof Error ? (err.stack ?? err.message) : String(err);
          this._log(`[daemon] SSE response handler error: ${stack}`);
        }
      },
    );

    req.on('error', (err: Error) => {
      this._log(`[daemon] SSE request error: ${err.message} — retrying in ${this._sseBackoffMs}ms`);
      this._scheduleSseReconnect(endpoint);
    });
    req.end();
    this._sseReq = req;
  }

  private _scheduleSseReconnect(endpoint: DaemonEndpoint): void {
    if (this._disposed || this._endpoint !== endpoint) {
      return;
    }
    if (this._sseRetryTimer) {
      return;
    }
    const delay = this._sseBackoffMs;
    this._sseBackoffMs = Math.min(SSE_MAX_BACKOFF_MS, this._sseBackoffMs * 2);
    this._sseRetryTimer = setTimeout(() => {
      this._sseRetryTimer = undefined;
      if (!this._disposed && this._endpoint === endpoint) {
        this._connectSse(endpoint);
      }
    }, delay);
  }

  private _disconnectSse(): void {
    if (this._sseRetryTimer) {
      clearTimeout(this._sseRetryTimer);
      this._sseRetryTimer = undefined;
    }
    if (this._sseReq) {
      try {
        this._sseReq.destroy();
      } catch {
        // ignore
      }
      this._sseReq = undefined;
    }
  }

  // ── Internal: HTTP JSON POST helper ────────────────────────────────────────

  private _postJson(urlStr: string, token: string, body: unknown): Promise<Record<string, unknown>> {
    const url = new URL(urlStr);
    const payload = JSON.stringify(body);
    const directAgent = new http.Agent({ keepAlive: false });
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: url.hostname,
          port: Number(url.port),
          path: `${url.pathname}${url.search}`,
          method: 'POST',
          agent: directAgent,
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload, 'utf-8'),
          },
          timeout: 10_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf-8').trim();
            let parsed: Record<string, unknown> = {};
            if (text) {
              try {
                const raw = JSON.parse(text);
                if (raw && typeof raw === 'object') {
                  parsed = raw as Record<string, unknown>;
                }
              } catch {
                // non-JSON error body
              }
            }
            if ((res.statusCode ?? 500) >= 400) {
              const msg = typeof parsed.error === 'string'
                ? parsed.error
                : (typeof parsed.message === 'string' ? parsed.message : (text || `HTTP ${res.statusCode}`));
              reject(new Error(msg));
              return;
            }
            resolve(parsed);
          });
        },
      );
      req.on('timeout', () => {
        req.destroy(new Error('Daemon request timed out'));
      });
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
  }

  private _emitEvent(ev: PluginBridgeEvent): void {
    for (const listener of this._eventListeners) {
      try {
        listener(ev);
      } catch (err) {
        const stack = err instanceof Error ? (err.stack ?? err.message) : String(err);
        this._log(`[daemon] SSE listener error: ${stack}`);
      }
    }
  }

  private _emitState(endpoint: DaemonEndpoint | undefined): void {
    for (const listener of this._stateListeners) {
      listener(endpoint);
    }
  }
}
