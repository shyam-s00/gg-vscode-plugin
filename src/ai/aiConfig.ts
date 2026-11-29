// ─────────────────────────────────────────────────────────────────────────────
// Pure workspace inspection, MCP config patching (`--attach`), PATH-vs-absolute
// command resolution, and `.git/info/exclude` helpers. Zero vscode imports.
// ─────────────────────────────────────────────────────────────────────────────

import * as fs from 'fs';
import * as path from 'path';

import type { BinarySource } from '../installer/binarySource';

export const COPILOT_AGENT_FILES = [
  '.github/agents/gg-journey.agent.md',
  '.github/agents/gg-pilot.agent.md',
  '.github/agents/gg-triage.agent.md',
] as const;

export const VSCODE_MCP_REL = '.vscode/mcp.json';
export const ROOT_MCP_REL = '.mcp.json';
export const CLAUDE_SKILL_REL = '.claude/skills/gg/SKILL.md';

export interface McpFileStatus {
  exists: boolean;
  hasGgEntry: boolean;
  command?: string;
  args?: string[];
  usesAttach: boolean;
  needsAttachRepair: boolean;
  parseError?: boolean;
}

export interface WorkspaceAiStatus {
  workspaceRoot: string;
  copilotAgentsInstalled: string[];
  copilotAgentsMissing: string[];
  vscodeMcp: McpFileStatus;
  rootMcp: McpFileStatus;
  claudeSkillExists: boolean;
  hasAnyLink: boolean;
}

function getServersContainer(root: Record<string, unknown>): Record<string, unknown> | undefined {
  if (root.servers && typeof root.servers === 'object' && !Array.isArray(root.servers)) {
    return root.servers as Record<string, unknown>;
  }
  if (root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)) {
    return root.mcpServers as Record<string, unknown>;
  }
  return undefined;
}

/** Inspects one `.vscode/mcp.json` or `.mcp.json` file for a `gg` server entry and `--attach` args. */
export function inspectMcpFile(filePath: string): McpFileStatus {
  if (!fs.existsSync(filePath)) {
    return { exists: false, hasGgEntry: false, usesAttach: false, needsAttachRepair: false };
  }
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return { exists: true, hasGgEntry: false, usesAttach: false, needsAttachRepair: false, parseError: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { exists: true, hasGgEntry: false, usesAttach: false, needsAttachRepair: false, parseError: true };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { exists: true, hasGgEntry: false, usesAttach: false, needsAttachRepair: false, parseError: true };
  }
  const container = getServersContainer(parsed as Record<string, unknown>);
  const gg = container?.gg;
  if (!gg || typeof gg !== 'object' || Array.isArray(gg)) {
    return { exists: true, hasGgEntry: false, usesAttach: false, needsAttachRepair: false };
  }
  const ggObj = gg as Record<string, unknown>;
  const command = typeof ggObj.command === 'string' ? ggObj.command : undefined;
  const args = Array.isArray(ggObj.args)
    ? ggObj.args.filter((a): a is string => typeof a === 'string')
    : undefined;
  const usesAttach = Boolean(args && args.includes('mcp') && args.includes('--attach'));
  const needsAttachRepair = Boolean(args && args.includes('mcp') && !args.includes('--attach'));
  return { exists: true, hasGgEntry: true, command, args, usesAttach, needsAttachRepair };
}

/** Inspects all AI agent / MCP config files under `workspaceRoot`. */
export function inspectWorkspaceAiStatus(workspaceRoot: string): WorkspaceAiStatus {
  const copilotAgentsInstalled: string[] = [];
  const copilotAgentsMissing: string[] = [];
  for (const rel of COPILOT_AGENT_FILES) {
    if (fs.existsSync(path.join(workspaceRoot, rel))) {
      copilotAgentsInstalled.push(rel);
    } else {
      copilotAgentsMissing.push(rel);
    }
  }

  const vscodeMcp = inspectMcpFile(path.join(workspaceRoot, VSCODE_MCP_REL));
  const rootMcp = inspectMcpFile(path.join(workspaceRoot, ROOT_MCP_REL));
  const claudeSkillExists = fs.existsSync(path.join(workspaceRoot, CLAUDE_SKILL_REL));

  const hasAnyLink = copilotAgentsInstalled.length > 0
    || vscodeMcp.hasGgEntry
    || rootMcp.hasGgEntry
    || claudeSkillExists;

  return {
    workspaceRoot,
    copilotAgentsInstalled,
    copilotAgentsMissing,
    vscodeMcp,
    rootMcp,
    claudeSkillExists,
    hasAnyLink,
  };
}

/**
 * Post-edits a `.vscode/mcp.json` or `.mcp.json` document so the `gg` entry
 * uses `"args": ["mcp", "--attach"]` (and optionally updates `command`),
 * preserving every other server and key untouched.
 */
export function patchMcpJsonForAttach(
  jsonText: string,
  expectedCommand?: string,
): { updated: string; changed: boolean } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  const root = parsed as Record<string, unknown>;
  const container = getServersContainer(root);
  const gg = container?.gg;
  if (!gg || typeof gg !== 'object' || Array.isArray(gg)) {
    return undefined;
  }

  const ggObj = gg as Record<string, unknown>;
  let changed = false;

  const currentArgs = Array.isArray(ggObj.args) ? ggObj.args : [];
  if (
    currentArgs.length !== 2
    || currentArgs[0] !== 'mcp'
    || currentArgs[1] !== '--attach'
  ) {
    ggObj.args = ['mcp', '--attach'];
    changed = true;
  }

  if (expectedCommand && ggObj.command !== expectedCommand) {
    ggObj.command = expectedCommand;
    changed = true;
  }

  return {
    updated: `${JSON.stringify(root, null, 2)}\n`,
    changed,
  };
}

/**
 * PATH-vs-absolute rule: write `"gg"` only when resolved from `$PATH`;
 * otherwise write the absolute path so MCP clients invoke the exact binary.
 */
export function chooseGgCommandForConfig(
  effectivePath: string,
  source: BinarySource,
): { command: string; isAbsolute: boolean } {
  if (source === 'path') {
    return { command: 'gg', isAbsolute: false };
  }
  return { command: effectivePath, isAbsolute: true };
}

/** Builds argv for `gg mcp init --ide <ide> --dir <dir> --gg-path <cmd> [--print] [--force]`. */
export function buildMcpInitArgs(opts: {
  ide: 'vscode' | 'claude' | 'all';
  dir: string;
  ggPath: string;
  print?: boolean;
  force?: boolean;
}): string[] {
  const args = ['mcp', 'init', '--ide', opts.ide, '--dir', opts.dir, '--gg-path', opts.ggPath];
  if (opts.print) {
    args.push('--print');
  }
  if (opts.force) {
    args.push('--force');
  }
  return args;
}

/**
 * Syncs absolute `gg` binary paths in `.vscode/mcp.json` and `.mcp.json` when
 * the Installer installs or updates the managed binary. Only touches entries
 * whose `command` is an absolute path that either matches `previousManagedPath`
 * or points to a missing/broken file on disk; leaves `"gg"` (PATH) and working
 * custom paths untouched.
 */
export function syncManagedMcpBinaryPaths(
  workspaceRoot: string,
  newBinaryPath: string,
  previousManagedPath?: string,
): string[] {
  const updatedFiles: string[] = [];
  for (const rel of [VSCODE_MCP_REL, ROOT_MCP_REL]) {
    const full = path.join(workspaceRoot, rel);
    const status = inspectMcpFile(full);
    if (!status.exists || !status.hasGgEntry || !status.command) {
      continue;
    }
    const cmd = status.command;
    if (!path.isAbsolute(cmd)) {
      continue; // bare "gg" on PATH — leave untouched
    }
    const isManaged = previousManagedPath !== undefined && path.resolve(cmd) === path.resolve(previousManagedPath);
    const isBroken = !fs.existsSync(cmd);
    if (!isManaged && !isBroken) {
      continue;
    }
    if (path.resolve(cmd) === path.resolve(newBinaryPath)) {
      continue;
    }
    try {
      const text = fs.readFileSync(full, 'utf-8');
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const container = getServersContainer(parsed);
      const gg = container?.gg as Record<string, unknown> | undefined;
      if (gg) {
        gg.command = newBinaryPath;
        fs.writeFileSync(full, `${JSON.stringify(parsed, null, 2)}\n`, 'utf-8');
        updatedFiles.push(rel);
      }
    } catch {
      // ignore unreadable/malformed file
    }
  }
  return updatedFiles;
}

/** Appends `relPaths` to `.git/info/exclude` if `.git` exists and entries aren't already listed. */
export function addToGitInfoExclude(workspaceRoot: string, relPaths: string[]): boolean {
  const gitDir = path.join(workspaceRoot, '.git');
  if (!fs.existsSync(gitDir) || !fs.statSync(gitDir).isDirectory()) {
    return false;
  }
  const infoDir = path.join(gitDir, 'info');
  const excludeFile = path.join(infoDir, 'exclude');
  fs.mkdirSync(infoDir, { recursive: true });
  const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf-8') : '';
  const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const toAdd = relPaths.filter((p) => !lines.has(p));
  if (toAdd.length === 0) {
    return false;
  }
  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(excludeFile, `${existing}${prefix}${toAdd.join('\n')}\n`, 'utf-8');
  return true;
}
