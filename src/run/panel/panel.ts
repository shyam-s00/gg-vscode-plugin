import * as vscode from 'vscode';

import { getNonce, readTemplate, resolveAssetUris } from '../../webview/webviewAssets';
import { isCommandError } from '../runner';
import type { GgRunner, HeartbeatPayload, HeartbeatStageInfo, RunExitInfo } from '../runner';

// ─────────────────────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `stopping` = a stop was requested and the process is still winding down;
 * `stopped` = gg ended the run via a clean `stop` command (terminal, like `finished`).
 */
export type RunStatus = 'idle' | 'running' | 'stopping' | 'stopped' | 'finished' | 'interrupted' | 'error';

/**
 * Where a user-requested stop currently is (only set while `status` is `stopping`):
 *  - `awaitingAck`: `stop` sent, waiting for gg's immediate ack.
 *  - `finalizing`: gg acked; it is flushing the snapshot (never auto-killed).
 *  - `signalled`: fell back to signals (legacy binary, missing ack, or dead stdin); next click force-kills.
 */
export type StopPhase = 'awaitingAck' | 'finalizing' | 'signalled';

export interface ChartPoint {
  elapsedSec: number;
  actualRps: number;
  targetRps: number;
}

/** A `mark` event: `elapsedSec` is on gg's run clock. */
export interface RunMark {
  label: string;
  elapsedSec: number;
}

/** An applied bias change. `elapsedSec` is the panel's run clock at ack arrival (bias acks carry no timestamp). */
export interface RunBiasEvent {
  amount: number;
  /** gg's cumulative bias after this change. */
  cumulative: number;
  elapsedSec: number;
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
  stopPhase?: StopPhase;
  /** Transient note for the last LCP command error (the run keeps going). */
  controlNote?: string;
  marks: RunMark[];
  biasEvents: RunBiasEvent[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure state transitions — exported for direct unit testing, no vscode/canvas
// involved. The class below only wires these to GgRunner events and the
// webview; all the actual "what does a heartbeat mean" logic lives here.
// ─────────────────────────────────────────────────────────────────────────────

export function createEmptyState(): RunPanelState {
  return { status: 'idle', stages: [], points: [], marks: [], biasEvents: [] };
}

/** Seconds on the panel's run clock (starts at the `started` event, so it ≈ gg's `elapsed_s`). */
function runClockSec(state: RunPanelState, now: number): number {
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
      const elapsedSec = runClockSec(state, now);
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
        points: [
          ...state.points,
          { elapsedSec, actualRps: payload.actual_rps ?? 0, targetRps: payload.target_rps ?? 0 },
        ],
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
        return {
          ...state,
          bias: payload.bias,
          controlNote: undefined,
          biasEvents: [
            ...state.biasEvents,
            { amount: payload.bias - previous, cumulative: payload.bias, elapsedSec: runClockSec(state, now) },
          ],
        };
      }
      return state;
    }
    case 'mark': {
      if (!isLive(state) || typeof payload.label !== 'string') {
        return state;
      }
      return {
        ...state,
        controlNote: undefined,
        marks: [...state.marks, { label: payload.label, elapsedSec: payload.elapsed_s ?? runClockSec(state, now) }],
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

export function applySpawnError(state: RunPanelState, err: Error): RunPanelState {
  return { ...state, status: 'error', message: `Failed to start gg: ${err.message}`, stopPhase: undefined };
}

// ─────────────────────────────────────────────────────────────────────────────
// RunPanel
// ─────────────────────────────────────────────────────────────────────────────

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

  constructor(private readonly runner: GgRunner, private readonly extensionUri: vscode.Uri) {
    this._disposables.push(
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
      webviewView.webview.onDidReceiveMessage((msg: { command?: string }) => {
        if (msg?.command === 'stop') {
          this.runner.stop();
        }
      }),
      webviewView.onDidDispose(() => {
        if (this._view === webviewView) {
          this._view = undefined;
        }
      }),
    );

    this._view = webviewView;
  }

  // ── GgRunner event handlers ────────────────────────────────────────────────

  private _onHeartbeat(payload: HeartbeatPayload): void {
    if (payload.event === 'started') {
      this._shownForCurrentRun = false;
    }
    this._state = applyHeartbeat(this._state, payload);
    this._ensureVisible();
    this._postState();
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
