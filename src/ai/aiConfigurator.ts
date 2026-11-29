import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import type { ConfigManager } from '../config/config';
import type { Installer } from '../installer/installer';
import { GgVersion, supportsV15 } from '../installer/version';
import type { DaemonStartOptions, GgMcpDaemonService } from '../mcp/daemonService';
import {
  addToGitInfoExclude,
  buildMcpInitArgs,
  chooseGgCommandForConfig,
  CLAUDE_SKILL_REL,
  COPILOT_AGENT_FILES,
  inspectWorkspaceAiStatus,
  patchMcpJsonForAttach,
  ROOT_MCP_REL,
  VSCODE_MCP_REL,
} from './aiConfig';

const WORKSPACE_ONBOARDING_SHOWN_KEY = 'gg.aiOnboardingShown';
const GLOBAL_DONT_ASK_AI_KEY = 'gg.dontAskForAiSetup';

interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

function runGgMcpInit(binaryPath: string, args: string[]): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(binaryPath, args, { timeout: 15_000 }, (err, stdout, stderr) => {
      resolve({
        stdout,
        stderr,
        code: typeof err?.code === 'number' ? err.code : (err ? 1 : 0),
      });
    });
  });
}

export interface AiConfiguratorDeps {
  context: vscode.ExtensionContext;
  configMgr: ConfigManager;
  installer: Installer;
  daemonService: GgMcpDaemonService;
  resolveWorkspaceRoot: () => string | undefined;
  resolveDaemonOptions: (binPath: string) => Promise<DaemonStartOptions | undefined>;
  mcpProviderRegistered: boolean;
}

export class AiConfigurator implements vscode.Disposable {
  private readonly _disposables: vscode.Disposable[] = [];

  constructor(private readonly deps: AiConfiguratorDeps) {
    this._disposables.push(
      vscode.commands.registerCommand('gg.configureAiAgents', () => this.configureAiAgents()),
    );
  }

  dispose(): void {
    this._disposables.forEach((d) => d.dispose());
    this._disposables.length = 0;
  }

  /**
   * One-time non-modal onboarding notification per workspace when `gg >= 1.5.0`,
   * the workspace contains `.http` or `.gg.yaml` files, and no AI agent/MCP
   * integration is configured yet.
   */
  async maybePromptOnboarding(): Promise<void> {
    if (this.deps.context.globalState.get<boolean>(GLOBAL_DONT_ASK_AI_KEY, false)) {
      return;
    }
    if (this.deps.context.workspaceState.get<boolean>(WORKSPACE_ONBOARDING_SHOWN_KEY, false)) {
      return;
    }
    const workspaceRoot = this.deps.resolveWorkspaceRoot();
    if (!workspaceRoot) {
      return;
    }
    const binPath = this.deps.configMgr.effectiveBinaryPath;
    const version = await this.deps.installer.getInstalledGgVersion(binPath);
    if (!supportsV15(version)) {
      return;
    }
    const status = inspectWorkspaceAiStatus(workspaceRoot);
    if (status.hasAnyLink) {
      return;
    }
    const files = await vscode.workspace.findFiles('**/*.{http,rest,gg.yaml}', '**/node_modules/**', 1);
    if (files.length === 0) {
      return;
    }

    await this.deps.context.workspaceState.update(WORKSPACE_ONBOARDING_SHOWN_KEY, true);
    const choice = await vscode.window.showInformationMessage(
      'Gopher Glide v1.5+ can connect AI agents (Copilot, Claude Code, Cursor) to your live load tests.',
      'Configure AI Agents…',
      "Don't Ask Again",
    );
    if (choice === 'Configure AI Agents…') {
      await this.configureAiAgents();
    } else if (choice === "Don't Ask Again") {
      await this.deps.context.globalState.update(GLOBAL_DONT_ASK_AI_KEY, true);
    }
  }

  /** Opens the interactive `Configure AI Agents…` QuickPick with live status and 1-click actions. */
  async configureAiAgents(): Promise<void> {
    await this.deps.installer.ensureInstalled();
    const binPath = this.deps.configMgr.effectiveBinaryPath;
    const version = await this.deps.installer.getInstalledGgVersion(binPath);
    if (!supportsV15(version)) {
      const action = this.deps.installer.getUpgradeAction(binPath);
      const installedText = version ? ` (installed: ${version.toString()})` : '';
      const picked = await vscode.window.showWarningMessage(
        `Gopher Glide: AI Agent & MCP integration requires gg ${GgVersion.MIN_V15_VERSION.toString()}+${installedText}.`,
        action.label,
      );
      if (picked === action.label) {
        await vscode.commands.executeCommand(action.command);
      }
      return;
    }

    const workspaceRoot = this.deps.resolveWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showErrorMessage('Gopher Glide: Open a workspace folder to configure AI agents.');
      return;
    }

    const status = inspectWorkspaceAiStatus(workspaceRoot);
    const ep = this.deps.daemonService.endpoint;
    const daemonPort = ep ? new URL(ep.baseUrl).port : undefined;

    type ActionId =
      | 'install-vscode'
      | 'preview-vscode'
      | 'install-claude'
      | 'preview-claude'
      | 'repair-attach'
      | 'start-daemon'
      | 'restart-daemon'
      | 'stop-daemon';

    interface AiQuickPickItem extends vscode.QuickPickItem {
      actionId?: ActionId;
    }

    const items: AiQuickPickItem[] = [
      { label: 'Live Status', kind: vscode.QuickPickItemKind.Separator },
      {
        label: this.deps.mcpProviderRegistered
          ? '$(check) Copilot MCP Provider: Active'
          : '$(info) Copilot MCP Provider: Unavailable in this editor',
        description: this.deps.mcpProviderRegistered ? 'Zero-config tools via vscode.lm' : 'Use .vscode/mcp.json or .mcp.json below',
      },
      {
        label: ep
          ? `$(server-process) Shared Daemon: Running (:${daemonPort})`
          : '$(circle-outline) Shared Daemon: Stopped',
        description: ep ? ep.mcpUrl : 'Starts lazily on demand',
      },
      { label: 'Workspace Setup', kind: vscode.QuickPickItemKind.Separator },
      {
        label: '$(sparkle) Install Copilot Custom Agents & .vscode/mcp.json',
        description: status.copilotAgentsMissing.length === 0 && status.vscodeMcp.usesAttach
          ? 'Installed'
          : `${status.copilotAgentsInstalled.length}/${COPILOT_AGENT_FILES.length} agents`,
        detail: 'Writes .github/agents/gg-{journey,pilot,triage}.agent.md and .vscode/mcp.json (with --attach)',
        actionId: 'install-vscode',
      },
      {
        label: '$(eye) Preview Copilot / VS Code Setup (--print)',
        detail: 'Inspect what `gg mcp init --ide vscode --print` will write before modifying files',
        actionId: 'preview-vscode',
      },
      {
        label: '$(plug) Install Claude Code / Cursor (.mcp.json + SKILL.md)',
        description: status.rootMcp.usesAttach && status.claudeSkillExists ? 'Installed' : 'Not linked',
        detail: `Writes ${ROOT_MCP_REL} (with --attach) and ${CLAUDE_SKILL_REL}`,
        actionId: 'install-claude',
      },
      {
        label: '$(eye) Preview Claude Code / Cursor Setup (--print)',
        detail: 'Inspect what `gg mcp init --ide claude --print` will write before modifying files',
        actionId: 'preview-claude',
      },
    ];

    if (status.vscodeMcp.needsAttachRepair || status.rootMcp.needsAttachRepair) {
      items.push({
        label: '$(wrench) Repair --attach in MCP config',
        description: 'Recommended',
        detail: 'Updates `gg` entry args to ["mcp", "--attach"] so agents stream into the live Run panel',
        actionId: 'repair-attach',
      });
    }

    items.push({ label: 'Daemon Controls', kind: vscode.QuickPickItemKind.Separator });
    if (ep) {
      items.push(
        { label: '$(debug-restart) Restart Shared Daemon', actionId: 'restart-daemon' },
        { label: '$(debug-stop) Stop Shared Daemon', actionId: 'stop-daemon' },
      );
    } else {
      items.push({ label: '$(play) Start Shared Daemon', actionId: 'start-daemon' });
    }

    const picked = await vscode.window.showQuickPick(items, {
      title: 'Gopher Glide: Configure AI Agents',
      ignoreFocusOut: true,
    });
    if (!picked?.actionId) {
      return;
    }

    const upgradeAction = this.deps.installer.getUpgradeAction(binPath);
    const { command: ggCmd, isAbsolute } = chooseGgCommandForConfig(binPath, upgradeAction.source);

    switch (picked.actionId) {
      case 'preview-vscode':
        await this._previewInit(binPath, 'vscode', workspaceRoot, ggCmd);
        return;
      case 'preview-claude':
        await this._previewInit(binPath, 'claude', workspaceRoot, ggCmd);
        return;
      case 'install-vscode':
        await this._applyInit(binPath, 'vscode', workspaceRoot, ggCmd, isAbsolute, VSCODE_MCP_REL);
        return;
      case 'install-claude':
        await this._applyInit(binPath, 'claude', workspaceRoot, ggCmd, isAbsolute, ROOT_MCP_REL);
        return;
      case 'repair-attach':
        this._repairAttach(workspaceRoot);
        return;
      case 'start-daemon':
      case 'restart-daemon': {
        if (picked.actionId === 'restart-daemon') {
          await this.deps.daemonService.stop();
        }
        const opts = await this.deps.resolveDaemonOptions(binPath);
        if (!opts) {
          vscode.window.showErrorMessage('Gopher Glide: Could not resolve workspace folder for daemon.');
          return;
        }
        try {
          const started = await this.deps.daemonService.ensureStarted(opts);
          vscode.window.showInformationMessage(
            `Gopher Glide: Shared MCP daemon running at ${started.mcpUrl}. If Claude Code or Cursor was already open, reconnect its gg MCP server (/mcp) so it attaches to this daemon.`,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          vscode.window.showErrorMessage(`Gopher Glide: Failed to start MCP daemon — ${msg}`);
        }
        return;
      }
      case 'stop-daemon':
        await this.deps.daemonService.stop();
        vscode.window.showInformationMessage('Gopher Glide: Shared MCP daemon stopped.');
        return;
    }
  }

  private async _previewInit(
    binPath: string,
    ide: 'vscode' | 'claude',
    workspaceRoot: string,
    ggCmd: string,
  ): Promise<void> {
    const args = buildMcpInitArgs({ ide, dir: workspaceRoot, ggPath: ggCmd, print: true });
    const res = await runGgMcpInit(binPath, args);
    if (res.code !== 0) {
      vscode.window.showErrorMessage(`Gopher Glide: Preview failed — ${res.stderr.trim() || `exit ${res.code}`}`);
      return;
    }
    const doc = await vscode.workspace.openTextDocument({ content: res.stdout, language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  private async _applyInit(
    binPath: string,
    ide: 'vscode' | 'claude',
    workspaceRoot: string,
    ggCmd: string,
    isAbsolute: boolean,
    mcpRelPath: string,
  ): Promise<void> {
    // Safe first pass without --force: creates missing files, never overwrites edited SKILL.md or .agent.md.
    const args = buildMcpInitArgs({ ide, dir: workspaceRoot, ggPath: ggCmd });
    const res = await runGgMcpInit(binPath, args);
    if (res.code !== 0) {
      vscode.window.showErrorMessage(`Gopher Glide: gg mcp init failed — ${res.stderr.trim() || `exit ${res.code}`}`);
      return;
    }

    // Post-edit the MCP JSON file so `gg` uses `["mcp", "--attach"]` (and confirm if replacing a differing command).
    const mcpFull = path.join(workspaceRoot, mcpRelPath);
    if (fs.existsSync(mcpFull)) {
      const raw = fs.readFileSync(mcpFull, 'utf-8');
      const patched = patchMcpJsonForAttach(raw, ggCmd);
      if (patched?.changed) {
        fs.writeFileSync(mcpFull, patched.updated, 'utf-8');
      }
    }

    if (isAbsolute) {
      const excludeChoice = await vscode.window.showInformationMessage(
        `Gopher Glide: AI agent config written (${mcpRelPath} uses absolute path "${ggCmd}"). Add ${mcpRelPath} to .git/info/exclude?`,
        'Add to .git/info/exclude',
        'Keep Tracked',
      );
      if (excludeChoice === 'Add to .git/info/exclude') {
        addToGitInfoExclude(workspaceRoot, [mcpRelPath]);
      }
    } else {
      vscode.window.showInformationMessage(`Gopher Glide: AI agent configuration updated (${ide}).`);
    }
  }

  private _repairAttach(workspaceRoot: string): void {
    const repaired: string[] = [];
    for (const rel of [VSCODE_MCP_REL, ROOT_MCP_REL]) {
      const full = path.join(workspaceRoot, rel);
      if (!fs.existsSync(full)) {
        continue;
      }
      const raw = fs.readFileSync(full, 'utf-8');
      const patched = patchMcpJsonForAttach(raw);
      if (patched?.changed) {
        fs.writeFileSync(full, patched.updated, 'utf-8');
        repaired.push(rel);
      }
    }
    if (repaired.length > 0) {
      vscode.window.showInformationMessage(`Gopher Glide: Updated to ["mcp", "--attach"] in ${repaired.join(', ')}.`);
    } else {
      vscode.window.showInformationMessage('Gopher Glide: MCP config already uses ["mcp", "--attach"].');
    }
  }
}
