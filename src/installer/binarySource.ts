import * as path from 'path';

// ─────────────────────────────────────────────────────────────────────────────
// Where the active gg binary came from, and therefore what "upgrade" can
// actually do about it. Pure (no vscode) so it is directly unit-testable.
//
// Resolution order at run time is: `gg.binaryPath` (if set and present), then
// `$GG_PATH`, then plain `gg` on PATH. A downloaded copy lands at the
// extension's storage path and is written into `gg.binaryPath` — so it
// outranks PATH/GG_PATH but is ignored if `gg.binaryPath` points elsewhere
// by deliberate choice.
// ─────────────────────────────────────────────────────────────────────────────

export type BinarySource =
  /** The copy the extension downloaded (or a `gg.binaryPath` the installer owns and may repoint). */
  | 'managed'
  /** A `gg.binaryPath` the user chose by hand. Never overwritten. */
  | 'custom'
  /** From the `GG_PATH` environment variable. */
  | 'env'
  /** A bare `gg` found on PATH. */
  | 'path';

export interface BinarySourceInputs {
  /** The binary the run uses (`ConfigManager.effectiveBinaryPath`). */
  effectivePath: string;
  /** Where the extension stores its downloaded binary. */
  storageBinPath: string;
  /** Raw `gg.binaryPath` setting ('' when unset). */
  binaryPathSetting: string;
  /**
   * The installer's "this setting is mine" flag (`MANAGED_BINARY_PATH_KEY`);
   * `false` only after the user picked a path by hand. Defaults to `true` when
   * never recorded, matching the installer's own treatment of legacy installs.
   */
  managedFlag: boolean;
  ggPathEnv?: string;
  /** Defaults to the current platform (path comparison is case-insensitive on Windows). */
  platform?: NodeJS.Platform;
}

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  if (!a || !b) {
    return false;
  }
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export function classifyBinarySource(i: BinarySourceInputs): BinarySource {
  const platform = i.platform ?? process.platform;

  if (samePath(i.effectivePath, i.storageBinPath, platform)) {
    return 'managed';
  }
  if (samePath(i.effectivePath, i.binaryPathSetting, platform)) {
    // Same rule the installer uses before repointing `gg.binaryPath`.
    return i.managedFlag ? 'managed' : 'custom';
  }
  if (i.ggPathEnv && samePath(i.effectivePath, i.ggPathEnv, platform)) {
    return 'env';
  }
  return 'path';
}

export type UpgradeActionKind = 'update' | 'installManaged' | 'openSettings';

/** What the "needs gg v1.3.0+" banner offers. Plain data so it can cross to the webview. */
export interface UpgradeAction {
  kind: UpgradeActionKind;
  source: BinarySource;
  label: string;
  /** VS Code command the host runs when the button is clicked (the webview never supplies it). */
  command: 'gg.checkForUpdates' | 'gg.openSettings';
  /** The binary this action is about, for display. */
  binaryPath: string;
  /** True when the action replaces the running binary and so must wait until the run ends (Windows can't overwrite a running exe). */
  blockedWhileRunning: boolean;
  /** One line explaining what the action does (or why it is not an automatic update). */
  hint: string;
}

export function describeUpgradeAction(
  i: BinarySourceInputs & { installationMode: 'auto' | 'manual' | 'pathOnly' },
): UpgradeAction {
  const source = classifyBinarySource(i);
  const binaryPath = i.effectivePath;

  // "Never download" means never: point at the setting instead of a download.
  if (i.installationMode === 'pathOnly') {
    return {
      kind: 'openSettings', source, binaryPath,
      label: 'Open Settings', command: 'gg.openSettings', blockedWhileRunning: false,
      hint: `Installation mode is "PATH only", so gg is never downloaded for you. Update the gg at ${binaryPath} yourself, or change gg.installationMode.`,
    };
  }

  switch (source) {
    case 'managed':
      return {
        kind: 'update', source, binaryPath,
        label: 'Update gg', command: 'gg.checkForUpdates', blockedWhileRunning: true,
        hint: 'Downloads the latest gg release; available once this run ends.',
      };
    case 'custom':
      return {
        kind: 'openSettings', source, binaryPath,
        label: 'Open Settings', command: 'gg.openSettings', blockedWhileRunning: false,
        hint: `You selected ${binaryPath} as gg.binaryPath, so a download would be ignored. Update that gg, or clear the setting to use a managed copy.`,
      };
    case 'env':
    case 'path':
      return {
        kind: 'installManaged', source, binaryPath,
        label: 'Install managed gg', command: 'gg.checkForUpdates', blockedWhileRunning: false,
        hint: `Downloads a copy managed by the extension, which takes priority. The gg at ${binaryPath} is left untouched.`,
      };
  }
}
