import { ChildProcess, spawn } from 'child_process';

import { BiasTracker } from './biasTracker';
import {
  CommandIdGenerator,
  ControlCommandName,
  encodeAutopilotStart,
  encodeAutopilotStop,
  encodeBias,
  encodeHold,
  encodeMark,
  encodeRelease,
  encodeStop,
  exceedsLineLimit,
  isValidBiasAmount,
  isValidHoldRps,
  isValidMarkLabel,
} from './controlCommands';
import { DEFAULT_STOP_LADDER_CONFIG, realTimers, StopLadder, type StopPhase, type StopRequestOutcome, type Timers } from './stopLadder';

export type { StopPhase } from './stopLadder';

// ─────────────────────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A `gg --headless --reporter json` NDJSON line. All fields besides `time`/`event` are optional.
 *
 * gg's non-heartbeat events (`ack`, `mark`, `error`, `stopped`, ...) are
 * serialized from the same struct, so they also carry zeroed metric fields
 * (`target_rps: 0`, `stage: 0`, ...). Consumers must only read metrics from
 * `heartbeat` (and final totals from `stopped`/`finished`).
 */
export interface HeartbeatAutopilotInfo {
  mode: string;
  state: string;
}

export interface HeartbeatWindowHealth {
  seconds: number;
  p99_ms: number;
  error_rate: number;
  samples: number;
  capped?: boolean;
}

export interface HeartbeatErrorCodeCount {
  code: number;
  n: number;
}

export interface HeartbeatErrorEndpointCount {
  endpoint: string;
  n: number;
  code?: number;
  kind: string;
}

export interface HeartbeatErrorMix {
  window_s: number;
  sampled: number;
  transport: number;
  http_4xx: number;
  http_5xx: number;
  extract: number;
  top_codes?: HeartbeatErrorCodeCount[];
  capped: boolean;
  top_endpoints?: HeartbeatErrorEndpointCount[];
}

export interface HeartbeatPayload {
  time: string;
  event: 'started' | 'heartbeat' | 'finished' | 'interrupted' | 'snap' | 'error' | 'ack' | 'mark' | 'stopped' | 'autopilot';
  stage?: number;
  total_stages?: number;
  stages?: HeartbeatStageInfo[];
  profile?: string;
  profile_scale?: number;
  target_rps?: number;
  actual_rps?: number;
  total_requests?: number;
  success_count?: number;
  failure_count?: number;
  error_rate?: number;
  p50_ms?: number;
  p95_ms?: number;
  p99_ms?: number;
  message?: string;

  // ── Live Control Protocol (gg v1.3+) ──────────────────────────────────────
  /** `started` only. Absent on pre-1.3 binaries. */
  protocol_version?: number;
  /**
   * `started` only. `undefined` = pre-1.3 binary; `[]` = `--control none`.
   * The distinction is meaningful — never default this to `[]`.
   */
  capabilities?: string[];
  /** Cumulative bias: on every `heartbeat` (`0` is real) and on bias `ack`. `undefined` ≠ `0`. */
  bias?: number;
  /** Echo of the command's `id` on `ack` / `mark` / command `error`. */
  id?: string;
  /** Which command an `ack` / command `error` refers to. Not set on `mark`. */
  command?: string;
  /** `mark` only. */
  label?: string;
  /** Seconds since run start on gg's clock (on `mark`, `heartbeat`, and `ack`; note: `autopilot` events use autopilot-relative `elapsed_s`). */
  elapsed_s?: number;
  /** `error` only (command errors) or `autopilot` events: e.g. `parse_error` | `unknown_command` | `invalid_argument` | `autopilot_active`. Fatal errors have none. */
  reason?: string;

  // ── Live Control Protocol (gg v1.5+) ──────────────────────────────────────
  /** `mark` only: true when gg clamped a caller-supplied `elapsed_s` to `[0, now]`. */
  clamped?: boolean;
  /** Event origin (`"user"` | `"agent"` | `"autopilot"`). */
  source?: string;
  /** Active rate hold in RPS (`heartbeat`, hold `ack`, and `autopilot` events while held). */
  hold_rps?: number;
  /** `heartbeat` only: active autopilot summary. */
  autopilot?: HeartbeatAutopilotInfo;
  /** `autopilot` / `ack` / `stopped` / `finished` events: autopilot mode (`"slo-guard"` | `"find-ceiling"`). */
  mode?: string;
  /** `autopilot` / `ack` events: autopilot state (`"watching"` | `"holding"` | `"ramping"` | ...). */
  state?: string;
  /** `autopilot` / `stopped` / `finished` events: final autopilot outcome. */
  outcome?: string;
  /** `autopilot` / `stopped` / `finished` events: discovered ceiling RPS (`find-ceiling`). */
  ceiling_rps?: number;
  /** `heartbeat` only: rolling health window. */
  window?: HeartbeatWindowHealth;
  /** `heartbeat` only: rolling error breakdown (absent while nothing fails). */
  error_mix?: HeartbeatErrorMix;
}

/** Capability strings advertised in `started.capabilities`. */
export const CONTROL_CAPABILITY = {
  bias: 'control.bias',
  mark: 'control.mark',
  markElapsed: 'control.mark.elapsed',
  stop: 'control.stop',
  hold: 'control.hold',
  autopilot: 'control.autopilot',
} as const;

/** True for an LCP command error (`error` with a `reason`) — the run keeps going. */
export function isCommandError(payload: HeartbeatPayload): boolean {
  return payload.event === 'error' && typeof payload.reason === 'string' && payload.reason.length > 0;
}

/**
 * True when the stream is over: `finished`, `stopped`, or a *fatal* `error`
 * (no `reason`). `interrupted` is not terminal on its own — gg follows it
 * with `finished`.
 */
export function isTerminal(payload: HeartbeatPayload): boolean {
  switch (payload.event) {
    case 'finished':
    case 'stopped':
      return true;
    case 'error':
      return !isCommandError(payload);
    default:
      return false;
  }
}

export interface HeartbeatStageInfo {
  name?: string;
  duration_seconds?: number;
  target_rps?: number;
}

export interface RunExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Last ~20 lines of stderr — useful for surfacing a crash reason alongside a non-zero exit. */
  stderrTail: string[];
  /**
   * True when the user asked for this run to stop (Stop or Force Stop was
   * pressed while it was live). Such a run can still exit 0 — a clean stop does
   * — but it was cut short, not completed.
   */
  stopRequested: boolean;
}

/** Emitted by {@link GgRunner} (or {@link DaemonRunController}) right before a run starts. */
export interface RunStartingInfo {
  /** The binary as passed to `start()` — an absolute path, or a bare name resolved via PATH. */
  binaryPath: string;
  /** Initiator of the run (`'user'` default, `'agent'` for adopted AI agent runs). */
  origin?: 'user' | 'agent';
  /** True when the run is routed through the shared `gg mcp` daemon. */
  viaDaemon?: boolean;
  /** Initial `Allow AI Steer` state for daemon-routed user runs. */
  allowAgentSteer?: boolean;
}

export interface AutopilotStartOptions {
  mode: string;
  maxP99Ms?: number;
  maxErrorRate?: number;
}

/** A control command that could not be delivered to gg (stdin closed or broken). It never reached gg, so no reply will come. */
export interface ControlCommandFailure {
  id: string;
  command: ControlCommandName;
  error: Error;
}

export type Unsubscribe = () => void;

// ─────────────────────────────────────────────────────────────────────────────
// Internal: minimal typed pub/sub (deliberately not Node's EventEmitter —
// gg's own heartbeat `event` field can be the literal string "error", and
// EventEmitter treats an 'error' event with no listeners as fatal).
// ─────────────────────────────────────────────────────────────────────────────

class SimpleEmitter<T> {
  private readonly listeners = new Set<(value: T) => void>();

  on(listener: (value: T) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(value: T): void {
    for (const listener of this.listeners) {
      listener(value);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Stdout line buffering — pure, exported for direct unit testing.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Splits accumulated stdout text into complete lines, parsing each as a
 * heartbeat JSON payload. Non-JSON lines (stray text, partial writes) and
 * JSON lines without a string `event` field are silently skipped. The final
 * element of `buffer` after the last `\n` is returned as `remainder` so
 * callers can prepend it to the next chunk — gg's writes don't align with
 * any particular chunk boundary.
 */
export function consumeHeartbeatLines(buffer: string): { payloads: HeartbeatPayload[]; remainder: string } {
  const lines = buffer.split('\n');
  const remainder = lines.pop() ?? '';

  const payloads: HeartbeatPayload[] = [];
  for (const line of lines) {
    const payload = parseHeartbeatLine(line);
    if (payload) {
      payloads.push(payload);
    }
  }
  return { payloads, remainder };
}

function parseHeartbeatLine(line: string): HeartbeatPayload | undefined {
  const trimmed = line.trim();
  if (!trimmed) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }

  if (!parsed || typeof parsed !== 'object' || typeof (parsed as Record<string, unknown>).event !== 'string') {
    return undefined;
  }
  return parsed as HeartbeatPayload;
}

// ─────────────────────────────────────────────────────────────────────────────
// GgRunner
// ─────────────────────────────────────────────────────────────────────────────

export interface GgRunnerOptions {
  /** After SIGINT, how long before escalating to SIGTERM. Default 3000. */
  gracefulStopTimeoutMs?: number;
  /** How long to wait for gg to ack a clean `stop` before falling back to signals. Default 2500. */
  ackTimeoutMs?: number;
  /** A second Stop click sooner than this after the first is ignored as a double-click. Default 1000. */
  forceGuardMs?: number;
  /** Timer/clock source for the stop ladder — injectable so tests can drive it with a fake clock. */
  timers?: Timers;
}

/**
 * Everything that belongs to one spawned process. All handlers and timers
 * close over their own session, so a process that has been replaced by a
 * newer run can never act on (or report as) that newer run.
 */
interface RunSession {
  readonly proc: ChildProcess;
  readonly ids: CommandIdGenerator;
  /** Commands written to gg and not yet answered (or failed), by id. */
  readonly pending: Map<string, ControlCommandName>;
  /** All command ids sent by this runner during this session (for `ownsCommand`). */
  readonly ownedIds: Set<string>;
  /** gg's bias plus the deltas still awaiting a reply. */
  readonly bias: BiasTracker;
  /** From the `started` handshake: `undefined` until then, and for pre-1.3 binaries. */
  capabilities?: string[];
  /** Set once a stop was requested (command or signal) or the stream ended: further control commands are pointless and dropped. */
  winding: boolean;
  /** Set when stdin errored/closed; nothing more is written. */
  stdinBroken: boolean;
  /** The stop ladder for *this* process; its timers only ever signal this process. */
  readonly ladder: StopLadder;
  /** A terminal event arrived: the process is exiting by itself and needs no stopping. */
  ended: boolean;
  /** The user pressed Stop (or Force Stop) while this run was live. */
  stopRequested: boolean;
  /** Set once a newer `start()` has taken over; a superseded session reports nothing. */
  superseded: boolean;
}

/**
 * Runs `gg` headlessly (never via a terminal/TUI — the interactive TUI approach
 * was tried and caused IDE CPU/crash regressions) and streams parsed heartbeat
 * events to subscribers.
 *
 * Enforces a single active run: calling `start()` while a process is already
 * running stops it first, mirroring the JetBrains plugin's one-`activeHandler`
 * model. The outgoing process is still wound down (it keeps its own kill
 * timer) but is *superseded*: its remaining output, spawn error and exit are
 * dropped rather than delivered as if they belonged to the new run. No vscode
 * dependency, so it's directly unit-testable by spawning a throwaway
 * `node -e <script>` process in place of `gg`.
 */
export class GgRunner {
  private static readonly STDERR_TAIL_LIMIT = 20;

  private readonly _heartbeat = new SimpleEmitter<HeartbeatPayload>();
  private readonly _exit = new SimpleEmitter<RunExitInfo>();
  private readonly _spawnError = new SimpleEmitter<Error>();
  private readonly _starting = new SimpleEmitter<RunStartingInfo>();
  private readonly _commandFailed = new SimpleEmitter<ControlCommandFailure>();
  private readonly _stopPhase = new SimpleEmitter<StopPhase>();
  private readonly _timers: Timers;
  private readonly _ladderConfig: typeof DEFAULT_STOP_LADDER_CONFIG;

  private _session: RunSession | undefined;

  constructor(options: GgRunnerOptions = {}) {
    this._timers = options.timers ?? realTimers;
    this._ladderConfig = {
      ackTimeoutMs: options.ackTimeoutMs ?? DEFAULT_STOP_LADDER_CONFIG.ackTimeoutMs,
      gracefulStopTimeoutMs: options.gracefulStopTimeoutMs ?? DEFAULT_STOP_LADDER_CONFIG.gracefulStopTimeoutMs,
      forceGuardMs: options.forceGuardMs ?? DEFAULT_STOP_LADDER_CONFIG.forceGuardMs,
    };
  }

  get isRunning(): boolean {
    return this._session !== undefined;
  }

  /**
   * The bias to display: gg's last cumulative value plus deltas sent but not yet
   * answered, so a click shows up instantly yet always converges to gg's own
   * number. `undefined` when there is no live run or gg doesn't take bias commands.
   */
  get displayedBias(): number | undefined {
    const session = this._session;
    if (!session || session.superseded || !session.capabilities?.includes(CONTROL_CAPABILITY.bias)) {
      return undefined;
    }
    return session.bias.displayed;
  }

  /** Control commands written to gg that have not been answered yet (diagnostics/tests). */
  get pendingCommandCount(): number {
    return this._session?.pending.size ?? 0;
  }

  /** The current run's advertised control capabilities (`undefined` before `started` or on a pre-1.3 binary). */
  get capabilities(): readonly string[] | undefined {
    return this._session?.capabilities;
  }

  /** True when `id` was issued by this runner during the current run session. */
  ownsCommand(id: string | undefined): boolean {
    return id !== undefined && (this._session?.ownedIds.has(id) ?? false);
  }

  /** Fires synchronously at the start of every `start()`, after any previous run was asked to stop and before the new process spawns. */
  onStarting(listener: (info: RunStartingInfo) => void): Unsubscribe {
    return this._starting.on(listener);
  }

  onHeartbeat(listener: (payload: HeartbeatPayload) => void): Unsubscribe {
    return this._heartbeat.on(listener);
  }

  onExit(listener: (info: RunExitInfo) => void): Unsubscribe {
    return this._exit.on(listener);
  }

  onSpawnError(listener: (err: Error) => void): Unsubscribe {
    return this._spawnError.on(listener);
  }

  /** Fires when a command accepted by `sendBias`/`sendMark`/`sendStop` turns out not to have been written (broken stdin). */
  onCommandFailed(listener: (failure: ControlCommandFailure) => void): Unsubscribe {
    return this._commandFailed.on(listener);
  }

  /** Fires as the user-requested stop moves through its phases (`awaitingAck` → `finalizing`, or → `signalled`). */
  onStopPhase(listener: (phase: StopPhase) => void): Unsubscribe {
    return this._stopPhase.on(listener);
  }

  /** Starts a new headless run, winding down any currently-active one first (signals only: a replaced run is not waited for). */
  start(binaryPath: string, args: string[]): void {
    const outgoing = this._session;
    if (outgoing) {
      this._windDown(outgoing);
      outgoing.superseded = true;
    }
    this._starting.emit({ binaryPath });

    const proc = spawn(binaryPath, args);
    const session: RunSession = {
      proc,
      ids: new CommandIdGenerator(),
      pending: new Map(),
      ownedIds: new Set(),
      bias: new BiasTracker(),
      winding: false,
      stdinBroken: false,
      ended: false,
      stopRequested: false,
      superseded: false,
      ladder: new StopLadder(
        {
          sendStop: () => this._sendStopFor(session),
          signal: (sig) => {
            session.winding = true;
            this._signal(session, sig);
          },
          phaseChanged: (phase) => {
            if (!session.superseded) {
              this._stopPhase.emit(phase);
            }
          },
        },
        this._timers,
        this._ladderConfig,
      ),
    };
    this._session = session;

    // Buffers are per-process closures (not `this` fields), like the session
    // itself, so a stale process can never pollute the run that replaced it.
    let stdoutBuffer = '';
    const stderrLines: string[] = [];

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (session.superseded) {
        return;
      }
      stdoutBuffer += chunk.toString('utf-8');
      const { payloads, remainder } = consumeHeartbeatLines(stdoutBuffer);
      stdoutBuffer = remainder;
      payloads.forEach((p) => this._dispatch(session, p));
    });

    // A write to a process that has gone away surfaces here, asynchronously — not as
    // an exception from write(). Without a listener it would be an unhandled
    // 'error' event on the stream and take the extension host down with it.
    proc.stdin?.on('error', () => {
      session.stdinBroken = true;
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      const lines = chunk.toString('utf-8').split('\n').filter((l) => l.length > 0);
      stderrLines.push(...lines);
      if (stderrLines.length > GgRunner.STDERR_TAIL_LIMIT) {
        stderrLines.splice(0, stderrLines.length - GgRunner.STDERR_TAIL_LIMIT);
      }
    });

    proc.on('error', (err: Error) => {
      session.ladder.dispose();
      if (this._session === session) {
        this._session = undefined;
      }
      if (!session.superseded) {
        this._spawnError.emit(err);
      }
    });

    proc.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      // Always release this process's own timers, whoever owns the runner now.
      session.ladder.dispose();
      session.pending.clear();
      session.bias.clear();
      if (this._session === session) {
        this._session = undefined;
      }
      if (session.superseded) {
        return;
      }
      if (stdoutBuffer.trim()) {
        const { payloads } = consumeHeartbeatLines(`${stdoutBuffer}\n`);
        payloads.forEach((p) => this._dispatch(session, p));
      }
      this._exit.emit({ code, signal, stderrTail: stderrLines, stopRequested: session.stopRequested });
    });
  }

  /**
   * The user pressed Stop (or Force Stop). Safe to call when nothing is running.
   *
   *  - First call: if gg advertised `control.stop`, ask it to stop cleanly
   *    (it flushes the snapshot and exits 0). If it doesn't ack within
   *    {@link GgRunnerOptions.ackTimeoutMs}, or stdin is dead, or it is a
   *    legacy binary, fall back to SIGINT then SIGTERM. Once gg has acked,
   *    it is never killed automatically — it may be writing the snapshot.
   *  - A later call (at least {@link GgRunnerOptions.forceGuardMs} after the first):
   *    SIGKILL. Sooner than that is a double-click and does nothing.
   *
   * Phase changes are reported through {@link onStopPhase}.
   *
   * Note: Windows has no real POSIX signal delivery, so the signal rungs
   * terminate the process outright there; the `stop` command is what lets a
   * Windows run end cleanly.
   */
  stop(): StopRequestOutcome | undefined {
    const session = this._session;
    if (!session || session.superseded || session.ended) {
      return undefined; // nothing to stop, or it is already finishing by itself
    }
    session.stopRequested = true;
    return session.ladder.request();
  }

  // ── Live control (stdin) ───────────────────────────────────────────────────

  /**
   * Nudges the target rate by `amount` (signed, non-zero integer). Returns the
   * command id, or `undefined` if nothing was sent: no live run, gg did not
   * advertise `control.bias`, the run is winding down, stdin is gone, or the
   * amount is invalid. gg's `ack` (or `error`) reply carries the same id.
   */
  sendBias(amount: number): string | undefined {
    if (!isValidBiasAmount(amount)) {
      return undefined;
    }
    return this._send('bias', CONTROL_CAPABILITY.bias, (id) => encodeBias(id, amount), false, amount);
  }

  /**
   * Sends the delta that brings the *displayed* bias back to 0 (including
   * deltas still in flight). `undefined` if the display is already 0 — gg
   * rejects an `amount` of 0, so that is never sent — or if bias can't be sent.
   */
  resetBias(): string | undefined {
    const displayed = this.displayedBias;
    if (displayed === undefined || displayed === 0) {
      return undefined;
    }
    return this.sendBias(-displayed);
  }

  /**
   * Drops a labeled marker into the run. When `elapsedS` is provided and gg
   * advertised `control.mark.elapsed`, it is included on the wire so the mark
   * lands at click time rather than submit time (omitted cleanly on v1.3.0).
   * Returns the command id, or `undefined` if nothing was sent (see {@link sendBias}; also blank or oversized labels).
   */
  sendMark(label: string, elapsedS?: number): string | undefined {
    if (!isValidMarkLabel(label)) {
      return undefined;
    }
    const wireElapsed = this._session?.capabilities?.includes(CONTROL_CAPABILITY.markElapsed) ? elapsedS : undefined;
    return this._send('mark', CONTROL_CAPABILITY.mark, (id) => encodeMark(id, label, wireElapsed));
  }

  /**
   * Asks gg to end the run cleanly (it flushes the snapshot and emits `stopped`).
   * Returns the command id, or `undefined` if nothing was sent. Only the first
   * call goes out; it also blocks further bias/mark commands.
   */
  sendStop(): string | undefined {
    return this._send('stop', CONTROL_CAPABILITY.stop, (id) => encodeStop(id), true);
  }

  /** Holds the target rate at `rps` (positive integer >= 1). Requires `control.hold`. */
  sendHold(rps: number): string | undefined {
    if (!isValidHoldRps(rps)) {
      return undefined;
    }
    return this._send('hold', CONTROL_CAPABILITY.hold, (id) => encodeHold(id, rps));
  }

  /** Releases an active rate hold. Requires `control.hold`. */
  sendRelease(): string | undefined {
    return this._send('release', CONTROL_CAPABILITY.hold, (id) => encodeRelease(id));
  }

  /** Starts built-in autopilot mid-run (e.g. `slo-guard`). Requires `control.autopilot`. */
  sendAutopilotStart(opts: AutopilotStartOptions): string | undefined {
    if (!opts.mode?.trim()) {
      return undefined;
    }
    return this._send('autopilot', CONTROL_CAPABILITY.autopilot, (id) =>
      encodeAutopilotStart(id, opts.mode, opts.maxP99Ms, opts.maxErrorRate),
    );
  }

  /** Stops an active built-in autopilot (the current hold stays until released). Requires `control.autopilot`. */
  sendAutopilotStop(): string | undefined {
    return this._send('autopilot', CONTROL_CAPABILITY.autopilot, (id) => encodeAutopilotStop(id));
  }

  /** Routes one parsed event to subscribers, first updating what the session itself needs to know. */
  private _dispatch(session: RunSession, payload: HeartbeatPayload): void {
    if (payload.event === 'started') {
      session.capabilities = payload.capabilities;
    }
    if (isTerminal(payload) || payload.event === 'interrupted') {
      session.winding = true;
    }
    if (isTerminal(payload)) {
      // The process is exiting on its own; there is nothing left to stop.
      session.ended = true;
      session.ladder.dispose();
    }
    this._correlate(session, payload);
    this._heartbeat.emit(payload);
  }

  /**
   * Pairs gg's replies with the commands we sent (by `id`) and keeps the bias
   * tracker in step. Runs before subscribers see the event, so by the time they
   * read {@link displayedBias} it already reflects this event.
   */
  private _correlate(session: RunSession, payload: HeartbeatPayload): void {
    switch (payload.event) {
      case 'heartbeat':
        if (typeof payload.bias === 'number') {
          session.bias.heartbeat(payload.bias);
        }
        break;
      case 'ack':
        if (payload.id !== undefined) {
          session.pending.delete(payload.id);
        }
        if (payload.command === 'stop') {
          session.ladder.onAck();
        }
        if (payload.command === 'bias' && typeof payload.bias === 'number') {
          session.bias.ack(payload.id, payload.bias);
        }
        break;
      case 'mark':
        if (payload.id !== undefined) {
          session.pending.delete(payload.id);
        }
        break;
      case 'error':
        // A command error with no id (e.g. parse_error) cannot be tied to one of ours.
        if (isCommandError(payload) && payload.id !== undefined) {
          session.pending.delete(payload.id);
          session.bias.dropped(payload.id);
        }
        break;
      default:
        break;
    }
  }

  private _send(
    command: ControlCommandName,
    capability: string,
    encode: (id: string) => string,
    isStop = false,
    biasDelta?: number,
  ): string | undefined {
    const session = this._session;
    if (
      !session || session.superseded || session.winding || session.stdinBroken
      || !session.capabilities?.includes(capability)
    ) {
      return undefined;
    }
    const stdin = session.proc.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded || !stdin.writable) {
      return undefined;
    }

    const id = session.ids.next(command);
    const line = encode(id);
    if (exceedsLineLimit(line)) {
      return undefined;
    }

    if (isStop) {
      session.winding = true;
    }
    session.pending.set(id, command);
    session.ownedIds.add(id);
    if (biasDelta !== undefined) {
      session.bias.sent(id, biasDelta);
    }
    // Writes on one stream are delivered in call order, so click order == wire order.
    stdin.write(line, (err?: Error | null) => {
      if (err) {
        session.stdinBroken = true;
        session.pending.delete(id);
        session.bias.dropped(id);
        if (command === 'stop') {
          session.ladder.onStopWriteFailed();
        }
        if (!session.superseded) {
          this._commandFailed.emit({ id, command, error: err });
        }
      }
    });
    return id;
  }

  /** Duck-typed `vscode.Disposable` (this module deliberately has no vscode dependency). Winds the run down with signals; does not wait for it. */
  dispose(): void {
    const session = this._session;
    if (session) {
      this._windDown(session);
    }
  }

  /** SIGINT then SIGTERM, without asking gg to stop cleanly and without waiting for it. */
  private _windDown(session: RunSession): void {
    if (!session.ended) {
      session.winding = true;
      session.ladder.signalOnly();
    }
  }

  /** Writes `stop` for the ladder. `false` when it could not be sent. */
  private _sendStopFor(session: RunSession): boolean {
    if (this._session !== session) {
      return false;
    }
    return this.sendStop() !== undefined;
  }

  /**
   * Signals only a process that was actually spawned. For a spawn that failed
   * (e.g. ENOENT) the child has no pid yet but its handle still exists, and
   * `kill()` on it reaches `kill(0, sig)` — which signals this whole process
   * group (the extension host included) instead of nothing.
   */
  private _signal(session: RunSession, signal: NodeJS.Signals): void {
    if (session.proc.pid === undefined) {
      return;
    }
    session.proc.kill(signal);
  }
}
