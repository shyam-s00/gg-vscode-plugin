import { execFile } from 'child_process';
import * as path from 'path';
import * as vscode from 'vscode';

import type { ConfigManager } from '../config/config';
import type { Installer } from '../installer/installer';
import { GgVersion, supportsV15 } from '../installer/version';
import type { LoadedSnap } from './snapModel';

// ─────────────────────────────────────────────────────────────────────────────
// Pure helpers — exported for direct unit testing (no vscode/I/O).
// ─────────────────────────────────────────────────────────────────────────────

export type SnapReportFormat = 'md' | 'html';

/** Infers the `gg snap report --format` value from a destination file path. */
export function inferReportFormat(destPath: string): SnapReportFormat {
  const ext = path.extname(destPath).toLowerCase();
  return ext === '.html' || ext === '.htm' ? 'html' : 'md';
}

/** Builds argv for `gg snap report <filePath> --format md|html [--out <dest>]`. */
export function buildSnapReportArgs(
  snapFilePath: string,
  format: SnapReportFormat,
  outPath?: string,
): string[] {
  const args = ['snap', 'report', snapFilePath, '--format', format];
  if (outPath) {
    args.push('--out', outPath);
  }
  return args;
}

/** Sanitizes a snapshot tag into a default filename for the Save dialog. */
export function defaultReportFilename(tag: string, format: SnapReportFormat): string {
  const clean = tag.trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'snapshot';
  return `gg-report-${clean}.${format}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Subprocess runner
// ─────────────────────────────────────────────────────────────────────────────

const REPORT_TIMEOUT_MS = 30_000;

export interface SnapReportResult {
  stdout: string;
  stderr: string;
  code: number;
}

/**
 * Runs `gg snap report ...` directly (without `--reporter json`, which `report`
 * does not take). Version banner goes to stderr; stdout is clean Markdown/HTML.
 */
export function runSnapReport(binaryPath: string, args: string[]): Promise<SnapReportResult> {
  return new Promise((resolve) => {
    execFile(binaryPath, args, { timeout: REPORT_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        stdout,
        stderr,
        code: typeof err?.code === 'number' ? err.code : (err ? 1 : 0),
      });
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Command handlers
// ─────────────────────────────────────────────────────────────────────────────

async function ensureReportSupported(installer: Installer, binPath: string): Promise<boolean> {
  const installed = await installer.getInstalledGgVersion(binPath);
  if (supportsV15(installed)) {
    return true;
  }
  const action = installer.getUpgradeAction(binPath);
  const installedText = installed ? ` (installed: ${installed.toString()})` : '';
  const picked = await vscode.window.showWarningMessage(
    `Gopher Glide: Snapshot report export requires gg ${GgVersion.MIN_V15_VERSION.toString()}+${installedText}.`,
    action.label,
  );
  if (picked === action.label) {
    await vscode.commands.executeCommand(action.command);
  }
  return false;
}

/** Prompts for a destination `.md` or `.html` path and runs `gg snap report --out`. */
export async function handleExportSnapReport(
  configMgr: ConfigManager,
  installer: Installer,
  snap: LoadedSnap,
): Promise<void> {
  await installer.ensureInstalled();
  const binPath = configMgr.effectiveBinaryPath;
  if (!(await ensureReportSupported(installer, binPath))) {
    return;
  }

  const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? path.dirname(snap.filePath);
  const defaultUri = vscode.Uri.file(path.join(workspaceDir, defaultReportFilename(snap.meta.tag, 'md')));

  const dest = await vscode.window.showSaveDialog({
    title: 'Export Gopher Glide Snapshot Report',
    defaultUri,
    filters: {
      Markdown: ['md'],
      HTML: ['html'],
    },
  });
  if (!dest) {
    return;
  }

  const format = inferReportFormat(dest.fsPath);
  const args = buildSnapReportArgs(snap.filePath, format, dest.fsPath);
  const res = await runSnapReport(binPath, args);
  if (res.code !== 0) {
    vscode.window.showErrorMessage(`Gopher Glide: Report export failed — ${res.stderr.trim() || `exit code ${res.code}`}`);
    return;
  }

  const open = await vscode.window.showInformationMessage(
    `Gopher Glide: Exported ${format.toUpperCase()} report to ${path.basename(dest.fsPath)}.`,
    'Open File',
  );
  if (open === 'Open File') {
    await vscode.commands.executeCommand('vscode.open', dest);
  }
}

/** Runs `gg snap report --format md` and copies the Markdown stdout to the clipboard. */
export async function handleCopySnapReportMarkdown(
  configMgr: ConfigManager,
  installer: Installer,
  snap: LoadedSnap,
): Promise<void> {
  await installer.ensureInstalled();
  const binPath = configMgr.effectiveBinaryPath;
  if (!(await ensureReportSupported(installer, binPath))) {
    return;
  }

  const args = buildSnapReportArgs(snap.filePath, 'md');
  const res = await runSnapReport(binPath, args);
  if (res.code !== 0) {
    vscode.window.showErrorMessage(`Gopher Glide: Failed to generate Markdown report — ${res.stderr.trim() || `exit code ${res.code}`}`);
    return;
  }

  await vscode.env.clipboard.writeText(res.stdout);
  vscode.window.showInformationMessage('Gopher Glide: PR Markdown report copied to clipboard.');
}
