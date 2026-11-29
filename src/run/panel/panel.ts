import * as vscode from 'vscode';

import { getNonce, readTemplate, resolveAssetUris } from '../../webview/webviewAssets';
import type { UpgradeAction } from '../../installer/binarySource';
import type { GgVersion } from '../../installer/version';
import { isCommandError } from '../runner';
import type { RunController } from '../runController';
import type {
  ControlCommandFailure,
  HeartbeatErrorMix,
  HeartbeatPayload,
  HeartbeatStageInfo,
  HeartbeatWindowHealth,
  RunExitInfo,
  RunStartingInfo,
  StopPhase,
} from '../runner';

// ─────────────────────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `stopping` = a stop was requested and the process is still winding down;
 * `stopped` = gg ended the run via a clean `stop` command (terminal, like `finished`).
 */
export type RunStatus = 'idle' | 'running' | 'stopping' | 'stopped' | 'finished' | 'interrupted' | 'error';

export type { StopPhase };

export interface ChartPoint {
  elapsedSec: number;
  actualRps: number;
  targetRps: number;
}

export type EventSource = 'user' | 'agent' | 'autopilot';

/** A `mark` event: `elapsedSec` is on gg's run clock. */
export interface RunMark {
  label: string;
  elapsedSec: number;
  /** True when gg clamped a caller-supplied `elapsed_s` to `[0, now]`. */
  clamped?: boolean;
  /** Non-user origin (`'agent'` | `'autopilot'`). Omitted for user marks. */
  source?: EventSource;
}

/** An applied bias change. `elapsedSec` is gg's `elapsed_s` when present, else the panel's run clock at ack arrival. */
export interface RunBiasEvent {
  amount: number;
  /** gg's cumulative bias after this change. */
  cumulative: number;
  elapsedSec: number;
  /** Non-user origin (`'agent'` | `'autopilot'`). Omitted for user bias changes. */
  source?: EventSource;
}

/** A rate hold or release event applied during the run. */
export interface RunHoldEvent {
  /** Held target RPS; `undefined` when `released` is true. */
  rps?: number;
  released?: boolean;
  elapsedSec: number;
  source?: EventSource;
}

export interface RunPanelState {
  status: RunStatus;
  profile?: string;
  message?: string;
  /** Set when a `snap` heartbeat arrives — informational, doesn't affect `status`. */
  snapMessage?: string;
  startedAtMs?: number;
  totalDurationSec?: number;
  stages: HeartbeatStageInfo[];
  currentStage?: number;
  totalStages?: number;
  targetRps?: number;
  actualRps?: number;
  errorRate?: number;
  totalRequests?: number;
  p50?: number;
  p95?: number;
  p99?: number;
  points: ChartPoint[];
  stderrTail?: string[];

  // ── Live Control Protocol ──────────────────────────────────────────────────
  /** Cumulative bias as displayed (gg's acked value plus any in-flight deltas). `undefined` before the first sample. */
  bias?: number;
  /**
   * Control capabilities from the `started` handshake. `undefined` = no
   * handshake yet or a pre-1.3 binary; `[]` = `--control none`. Never default to `[]`.
   */
  capabilities?: string[];
  /** True when `started` carried no `capabilities` at all (pre-1.3 binary): show the upgrade banner, stay read-only. */
  legacyMode?: boolean;
  /** Installed gg version text for the banner (display only — never gates a control). */
  installedVersion?: string;
  /** What the legacy banner's button does for the binary behind this run (see `describeUpgradeAction`). */
  upgradeAction?: UpgradeAction;
  stopPhase?: StopPhase;
  /** Transient note for the last LCP command error (the run keeps going). */
  controlNote?: string;
  marks: RunMark[];
  biasEvents: RunBiasEvent[];
  holdEvents: RunHoldEvent[];

  // ── Rate Hold, Autopilot & Live Health (gg v1.5+) ──────────────────────────
  /** Active rate hold in RPS (`undefined` when not held). Driven by `heartbeat.hold_rps` and hold/release acks. */
  holdRps?: number;
  autopilotMode?: string;
  autopilotState?: string;
  autopilotReason?: string;
  autopilotOutcome?: string;
  ceilingRps?: number;
  windowHealth?: HeartbeatWindowHealth;
  errorMix?: HeartbeatErrorMix;

  // ── Shared Daemon & AI Agent Bridge (gg v1.5+) ────────────────────────────
  /** `'agent'` when adopted from an AI agent run on the shared daemon. */
  origin?: 'user' | 'agent';
  /** True when the run is routed through the shared `gg mcp` daemon. */
  viaDaemon?: boolean;
  /** Whether AI agents are allowed to steer this daemon-routed user run (default false). */
  allowAgentSteer?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure state transitions — exported for direct unit testing, no vscode/canvas
// involved. The class below only wires these to GgRunner events and the
// webview; all the actual "what does a heartbeat mean" logic lives here.
// ─────────────────────────────────────────────────────────────────────────────

export function createEmptyState(): RunPanelState {
  return { status: 'idle', stages: [], points: [], marks: [], biasEvents: [], holdEvents: [] };
}

function nonUserSource(raw: string | undefined): EventSource | undefined {
  return raw === 'autopilot' || raw === 'agent' ? raw : undefined;
}

/** Seconds on the panel's run clock (starts at the `started` event, so it ≈ gg's `elapsed_s`). */
export function runClockSec(state: RunPanelState, now: number): number {
  return state.startedAtMs !== undefined ? Math.max(0, (now - state.startedAtMs) / 1000) : 0;
}

/** True while the process is still producing events for this run. */
function isLive(state: RunPanelState): boolean {
  return state.status === 'running' || state.status === 'stopping';
}

/**
 * Applies one `gg --headless --reporter json` event to produce the next state.
 *
 * Only `heartbeat` events are metric samples: gg serializes `ack`, `mark`,
 * `error`, … from the same struct, so they carry zeroed `target_rps`/`stage`/…
 * that must never reach the chart or cards. `stopped` is the one non-heartbeat
 * event whose totals are real (final stats).
 */
export function applyHeartbeat(state: RunPanelState, payload: HeartbeatPayload, now: number = Date.now()): RunPanelState {
  switch (payload.event) {
    case 'started': {
      const stages = payload.stages ?? [];
      return {
        ...createEmptyState(),
        // Not part of the run itself — survives the reset.
        installedVersion: state.installedVersion,
        upgradeAction: state.upgradeAction,
        origin: state.origin,
        viaDaemon: state.viaDaemon,
        allowAgentSteer: state.allowAgentSteer,
        status: 'running',
        profile: payload.profile,
        message: payload.message,
        stages,
        totalStages: payload.total_stages,
        totalDurationSec: stages.length
          ? stages.reduce((sum, s) => sum + (s.duration_seconds ?? 0), 0)
          : undefined,
        startedAtMs: now,
        // Handshake: absent `capabilities` = pre-1.3 binary; `[]` = `--control none`.
        capabilities: payload.capabilities,
        legacyMode: payload.capabilities === undefined,
        bias: payload.capabilities === undefined ? undefined : 0,
      };
    }
    case 'heartbeat': {
      const elapsedSec = payload.elapsed_s ?? runClockSec(state, now);
      const holdRps = typeof payload.hold_rps === 'number' && payload.hold_rps > 0 ? payload.hold_rps : undefined;
      let autopilotMode = state.autopilotMode;
      let autopilotState = state.autopilotState;
      if (payload.autopilot) {
        autopilotMode = payload.autopilot.mode;
        autopilotState = payload.autopilot.state;
      } else if (state.autopilotOutcome === undefined && state.autopilotState !== 'done') {
        autopilotMode = undefined;
        autopilotState = undefined;
      }
      return {
        ...state,
        currentStage: payload.stage,
        targetRps: payload.target_rps,
        actualRps: payload.actual_rps,
        errorRate: payload.error_rate,
        totalRequests: payload.total_requests,
        p50: payload.p50_ms,
        p95: payload.p95_ms,
        p99: payload.p99_ms,
        // gg's cumulative value always wins over anything displayed optimistically.
        bias: payload.bias ?? state.bias,
        holdRps,
        autopilotMode,
        autopilotState,
        windowHealth: payload.window ?? state.windowHealth,
        errorMix: payload.window !== undefined ? payload.error_mix : state.errorMix,
        points: [
          ...state.points,
          { elapsedSec, actualRps: payload.actual_rps ?? 0, targetRps: payload.target_rps ?? 0 },
        ],
      };
    }
    case 'autopilot': {
      // Never plot `autopilot.elapsed_s` on the chart axis — it is relative to autopilot start, not run start.
      const holdRps = typeof payload.hold_rps === 'number' && payload.hold_rps > 0 ? payload.hold_rps : state.holdRps;
      return {
        ...state,
        autopilotMode: payload.mode ?? state.autopilotMode,
        autopilotState: payload.state ?? state.autopilotState,
        autopilotReason: payload.reason ?? state.autopilotReason,
        autopilotOutcome: payload.outcome ?? state.autopilotOutcome,
        ceilingRps: payload.ceiling_rps ?? state.ceilingRps,
        holdRps,
      };
    }
    case 'ack': {
      if (!isLive(state)) {
        return state;
      }
      if (payload.command === 'stop') {
        // gg acks before doing any work; from here it is flushing the snapshot.
        return { ...state, status: 'stopping', stopPhase: 'finalizing', controlNote: undefined };
      }
      if (payload.command === 'bias' && typeof payload.bias === 'number') {
        // The ack carries only the new cumulative value; the applied delta is the difference.
        const previous = state.biasEvents.length ? state.biasEvents[state.biasEvents.length - 1].cumulative : 0;
        const src = nonUserSource(payload.source);
        return {
          ...state,
          bias: payload.bias,
          controlNote: undefined,
          biasEvents: [
            ...state.biasEvents,
            {
              amount: payload.bias - previous,
              cumulative: payload.bias,
              elapsedSec: payload.elapsed_s ?? runClockSec(state, now),
              ...(src ? { source: src } : {}),
            },
          ],
        };
      }
      if (payload.command === 'hold') {
        const holdRps = typeof payload.hold_rps === 'number' && payload.hold_rps > 0 ? payload.hold_rps : state.holdRps;
        const src = nonUserSource(payload.source);
        const holdEvents = typeof payload.hold_rps === 'number' && payload.hold_rps > 0
          ? [...state.holdEvents, { rps: payload.hold_rps, elapsedSec: payload.elapsed_s ?? runClockSec(state, now), ...(src ? { source: src } : {}) }]
          : state.holdEvents;
        return { ...state, holdRps, holdEvents, controlNote: undefined };
      }
      if (payload.command === 'release') {
        const src = nonUserSource(payload.source);
        return {
          ...state,
          holdRps: undefined,
          holdEvents: [
            ...state.holdEvents,
            { released: true, elapsedSec: payload.elapsed_s ?? runClockSec(state, now), ...(src ? { source: src } : {}) },
          ],
          controlNote: undefined,
        };
      }
      if (payload.command === 'autopilot') {
        const stopped = payload.state === 'done'
          || payload.state === 'stopped'
          || (typeof payload.message === 'string' && /stopped/i.test(payload.message));
        return {
          ...state,
          controlNote: undefined,
          autopilotMode: payload.mode ?? state.autopilotMode,
          autopilotState: stopped ? 'done' : (payload.state ?? state.autopilotState ?? (payload.mode ? 'watching' : undefined)),
          autopilotOutcome: stopped ? (payload.outcome ?? state.autopilotOutcome ?? 'stopped') : undefined,
          // Preserves `state.holdRps` on autopilot stop until released or cleared by heartbeat.
        };
      }
      return state;
    }
    case 'mark': {
      if (!isLive(state) || typeof payload.label !== 'string') {
        return state;
      }
      const src = nonUserSource(payload.source);
      const mark: RunMark = {
        label: payload.label,
        elapsedSec: payload.elapsed_s ?? runClockSec(state, now),
        ...(payload.clamped ? { clamped: true } : {}),
        ...(src ? { source: src } : {}),
      };
      const marks = [...state.marks, mark].sort((a, b) => a.elapsedSec - b.elapsedSec);
      return {
        ...state,
        controlNote: src === 'autopilot' ? state.controlNote : undefined,
        marks,
      };
    }
    case 'finished': {
      // `finished` follows `interrupted` / `stopped` on some paths — don't flip those back.
      const keep = state.status === 'interrupted' || state.status === 'stopped';
      return {
        ...state,
        status: keep ? state.status : 'finished',
        message: payload.message ?? state.message,
        stopPhase: undefined,
        autopilotMode: payload.mode ?? state.autopilotMode,
        autopilotState: state.autopilotMode || payload.mode ? 'done' : state.autopilotState,
        autopilotOutcome: payload.outcome ?? state.autopilotOutcome,
        ceilingRps: payload.ceiling_rps ?? state.ceilingRps,
      };
    }
    case 'stopped':
      return {
        ...state,
        status: 'stopped',
        message: payload.message ?? state.message,
        stopPhase: undefined,
        controlNote: undefined,
        // Unlike other non-heartbeat events, `stopped` carries the run's real final stats.
        totalRequests: payload.total_requests ?? state.totalRequests,
        errorRate: payload.error_rate ?? state.errorRate,
        p50: payload.p50_ms ?? state.p50,
        p95: payload.p95_ms ?? state.p95,
        p99: payload.p99_ms ?? state.p99,
        autopilotMode: payload.mode ?? state.autopilotMode,
        autopilotState: state.autopilotMode || payload.mode ? 'done' : state.autopilotState,
        autopilotOutcome: payload.outcome ?? state.autopilotOutcome,
        ceilingRps: payload.ceiling_rps ?? state.ceilingRps,
      };
    case 'interrupted':
      return state.status === 'stopped'
        ? state
        : { ...state, status: 'interrupted', message: payload.message, stopPhase: undefined };
    case 'error':
      if (isCommandError(payload)) {
        // A rejected command (bad bias/mark/line) — the run itself carries on.
        return { ...state, controlNote: payload.message ?? `Command failed (${payload.reason})` };
      }
      return { ...state, status: 'error', message: payload.message, stopPhase: undefined };
    case 'snap':
      return { ...state, snapMessage: payload.message };
    default:
      return state;
  }
}

/**
 * Applies process-exit info. Only overrides `status` when a run is still
 * live ('running', or 'stopping' after a stop request) — i.e. when the
 * process exited without ever sending a terminal heartbeat (crash, or an
 * older binary), so we don't clobber a 'finished'/'stopped'/'interrupted'/
 * 'error' status a heartbeat already set. A clean exit while 'stopping' means
 * the stop worked ('stopped'), not that the run completed.
 */
export function applyExit(state: RunPanelState, info: RunExitInfo): RunPanelState {
  let next = state;
  if (isLive(state)) {
    const clean = info.code === 0;
    next = {
      ...state,
      status: clean ? (state.status === 'stopping' ? 'stopped' : 'finished') : 'error',
      message: clean
        ? state.message
        : (info.signal ? `gg exited via signal ${info.signal}` : `gg exited with code ${info.code}`),
      stopPhase: undefined,
    };
  }
  if (info.code !== 0) {
    next = { ...next, stderrTail: info.stderrTail };
  }
  return next;
}

/**
 * A new run is about to spawn: replace the binary-specific info (it may be a
 * different binary than last time). Everything else stays until `started` resets it.
 */
export function applyRunStarting(
  state: RunPanelState,
  upgradeAction?: UpgradeAction,
  meta?: Pick<RunStartingInfo, 'origin' | 'viaDaemon' | 'allowAgentSteer'>,
): RunPanelState {
  return {
    ...state,
    installedVersion: undefined,
    upgradeAction,
    ...(meta?.origin !== undefined ? { origin: meta.origin } : { origin: undefined }),
    ...(meta?.viaDaemon !== undefined ? { viaDaemon: meta.viaDaemon } : { viaDaemon: undefined }),
    ...(meta?.allowAgentSteer !== undefined ? { allowAgentSteer: meta.allowAgentSteer } : { allowAgentSteer: undefined }),
  };
}

/** Records the (display-only) version of the binary behind the current run. */
export function applyInstalledVersion(state: RunPanelState, version: string | undefined): RunPanelState {
  return { ...state, installedVersion: version };
}

/** The runner moved a user-requested stop to a new phase: show "stopping" until the run actually ends. */
export function applyStopPhase(state: RunPanelState, phase: StopPhase): RunPanelState {
  if (state.status !== 'running' && state.status !== 'stopping') {
    return state;
  }
  return { ...state, status: 'stopping', stopPhase: phase, controlNote: undefined };
}

/**
 * A control command never reached gg (its stdin is gone). Nothing will reply,
 * so say so rather than leave the click looking like it did something.
 */
export function applyCommandFailed(state: RunPanelState, failure: Pick<ControlCommandFailure, 'command'>): RunPanelState {
  return { ...state, controlNote: `Couldn't send ${failure.command} — gg is no longer accepting commands` };
}

export function applySpawnError(state: RunPanelState, err: Error): RunPanelState {
  return { ...state, status: 'error', message: `Failed to start gg: ${err.message}`, stopPhase: undefined };
}

// ─────────────────────────────────────────────────────────────────────────────
// RunPanel
// ─────────────────────────────────────────────────────────────────────────────

function promptForMarkLabel(): Thenable<string | undefined> {
  return vscode.window.showInputBox({
    title: 'Drop Snapshot Marker',
    prompt: 'Label for this milestone (e.g. cache-cleared, deploy-canary)',
    placeHolder: 'milestone-label',
    validateInput: (v) => (v.trim() ? undefined : 'Label cannot be empty'),
  });
}

async function promptForHoldRps(defaultRps?: number): Promise<number | undefined> {
  const raw = await vscode.window.showInputBox({
    title: 'Hold Target RPS',
    prompt: 'Pin the target rate to a fixed integer RPS (>= 1) until released',
    value: defaultRps && defaultRps >= 1 ? String(Math.round(defaultRps)) : undefined,
    placeHolder: '100',
    validateInput: (v) => {
      const n = Number(v.trim());
      return Number.isSafeInteger(n) && n >= 1 ? undefined : 'Enter a positive integer (>= 1)';
    },
  });
  if (raw === undefined) {
    return undefined;
  }
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
}

async function promptForSloGuard(): Promise<{ maxP99Ms: number; maxErrorRate: number } | undefined> {
  const p99Raw = await vscode.window.showInputBox({
    title: 'Autopilot SLO Guard — Max P99 Latency (ms)',
    prompt: 'Clamp traffic when rolling p99 exceeds this threshold (milliseconds)',
    value: '250',
    placeHolder: '250',
    ignoreFocusOut: true,
    validateInput: (v) => {
      const n = Number(v.trim());
      return Number.isFinite(n) && n > 0 ? undefined : 'Enter a positive number (ms)';
    },
  });
  if (p99Raw === undefined) {
    return undefined;
  }
  const errRaw = await vscode.window.showInputBox({
    title: 'Autopilot SLO Guard — Max Error Rate (%)',
    prompt: 'Clamp traffic when rolling error rate exceeds this percentage (e.g. 1.0 = 1%)',
    value: '1.0',
    placeHolder: '1.0',
    ignoreFocusOut: true,
    validateInput: (v) => {
      const n = Number(v.trim());
      return Number.isFinite(n) && n >= 0 && n <= 100 ? undefined : 'Enter a percentage between 0 and 100';
    },
  });
  if (errRaw === undefined) {
    return undefined;
  }
  const maxP99Ms = Number(p99Raw.trim());
  const maxErrorRate = Math.round(Number(errRaw.trim()) * 1e6) / 1e8;
  return { maxP99Ms, maxErrorRate };
}

/**
 * Display-only facts about the binary a run uses, injected so `RunPanel` stays
 * decoupled from the installer. The `started` handshake — never these — gates controls.
 */
export interface RunPanelOptions {
  /** Version of the binary a run is about to use (async: may spawn `gg --version` once). */
  resolveVersion?: (binaryPath: string) => Promise<GgVersion | undefined>;
  /** What the "needs a newer gg" banner's button should do for that binary (sync). */
  resolveUpgradeAction?: (binaryPath: string) => UpgradeAction;
  /** Asks the user for a mark label (`undefined` = cancelled). Defaults to a VS Code input box; injectable for tests. */
  promptForMarkLabel?: () => Thenable<string | undefined>;
  /** Asks the user for a hold RPS value (`undefined` = cancelled). Injectable for tests. */
  promptForHoldRps?: (defaultRps?: number) => Thenable<number | undefined>;
  /** Asks the user for SLO Guard thresholds (`undefined` = cancelled). Injectable for tests. */
  promptForSloGuard?: () => Thenable<{ maxP99Ms: number; maxErrorRate: number } | undefined>;
  /** Runs a VS Code command. Defaults to `vscode.commands.executeCommand`; injectable for tests. */
  runCommand?: (command: string) => Thenable<unknown>;
  /** Clock source (`Date.now` by default); injectable for deterministic click-time tests. */
  now?: () => number;
}

/** Largest bias step the host will relay. The UI only sends ±5/±10; this bounds a misbehaving webview. */
export const MAX_BIAS_STEP = 1000;

/** Longest mark label sent to gg. */
const MAX_MARK_LABEL_LENGTH = 200;

/**
 * VS Code's equivalent of the JetBrains plugin's `GopherGlideRunPanel` +
 * `RpsChartComponent` + `StageTimelineComponent` — a Webview since that's the
 * only way to render live charts here.
 *
 * Docked in a bottom panel container (alongside Terminal/Output), not opened
 * as an editor tab — matching the JetBrains tool window rather than
 * competing for editor tab space. See `contributes.viewsContainers`/`views`
 * in package.json for the `gg.runView` registration this implements.
 *
 * Fully decoupled from `RunCommands`/the run UX flow: it subscribes directly
 * to `GgRunner`'s events and reveals/resets itself automatically whenever a
 * run starts, so triggering a run never needs to know this panel exists.
 */
export class RunPanel implements vscode.Disposable, vscode.WebviewViewProvider {
  static readonly VIEW_ID = 'gg.runView';

  private readonly _disposables: vscode.Disposable[] = [];
  private _view: vscode.WebviewView | undefined;
  private _viewDisposables: vscode.Disposable[] = [];
  private _shownForCurrentRun = false;
  private _state: RunPanelState = createEmptyState();
  /** Bumped per run so a slow version lookup for an older run can't land on a newer one. */
  private _runSeq = 0;

  constructor(
    private readonly runner: RunController,
    private readonly extensionUri: vscode.Uri,
    private readonly options: RunPanelOptions = {},
  ) {
    this._disposables.push(
      { dispose: this.runner.onStarting((info) => this._onStarting(info)) },
      { dispose: this.runner.onCommandFailed((failure) => this._onCommandFailed(failure)) },
      { dispose: this.runner.onStopPhase((phase) => this._onStopPhase(phase)) },
      { dispose: this.runner.onHeartbeat((p) => this._onHeartbeat(p)) },
      { dispose: this.runner.onExit((info) => this._onExit(info)) },
      { dispose: this.runner.onSpawnError((err) => this._onSpawnError(err)) },
    );
  }

  dispose(): void {
    this._disposables.forEach((d) => d.dispose());
    this._disposables.length = 0;
    this._viewDisposables.forEach((d) => d.dispose());
    this._viewDisposables = [];
    this._view = undefined;
  }

  /** Called by VS Code the first time the view becomes visible (and again if it's ever fully disposed and re-requested). */
  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this._viewDisposables.forEach((d) => d.dispose());
    this._viewDisposables = [];

    webviewView.webview.options = { enableScripts: true };
    // Initial state is embedded directly in the HTML (rather than relying on
    // a postMessage round-trip) since the webview's script isn't guaranteed
    // to have registered its message listener before we could otherwise post.
    webviewView.webview.html = renderHtml(webviewView.webview, this.extensionUri, this._state);

    this._viewDisposables.push(
      webviewView.webview.onDidReceiveMessage((msg: unknown) => this.handleWebviewMessage(msg)),
      webviewView.onDidDispose(() => {
        if (this._view === webviewView) {
          this._view = undefined;
        }
      }),
    );

    this._view = webviewView;
  }

  /**
   * Handles a message from the dashboard webview. The webview is an untrusted
   * boundary: everything is validated here, and what runs (a bias amount, a VS
   * Code command) is decided by the host from its own state — never taken on
   * the webview's word.
   */
  async handleWebviewMessage(msg: unknown): Promise<void> {
    const command = typeof msg === 'object' && msg !== null ? (msg as { command?: unknown }).command : undefined;
    switch (command) {
      case 'stop':
        this.runner.stop(); // the runner reports phases back through onStopPhase
        return;

      case 'bias': {
        const amount = (msg as { amount?: unknown }).amount;
        if (typeof amount === 'number' && Number.isInteger(amount) && amount !== 0 && Math.abs(amount) <= MAX_BIAS_STEP) {
          this.runner.sendBias(amount);
          this._refreshAfterSend();
        }
        return;
      }

      case 'biasReset':
        this.runner.resetBias();
        this._refreshAfterSend();
        return;

      case 'requestMark':
        await this._requestMark();
        return;

      case 'requestHold':
        await this._requestHold();
        return;

      case 'releaseHold':
        this.runner.sendRelease();
        return;

      case 'requestGuardSlo':
        await this._requestGuardSlo();
        return;

      case 'stopAutopilot':
        this.runner.sendAutopilotStop();
        return;

      case 'setAgentSteer': {
        const allow = (msg as { allow?: unknown }).allow;
        if (typeof allow === 'boolean' && this._state.viaDaemon && this._state.origin !== 'agent') {
          this._state = { ...this._state, allowAgentSteer: allow };
          this.runner.setAgentSteer?.(allow);
          this._postState();
        }
        return;
      }

      case 'upgrade':
        await this._runUpgradeAction();
        return;

      default:
        return; // unknown or malformed: ignore
    }
  }

  /** Asks for a label, then drops the mark at click time — unless the run ended while the box was open. */
  private async _requestMark(): Promise<void> {
    if (!this.runner.isRunning) {
      return;
    }
    const nowFn = this.options.now ?? Date.now;
    const clickedAt = runClockSec(this._state, nowFn());
    const label = await (this.options.promptForMarkLabel ?? promptForMarkLabel)();
    const trimmed = label?.trim().slice(0, MAX_MARK_LABEL_LENGTH).trim();
    if (!trimmed) {
      return; // cancelled or blank
    }
    if (this.runner.sendMark(trimmed, clickedAt) === undefined) {
      this._state = { ...this._state, controlNote: 'Mark not sent — the run is no longer accepting commands' };
      this._postState();
    }
  }

  private async _requestHold(): Promise<void> {
    if (!this.runner.isRunning) {
      return;
    }
    const defaultRps = this._state.holdRps ?? this._state.targetRps ?? this._state.actualRps;
    const rps = await (this.options.promptForHoldRps ?? promptForHoldRps)(defaultRps);
    if (rps === undefined) {
      return;
    }
    if (this.runner.sendHold(rps) === undefined) {
      this._state = { ...this._state, controlNote: 'Hold not sent — the run is no longer accepting commands' };
      this._postState();
    }
  }

  private async _requestGuardSlo(): Promise<void> {
    if (!this.runner.isRunning) {
      return;
    }
    const opts = await (this.options.promptForSloGuard ?? promptForSloGuard)();
    if (!opts) {
      return;
    }
    if (this.runner.sendAutopilotStart({ mode: 'slo-guard', maxP99Ms: opts.maxP99Ms, maxErrorRate: opts.maxErrorRate }) === undefined) {
      this._state = { ...this._state, controlNote: 'Autopilot not started — the run is no longer accepting commands' };
      this._postState();
    }
  }

  private async _runUpgradeAction(): Promise<void> {
    const action = this._state.upgradeAction;
    const live = this._state.status === 'running' || this._state.status === 'stopping';
    if (!action || (action.blockedWhileRunning && live)) {
      return;
    }
    await (this.options.runCommand ?? ((c) => vscode.commands.executeCommand(c)))(action.command);
  }

  /** Shows the optimistic bias (and any new note) right after a click, before gg's ack arrives. */
  private _refreshAfterSend(): void {
    this._syncBias();
    this._postState();
  }

  /** Current state (read-only snapshot) — mainly for tests. */
  get state(): RunPanelState {
    return this._state;
  }

  // ── GgRunner event handlers ────────────────────────────────────────────────

  private _onStarting(info: RunStartingInfo): void {
    const seq = ++this._runSeq;
    let upgradeAction: UpgradeAction | undefined;
    try {
      upgradeAction = this.options.resolveUpgradeAction?.(info.binaryPath);
    } catch {
      upgradeAction = undefined; // display-only; never let it affect the run
    }
    this._state = applyRunStarting(this._state, upgradeAction, {
      origin: info.origin,
      viaDaemon: info.viaDaemon,
      allowAgentSteer: info.allowAgentSteer,
    });
    if (!this.options.resolveVersion) {
      return;
    }
    // Fire-and-forget: the run must never wait on (or fail because of) a version lookup.
    void this.options.resolveVersion(info.binaryPath)
      .catch(() => undefined)
      .then((version) => {
        if (seq !== this._runSeq) {
          return;
        }
        this._state = applyInstalledVersion(this._state, version?.toString());
        this._postState();
      });
  }

  private _onHeartbeat(payload: HeartbeatPayload): void {
    if (payload.event === 'started') {
      this._shownForCurrentRun = false;
    }
    this._state = applyHeartbeat(this._state, payload, (this.options.now ?? Date.now)());
    this._syncBias();
    this._ensureVisible();
    this._postState();
  }

  private _onStopPhase(phase: StopPhase): void {
    this._state = applyStopPhase(this._state, phase);
    this._postState();
  }

  private _onCommandFailed(failure: ControlCommandFailure): void {
    this._state = applyCommandFailed(this._state, failure);
    this._syncBias();
    this._postState();
  }

  /**
   * Shows the runner's bias (gg's value plus deltas still awaiting a reply)
   * instead of the reducer's gg-only value, while a run is live.
   */
  private _syncBias(): void {
    const displayed = this.runner.displayedBias;
    if (displayed !== undefined && (this._state.status === 'running' || this._state.status === 'stopping')) {
      this._state = { ...this._state, bias: displayed };
    }
  }

  private _onExit(info: RunExitInfo): void {
    this._state = applyExit(this._state, info);
    this._ensureVisible();
    this._postState();
  }

  private _onSpawnError(err: Error): void {
    this._state = applySpawnError(this._state, err);
    this._ensureVisible();
    this._postState();
  }

  // ── Visibility ──────────────────────────────────────────────────────────────

  /**
   * Reveals the panel once per run (not on every heartbeat), mirroring the
   * original editor-tab behavior. The very first reveal of a session has to
   * go through the auto-generated `<viewId>.focus` command (nothing is
   * resolved yet to call `.show()` on); every reveal after that uses the
   * already-resolved view's `show(preserveFocus)` so it doesn't steal focus
   * from whatever the user is doing.
   */
  private _ensureVisible(): void {
    if (this._shownForCurrentRun) {
      return;
    }
    this._shownForCurrentRun = true;
    if (this._view) {
      this._view.show(true);
    } else {
      void vscode.commands.executeCommand(`${RunPanel.VIEW_ID}.focus`);
    }
  }

  private _postState(): void {
    this._view?.webview.postMessage({ type: 'state', state: this._state });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Webview HTML
// ─────────────────────────────────────────────────────────────────────────────

/** Exported for direct testing — the rest of the HTML/canvas/DOM logic isn't otherwise verifiable outside a real webview. */
export function renderHtml(webview: vscode.Webview, extensionUri: vscode.Uri, initialState: RunPanelState): string {
  const nonce = getNonce();
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
  ].join('; ');

  const { css, js } = resolveAssetUris(webview, extensionUri, 'run/panel', true);

  return readTemplate(extensionUri, 'run/panel', 'view.html')
    .replace('{{CSP}}', csp)
    .replace('{{CSS_URI}}', css.toString())
    .replace(/\{\{NONCE\}\}/g, nonce)
    .replace('{{INIT_JSON}}', JSON.stringify(initialState))
    .replace('{{JS_URI}}', js!.toString());
}
