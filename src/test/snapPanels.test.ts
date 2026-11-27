import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';

import { computeDiff, buildSnapDiffHtml } from '../snap/diff/panel';
import { formatEndpointId, buildSnapViewHtml } from '../snap/view/panel';
import type { LoadedSnap } from '../snap/snapModel';

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

function makeEndpoint(id: string, p99: number, errorRate = 0, sampleCount = 100) {
  return {
    id,
    status_dist: { '200': 1 - errorRate, ...(errorRate > 0 ? { '500': errorRate } : {}) },
    latency: { p50: p99 * 0.5, p95: p99 * 0.9, p99, max: p99 * 1.2 },
    error_rate: errorRate,
    sample_count: sampleCount,
  };
}

function makeSnap(tag: string, startTime: string, endpoints = [makeEndpoint('GET:http://localhost/api', 100)]): LoadedSnap {
  return {
    version: 1,
    meta: { tag, start_time: startTime, end_time: startTime, peak_rps: 100, total_requests: 1000 },
    endpoints,
    filePath: `/snaps/${tag}.snap`,
    internalIndex: 1,
  };
}

const BASELINE = makeSnap('v1.0', '2026-06-01T10:00:00Z', [
  makeEndpoint('GET:http://localhost/users', 100, 0.01, 500),
  makeEndpoint('POST:http://localhost/items', 200, 0, 300),
  makeEndpoint('GET:http://localhost/old', 50, 0, 100),
]);

const COMPARE = makeSnap('v1.1', '2026-06-02T10:00:00Z', [
  makeEndpoint('GET:http://localhost/users', 130, 0.08, 510),  // p99 +30% → REGRESSION; err 0.08 > 0.05 → REGRESSION
  makeEndpoint('POST:http://localhost/items', 190, 0, 310),    // p99 -5% → improvement → PASS
  makeEndpoint('GET:http://localhost/new', 80, 0, 200),         // new endpoint → ADDED
  // GET:http://localhost/old missing → REMOVED
]);

// ─────────────────────────────────────────────────────────────────────────────
// formatEndpointId
// ─────────────────────────────────────────────────────────────────────────────

suite('formatEndpointId', () => {
  test('extracts method and path from a full URL', () => {
    assert.strictEqual(formatEndpointId('GET:http://localhost:8080/api/users'), 'GET /api/users');
  });

  test('includes query string in the formatted label', () => {
    assert.strictEqual(formatEndpointId('GET:http://localhost/search?q=foo'), 'GET /search?q=foo');
  });

  test('returns raw value when URL is not parseable', () => {
    assert.strictEqual(formatEndpointId('GET:/relative/path'), 'GET /relative/path');
  });

  test('returns the id unchanged when there is no colon separator', () => {
    assert.strictEqual(formatEndpointId('no-colon-here'), 'no-colon-here');
  });

  test('handles POST with a full URL', () => {
    assert.strictEqual(formatEndpointId('POST:http://api.example.com/v2/orders'), 'POST /v2/orders');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// computeDiff
// ─────────────────────────────────────────────────────────────────────────────

suite('computeDiff', () => {
  test('marks an endpoint with p99 > +20% as REGRESSION', () => {
    const diffs = computeDiff(BASELINE, COMPARE);
    const users = diffs.find((d) => d.id === 'GET:http://localhost/users');
    assert.ok(users);
    assert.strictEqual(users!.verdict, 'REGRESSION');
    assert.ok(users!.p99Delta !== undefined && users!.p99Delta > 20);
  });

  test('marks an endpoint with improved latency as PASS', () => {
    const diffs = computeDiff(BASELINE, COMPARE);
    const items = diffs.find((d) => d.id === 'POST:http://localhost/items');
    assert.ok(items);
    assert.strictEqual(items!.verdict, 'PASS');
    assert.ok(items!.p99Delta !== undefined && items!.p99Delta < 0);
  });

  test('marks a new endpoint as ADDED', () => {
    const diffs = computeDiff(BASELINE, COMPARE);
    const added = diffs.find((d) => d.id === 'GET:http://localhost/new');
    assert.ok(added);
    assert.strictEqual(added!.verdict, 'ADDED');
    assert.ok(!added!.baseline);
    assert.ok(added!.compare);
  });

  test('marks a missing endpoint as REMOVED', () => {
    const diffs = computeDiff(BASELINE, COMPARE);
    const removed = diffs.find((d) => d.id === 'GET:http://localhost/old');
    assert.ok(removed);
    assert.strictEqual(removed!.verdict, 'REMOVED');
    assert.ok(removed!.baseline);
    assert.ok(!removed!.compare);
  });

  test('marks high error_rate delta as REGRESSION even if latency is fine', () => {
    const base = makeSnap('b', '2026-01-01T00:00:00Z', [makeEndpoint('GET:http://x/y', 100, 0.01)]);
    const cmp = makeSnap('c', '2026-01-02T00:00:00Z', [makeEndpoint('GET:http://x/y', 102, 0.10)]);
    const diffs = computeDiff(base, cmp);
    assert.strictEqual(diffs[0].verdict, 'REGRESSION');
  });

  test('returns an empty array when both snaps have no endpoints', () => {
    const base = makeSnap('b', '2026-01-01T00:00:00Z', []);
    const cmp = makeSnap('c', '2026-01-02T00:00:00Z', []);
    assert.deepStrictEqual(computeDiff(base, cmp), []);
  });

  test('always orders oldest as baseline when inputs are swapped', () => {
    // showSnapDiff handles ordering, not computeDiff — but the diff itself
    // should still work correctly regardless of argument order.
    const diffs = computeDiff(COMPARE, BASELINE);
    // Now COMPARE is passed as "baseline" → users endpoint regresses in the opposite direction
    const users = diffs.find((d) => d.id === 'GET:http://localhost/users');
    assert.ok(users && users.p99Delta !== undefined && users.p99Delta < 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// HTML smoke tests
// ─────────────────────────────────────────────────────────────────────────────

const FAKE_WEBVIEW = {
  cspSource: 'vscode-webview://fake',
  asWebviewUri: (uri: vscode.Uri) => uri,
} as unknown as vscode.Webview;
// Must be a real path — readTemplate() reads dist/<relDir>/view.html from it,
// and `pretest` builds dist/ before the test run.
const FAKE_EXTENSION_URI = vscode.Uri.file(path.join(__dirname, '..', '..'));

function snapWithMeta(tag: string, startTime: string, over: Partial<LoadedSnap['meta']>): LoadedSnap {
  const base = makeSnap(tag, startTime);
  return { ...base, meta: { ...base.meta, ...over } };
}

const ANNOTATED = snapWithMeta('annotated', '2026-10-13T23:10:12Z', {
  end_time: '2026-10-13T23:10:26Z',
  final_bias: 15,
  marks: [{ label: 'cache-warm', elapsed_s: 6 }],
  bias_events: [{ amount: 15, cumulative: 15, elapsed_s: 3 }],
});

suite('buildSnapViewHtml', () => {
  test('contains the snapshot tag in the output', () => {
    const snap = makeSnap('v2.0', '2026-06-01T10:00:00Z');
    const html = buildSnapViewHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, snap, 'v2.0');
    assert.ok(html.includes('v2.0'));
  });

  test('contains a table row for each endpoint', () => {
    const snap = makeSnap('t', '2026-01-01T00:00:00Z', [
      makeEndpoint('GET:http://a/x', 10),
      makeEndpoint('POST:http://a/y', 20),
    ]);
    const html = buildSnapViewHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, snap, 't');
    assert.ok(html.includes('GET /x'));
    assert.ok(html.includes('POST /y'));
  });

  test('produces no unresolved template placeholders', () => {
    const html = buildSnapViewHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, makeSnap('t', '2026-01-01T00:00:00Z'), 't');
    assert.ok(!html.includes('{{'), 'found an unresolved template placeholder');
  });

  suite('manual changes', () => {
    test('a snapshot with marks and bias events gets the collapsible section, open by default', () => {
      const html = buildSnapViewHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, ANNOTATED, 'annotated');
      assert.ok(html.includes('id="manualChanges" open'));
      assert.ok(html.includes('cache-warm'));
      assert.ok(!html.includes('{{'));
    });

    test('the remembered collapsed state is honoured', () => {
      const html = buildSnapViewHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, ANNOTATED, 'annotated', undefined, true);
      assert.ok(html.includes('id="manualChanges">'));
      assert.ok(!html.includes('id="manualChanges" open'));
    });

    test('the section sits between the header and the endpoint split', () => {
      const html = buildSnapViewHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, ANNOTATED, 'annotated');
      assert.ok(html.indexOf('class="header"') < html.indexOf('id="manualChanges"'));
      assert.ok(html.indexOf('id="manualChanges"') < html.indexOf('id="splitPane"'));
    });

    test('a pre-1.3 snapshot shows only the one-line "not recorded" note', () => {
      const html = buildSnapViewHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, makeSnap('old', '2026-01-01T00:00:00Z'), 'old');
      assert.ok(html.includes('not recorded (needs gg v1.3.0+)'));
      assert.ok(!html.includes('<details'));
    });

    test('a v1.3 snapshot with no activity shows the one-line "none" note', () => {
      const html = buildSnapViewHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, snapWithMeta('quiet', '2026-01-01T00:00:00Z', { final_bias: 0 }), 'quiet');
      assert.ok(html.includes('No marks or bias changes during this run'));
      assert.ok(!html.includes('<details'));
    });

    test('a label that looks like a template placeholder is shown literally, not expanded', () => {
      const tricky = snapWithMeta('tricky', '2026-01-01T00:00:00Z', {
        final_bias: 0, marks: [{ label: '{{TABLE_ROWS}} {{EPS_JSON}} {{TAG}}', elapsed_s: 1 }],
      });
      const html = buildSnapViewHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, tricky, 'tricky');
      assert.ok(html.includes('{{TABLE_ROWS}} {{EPS_JSON}} {{TAG}}'));
    });

    test('mark labels cannot inject markup, even containing replacement patterns', () => {
      const evil = snapWithMeta('evil', '2026-01-01T00:00:00Z', {
        final_bias: 0, marks: [{ label: '<script>alert(1)</script> $& $1 $`', elapsed_s: 1 }],
      });
      const html = buildSnapViewHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, evil, 'evil');
      assert.ok(!html.includes('<script>alert(1)'));
      assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt; $&amp; $1 $`'));
    });

    test('v1.5 snapshot renders Autopilot banner above manualChanges, Origin badge, and report buttons', () => {
      const v15 = snapWithMeta('v15-agent', '2026-11-26T10:00:00Z', {
        final_bias: 0,
        origin: 'agent',
        autopilot: { mode: 'find-ceiling', outcome: 'ceiling_found', ceiling_rps: 350 },
        hold_events: [{ rps: 350, elapsed_s: 10, source: 'autopilot' }],
      });
      const html = buildSnapViewHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, v15, 'v15-agent');
      assert.ok(html.includes('id="originBadge"') && html.includes('Origin: 🤖 Agent'));
      assert.ok(html.includes('id="autopilotBanner"') && html.includes('350 RPS'));
      assert.ok(html.indexOf('id="autopilotBanner"') < html.indexOf('id="manualChanges"'));
      assert.ok(html.includes('id="exportReportBtn"') && html.includes('id="copyReportMdBtn"'));
      assert.ok(!html.includes('{{'));
    });
  });
});

suite('buildSnapDiffHtml', () => {
  test('contains both tag names', () => {
    const html = buildSnapDiffHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, BASELINE, COMPARE, 'v1.0', 'v1.1');
    assert.ok(html.includes('v1.0'));
    assert.ok(html.includes('v1.1'));
  });

  test('shows a regression summary when regressions exist', () => {
    const html = buildSnapDiffHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, BASELINE, COMPARE, 'v1.0', 'v1.1');
    assert.ok(html.includes('regression'));
  });

  test('produces no unresolved template placeholders', () => {
    const html = buildSnapDiffHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, BASELINE, COMPARE, 'v1.0', 'v1.1');
    assert.ok(!html.includes('{{'));
  });

  suite('manual changes notice', () => {
    test('no notice when neither snapshot recorded marks or bias changes (the dialog is unchanged)', () => {
      const html = buildSnapDiffHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, BASELINE, COMPARE, 'v1.0', 'v1.1');
      assert.ok(!html.includes('manualChangesNotice'));
    });

    test('a notice naming each side when only the target had manual changes', () => {
      const html = buildSnapDiffHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, BASELINE, ANNOTATED, 'v1.0', 'annotated');
      assert.ok(html.includes('id="manualChangesNotice"'));
      assert.ok(html.includes('baseline had no bias changes or marks; target had 1 bias change (final +15) and 1 mark.'));
      assert.ok(!html.includes('{{'));
    });

    test('also shown alongside the configuration-mismatch warning, which keeps priority', () => {
      const a = snapWithMeta('a', '2026-06-01T10:00:00Z', { config_hash: 'aaa' });
      const b = snapWithMeta('b', '2026-06-02T10:00:00Z', { config_hash: 'bbb', final_bias: 5, bias_events: [{ amount: 5, cumulative: 5, elapsed_s: 1 }] });
      const html = buildSnapDiffHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, a, b, 'a', 'b');
      assert.ok(html.indexOf('warning-banner') < html.indexOf('manualChangesNotice'));
    });

    test('the notice is shown whichever way the two snapshots are passed (oldest is always the baseline)', () => {
      const html = buildSnapDiffHtml(FAKE_WEBVIEW, FAKE_EXTENSION_URI, ANNOTATED, BASELINE, 'annotated', 'v1.0');
      assert.ok(html.includes('manualChangesNotice'));
    });
  });
});
