import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { extractHostsFromHttpText, scanWorkspaceHttpHosts } from '../mcp/httpHosts';
import {
  buildConfigStartRequest,
  buildFindCeilingStartRequest,
  buildProfileStartRequest,
} from '../mcp/startRequest';

suite('startRequest & httpHosts', () => {
  test('buildProfileStartRequest maps profile, snap, and optional SLO Guard', () => {
    const req = buildProfileStartRequest({
      profileName: 'soak',
      httpFilePath: '/ws/api.http',
      peakRps: 50,
      duration: '2m',
      snap: { enabled: true, tag: 'v1' },
      sloGuard: { maxP99Ms: 250, maxErrorRatePct: 1.5 },
    });
    assert.deepStrictEqual(req, {
      http_path: '/ws/api.http',
      profile: 'soak',
      peak_rps: 50,
      duration: '2m',
      snap: true,
      snap_tag: 'v1',
      allow_agent_steer: false,
      autopilot: {
        mode: 'slo-guard',
        max_p99_ms: 250,
        max_error_rate: 0.015,
      },
    });
  });

  test('buildConfigStartRequest sends config_path so relative httpFile resolves against config dir', () => {
    const req = buildConfigStartRequest({
      configPath: '/ws/perf/smoke.gg.yaml',
      snap: { enabled: true },
    });
    assert.deepStrictEqual(req, {
      config_path: '/ws/perf/smoke.gg.yaml',
      snap: true,
      allow_agent_steer: false,
    });
    assert.strictEqual('http_path' in req, false);
  });

  test('buildFindCeilingStartRequest maps find-ceiling params and validates duration >= 30s', () => {
    const req = buildFindCeilingStartRequest({
      httpFilePath: '/ws/api.http',
      startRps: 20,
      maxRps: 500,
      maxP99Ms: 200,
      maxErrorRatePct: 1.0,
      maxDuration: '5m',
    });
    assert.deepStrictEqual(req, {
      http_path: '/ws/api.http',
      allow_agent_steer: false,
      autopilot: {
        mode: 'find-ceiling',
        start_rps: 20,
        max_rps: 500,
        max_p99_ms: 200,
        max_error_rate: 0.01,
        max_duration: '5m',
      },
    });
    assert.throws(() => buildFindCeilingStartRequest({
      httpFilePath: '/ws/api.http',
      startRps: 20,
      maxRps: 500,
      maxP99Ms: 200,
      maxErrorRatePct: 1.0,
      maxDuration: '10s',
    }));
  });

  test('extractHostsFromHttpText extracts literal hosts and detects templated hosts', () => {
    const literal = extractHostsFromHttpText(`
      ### Ping
      GET http://127.0.0.1:8080/ping
      ### Orders
      POST https://API.Example.com/v1/orders
      # GET http://ignored.example.com/nope
    `);
    assert.deepStrictEqual(literal, { hosts: ['127.0.0.1:8080', 'api.example.com'], hasTemplatedHost: false });

    const templated = extractHostsFromHttpText('GET https://{{host}}/api/ping\n');
    assert.strictEqual(templated.hasTemplatedHost, true);
  });

  test('scanWorkspaceHttpHosts returns unique literal hosts, or [] when any file is templated', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-hosts-'));
    try {
      fs.writeFileSync(path.join(dir, 'a.http'), 'GET http://localhost:3000/a\n');
      fs.writeFileSync(path.join(dir, 'b.rest'), 'POST https://staging.example.com:8443/b\n');
      assert.deepStrictEqual(await scanWorkspaceHttpHosts(dir), ['localhost:3000', 'staging.example.com:8443']);

      fs.writeFileSync(path.join(dir, 'c.http'), 'GET http://{{baseUrl}}/c\n');
      assert.deepStrictEqual(await scanWorkspaceHttpHosts(dir), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
