import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

import {
  buildDaemonArgs,
  GgMcpDaemonService,
  parseListeningLine,
} from '../mcp/daemonService';
import type { PluginBridgeEvent } from '../mcp/pluginEvents';

const nonWindows = process.platform === 'win32' ? suite.skip : suite;
const GG_V15 = process.env['GG_V15'];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timed out');
    }
    await sleep(20);
  }
}

suite('daemonService pure helpers', () => {
  test('buildDaemonArgs includes port 0, exit-on-stdin-eof, limits, and repeatable allow-host', () => {
    assert.deepStrictEqual(
      buildDaemonArgs({ maxRps: 500, maxDuration: '5m', maxSessions: 3, allowHosts: ['127.0.0.1:8080', 'api.local'] }),
      [
        'mcp', '--port', '0', '--exit-on-stdin-eof',
        '--max-rps', '500', '--max-duration', '5m', '--max-sessions', '3',
        '--allow-host', '127.0.0.1:8080', '--allow-host', 'api.local',
      ],
    );
  });

  test('parseListeningLine strips /mcp to derive baseUrl', () => {
    const ann = parseListeningLine('{"event":"listening","pid":4242,"url":"http://127.0.0.1:51234/mcp"}');
    assert.deepStrictEqual(ann, {
      pid: 4242,
      mcpUrl: 'http://127.0.0.1:51234/mcp',
      baseUrl: 'http://127.0.0.1:51234',
    });
    assert.strictEqual(parseListeningLine('not json'), undefined);
    assert.strictEqual(parseListeningLine('{"event":"other"}'), undefined);
  });
});

nonWindows('GgMcpDaemonService lifecycle (fake daemon)', () => {
  test('spawns daemon, connects SSE, posts start/control, restarts if idle, and exits on stdin EOF', async function () {
    this.timeout(10_000);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-daemon-test-'));
    const scriptPath = path.join(tmpDir, 'fake-daemon.js');
    fs.writeFileSync(scriptPath, `#!/usr/bin/env node
const http = require('http');
const token = process.env.GG_MCP_TOKEN;
const sseClients = new Set();
const server = http.createServer((req, res) => {
  if (req.headers.authorization !== 'Bearer ' + token) { res.statusCode = 401; res.end('unauthorized'); return; }
  if (req.url === '/plugin/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': connected\\n\\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }
  let body = '';
  req.on('data', (c) => body += c);
  req.on('end', () => {
    const data = JSON.parse(body || '{}');
    if (req.url === '/plugin/start') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ session_id: 'sess-1' }));
      const msg = 'event: started\\ndata: ' + JSON.stringify({ session_id: 'sess-1', origin: 'user', lcp: { time: 't', event: 'started', capabilities: ['control.bias'] } }) + '\\n\\n';
      for (const c of sseClients) { c.write(msg); }
      return;
    }
    if (req.url === '/plugin/control') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, echo: data }));
      return;
    }
    res.statusCode = 404; res.end();
  });
});
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  console.log(JSON.stringify({ event: 'listening', pid: process.pid, url: 'http://127.0.0.1:' + port + '/mcp' }));
});
process.stdin.resume();
process.stdin.on('end', () => { server.close(() => process.exit(0)); });
`, { mode: 0o755 });

    const service = new GgMcpDaemonService();
    const events: PluginBridgeEvent[] = [];
    service.onEvent((e) => events.push(e));
    try {
      const ep = await service.ensureStarted({ binaryPath: scriptPath, workspaceRoot: tmpDir, snapshotsDir: path.join(tmpDir, 'snaps') });
      assert.ok(ep.baseUrl.startsWith('http://127.0.0.1:'));
      assert.strictEqual(ep.mcpUrl, `${ep.baseUrl}/mcp`);

      const started = await service.postStart({ http_path: '/tmp/a.http', profile: 'smoke' });
      assert.strictEqual(started.session_id, 'sess-1');
      await waitFor(() => events.some((e) => e.kind === 'envelope' && e.envelope.lcp.event === 'started'));

      const ctrl = await service.postControl({ session_id: 'sess-1', command: 'bias', amount: 5 });
      assert.strictEqual(ctrl.ok, true);

      // Active session blocks restartIfIdle
      assert.strictEqual(await service.restartIfIdle(), false);

      // Clean stop closes stdin -> fake daemon exits 0 cleanly
      await service.stop();
      assert.strictEqual(service.isRunning, false);
    } finally {
      service.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

(GG_V15 && process.platform !== 'win32' ? suite : suite.skip)('GgMcpDaemonService live (GG_V15)', () => {
  test('starts real gg v1.5.0 mcp daemon, streams /plugin/events, runs /plugin/start + /plugin/control, and exits on stdin EOF', async function () {
    this.timeout(45_000);
    const server = http.createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-mcp-live-'));
    const snapDir = path.join(tmpDir, 'snaps');
    const httpFile = path.join(tmpDir, 'live.http');
    fs.writeFileSync(httpFile, `### ping\nGET http://127.0.0.1:${port}/ping\n`);

    const service = new GgMcpDaemonService();
    const events: PluginBridgeEvent[] = [];
    service.onEvent((e) => events.push(e));

    try {
      const ep = await service.ensureStarted({
        binaryPath: GG_V15!,
        workspaceRoot: tmpDir,
        snapshotsDir: snapDir,
        allowHosts: [`127.0.0.1:${port}`],
      });
      assert.ok(ep.mcpUrl.endsWith('/mcp'));

      const { session_id } = await service.postStart({
        http_path: httpFile,
        profile: 'soak',
        peak_rps: 10,
        duration: '30s',
        allow_agent_steer: false,
      });
      assert.ok(session_id.length > 0);

      await waitFor(() => events.some((e) => e.kind === 'envelope' && e.envelope.session_id === session_id && e.envelope.lcp.event === 'started'), 15_000);

      await service.postControl({ session_id, id: 'm_1', command: 'mark', label: 'daemon-mark', elapsed_s: 0.2 });
      await waitFor(() => events.some((e) => e.kind === 'envelope' && e.envelope.lcp.event === 'mark' && e.envelope.lcp.label === 'daemon-mark'), 10_000);

      await service.postControl({ session_id, id: 's_1', command: 'stop' });
      await waitFor(() => events.some((e) => e.kind === 'envelope' && (e.envelope.lcp.event === 'stopped' || e.envelope.lcp.event === 'finished')), 15_000);

      await service.stop();
      assert.strictEqual(service.isRunning, false);
    } finally {
      service.dispose();
      await new Promise<void>((r) => server.close(() => r()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
