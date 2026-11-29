import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

import { renderAutopilotBanner, renderManualChangesNotice, renderManualChangesSection, renderOriginBadge } from '../snap/manualChangesHtml';
import {
  absenceNote,
  buildRunTimeline,
  changeStats,
  changeTiles,
  describeManualChanges,
  formatElapsed,
  formatSigned,
  readControlData,
  summarizeTimeline,
  timelineRows,
} from '../snap/runTimeline';
import { parseSnapFile } from '../snap/snapDataManager';
import type { SnapMeta } from '../snap/snapModel';

function fixtureMeta(name: string): SnapMeta {
  const text = fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf-8');
  const snap = parseSnapFile(text);
  assert.ok(snap, `${name} should parse`);
  return snap.meta;
}

const meta = (over: Partial<SnapMeta> = {}): SnapMeta => ({
  tag: 't', start_time: '2026-10-13T23:10:00Z', end_time: '2026-10-13T23:12:00Z', peak_rps: 10, total_requests: 1, ...over,
});

suite('formatting', () => {
  test('formatSigned uses a real minus sign', () => {
    assert.deepStrictEqual([formatSigned(5), formatSigned(-5), formatSigned(0)], ['+5', '−5', '0']);
  });

  test('formatElapsed is m:ss, truncating and never negative', () => {
    assert.deepStrictEqual(
      [formatElapsed(0), formatElapsed(6.01), formatElapsed(106.9), formatElapsed(3600), formatElapsed(-3)],
      ['0:00', '0:06', '1:46', '60:00', '0:00'],
    );
  });
});

suite('snapshot control data (real gg output)', () => {
  test('a v1.3 snapshot parses with its marks, bias events and final_bias', () => {
    const m = fixtureMeta('snap-v130-annotated.snap');
    assert.strictEqual(m.final_bias, 15);
    assert.deepStrictEqual(m.marks?.map((x) => x.label), ['cache-warm', 'canary-deploy']);
    assert.deepStrictEqual(m.bias_events?.map((x) => [x.amount, x.cumulative]), [[10, 10], [10, 20], [-5, 15]]);
  });

  test('a pre-1.3 snapshot has none of the three fields', () => {
    const m = fixtureMeta('snap-v120-plain.snap');
    assert.strictEqual(m.final_bias, undefined);
    assert.strictEqual(m.marks, undefined);
    assert.strictEqual(m.bias_events, undefined);
    assert.deepStrictEqual(readControlData(m), { marks: [], biasChanges: [], holdEvents: [], finalBias: undefined });
  });

  test('the run length is read from zone-offset timestamps with microseconds', () => {
    const t = buildRunTimeline(fixtureMeta('snap-v130-annotated.snap'));
    assert.ok(t);
    assert.ok(Math.abs(t.durationSeconds - 14.044) < 0.01, String(t.durationSeconds));
  });

  test('timeline, rows, summary and figures for the real annotated snapshot', () => {
    const t = buildRunTimeline(fixtureMeta('snap-v130-annotated.snap'))!;
    assert.deepStrictEqual(timelineRows(t), [
      { time: '0:02', kind: 'bias', detail: '+10 RPS', total: 'total +10' },
      { time: '0:05', kind: 'bias', detail: '+10 RPS', total: 'total +20' },
      { time: '0:06', kind: 'mark', detail: 'cache-warm', total: '' },
      { time: '0:08', kind: 'bias', detail: '−5 RPS', total: 'total +15' },
      { time: '0:11', kind: 'mark', detail: 'canary-deploy', total: '' },
    ]);
    assert.strictEqual(summarizeTimeline(t), '3 bias changes (final +15) · 2 marks · 0:14 run');
    assert.deepStrictEqual(changeTiles(changeStats(t)!, t.durationSeconds).map((x) => [x.label, x.value, x.detail]), [
      ['FINAL BIAS', '+15', 'at the end of the run'],
      ['PEAK BIAS', '+20', 'reached at 0:05'],
      ['BIAS ACTIVE', '0:11', '79% of the run'],
      ['FIRST CHANGE', '0:02', '21% into the run'],
    ]);
  });
});

suite('buildRunTimeline', () => {
  test('undefined when there are no marks and no bias events (absent, null or empty)', () => {
    assert.strictEqual(buildRunTimeline(undefined), undefined);
    assert.strictEqual(buildRunTimeline(meta()), undefined);
    assert.strictEqual(buildRunTimeline(meta({ marks: null, bias_events: null, final_bias: 0 })), undefined);
    assert.strictEqual(buildRunTimeline(meta({ marks: [], bias_events: [] })), undefined);
  });

  test('events are in time order, and at the same instant a mark comes first', () => {
    const t = buildRunTimeline(meta({
      marks: [{ label: 'm2', elapsed_s: 30 }, { label: 'm1', elapsed_s: 10 }],
      bias_events: [{ amount: 5, cumulative: 5, elapsed_s: 30 }, { amount: 5, cumulative: 10, elapsed_s: 5 }],
    }))!;
    assert.deepStrictEqual(
      t.events.map((e) => (e.kind === 'mark' ? e.label : e.kind === 'bias' ? `bias${e.cumulative}` : e.kind)),
      ['bias10', 'm1', 'm2', 'bias5'],
    );
  });

  test('marks only: the run length still comes from the timestamps', () => {
    const t = buildRunTimeline(meta({ marks: [{ label: 'x', elapsed_s: 10 }] }))!;
    assert.strictEqual(t.durationSeconds, 120);
    assert.strictEqual(summarizeTimeline(t), '1 mark · 2:00 run');
    assert.strictEqual(changeStats(t), undefined, 'no bias, nothing to total');
  });

  test('unparseable or backwards timestamps fall back to the latest event (and the list still shows)', () => {
    const events = { bias_events: [{ amount: 5, cumulative: 5, elapsed_s: 7.5 }] };
    assert.strictEqual(buildRunTimeline(meta({ ...events, start_time: 'nope', end_time: 'also nope' }))!.durationSeconds, 7.5);
    assert.strictEqual(buildRunTimeline(meta({ ...events, end_time: '2026-10-13T23:00:00Z' }))!.durationSeconds, 7.5);
  });

  test('an event past the wall-clock end stretches the duration to include it', () => {
    const t = buildRunTimeline(meta({ marks: [{ label: 'late', elapsed_s: 500 }] }))!;
    assert.strictEqual(t.durationSeconds, 500);
  });

  test('final bias falls back to the last event when final_bias is absent', () => {
    const t = buildRunTimeline(meta({ bias_events: [{ amount: 5, cumulative: 5, elapsed_s: 1 }, { amount: 5, cumulative: 10, elapsed_s: 2 }] }))!;
    assert.strictEqual(t.finalBias, 10);
    assert.strictEqual(buildRunTimeline(meta({ final_bias: 3, bias_events: [{ amount: 5, cumulative: 5, elapsed_s: 1 }] }))!.finalBias, 3);
  });

  test('malformed entries are skipped, not fatal', () => {
    const bad = meta({
      marks: [{ label: 'ok', elapsed_s: 1 }, { label: 5, elapsed_s: 2 }, { label: 'nan', elapsed_s: NaN }, null, 'x'] as never,
      bias_events: [{ amount: 5, cumulative: 5, elapsed_s: 1 }, { amount: '5', cumulative: 5, elapsed_s: 1 }, {}, null] as never,
      final_bias: 'lots' as never,
    });
    const data = readControlData(bad);
    assert.deepStrictEqual(data.marks.map((m) => m.label), ['ok']);
    assert.strictEqual(data.biasChanges.length, 1);
    assert.strictEqual(data.finalBias, undefined);
    assert.doesNotThrow(() => buildRunTimeline(bad));
    assert.strictEqual(buildRunTimeline(meta({ marks: 'nope' as never, bias_events: 7 as never })), undefined);
  });
});

suite('changeStats', () => {
  const run = (events: Array<[number, number]>, over: Partial<SnapMeta> = {}) => {
    let prev = 0;
    const bias_events = events.map(([cumulative, elapsed_s]) => {
      const e = { amount: cumulative - prev, cumulative, elapsed_s };
      prev = cumulative;
      return e;
    });
    return buildRunTimeline(meta({ bias_events, ...over }))!;
  };

  test('bias that is reset to 0 counts only the time it was active', () => {
    const t = run([[10, 10], [0, 40], [5, 60]]); // active 10–40 and 60–120 of a 120 s run
    const s = changeStats(t)!;
    assert.strictEqual(s.activeSeconds, 90);
    assert.strictEqual(s.firstChangeSeconds, 10);
    assert.strictEqual(s.finalBias, 5);
  });

  test('peak is the largest magnitude, positive or negative, and when it was reached', () => {
    const s = changeStats(run([[10, 10], [-25, 20], [-5, 30]]))!;
    assert.deepStrictEqual([s.peakBias, s.peakAtSeconds], [-25, 20]);
  });

  test('bias still active at the end runs to the end of the run', () => {
    const s = changeStats(run([[5, 100]]))!;
    assert.strictEqual(s.activeSeconds, 20);
  });

  test('crossing from + to − without touching 0 is one continuous active stretch', () => {
    const s = changeStats(run([[10, 10], [-10, 50]]))!;
    assert.strictEqual(s.activeSeconds, 110);
  });

  test('active time never exceeds the run length', () => {
    const s = changeStats(run([[5, 0]]))!;
    assert.ok(s.activeSeconds <= 120);
  });

  test('without bias changes or a run length there are no figures', () => {
    assert.strictEqual(changeStats(buildRunTimeline(meta({ marks: [{ label: 'x', elapsed_s: 1 }] }))!), undefined);
  });
});

suite('absenceNote', () => {
  test('a v1.3 snapshot (final_bias present, even 0) with nothing recorded says so', () => {
    assert.strictEqual(absenceNote(meta({ final_bias: 0 })), 'No marks or bias changes during this run');
    assert.strictEqual(absenceNote(meta({ final_bias: 0, marks: [], bias_events: null })), 'No marks or bias changes during this run');
  });

  test('a pre-1.3 snapshot says the events were not recorded', () => {
    assert.strictEqual(absenceNote(fixtureMeta('snap-v120-plain.snap')), 'Marks and bias changes: not recorded (needs gg v1.3.0+)');
  });

  test('no note when there is a timeline, or nothing to inspect', () => {
    assert.strictEqual(absenceNote(fixtureMeta('snap-v130-annotated.snap')), undefined);
    assert.strictEqual(absenceNote(undefined), undefined);
  });
});

suite('describeManualChanges (Snap Diff notice)', () => {
  const annotated = fixtureMeta('snap-v130-annotated.snap');
  const plain = fixtureMeta('snap-v120-plain.snap');

  test('neither snapshot has marks or bias: no notice', () => {
    assert.strictEqual(describeManualChanges(plain, meta({ final_bias: 0 })), undefined);
    assert.strictEqual(describeManualChanges(undefined, undefined), undefined);
  });

  test('only the target has events', () => {
    const n = describeManualChanges(plain, annotated)!;
    assert.strictEqual(n.summary, 'baseline had no bias changes or marks; target had 3 bias changes (final +15) and 2 marks.');
    assert.strictEqual(n.caveat, 'Peak RPS and latency may not be like for like.');
  });

  test('only the baseline has events', () => {
    const n = describeManualChanges(annotated, meta({ final_bias: 0 }))!;
    assert.strictEqual(n.summary, 'baseline had 3 bias changes (final +15) and 2 marks; target had no bias changes or marks.');
  });

  test('both have events', () => {
    const n = describeManualChanges(annotated, annotated)!;
    assert.strictEqual(n.summary, 'baseline had 3 bias changes (final +15) and 2 marks; target had 3 bias changes (final +15) and 2 marks.');
  });

  test('marks without any bias: no like-for-like caveat; singular wording; negative final bias', () => {
    const onlyMarks = describeManualChanges(meta({ marks: [{ label: 'x', elapsed_s: 1 }] }), plain)!;
    assert.strictEqual(onlyMarks.summary, 'baseline had no bias changes and 1 mark; target had no bias changes or marks.');
    assert.strictEqual(onlyMarks.caveat, undefined);

    const negative = describeManualChanges(meta({ final_bias: -10, bias_events: [{ amount: -10, cumulative: -10, elapsed_s: 1 }] }), plain)!;
    assert.strictEqual(negative.summary, 'baseline had 1 bias change (final −10) and no marks; target had no bias changes or marks.');
  });
});

suite('manual changes HTML', () => {
  test('annotated snapshot: collapsible section with the rows and the four figures', () => {
    const html = renderManualChangesSection(fixtureMeta('snap-v130-annotated.snap'), false);
    assert.ok(html.includes('<details class="manual-changes" id="manualChanges" open>'));
    assert.strictEqual((html.match(/class="mc-row"/g) ?? []).length, 5);
    assert.strictEqual((html.match(/class="mc-tile"/g) ?? []).length, 4);
    assert.ok(html.includes('3 bias changes (final +15) · 2 marks · 0:14 run'));
    assert.ok(html.includes('cache-warm') && html.includes('total +20'));
  });

  test('collapsed preference drops the open attribute', () => {
    const html = renderManualChangesSection(fixtureMeta('snap-v130-annotated.snap'), true);
    assert.ok(html.includes('<details class="manual-changes" id="manualChanges">'));
  });

  test('marks only: the list shows, the figures do not', () => {
    const html = renderManualChangesSection(meta({ marks: [{ label: 'deploy', elapsed_s: 5 }] }), false);
    assert.ok(html.includes('class="mc-row"'));
    assert.ok(!html.includes('mc-tile'));
  });

  test('mark labels are escaped, in the row and its tooltip', () => {
    const label = '<img src=x onerror=alert(1)> & "quoted"';
    const html = renderManualChangesSection(meta({ marks: [{ label, elapsed_s: 5 }] }), false);
    assert.ok(!html.includes('<img'));
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;quoted&quot;'));
  });

  test('no events: a one-line note instead of a section (v1.3+ "none", pre-1.3 "not recorded")', () => {
    const none = renderManualChangesSection(meta({ final_bias: 0 }), false);
    assert.ok(none.includes('id="manualChangesNote"') && none.includes('No marks or bias changes during this run'));
    assert.ok(!none.includes('<details'));
    const old = renderManualChangesSection(fixtureMeta('snap-v120-plain.snap'), false);
    assert.ok(old.includes('not recorded (needs gg v1.3.0+)'));
  });

  test('diff notice: present with the summary and caveat, absent when neither side has events', () => {
    const html = renderManualChangesNotice(fixtureMeta('snap-v120-plain.snap'), fixtureMeta('snap-v130-annotated.snap'));
    assert.ok(html.includes('class="notice-banner"'));
    assert.ok(html.includes('<b>Manual changes during the run:</b>'));
    assert.ok(html.includes('target had 3 bias changes (final +15) and 2 marks.'));
    assert.ok(html.includes('Peak RPS and latency may not be like for like.'));
    assert.strictEqual(renderManualChangesNotice(fixtureMeta('snap-v120-plain.snap'), meta({ final_bias: 0 })), '');
  });

  suite('v1.5 snapshots (hold_events, source, autopilot, origin)', () => {
    test('parses real v1.5.0 autopilot and find-ceiling snap fixtures cleanly', () => {
      const auto = fixtureMeta('snap-v150-autopilot.snap');
      assert.strictEqual(auto.autopilot?.mode, 'slo-guard');
      const tAuto = buildRunTimeline(auto)!;
      assert.ok(tAuto.marks.some((m) => m.source === 'autopilot'));
      const html = renderManualChangesSection(auto, false);
      assert.ok(html.includes('⚡ Autopilot'));
      assert.ok(html.includes('User'));

      const banner = renderAutopilotBanner(auto);
      assert.ok(banner.includes('id="autopilotBanner"'));
      assert.ok(banner.includes('slo-guard'));
      assert.ok(banner.includes('p99 ≤ 30ms'));

      const ceil = fixtureMeta('snap-v150-find-ceiling.snap');
      assert.strictEqual(ceil.autopilot?.mode, 'find-ceiling');
      assert.ok(renderAutopilotBanner(ceil).includes('find-ceiling'));
    });

    test('renders HOLD and RELEASE tags, source labels, and origin badge', () => {
      const m = meta({
        final_bias: 0,
        origin: 'agent',
        hold_events: [
          { rps: 250, elapsed_s: 12, source: 'agent' },
          { released: true, elapsed_s: 25, source: 'user' },
        ],
        autopilot: { mode: 'find-ceiling', outcome: 'ceiling_found', ceiling_rps: 420 },
      });
      const t = buildRunTimeline(m)!;
      assert.deepStrictEqual(timelineRows(t), [
        { time: '0:12', kind: 'hold', detail: 'Hold 250 RPS', total: '', source: 'agent' },
        { time: '0:25', kind: 'release', detail: 'Release hold', total: '' },
      ]);
      assert.ok(summarizeTimeline(t).includes('2 holds'));

      const html = renderManualChangesSection(m, false);
      assert.ok(html.includes('mc-tag-hold') && html.includes('HOLD'));
      assert.ok(html.includes('mc-tag-release') && html.includes('RELEASE'));
      assert.ok(html.includes('🤖 Agent'));

      assert.ok(renderAutopilotBanner(m).includes('420 RPS'));
      assert.strictEqual(renderOriginBadge(m), '<span class="origin-badge" id="originBadge">Origin: 🤖 Agent</span>');
      assert.strictEqual(renderOriginBadge(meta()), '');
      assert.strictEqual(renderAutopilotBanner(fixtureMeta('snap-v120-plain.snap')), '');
    });

    test('describeManualChanges mentions holds and autopilot with like-for-like caveat', () => {
      const plain = fixtureMeta('snap-v120-plain.snap');
      const v15 = meta({
        final_bias: 0,
        hold_events: [{ rps: 100, elapsed_s: 5 }],
        autopilot: { mode: 'slo-guard', outcome: 'completed' },
      });
      const notice = describeManualChanges(plain, v15)!;
      assert.ok(notice.summary.includes('1 hold event'));
      assert.ok(notice.summary.includes('autopilot (slo-guard)'));
      assert.strictEqual(notice.caveat, 'Peak RPS and latency may not be like for like.');
    });
  });
});
