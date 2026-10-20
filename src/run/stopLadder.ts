// ─────────────────────────────────────────────────────────────────────────────
// The stop ladder for one run — a small state machine with no process, timer or
// clock of its own, so every rung is unit-testable with a fake clock.
//
//  click 1  ─ gg advertised `control.stop` and the command was written
//            └► awaitingAck ──ack within ackTimeoutMs──► finalizing  (never auto-killed)
//                  │ no ack in time, or the write failed
//                  ▼
//             signalled: SIGINT, then SIGTERM after gracefulStopTimeoutMs
//           ─ otherwise (legacy binary, `capabilities: []`, before `started`,
//             stdin dead): straight to signalled
//
//  click 2  ─ at least forceGuardMs after click 1, in any phase ─► SIGKILL
//            (a click inside the guard is a double-click and does nothing)
//
// Why no automatic kill once gg has acked: the ack is sent before any work, so a
// missing ack means "unresponsive", whereas a slow finalize means "writing the
// snapshot" — and killing that is the one thing a clean stop exists to avoid.
// ─────────────────────────────────────────────────────────────────────────────

/**
 *  - `awaitingAck`: `stop` written, waiting for gg's immediate ack.
 *  - `finalizing`: gg acked; it is flushing the snapshot (never auto-killed).
 *  - `signalled`: fell back to signals (legacy binary, missing ack, or dead stdin).
 */
export type StopPhase = 'awaitingAck' | 'finalizing' | 'signalled';

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

export const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  now: () => Date.now(),
};

export interface StopLadderConfig {
  /** How long to wait for gg's `ack` of `stop`. */
  ackTimeoutMs: number;
  /** After SIGINT, how long before escalating to SIGTERM. */
  gracefulStopTimeoutMs: number;
  /** A second click sooner than this after the first is treated as a double-click. */
  forceGuardMs: number;
}

export const DEFAULT_STOP_LADDER_CONFIG: StopLadderConfig = {
  ackTimeoutMs: 2500,
  gracefulStopTimeoutMs: 3000,
  forceGuardMs: 1000,
};

export interface StopLadderHost {
  /** Try to write `stop` to gg. `false` = it could not be sent (not advertised, stdin gone, already winding down). */
  sendStop(): boolean;
  signal(signal: 'SIGINT' | 'SIGTERM' | 'SIGKILL'): void;
  phaseChanged(phase: StopPhase): void;
}

export type StopRequestOutcome =
  /** First click: the ladder has started. */
  | 'started'
  /** A second click inside the double-click guard: nothing happened. */
  | 'ignored'
  /** A later click: the process was sent SIGKILL. */
  | 'forced';

type State = 'idle' | StopPhase | 'forced' | 'done';

export class StopLadder {
  private _state: State = 'idle';
  private _firstClickAt = 0;
  private _timer: unknown;

  constructor(
    private readonly host: StopLadderHost,
    private readonly timers: Timers = realTimers,
    private readonly config: StopLadderConfig = DEFAULT_STOP_LADDER_CONFIG,
  ) {}

  get phase(): StopPhase | undefined {
    return this._state === 'awaitingAck' || this._state === 'finalizing' || this._state === 'signalled'
      ? this._state
      : undefined;
  }

  /** The user pressed Stop (or Force Stop). */
  request(): StopRequestOutcome | undefined {
    if (this._state === 'done') {
      return undefined; // the run already ended on its own
    }
    if (this._state === 'idle') {
      this._firstClickAt = this.timers.now();
      if (this.host.sendStop()) {
        this._enter('awaitingAck');
        this._arm(this.config.ackTimeoutMs, () => this._fallBackToSignals());
      } else {
        this._fallBackToSignals();
      }
      return 'started';
    }
    if (this.timers.now() - this._firstClickAt < this.config.forceGuardMs) {
      return 'ignored';
    }
    this._clearTimer();
    this._state = 'forced';
    this.host.signal('SIGKILL');
    return 'forced';
  }

  /**
   * Winds a run down without waiting for it (a newer run replaced it, or the
   * extension is shutting down): SIGINT, then SIGTERM. No-op once any stop is
   * already under way.
   */
  signalOnly(): void {
    if (this._state === 'idle') {
      this._fallBackToSignals(false);
    }
  }

  /** gg acked the `stop` command. */
  onAck(): void {
    if (this._state === 'awaitingAck') {
      this._clearTimer();
      this._enter('finalizing');
    }
    // After a signal fallback or a force, a late ack changes nothing.
  }

  /** The `stop` line could not be written. */
  onStopWriteFailed(): void {
    if (this._state === 'awaitingAck') {
      this._fallBackToSignals();
    }
  }

  /** The run is over (terminal event or process exit): cancel everything. */
  dispose(): void {
    this._clearTimer();
    this._state = 'done';
  }

  private _fallBackToSignals(announce = true): void {
    this._clearTimer();
    this.host.signal('SIGINT');
    this._state = 'signalled';
    if (announce) {
      this.host.phaseChanged('signalled');
    }
    this._arm(this.config.gracefulStopTimeoutMs, () => this.host.signal('SIGTERM'));
  }

  private _enter(phase: StopPhase): void {
    this._state = phase;
    this.host.phaseChanged(phase);
  }

  private _arm(ms: number, fn: () => void): void {
    this._clearTimer();
    this._timer = this.timers.setTimeout(fn, ms);
  }

  private _clearTimer(): void {
    if (this._timer !== undefined) {
      this.timers.clearTimeout(this._timer);
      this._timer = undefined;
    }
  }
}
