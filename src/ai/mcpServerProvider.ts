import * as vscode from 'vscode';

import { type GgVersion, supportsV15 } from '../installer/version';
import type { DaemonBridge, DaemonStartOptions } from '../mcp/daemonService';

export const GG_MCP_PROVIDER_ID = 'gopherglide.gg';
export const GG_MCP_SERVER_LABEL = 'Gopher Glide (gg)';

export interface GgMcpServerProviderDeps {
  daemon: DaemonBridge;
  getBinaryPath: () => string;
  getVersion: (binPath: string) => Promise<GgVersion | undefined>;
  resolveDaemonOptions: (binPath: string) => Promise<DaemonStartOptions | undefined>;
}

/**
 * Native VS Code `McpServerDefinitionProvider` (`contributes.mcpServerDefinitionProviders`).
 *
 * Lets GitHub Copilot Agent Mode discover `gg`'s MCP tools with zero workspace
 * file edits. On resolution, lazily starts `GgMcpDaemonService` and returns an
 * authenticated `McpHttpServerDefinition` pointing straight at the workspace
 * daemon (falling back to `McpStdioServerDefinition` with `['mcp', '--attach']`
 * if the daemon cannot start). Returns `[]` on `gg < v1.5.0`.
 */
export class GgMcpServerProvider implements vscode.McpServerDefinitionProvider, vscode.Disposable {
  private readonly _emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeMcpServerDefinitions = this._emitter.event;
  private readonly _unsubDaemon: () => void;

  constructor(private readonly deps: GgMcpServerProviderDeps) {
    this._unsubDaemon = this.deps.daemon.onStateChange(() => {
      this.notifyChanged();
    });
  }

  notifyChanged(): void {
    this._emitter.fire();
  }

  dispose(): void {
    this._unsubDaemon();
    this._emitter.dispose();
  }

  async provideMcpServerDefinitions(): Promise<vscode.McpServerDefinition[]> {
    const binPath = this.deps.getBinaryPath();
    const version = await this.deps.getVersion(binPath);
    if (!supportsV15(version)) {
      return [];
    }

    const ep = this.deps.daemon.endpoint;
    if (ep) {
      return [
        new vscode.McpHttpServerDefinition(
          GG_MCP_SERVER_LABEL,
          vscode.Uri.parse(ep.mcpUrl),
          { Authorization: `Bearer ${ep.token}` },
          version?.toString(),
        ),
      ];
    }

    // Lightweight placeholder resolved lazily in `resolveMcpServerDefinition`.
    return [
      new vscode.McpStdioServerDefinition(
        GG_MCP_SERVER_LABEL,
        binPath,
        ['mcp', '--attach'],
        undefined,
        version?.toString(),
      ),
    ];
  }

  async resolveMcpServerDefinition(
    server: vscode.McpServerDefinition,
  ): Promise<vscode.McpServerDefinition | undefined> {
    const binPath = this.deps.getBinaryPath();
    const version = await this.deps.getVersion(binPath);
    if (!supportsV15(version)) {
      return undefined;
    }

    try {
      const opts = await this.deps.resolveDaemonOptions(binPath);
      if (opts) {
        const ep = await this.deps.daemon.ensureStarted(opts);
        return new vscode.McpHttpServerDefinition(
          GG_MCP_SERVER_LABEL,
          vscode.Uri.parse(ep.mcpUrl),
          { Authorization: `Bearer ${ep.token}` },
          version?.toString(),
        );
      }
    } catch {
      // Fall back to stdio `--attach` proxy if daemon startup fails.
    }

    if (server instanceof vscode.McpStdioServerDefinition) {
      return server;
    }
    return new vscode.McpStdioServerDefinition(
      GG_MCP_SERVER_LABEL,
      binPath,
      ['mcp', '--attach'],
      undefined,
      version?.toString(),
    );
  }
}

/**
 * Registers `GgMcpServerProvider` only when the host implements
 * `vscode.lm.registerMcpServerDefinitionProvider`, so the same `.vsix`
 * activates cleanly in VS Code forks (Cursor, Windsurf, VSCodium).
 */
export function registerGgMcpServerProvider(
  provider: GgMcpServerProvider,
  lmApi: { registerMcpServerDefinitionProvider?: typeof vscode.lm.registerMcpServerDefinitionProvider } | null = vscode.lm ?? null,
): { registered: boolean; disposable: vscode.Disposable } {
  if (typeof lmApi?.registerMcpServerDefinitionProvider === 'function') {
    return {
      registered: true,
      disposable: lmApi.registerMcpServerDefinitionProvider(GG_MCP_PROVIDER_ID, provider),
    };
  }
  return {
    registered: false,
    disposable: { dispose() {} },
  };
}
