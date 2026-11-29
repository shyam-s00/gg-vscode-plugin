import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import type { ConfigManager } from './config/config';
import { findSiblingConfig, isGgConfigFile, parseGgConfig } from './config/configParser';
import { HTTP_FILE_EXTENSIONS } from './http/httpParser';
import type { Installer } from './installer/installer';
import { GgVersion, supportsV15 } from './installer/version';
import type { DaemonRunController } from './mcp/daemonRunController';
import type { DaemonStartOptions } from './mcp/daemonService';
import {
  buildConfigStartRequest,
  buildFindCeilingStartRequest,
  buildProfileStartRequest,
  type PluginStartRequest,
} from './mcp/startRequest';
import { BUILT_IN_PROFILES, byCategory, GgProfile, loadCustomProfiles } from './profiles/profileCatalog';
import {
  appendSloGuardArgs,
  buildFindCeilingArgs,
  type SloGuardOptions,
  validateFindCeilingDuration,
} from './run/autopilotArgs';
import { buildConfigRunArgs, buildProfileRunArgs, SnapOptions } from './run/runArgs';
import type { GgRunner } from './run/runner';

const LAST_PROFILE_KEY = 'gg.lastProfile';
const DURATION_RE = /^(\d+(h|m|s|ms))+$/;
/** Backs the `gg.hasSiblingConfig` "when" clause for the `gg.runConfig` context-menu entry on .http/.rest files. */
const HAS_SIBLING_CONFIG_CONTEXT_KEY = 'gg.hasSiblingConfig';

// ─────────────────────────────────────────────────────────────────────────────
// RunCommands
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Registers `gg.run` and `gg.runConfig` and drives the UX flow for each:
 * profile picking (with category grouping + last-used memory), peak RPS /
 * duration overrides, and the snap checkbox+tag prompt — then hands off to
 * `GgRunner` to actually run `gg` headlessly.
 *
 * Live progress (status, metrics, charts) is rendered by `RunPanel`, which
 * subscribes to `GgRunner` directly and needs no wiring here. The Output
 * Channel below is just an `$ gg ...` transparency log of what was invoked.
 */
export class RunCommands implements vscode.Disposable {
  private readonly _disposables: vscode.Disposable[] = [];
  private readonly _output: vscode.OutputChannel;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly configMgr: ConfigManager,
    private readonly installer: Installer,
    private readonly runner: GgRunner,
    private readonly daemonController?: DaemonRunController,
    private readonly resolveDaemonOptions?: (binPath: string, targetPath?: string) => Promise<DaemonStartOptions | undefined>,
  ) {
    this._output = vscode.window.createOutputChannel('Gopher Glide');

    this._disposables.push(
      this._output,
      vscode.commands.registerCommand('gg.run', (uri?: vscode.Uri) => this._cmdRun(uri)),
      vscode.commands.registerCommand('gg.runFindCeiling', (uri?: vscode.Uri) => this._cmdRunFindCeiling(uri)),
      vscode.commands.registerCommand('gg.runConfig', (uri?: vscode.Uri) => this._cmdRunConfig(uri)),
      vscode.commands.registerCommand('gg.copyCommand', (uri?: vscode.Uri) => this._cmdCopyCommand(uri)),
      vscode.window.onDidChangeActiveTextEditor(() => this._updateContextKeys()),
      vscode.workspace.onDidCreateFiles(() => this._updateContextKeys()),
      vscode.workspace.onDidDeleteFiles(() => this._updateContextKeys()),
      vscode.workspace.onDidRenameFiles(() => this._updateContextKeys()),
    );
    void this._updateContextKeys();
  }

  dispose(): void {
    this._disposables.forEach((d) => d.dispose());
    this._disposables.length = 0;
  }

  // ── gg.run / gg.copyCommand — profile-driven run for a .http file ─────────
  // Both share the same prompt flow (profile, RPS/duration overrides, snap);
  // they only differ in what happens with the resulting command.

  private async _cmdRun(uri?: vscode.Uri): Promise<void> {
    const prepared = await this._prepareProfileRun(uri);
    if (!prepared) {
      return;
    }
    await this._launchRun(prepared.binPath, prepared.args, prepared.daemonRequest, prepared.targetPath);
  }

  private async _cmdCopyCommand(uri?: vscode.Uri): Promise<void> {
    const prepared = await this._prepareProfileRun(uri);
    if (!prepared) {
      return;
    }
    await vscode.env.clipboard.writeText([prepared.binPath, ...prepared.args].join(' '));
    vscode.window.showInformationMessage('Gopher Glide: Command copied to clipboard.');
  }

  private async _cmdRunFindCeiling(uri?: vscode.Uri): Promise<void> {
    const httpFile = this._resolveHttpFileTarget(uri);
    if (!httpFile) {
      vscode.window.showErrorMessage('Gopher Glide: Open or select a .http file to run.');
      return;
    }

    await this.installer.ensureInstalled();
    const binPath = this.configMgr.effectiveBinaryPath;
    if (!(await this.ensureMinVersion(GgVersion.MIN_V15_VERSION, 'Autopilot: Find Ceiling', binPath))) {
      return;
    }

    const built = await this._promptAndBuildFindCeilingArgs(httpFile);
    if (!built) {
      return;
    }
    await this._launchRun(binPath, built.args, built.daemonRequest, httpFile);
  }

  /**
   * Ensures the active `gg` binary is at least `minVersion`. On older binaries,
   * surfaces the installer's upgrade/install action and returns `false`.
   */
  async ensureMinVersion(
    minVersion: GgVersion,
    featureName: string,
    binPath: string = this.configMgr.effectiveBinaryPath,
  ): Promise<boolean> {
    const installed = await this.installer.getInstalledGgVersion(binPath);
    if (installed && installed.isAtLeast(minVersion)) {
      return true;
    }
    const action = this.installer.getUpgradeAction(binPath);
    const installedText = installed ? ` (installed: ${installed.toString()})` : '';
    const picked = await vscode.window.showWarningMessage(
      `Gopher Glide: ${featureName} requires gg ${minVersion.toString()}+${installedText}.`,
      action.label,
    );
    if (picked === action.label) {
      await vscode.commands.executeCommand(action.command);
    }
    return false;
  }

  private async _prepareProfileRun(
    uri?: vscode.Uri,
  ): Promise<{ binPath: string; args: string[]; daemonRequest?: PluginStartRequest; targetPath: string } | undefined> {
    const httpFile = this._resolveHttpFileTarget(uri);
    if (!httpFile) {
      vscode.window.showErrorMessage('Gopher Glide: Open or select a .http file to run.');
      return undefined;
    }

    await this.installer.ensureInstalled();
    const binPath = this.configMgr.effectiveBinaryPath;

    const customProfiles = await loadCustomProfiles(binPath);
    const allProfiles: GgProfile[] = [...BUILT_IN_PROFILES, ...customProfiles];

    const lastProfile = this.context.workspaceState.get<string>(LAST_PROFILE_KEY);
    const defaultProfileName = lastProfile ?? (this.configMgr.config.defaultProfile || undefined);

    const selection = await pickProfile(allProfiles, defaultProfileName);
    if (!selection) {
      return undefined;
    }

    if (selection.kind === 'find-ceiling') {
      if (!(await this.ensureMinVersion(GgVersion.MIN_V15_VERSION, 'Autopilot: Find Ceiling', binPath))) {
        return undefined;
      }
      const built = await this._promptAndBuildFindCeilingArgs(httpFile);
      return built ? { binPath, args: built.args, daemonRequest: built.daemonRequest, targetPath: httpFile } : undefined;
    }

    const { profile } = selection;

    const rpsResult = await promptPeakRpsOverride(profile);
    if (rpsResult.cancelled) {
      return undefined;
    }

    const durationResult = await promptDurationOverride(profile);
    if (durationResult.cancelled) {
      return undefined;
    }

    const installedVersion = await this.installer.getInstalledGgVersion(binPath);
    let sloGuard: SloGuardOptions | undefined;
    if (supportsV15(installedVersion)) {
      const sloResult = await promptSloGuardOptions();
      if (sloResult.cancelled) {
        return undefined;
      }
      sloGuard = sloResult.value;
    }

    const snap = await promptSnapOptions();
    if (!snap) {
      return undefined;
    }

    await this.context.workspaceState.update(LAST_PROFILE_KEY, profile.name);

    const profileOpts = {
      profileName: profile.name,
      httpFilePath: httpFile,
      peakRps: rpsResult.value,
      duration: durationResult.value,
      snap,
      heartbeatIntervalSeconds: this.configMgr.config.heartbeatIntervalSeconds,
    };
    let args = buildProfileRunArgs(profileOpts);
    if (sloGuard) {
      args = appendSloGuardArgs(args, sloGuard);
    }
    const daemonRequest = buildProfileStartRequest({ ...profileOpts, sloGuard });

    return { binPath, args, daemonRequest, targetPath: httpFile };
  }

  private async _promptAndBuildFindCeilingArgs(
    httpFilePath: string,
  ): Promise<{ args: string[]; daemonRequest: PluginStartRequest } | undefined> {
    const startRps = await promptPositiveInt('Autopilot Find Ceiling: Start RPS', 'Initial RPS to hold', '20');
    if (startRps === undefined) {
      return undefined;
    }
    const maxRps = await promptPositiveInt(
      'Autopilot Find Ceiling: Max RPS',
      `Upper RPS limit (>= ${startRps})`,
      String(Math.max(1000, startRps)),
      startRps,
    );
    if (maxRps === undefined) {
      return undefined;
    }
    const slo = await promptSloThresholds('Autopilot Find Ceiling');
    if (!slo) {
      return undefined;
    }
    const maxDuration = await vscode.window.showInputBox({
      title: 'Autopilot Find Ceiling: Max duration',
      prompt: 'Maximum run duration (>= 30s). Examples: 2m, 5m, 10m',
      value: '5m',
      placeHolder: '5m',
      ignoreFocusOut: true,
      validateInput: (v) => validateFindCeilingDuration(v),
    });
    if (maxDuration === undefined) {
      return undefined;
    }
    const snap = await promptSnapOptions();
    if (!snap) {
      return undefined;
    }
    const opts = {
      httpFilePath,
      startRps,
      maxRps,
      maxP99Ms: slo.maxP99Ms,
      maxErrorRatePct: slo.maxErrorRatePct,
      maxDuration: maxDuration.trim(),
      snap,
      heartbeatIntervalSeconds: this.configMgr.config.heartbeatIntervalSeconds,
    };
    return {
      args: buildFindCeilingArgs(opts),
      daemonRequest: buildFindCeilingStartRequest(opts),
    };
  }

  // ── gg.runConfig — config-driven run for a .gg.yaml (or .http w/ sibling) ──

  private async _cmdRunConfig(uri?: vscode.Uri): Promise<void> {
    const configPath = await this._resolveConfigTarget(uri);
    if (!configPath) {
      vscode.window.showErrorMessage(
        'Gopher Glide: No valid .gg.yaml config found (directly, or as a sibling of this .http file).',
      );
      return;
    }

    await this.installer.ensureInstalled();
    const binPath = this.configMgr.effectiveBinaryPath;

    const installedVersion = await this.installer.getInstalledGgVersion(binPath);
    let sloGuard: SloGuardOptions | undefined;
    if (supportsV15(installedVersion)) {
      const sloResult = await promptSloGuardOptions();
      if (sloResult.cancelled) {
        return;
      }
      sloGuard = sloResult.value;
    }

    const snap = await promptSnapOptions();
    if (!snap) {
      return;
    }

    const configOpts = {
      configPath,
      snap,
      heartbeatIntervalSeconds: this.configMgr.config.heartbeatIntervalSeconds,
    };
    let args = buildConfigRunArgs(configOpts);
    if (sloGuard) {
      args = appendSloGuardArgs(args, sloGuard);
    }
    const daemonRequest = buildConfigStartRequest({ ...configOpts, sloGuard });

    await this._launchRun(binPath, args, daemonRequest, configPath);
  }

  // ── Context keys (gate the gg.runConfig context-menu entry) ───────────────

  /**
   * Sets `gg.hasSiblingConfig` so the right-click "Run GG (Config)" entry
   * only appears on `.http`/`.rest` files when a sibling `.gg.yaml` actually
   * exists — `.gg.yaml` files themselves are gated by filename in the "when"
   * clause instead, so they don't need this key.
   */
  private async _updateContextKeys(): Promise<void> {
    const target = vscode.window.activeTextEditor?.document.uri.fsPath;
    const isHttpFile = !!target && HTTP_FILE_EXTENSIONS.has(path.extname(target).toLowerCase());
    const hasSiblingConfig = isHttpFile && !!(await findSiblingConfig(target!));
    await vscode.commands.executeCommand('setContext', HAS_SIBLING_CONFIG_CONTEXT_KEY, hasSiblingConfig);
  }

  // ── Target resolution ──────────────────────────────────────────────────────

  private _resolveHttpFileTarget(uri?: vscode.Uri): string | undefined {
    const target = uri?.fsPath ?? vscode.window.activeTextEditor?.document.uri.fsPath;
    if (!target) {
      return undefined;
    }
    return HTTP_FILE_EXTENSIONS.has(path.extname(target).toLowerCase()) ? target : undefined;
  }

  /** Resolves a `.gg.yaml` directly, or via a sibling lookup from a `.http` file — and validates it parses. */
  private async _resolveConfigTarget(uri?: vscode.Uri): Promise<string | undefined> {
    const target = uri?.fsPath ?? vscode.window.activeTextEditor?.document.uri.fsPath;
    if (!target) {
      return undefined;
    }

    let configPath: string | undefined;
    if (isGgConfigFile(path.basename(target))) {
      configPath = target;
    } else if (HTTP_FILE_EXTENSIONS.has(path.extname(target).toLowerCase())) {
      configPath = await findSiblingConfig(target);
    }
    if (!configPath) {
      return undefined;
    }

    const text = await fs.promises.readFile(configPath, 'utf-8').catch(() => undefined);
    return text !== undefined && parseGgConfig(text) ? configPath : undefined;
  }

  // ── Execution ──────────────────────────────────────────────────────────────

  private async _launchRun(
    binPath: string,
    args: string[],
    daemonRequest?: PluginStartRequest,
    targetPath?: string,
  ): Promise<void> {
    if (
      daemonRequest
      && this.daemonController
      && this.resolveDaemonOptions
      && this.configMgr.config.daemon.routeUserRuns
    ) {
      const installed = await this.installer.getInstalledGgVersion(binPath);
      if (supportsV15(installed)) {
        const daemonOpts = await this.resolveDaemonOptions(binPath, targetPath);
        if (daemonOpts) {
          this._output.appendLine(`$ [gg mcp daemon] POST /plugin/start ${JSON.stringify(daemonRequest)}`);
          await this.daemonController.startViaDaemon(daemonRequest, daemonOpts, () => {
            this._runHeadless(binPath, args);
          });
          return;
        }
      }
    }
    this._runHeadless(binPath, args);
  }

  private _runHeadless(binPath: string, args: string[]): void {
    this._output.appendLine(`$ ${binPath} ${args.join(' ')}`);
    if (this.daemonController) {
      this.daemonController.startDirect(binPath, args);
    } else {
      this.runner.start(binPath, args);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// UX flow helpers
// ─────────────────────────────────────────────────────────────────────────────

interface ProfilePickItem extends vscode.QuickPickItem {
  profile?: GgProfile;
  findCeiling?: boolean;
}

type ProfilePickSelection = { kind: 'profile'; profile: GgProfile } | { kind: 'find-ceiling' };

/** Category-grouped QuickPick over `profiles` (with Autopilot: Find Ceiling at top), pre-highlighting `defaultProfileName` if present. */
function pickProfile(profiles: GgProfile[], defaultProfileName: string | undefined): Promise<ProfilePickSelection | undefined> {
  const items: ProfilePickItem[] = [
    {
      label: '$(sparkle) Autopilot: Find Ceiling…',
      description: 'v1.5+ built-in',
      detail: 'Automatically step up RPS until your p99 / error-rate SLO breaches, then confirm the sustainable ceiling.',
      findCeiling: true,
    },
  ];
  for (const [category, list] of byCategory(profiles)) {
    items.push({ label: category, kind: vscode.QuickPickItemKind.Separator });
    for (const profile of list) {
      items.push({
        label: profile.name,
        description: `${profile.defaultPeakRps} rps · ${profile.defaultDuration}`,
        detail: profile.description,
        profile,
      });
    }
  }

  const qp = vscode.window.createQuickPick<ProfilePickItem>();
  qp.title = 'Gopher Glide: Select a profile';
  qp.items = items;
  qp.ignoreFocusOut = true;
  qp.matchOnDescription = true;
  qp.matchOnDetail = true;

  if (defaultProfileName) {
    const defaultItem = items.find((i) => i.profile?.name === defaultProfileName);
    if (defaultItem) {
      qp.activeItems = [defaultItem];
    }
  }

  return new Promise((resolve) => {
    qp.onDidAccept(() => {
      const selected = qp.selectedItems[0];
      qp.hide();
      if (selected?.findCeiling) {
        resolve({ kind: 'find-ceiling' });
      } else if (selected?.profile) {
        resolve({ kind: 'profile', profile: selected.profile });
      } else {
        resolve(undefined);
      }
    });
    qp.onDidHide(() => {
      qp.dispose();
      resolve(undefined);
    });
    qp.show();
  });
}

interface OverrideResult<T> {
  cancelled: boolean;
  value?: T;
}

async function promptPeakRpsOverride(profile: GgProfile): Promise<OverrideResult<number>> {
  const raw = await vscode.window.showInputBox({
    title: 'Gopher Glide: Peak RPS override (optional)',
    prompt: `Leave empty to use ${profile.name}'s default (${profile.defaultPeakRps} rps)`,
    placeHolder: String(profile.defaultPeakRps),
    ignoreFocusOut: true,
    validateInput: (value) => (!value.trim() || /^\d+$/.test(value.trim())
      ? undefined
      : 'Enter a positive integer, or leave empty'),
  });
  if (raw === undefined) {
    return { cancelled: true };
  }
  const trimmed = raw.trim();
  return { cancelled: false, value: trimmed ? parseInt(trimmed, 10) : undefined };
}

async function promptDurationOverride(profile: GgProfile): Promise<OverrideResult<string>> {
  const raw = await vscode.window.showInputBox({
    title: 'Gopher Glide: Duration override (optional)',
    prompt: `Leave empty to use ${profile.name}'s default (${profile.defaultDuration}). Examples: 30s, 2m, 1h30m`,
    placeHolder: profile.defaultDuration,
    ignoreFocusOut: true,
    validateInput: (value) => (!value.trim() || DURATION_RE.test(value.trim())
      ? undefined
      : 'Enter a Go-style duration (e.g. 30s, 2m, 1h30m), or leave empty'),
  });
  if (raw === undefined) {
    return { cancelled: true };
  }
  const trimmed = raw.trim();
  return { cancelled: false, value: trimmed || undefined };
}

/** Returns `undefined` if the user cancelled the flow at any point. */
async function promptSnapOptions(): Promise<SnapOptions | undefined> {
  const choice = await vscode.window.showQuickPick(
    [
      { label: 'No', picked: true, description: 'Run without capturing a snapshot' },
      { label: 'Yes', description: 'Capture a snapshot after this run (--snap)' },
    ],
    { title: 'Gopher Glide: Capture a snapshot after this run?', ignoreFocusOut: true },
  );
  if (!choice) {
    return undefined;
  }
  if (choice.label === 'No') {
    return { enabled: false };
  }

  const tag = await vscode.window.showInputBox({
    title: 'Gopher Glide: Snapshot tag (optional)',
    prompt: "Leave empty to use gg's default tag",
    ignoreFocusOut: true,
  });
  if (tag === undefined) {
    return undefined;
  }
  return { enabled: true, tag: tag.trim() || undefined };
}

async function promptPositiveInt(
  title: string,
  prompt: string,
  defaultValue: string,
  min = 1,
): Promise<number | undefined> {
  const raw = await vscode.window.showInputBox({
    title,
    prompt,
    value: defaultValue,
    placeHolder: defaultValue,
    ignoreFocusOut: true,
    validateInput: (v) => {
      const n = Number(v.trim());
      return Number.isSafeInteger(n) && n >= min ? undefined : `Enter an integer >= ${min}`;
    },
  });
  if (raw === undefined) {
    return undefined;
  }
  return parseInt(raw.trim(), 10);
}

async function promptSloThresholds(titlePrefix: string): Promise<SloGuardOptions | undefined> {
  const p99Raw = await vscode.window.showInputBox({
    title: `${titlePrefix}: Max P99 Latency (ms)`,
    prompt: 'P99 latency threshold in milliseconds (e.g. 250)',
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
    title: `${titlePrefix}: Max Error Rate (%)`,
    prompt: 'Error-rate threshold as a percentage (e.g. 1.0 = 1%)',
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
  return { maxP99Ms: Number(p99Raw.trim()), maxErrorRatePct: Number(errRaw.trim()) };
}

async function promptSloGuardOptions(): Promise<OverrideResult<SloGuardOptions>> {
  const choice = await vscode.window.showQuickPick(
    [
      { label: 'No', picked: true, description: 'Run without Autopilot SLO Guard' },
      { label: 'Yes', description: 'Clamp RPS automatically on a p99 or error-rate breach (--autopilot slo-guard)' },
    ],
    { title: 'Gopher Glide: Protect with Autopilot SLO Guard?', ignoreFocusOut: true },
  );
  if (!choice) {
    return { cancelled: true };
  }
  if (choice.label === 'No') {
    return { cancelled: false, value: undefined };
  }
  const thresholds = await promptSloThresholds('Autopilot SLO Guard');
  if (!thresholds) {
    return { cancelled: true };
  }
  return { cancelled: false, value: thresholds };
}
