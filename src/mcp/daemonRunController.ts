// ─────────────────────────────────────────────────────────────────────────────
// Unified RunController that bridges `GgRunner` (direct mode) and
// `GgMcpDaemonService` (Model A shared daemon `/plugin/*` bridge).
//
// Responsibilities:
//  - Routes user runs through `/plugin/start` when opted in (`gg.daemon.routeUserRuns`),
//    falling back cleanly to direct `GgRunner` on `gg < 1.5.0` or daemon failure.
//  - Adopts `origin: "agent"` runs streamed from `/plugin/events` into `RunPanel`.
//  - Queues up to 300 events if an agent run arrives while a user run is live,
//    never clobbering the live user run, and adopts when the user run ends.
//  - Sends explicit `session_id` on every `/plugin/control` POST and tracks
//    owned command ids (`ownsCommand`).
//  - Fires `onDaemonSnapEvent` on terminal daemon events (`snap`, `finished`, `stopped`).
//
// Zero vscode dependencies — directly unit-testable.
// ─────────────────────────────────────────────────────────────────────────────

import { BiasTracker } from '../run/biasTracker';
import {
  CommandIdGenerator,
  type ControlCommandName,
  isValidBiasAmount,
  isValidHoldRps,
  isValidMarkLabel,
} from '../run/controlCommands';
import type { RunController } from '../run/runController';
import {
  type AutopilotStartOptions,
  CONTROL_CAPABILITY,
  type ControlCommandFailure,
  type GgRunner,
  type HeartbeatPayload,
  isCommandError,
  isTerminal,
  type RunExitInfo,
  type RunStartingInfo,
  type StopPhase,
  type Unsubscribe,
} from '../run/runner';
import type { StopRequestOutcome } from '../run/stopLadder';
import type { DaemonBridge, DaemonStartOptions } from './daemonService';
import type { PluginBridgeEvent, PluginEnvelope, PluginOrigin } from './pluginEvents';
import type { PluginStartRequest } from './startRequest';

export const MAX_QUEUED_AGENT_EVENTS = 300;

interface DaemonSessionState {
  readonly sessionId: string;
  readonly origin: PluginOrigin;
  readonly ids: CommandIdGenerator;
  readonly ownedIds: Set<string>;
  readonly bias: BiasTracker;
  capabilities?: string[];
  winding: boolean;
  ended: boolean;
  stopRequested: boolean;
  allowAgentSteer: boolean;
}

interface QueuedAgentRun {
  readonly sessionId: string;
  readonly envelopes: PluginEnvelope[];
  notified: boolean;
}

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

export class DaemonRunController implements RunController {
  private readonly _starting = new SimpleEmitter<RunStartingInfo>();
  private readonly _heartbeat = new SimpleEmitter<HeartbeatPayload>();
  private readonly _exit = new SimpleEmitter<RunExitInfo>();
  private readonly _spawnError = new SimpleEmitter<Error>();
  private readonly _commandFailed = new SimpleEmitter<ControlCommandFailure>();
  private readonly _stopPhase = new SimpleEmitter<StopPhase>();
  private readonly _daemonSnap = new SimpleEmitter<{ sessionId: string; event: string }>();
  private readonly _agentQueued = new SimpleEmitter<{ sessionId: string }>();

  private readonly _unsubs: Unsubscribe[] = [];
  private _daemonSession: DaemonSessionState | undefined;
  private _queuedAgent: QueuedAgentRun | undefined;

  constructor(
    private readonly directRunner: GgRunner,
    private readonly daemon: DaemonBridge,
  ) {
    this._unsubs.push(
      directRunner.onStarting((info) => {
        // Direct run takes precedence over any ended daemon session.
        this._daemonSession = undefined;
        this._starting.emit({ ...info, origin: info.origin ?? 'user', viaDaemon: false });
      }),
      directRunner.onHeartbeat((p) => {
        if (!this._daemonSession) {
          this._heartbeat.emit(p);
        }
      }),
      directRunner.onExit((info) => {
        if (!this._daemonSession) {
          this._exit.emit(info);
          this._drainQueuedAgentRun();
        }
      }),
      directRunner.onSpawnError((err) => {
        if (!this._daemonSession) {
          this._spawnError.emit(err);
        }
      }),
      directRunner.onCommandFailed((f) => {
        if (!this._daemonSession) {
          this._commandFailed.emit(f);
        }
      }),
      directRunner.onStopPhase((p) => {
        if (!this._daemonSession) {
          this._stopPhase.emit(p);
        }
      }),
      daemon.onEvent((ev) => this._onDaemonEvent(ev)),
    );
  }

  dispose(): void {
    this._unsubs.forEach((u) => u());
    this._unsubs.length = 0;
  }

  // ── RunController properties ───────────────────────────────────────────────

  get isRunning(): boolean {
    return (this._daemonSession !== undefined && !this._daemonSession.ended) || this.directRunner.isRunning;
  }

  get activeSessionId(): string | undefined {
    return this._daemonSession?.sessionId;
  }

  get displayedBias(): number | undefined {
    const ds = this._daemonSession;
    if (ds) {
      if (ds.ended || !ds.capabilities?.includes(CONTROL_CAPABILITY.bias)) {
        return undefined;
      }
      return ds.bias.displayed;
    }
    return this.directRunner.displayedBias;
  }

  get capabilities(): readonly string[] | undefined {
    if (this._daemonSession) {
      return this._daemonSession.capabilities;
    }
    return this.directRunner.capabilities;
  }

  ownsCommand(id: string | undefined): boolean {
    if (id === undefined) {
      return false;
    }
    if (this._daemonSession) {
      return this._daemonSession.ownedIds.has(id);
    }
    return this.directRunner.ownsCommand(id);
  }

  // ── Events ─────────────────────────────────────────────────────────────────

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

  onCommandFailed(listener: (failure: ControlCommandFailure) => void): Unsubscribe {
    return this._commandFailed.on(listener);
  }

  onStopPhase(listener: (phase: StopPhase) => void): Unsubscribe {
    return this._stopPhase.on(listener);
  }

  /** Fires on daemon `snap`, `finished`, or `stopped` events so the Snaps tree refreshes. */
  onDaemonSnapEvent(listener: (info: { sessionId: string; event: string }) => void): Unsubscribe {
    return this._daemonSnap.on(listener);
  }

  /** Fires when an AI agent run arrives while a user run is still live and is queued. */
  onAgentRunQueued(listener: (info: { sessionId: string }) => void): Unsubscribe {
    return this._agentQueued.on(listener);
  }

  // ── Starting runs ──────────────────────────────────────────────────────────

  /** Direct mode pass-through (identical to `GgRunner.start`). */
  startDirect(binaryPath: string, args: string[]): void {
    this._daemonSession = undefined;
    this.directRunner.start(binaryPath, args);
  }

  /**
   * Starts a user run via `/plugin/start` on the shared daemon.
   * Falls back to `fallbackDirect()` if daemon startup or `/plugin/start` fails.
   */
  async startViaDaemon(
    req: PluginStartRequest,
    daemonOpts: DaemonStartOptions,
    fallbackDirect: () => void,
  ): Promise<boolean> {
    if (this.directRunner.isRunning) {
      this.directRunner.stop();
    }
    try {
      const ep = await this.daemon.ensureStarted(daemonOpts);
      const { session_id } = await this.daemon.postStart(req);
      this._bindDaemonSession(session_id, 'user', ep.binaryPath, req.allow_agent_steer ?? false);
      return true;
    } catch {
      fallbackDirect();
      return false;
    }
  }

  // ── Live controls ──────────────────────────────────────────────────────────

  stop(): StopRequestOutcome | undefined {
    const ds = this._daemonSession;
    if (!ds) {
      return this.directRunner.stop();
    }
    if (ds.ended) {
      return undefined;
    }
    ds.stopRequested = true;
    ds.winding = true;
    this._stopPhase.emit('awaitingAck');
    this._postControl(ds, 'stop', { command: 'stop' });
    return 'started';
  }

  sendBias(amount: number): string | undefined {
    const ds = this._daemonSession;
    if (!ds) {
      return this.directRunner.sendBias(amount);
    }
    if (!isValidBiasAmount(amount) || !this._canSend(ds, CONTROL_CAPABILITY.bias)) {
      return undefined;
    }
    const id = ds.ids.next('bias');
    ds.ownedIds.add(id);
    ds.bias.sent(id, amount);
    this._postControl(ds, 'bias', { id, command: 'bias', amount });
    return id;
  }

  resetBias(): string | undefined {
    const displayed = this.displayedBias;
    if (displayed === undefined || displayed === 0) {
      return undefined;
    }
    return this.sendBias(-displayed);
  }

  sendMark(label: string, elapsedS?: number): string | undefined {
    const ds = this._daemonSession;
    if (!ds) {
      return this.directRunner.sendMark(label, elapsedS);
    }
    if (!isValidMarkLabel(label) || !this._canSend(ds, CONTROL_CAPABILITY.mark)) {
      return undefined;
    }
    const id = ds.ids.next('mark');
    ds.ownedIds.add(id);
    const body: Record<string, unknown> = { id, command: 'mark', label };
    if (
      typeof elapsedS === 'number'
      && Number.isFinite(elapsedS)
      && elapsedS >= 0
      && ds.capabilities?.includes(CONTROL_CAPABILITY.markElapsed)
    ) {
      body.elapsed_s = elapsedS === 0 ? 0 : elapsedS;
    }
    this._postControl(ds, 'mark', body);
    return id;
  }

  sendHold(rps: number): string | undefined {
    const ds = this._daemonSession;
    if (!ds) {
      return this.directRunner.sendHold(rps);
    }
    if (!isValidHoldRps(rps) || !this._canSend(ds, CONTROL_CAPABILITY.hold)) {
      return undefined;
    }
    const id = ds.ids.next('hold');
    ds.ownedIds.add(id);
    this._postControl(ds, 'hold', { id, command: 'hold', rps });
    return id;
  }

  sendRelease(): string | undefined {
    const ds = this._daemonSession;
    if (!ds) {
      return this.directRunner.sendRelease();
    }
    if (!this._canSend(ds, CONTROL_CAPABILITY.hold)) {
      return undefined;
    }
    const id = ds.ids.next('release');
    ds.ownedIds.add(id);
    this._postControl(ds, 'release', { id, command: 'release' });
    return id;
  }

  sendAutopilotStart(opts: AutopilotStartOptions): string | undefined {
    const ds = this._daemonSession;
    if (!ds) {
      return this.directRunner.sendAutopilotStart(opts);
    }
    if (!opts.mode?.trim() || !this._canSend(ds, CONTROL_CAPABILITY.autopilot)) {
      return undefined;
    }
    const id = ds.ids.next('autopilot');
    ds.ownedIds.add(id);
    const body: Record<string, unknown> = { id, command: 'autopilot', action: 'start', mode: opts.mode };
    if (typeof opts.maxP99Ms === 'number' && Number.isFinite(opts.maxP99Ms) && opts.maxP99Ms > 0) {
      body.max_p99_ms = opts.maxP99Ms;
    }
    if (typeof opts.maxErrorRate === 'number' && Number.isFinite(opts.maxErrorRate) && opts.maxErrorRate >= 0) {
      body.max_error_rate = opts.maxErrorRate;
    }
    this._postControl(ds, 'autopilot', body);
    return id;
  }

  sendAutopilotStop(): string | undefined {
    const ds = this._daemonSession;
    if (!ds) {
      return this.directRunner.sendAutopilotStop();
    }
    if (!this._canSend(ds, CONTROL_CAPABILITY.autopilot)) {
      return undefined;
    }
    const id = ds.ids.next('autopilot');
    ds.ownedIds.add(id);
    this._postControl(ds, 'autopilot', { id, command: 'autopilot', action: 'stop' });
    return id;
  }

  setAgentSteer(allow: boolean): void {
    const ds = this._daemonSession;
    if (!ds || ds.ended || ds.origin !== 'user') {
      return;
    }
    ds.allowAgentSteer = allow;
    // Always include explicit session_id (Wire Fact #11).
    void this.daemon.postControl({ session_id: ds.sessionId, command: 'agent_steer', allow }).catch((err: unknown) => {
      const error = err instanceof Error ? err : new Error(String(err));
      this._commandFailed.emit({ id: 'steer', command: 'bias', error });
    });
  }

  // ── Internal: daemon event routing & agent adoption ────────────────────────

  private _onDaemonEvent(ev: PluginBridgeEvent): void {
    if (ev.kind !== 'envelope') {
      return;
    }
    const { envelope } = ev;
    const { session_id, origin, lcp } = envelope;

    if (lcp.event === 'snap' || lcp.event === 'finished' || lcp.event === 'stopped') {
      this._daemonSnap.emit({ sessionId: session_id, event: lcp.event });
    }

    // Active daemon session matches this envelope -> deliver directly.
    if (this._daemonSession && this._daemonSession.sessionId === session_id) {
      this._deliverToSession(this._daemonSession, lcp);
      return;
    }

    // Agent run arrived: adopt immediately if idle, else queue up to 300 events without clobbering live user run.
    if (origin === 'agent') {
      const userRunLive = this.directRunner.isRunning
        || (this._daemonSession !== undefined && !this._daemonSession.ended);

      if (!userRunLive) {
        this._bindDaemonSession(session_id, 'agent', this.daemon.endpoint?.binaryPath ?? 'gg', false);
        this._deliverToSession(this._daemonSession!, lcp);
        return;
      }

      if (!this._queuedAgent || this._queuedAgent.sessionId !== session_id) {
        this._queuedAgent = { sessionId: session_id, envelopes: [], notified: false };
      }
      if (this._queuedAgent.envelopes.length < MAX_QUEUED_AGENT_EVENTS) {
        this._queuedAgent.envelopes.push(envelope);
      }
      if (!this._queuedAgent.notified) {
        this._queuedAgent.notified = true;
        this._agentQueued.emit({ sessionId: session_id });
      }
    }
  }

  private _bindDaemonSession(
    sessionId: string,
    origin: PluginOrigin,
    binaryPath: string,
    allowAgentSteer: boolean,
  ): void {
    this._daemonSession = {
      sessionId,
      origin,
      ids: new CommandIdGenerator(),
      ownedIds: new Set(),
      bias: new BiasTracker(),
      winding: false,
      ended: false,
      stopRequested: false,
      allowAgentSteer,
    };
    this._starting.emit({ binaryPath, origin, viaDaemon: true, allowAgentSteer });
  }

  private _deliverToSession(ds: DaemonSessionState, payload: HeartbeatPayload): void {
    if (payload.event === 'started') {
      ds.capabilities = payload.capabilities;
    }
    if (payload.event === 'heartbeat' && typeof payload.bias === 'number') {
      ds.bias.heartbeat(payload.bias);
    } else if (payload.event === 'ack') {
      if (payload.command === 'bias' && typeof payload.bias === 'number') {
        ds.bias.ack(payload.id, payload.bias);
      } else if (payload.command === 'stop') {
        this._stopPhase.emit('finalizing');
      }
    } else if (payload.event === 'error' && isCommandError(payload) && payload.id !== undefined) {
      ds.bias.dropped(payload.id);
    }

    if (isTerminal(payload) || payload.event === 'interrupted') {
      ds.winding = true;
    }
    if (isTerminal(payload)) {
      ds.ended = true;
    }

    this._heartbeat.emit(payload);

    if (ds.ended) {
      this._drainQueuedAgentRun();
    }
  }

  private _drainQueuedAgentRun(): void {
    const queued = this._queuedAgent;
    if (!queued || queued.envelopes.length === 0) {
      return;
    }
    this._queuedAgent = undefined;
    this._bindDaemonSession(queued.sessionId, 'agent', this.daemon.endpoint?.binaryPath ?? 'gg', false);
    const ds = this._daemonSession!;
    for (const env of queued.envelopes) {
      this._deliverToSession(ds, env.lcp);
    }
  }

  private _canSend(ds: DaemonSessionState, capability: string): boolean {
    return !ds.ended && !ds.winding && Boolean(ds.capabilities?.includes(capability));
  }

  private _postControl(ds: DaemonSessionState, command: ControlCommandName, body: Record<string, unknown>): void {
    const payload = { session_id: ds.sessionId, ...body };
    const id = typeof body.id === 'string' ? body.id : `${command}_0`;
    void this.daemon.postControl(payload).catch((err: unknown) => {
      if (command === 'bias') {
        ds.bias.dropped(id);
      }
      const error = err instanceof Error ? err : new Error(String(err));
      this._commandFailed.emit({ id, command, error });
    });
  }
}
