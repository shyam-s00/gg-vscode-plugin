import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  addToGitInfoExclude,
  buildMcpInitArgs,
  chooseGgCommandForConfig,
  CLAUDE_SKILL_REL,
  COPILOT_AGENT_FILES,
  inspectWorkspaceAiStatus,
  patchMcpJsonForAttach,
  ROOT_MCP_REL,
  syncManagedMcpBinaryPaths,
  VSCODE_MCP_REL,
} from '../ai/aiConfig';

suite('aiConfig & onboarding helpers', () => {
  test('patchMcpJsonForAttach upgrades args to ["mcp", "--attach"] while preserving other servers', () => {
    const before = JSON.stringify({
      servers: {
        github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
        gg: { command: 'gg', args: ['mcp'] },
      },
    }, null, 2);

    const res = patchMcpJsonForAttach(before);
    assert.ok(res && res.changed);
    const parsed = JSON.parse(res.updated) as { servers: Record<string, { command: string; args: string[] }> };
    assert.deepStrictEqual(parsed.servers.gg, { command: 'gg', args: ['mcp', '--attach'] });
    assert.deepStrictEqual(parsed.servers.github, { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] });

    // Already patched -> changed: false
    const second = patchMcpJsonForAttach(res.updated);
    assert.ok(second && !second.changed);
  });

  test('patchMcpJsonForAttach also handles .mcp.json mcpServers schema', () => {
    const before = JSON.stringify({ mcpServers: { gg: { command: 'gg', args: ['mcp'] } } });
    const res = patchMcpJsonForAttach(before, '/opt/gg');
    assert.ok(res && res.changed);
    const parsed = JSON.parse(res.updated) as { mcpServers: { gg: { command: string; args: string[] } } };
    assert.deepStrictEqual(parsed.mcpServers.gg, { command: '/opt/gg', args: ['mcp', '--attach'] });
  });

  test('chooseGgCommandForConfig follows PATH-vs-absolute rule', () => {
    assert.deepStrictEqual(chooseGgCommandForConfig('gg', 'path'), { command: 'gg', isAbsolute: false });
    assert.deepStrictEqual(chooseGgCommandForConfig('/storage/gg', 'managed'), { command: '/storage/gg', isAbsolute: true });
    assert.deepStrictEqual(chooseGgCommandForConfig('/custom/gg', 'custom'), { command: '/custom/gg', isAbsolute: true });
    assert.deepStrictEqual(chooseGgCommandForConfig('/env/gg', 'env'), { command: '/env/gg', isAbsolute: true });
  });

  test('buildMcpInitArgs constructs safe --print and --force flags', () => {
    assert.deepStrictEqual(
      buildMcpInitArgs({ ide: 'vscode', dir: '/ws', ggPath: 'gg', print: true }),
      ['mcp', 'init', '--ide', 'vscode', '--dir', '/ws', '--gg-path', 'gg', '--print'],
    );
    assert.deepStrictEqual(
      buildMcpInitArgs({ ide: 'claude', dir: '/ws', ggPath: '/opt/gg', force: true }),
      ['mcp', 'init', '--ide', 'claude', '--dir', '/ws', '--gg-path', '/opt/gg', '--force'],
    );
  });

  test('inspectWorkspaceAiStatus detects Copilot agents, .vscode/mcp.json, .mcp.json, SKILL.md, and attach repair', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-ai-status-'));
    try {
      const empty = inspectWorkspaceAiStatus(dir);
      assert.strictEqual(empty.hasAnyLink, false);
      assert.strictEqual(empty.copilotAgentsMissing.length, COPILOT_AGENT_FILES.length);

      fs.mkdirSync(path.join(dir, '.vscode'), { recursive: true });
      fs.writeFileSync(path.join(dir, VSCODE_MCP_REL), JSON.stringify({ servers: { gg: { command: 'gg', args: ['mcp'] } } }));
      fs.mkdirSync(path.join(dir, '.claude', 'skills', 'gg'), { recursive: true });
      fs.writeFileSync(path.join(dir, CLAUDE_SKILL_REL), '# gg skill');

      const status = inspectWorkspaceAiStatus(dir);
      assert.strictEqual(status.hasAnyLink, true);
      assert.strictEqual(status.vscodeMcp.hasGgEntry, true);
      assert.strictEqual(status.vscodeMcp.needsAttachRepair, true);
      assert.strictEqual(status.vscodeMcp.usesAttach, false);
      assert.strictEqual(status.claudeSkillExists, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('syncManagedMcpBinaryPaths updates broken or managed absolute paths while leaving PATH and working custom paths untouched', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-ai-sync-'));
    try {
      const workingCustom = path.join(dir, 'custom-gg');
      fs.writeFileSync(workingCustom, '#!/bin/sh\n');
      const newManaged = path.join(dir, 'new-managed-gg');
      fs.writeFileSync(newManaged, '#!/bin/sh\n');

      // Broken absolute path in .vscode/mcp.json -> should be synced
      fs.mkdirSync(path.join(dir, '.vscode'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, VSCODE_MCP_REL),
        JSON.stringify({ servers: { gg: { command: '/nonexistent/old/gg', args: ['mcp', '--attach'] } } }),
      );
      // Working custom path in .mcp.json -> should stay untouched
      fs.writeFileSync(
        path.join(dir, ROOT_MCP_REL),
        JSON.stringify({ mcpServers: { gg: { command: workingCustom, args: ['mcp', '--attach'] } } }),
      );

      const updated = syncManagedMcpBinaryPaths(dir, newManaged);
      assert.deepStrictEqual(updated, [VSCODE_MCP_REL]);

      const vscodeJson = JSON.parse(fs.readFileSync(path.join(dir, VSCODE_MCP_REL), 'utf-8')) as { servers: { gg: { command: string } } };
      assert.strictEqual(vscodeJson.servers.gg.command, newManaged);

      const rootJson = JSON.parse(fs.readFileSync(path.join(dir, ROOT_MCP_REL), 'utf-8')) as { mcpServers: { gg: { command: string } } };
      assert.strictEqual(rootJson.mcpServers.gg.command, workingCustom);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('addToGitInfoExclude appends entries once when .git exists', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-ai-git-'));
    try {
      assert.strictEqual(addToGitInfoExclude(dir, [VSCODE_MCP_REL]), false, 'no .git dir');
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
      assert.strictEqual(addToGitInfoExclude(dir, [VSCODE_MCP_REL]), true);
      assert.strictEqual(addToGitInfoExclude(dir, [VSCODE_MCP_REL]), false, 'already listed');
      const content = fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf-8');
      assert.ok(content.includes(VSCODE_MCP_REL));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
