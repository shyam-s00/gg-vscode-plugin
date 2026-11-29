import * as assert from 'assert';
import * as vscode from 'vscode';

import {
  GG_MCP_PROVIDER_ID,
  GG_MCP_SERVER_LABEL,
  GgMcpServerProvider,
  registerGgMcpServerProvider,
} from '../ai/mcpServerProvider';
import { GgVersion } from '../installer/version';
import type { DaemonBridge, DaemonEndpoint } from '../mcp/daemonService';

function fakeDaemon(initial?: DaemonEndpoint, startResult?: DaemonEndpoint | Error): DaemonBridge & { fireState: (ep: DaemonEndpoint | undefined) => void } {
  let endpoint = initial;
  const listeners = new Set<(ep: DaemonEndpoint | undefined) => void>();
  return {
    get endpoint() { return endpoint; },
    get isRunning() { return endpoint !== undefined; },
    async ensureStarted() {
      if (startResult instanceof Error) {
        throw startResult;
      }
      endpoint = startResult ?? {
        baseUrl: 'http://127.0.0.1:45678',
        mcpUrl: 'http://127.0.0.1:45678/mcp',
        token: 'abcdef0123456789abcdef0123456789',
        workspaceRoot: '/ws',
        binaryPath: '/usr/local/bin/gg',
      };
      return endpoint;
    },
    async postStart() { return { session_id: 's1' }; },
    async postControl() { return { ok: true }; },
    onEvent() { return () => {}; },
    onStateChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    fireState(ep) {
      endpoint = ep;
      listeners.forEach((l) => l(ep));
    },
  };
}

suite('GgMcpServerProvider', () => {
  test('returns [] for gg < v1.5.0', async () => {
    const provider = new GgMcpServerProvider({
      daemon: fakeDaemon(),
      getBinaryPath: () => '/usr/local/bin/gg',
      getVersion: async () => GgVersion.parse('1.3.0'),
      resolveDaemonOptions: async () => ({ binaryPath: '/usr/local/bin/gg', workspaceRoot: '/ws' }),
    });
    assert.deepStrictEqual(await provider.provideMcpServerDefinitions(), []);
    provider.dispose();
  });

  test('returns authenticated McpHttpServerDefinition when daemon is running, and lazily starts daemon on resolve', async () => {
    const daemon = fakeDaemon();
    const provider = new GgMcpServerProvider({
      daemon,
      getBinaryPath: () => '/usr/local/bin/gg',
      getVersion: async () => GgVersion.parse('1.5.0'),
      resolveDaemonOptions: async () => ({ binaryPath: '/usr/local/bin/gg', workspaceRoot: '/ws' }),
    });

    const initial = await provider.provideMcpServerDefinitions();
    assert.strictEqual(initial.length, 1);
    assert.strictEqual(initial[0].label, GG_MCP_SERVER_LABEL);

    const resolved = await provider.resolveMcpServerDefinition(initial[0]);
    assert.ok(resolved instanceof vscode.McpHttpServerDefinition);
    assert.strictEqual(resolved.uri.toString(), 'http://127.0.0.1:45678/mcp');
    assert.strictEqual(resolved.headers['Authorization'], 'Bearer abcdef0123456789abcdef0123456789');

    // Subsequent provide returns the live HTTP definition directly
    const live = await provider.provideMcpServerDefinitions();
    assert.ok(live[0] instanceof vscode.McpHttpServerDefinition);

    // Fires onDidChangeMcpServerDefinitions when daemon state changes
    let changed = 0;
    const sub = provider.onDidChangeMcpServerDefinitions(() => { changed++; });
    daemon.fireState(undefined);
    assert.strictEqual(changed, 1);
    sub.dispose();
    provider.dispose();
  });

  test('falls back to McpStdioServerDefinition (--attach) when daemon fails to start', async () => {
    const daemon = fakeDaemon(undefined, new Error('spawn failed'));
    const provider = new GgMcpServerProvider({
      daemon,
      getBinaryPath: () => '/opt/gg',
      getVersion: async () => GgVersion.parse('1.5.0'),
      resolveDaemonOptions: async () => ({ binaryPath: '/opt/gg', workspaceRoot: '/ws' }),
    });

    const [placeholder] = await provider.provideMcpServerDefinitions();
    const resolved = await provider.resolveMcpServerDefinition(placeholder);
    assert.ok(resolved instanceof vscode.McpStdioServerDefinition);
    assert.strictEqual(resolved.command, '/opt/gg');
    assert.deepStrictEqual(resolved.args, ['mcp', '--attach']);
    provider.dispose();
  });

  test('registerGgMcpServerProvider guards cleanly when vscode.lm is absent (VS Code forks)', () => {
    const provider = new GgMcpServerProvider({
      daemon: fakeDaemon(),
      getBinaryPath: () => 'gg',
      getVersion: async () => GgVersion.parse('1.5.0'),
      resolveDaemonOptions: async () => undefined,
    });

    const missing = registerGgMcpServerProvider(provider, null);
    assert.strictEqual(missing.registered, false);
    assert.doesNotThrow(() => missing.disposable.dispose());

    const emptyLm = registerGgMcpServerProvider(provider, {});
    assert.strictEqual(emptyLm.registered, false);

    let registeredId: string | undefined;
    const present = registerGgMcpServerProvider(provider, {
      registerMcpServerDefinitionProvider: (id) => {
        registeredId = id;
        return { dispose() {} };
      },
    });
    assert.strictEqual(present.registered, true);
    assert.strictEqual(registeredId, GG_MCP_PROVIDER_ID);
    provider.dispose();
  });
});
