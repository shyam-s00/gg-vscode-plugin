// ─────────────────────────────────────────────────────────────────────────────
// Thin RunController interface implemented by both `GgRunner` (direct stdin
// mode) and `DaemonRunController` (shared `gg mcp` daemon bridge + fallback).
// Zero vscode dependencies.
// ─────────────────────────────────────────────────────────────────────────────

import type {
  AutopilotStartOptions,
  ControlCommandFailure,
  HeartbeatPayload,
  RunExitInfo,
  RunStartingInfo,
  StopPhase,
  Unsubscribe,
} from './runner';
import type { StopRequestOutcome } from './stopLadder';

export interface RunController {
  readonly isRunning: boolean;
  readonly displayedBias: number | undefined;
  readonly capabilities: readonly string[] | undefined;

  ownsCommand(id: string | undefined): boolean;

  onStarting(listener: (info: RunStartingInfo) => void): Unsubscribe;
  onHeartbeat(listener: (payload: HeartbeatPayload) => void): Unsubscribe;
  onExit(listener: (info: RunExitInfo) => void): Unsubscribe;
  onSpawnError(listener: (err: Error) => void): Unsubscribe;
  onCommandFailed(listener: (failure: ControlCommandFailure) => void): Unsubscribe;
  onStopPhase(listener: (phase: StopPhase) => void): Unsubscribe;

  stop(): StopRequestOutcome | undefined;
  sendBias(amount: number): string | undefined;
  resetBias(): string | undefined;
  sendMark(label: string, elapsedS?: number): string | undefined;
  sendHold(rps: number): string | undefined;
  sendRelease(): string | undefined;
  sendAutopilotStart(opts: AutopilotStartOptions): string | undefined;
  sendAutopilotStop(): string | undefined;
  /** Toggles `agent_steer` on a daemon-routed user run (no-op in direct mode). */
  setAgentSteer?(allow: boolean): void;
}
