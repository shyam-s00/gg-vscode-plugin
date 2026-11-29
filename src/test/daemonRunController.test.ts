import * as assert from 'assert';
import * as http from 'http';

import { DaemonRunController, MAX_QUEUED_AGENT_EVENTS } from '../mcp/daemonRunController';
import { GgMcpDaemonService } from '../mcp/daemonService';
import { GgRunner, type HeartbeatPayload, type RunStartingInfo } from '../run/runner';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timed out');
    }
    await sleep(15);
  }
}

interface FakeBridge {
  baseUrl: string;
  token: string;
  controls: Array<Record<string, unknown>>;
  pushSse: (eventName: string, data: unknown) => void;
  close: () => Promise<void>;
}

async function startFakeBridge(): Promise<FakeBridge> {
  const token = 'test-token-0123456789abcdef';
  const sseClients = new Set<http.ServerResponse>();
  const controls: Array<Record<string, unknown>> = [];

  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.statusCode = 401;
      res.end('unauthorized');
      return;
    }
    if (req.url === '/plugin/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}') as Record<string, unknown>;
      if (req.url === '/plugin/start') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ session_id: 'u1' }));
        return;
      }
      if (req.url === '/plugin/control') {
        controls.push(parsed);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    controls,
    pushSse: (eventName, data) => {
      const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
      for (const c of sseClients) {
        c.write(frame);
      }
    },
    close: async () => {
      for (const c of sseClients) {
        c.end();
      }
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

suite('DaemonRunController', () => {
  test('routes user runs through /plugin/start, sends explicit session_id on /plugin/control, and tracks ownsCommand', async function () {
    this.timeout(8000);
    const bridge = await startFakeBridge();
    const runner = new GgRunner();
    const daemon = new GgMcpDaemonService();
    const controller = new DaemonRunController(runner, daemon);

    const starts: RunStartingInfo[] = [];
    const heartbeats: HeartbeatPayload[] = [];
    const snaps: Array<{ sessionId: string; event: string }> = [];
    controller.onStarting((s) => starts.push(s));
    controller.onHeartbeat((p) => heartbeats.push(p));
    controller.onDaemonSnapEvent((s) => snaps.push(s));

    try {
      daemon.attachExternal({
        baseUrl: bridge.baseUrl,
        mcpUrl: `${bridge.baseUrl}/mcp`,
        token: bridge.token,
        workspaceRoot: '/ws',
        binaryPath: '/usr/local/bin/gg',
      });
      await sleep(50);

      let fellBack = false;
      const ok = await controller.startViaDaemon(
        { http_path: '/ws/a.http', profile: 'smoke', allow_agent_steer: false },
        { binaryPath: '/usr/local/bin/gg', workspaceRoot: '/ws' },
        () => { fellBack = true; },
      );
      assert.strictEqual(ok, true);
      assert.strictEqual(fellBack, false);
      assert.strictEqual(starts[0].viaDaemon, true);
      assert.strictEqual(starts[0].origin, 'user');

      bridge.pushSse('started', {
        session_id: 'u1',
        origin: 'user',
        lcp: {
          time: 't', event: 'started',
          capabilities: ['control.bias', 'control.mark', 'control.mark.elapsed', 'control.hold', 'control.autopilot', 'control.stop'],
        },
      });
      await waitFor(() => heartbeats.some((h) => h.event === 'started'));

      const biasId = controller.sendBias(5);
      const markId = controller.sendMark('deploy', 12.5);
      controller.setAgentSteer(true);
      assert.strictEqual(controller.ownsCommand(biasId), true);
      assert.strictEqual(controller.ownsCommand(markId), true);
      assert.strictEqual(controller.ownsCommand('c1'), false);

      await waitFor(() => bridge.controls.length === 3);
      assert.deepStrictEqual(bridge.controls[0], { session_id: 'u1', id: biasId, command: 'bias', amount: 5 });
      assert.deepStrictEqual(bridge.controls[1], { session_id: 'u1', id: markId, command: 'mark', label: 'deploy', elapsed_s: 12.5 });
      assert.deepStrictEqual(bridge.controls[2], { session_id: 'u1', command: 'agent_steer', allow: true });

      bridge.pushSse('finished', { session_id: 'u1', origin: 'user', lcp: { time: 't', event: 'finished' } });
      await waitFor(() => snaps.length === 1);
      assert.deepStrictEqual(snaps[0], { sessionId: 'u1', event: 'finished' });
    } finally {
      controller.dispose();
      daemon.dispose();
      runner.dispose();
      await bridge.close();
    }
  });

  test('adopts agent runs when idle, and queues agent runs while a user run is live without clobbering it', async function () {
    this.timeout(8000);
    const bridge = await startFakeBridge();
    const runner = new GgRunner();
    const daemon = new GgMcpDaemonService();
    const controller = new DaemonRunController(runner, daemon);

    const starts: RunStartingInfo[] = [];
    const heartbeats: HeartbeatPayload[] = [];
    const queued: string[] = [];
    controller.onStarting((s) => starts.push(s));
    controller.onHeartbeat((p) => heartbeats.push(p));
    controller.onAgentRunQueued((q) => queued.push(q.sessionId));

    try {
      daemon.attachExternal({
        baseUrl: bridge.baseUrl,
        mcpUrl: `${bridge.baseUrl}/mcp`,
        token: bridge.token,
        workspaceRoot: '/ws',
        binaryPath: '/usr/local/bin/gg',
      });
      await sleep(50);

      // Start a live user run first.
      await controller.startViaDaemon(
        { http_path: '/ws/a.http', profile: 'smoke' },
        { binaryPath: '/usr/local/bin/gg', workspaceRoot: '/ws' },
        () => {},
      );
      bridge.pushSse('started', { session_id: 'u1', origin: 'user', lcp: { time: 't', event: 'started', capabilities: ['control.stop'] } });
      await waitFor(() => heartbeats.length === 1);

      // Now an agent run starts while user run is live -> must be queued, NOT clobber u1!
      bridge.pushSse('started', { session_id: 'a1', origin: 'agent', lcp: { time: 't', event: 'started', profile: 'agent-run', capabilities: ['control.stop'] } });
      bridge.pushSse('heartbeat', { session_id: 'a1', origin: 'agent', lcp: { time: 't', event: 'heartbeat', actual_rps: 42, target_rps: 50 } });
      await waitFor(() => queued.length === 1);
      assert.strictEqual(queued[0], 'a1');
      assert.strictEqual(controller.activeSessionId, 'u1', 'live user run must not be clobbered');
      assert.strictEqual(MAX_QUEUED_AGENT_EVENTS, 300);

      // Once u1 finishes, queued a1 is adopted and replayed!
      bridge.pushSse('finished', { session_id: 'u1', origin: 'user', lcp: { time: 't', event: 'finished' } });
      await waitFor(() => controller.activeSessionId === 'a1' && heartbeats.some((h) => h.actual_rps === 42));
      assert.strictEqual(starts[starts.length - 1].origin, 'agent');
    } finally {
      controller.dispose();
      daemon.dispose();
      runner.dispose();
      await bridge.close();
    }
  });

  test('falls back to direct runner when daemon start fails', async () => {
    const runner = new GgRunner();
    const daemon = new GgMcpDaemonService();
    const controller = new DaemonRunController(runner, daemon);
    let fellBack = false;
    try {
      const ok = await controller.startViaDaemon(
        { http_path: '/ws/a.http', profile: 'smoke' },
        { binaryPath: '/nonexistent/gg-binary-xyz', workspaceRoot: '/ws' },
        () => { fellBack = true; },
      );
      assert.strictEqual(ok, false);
      assert.strictEqual(fellBack, true);
    } finally {
      controller.dispose();
      daemon.dispose();
      runner.dispose();
    }
  });
});
