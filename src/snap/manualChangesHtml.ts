import {
  absenceNote,
  buildRunTimeline,
  changeStats,
  changeTiles,
  describeManualChanges,
  summarizeTimeline,
  timelineRows,
  type TimelineRow,
} from './runTimeline';
import type { SnapMeta } from './snapModel';

// HTML fragments for the live-control sections of the Snap View and Snap Diff.
// Kept free of `vscode` so they are testable directly. Everything that came
// from a snapshot (mark labels especially) is escaped.

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function tagLabel(kind: TimelineRow['kind']): string {
  switch (kind) {
    case 'mark': return 'MARK';
    case 'bias': return 'BIAS';
    case 'hold': return 'HOLD';
    case 'release': return 'RELEASE';
  }
}

function sourceLabel(source: TimelineRow['source']): string {
  switch (source) {
    case 'autopilot': return '⚡ Autopilot';
    case 'agent': return '🤖 Agent';
    default: return 'User';
  }
}

/**
 * Renders the Snap View's Autopilot outcome banner above `#manualChanges`.
 * Empty string when the snapshot has no `meta.autopilot`.
 */
export function renderAutopilotBanner(meta: SnapMeta | undefined): string {
  const ap = meta?.autopilot;
  if (!ap) {
    return '';
  }
  const bits: string[] = [`<b>⚡ Autopilot (${esc(ap.mode)}):</b> ${esc(ap.outcome)}`];
  if (typeof ap.ceiling_rps === 'number' && Number.isFinite(ap.ceiling_rps)) {
    bits.push(`ceiling <b>${esc(String(ap.ceiling_rps))} RPS</b>`);
  }
  const params = ap.params;
  if (params && typeof params === 'object') {
    const limits: string[] = [];
    if (typeof params.max_p99_ms === 'number') {
      limits.push(`p99 ≤ ${params.max_p99_ms}ms`);
    }
    if (typeof params.max_error_rate === 'number') {
      limits.push(`errors ≤ ${(params.max_error_rate * 100).toFixed(1)}%`);
    }
    if (limits.length) {
      bits.push(`SLO: ${esc(limits.join(', '))}`);
    }
  }
  return `<div class="autopilot-banner" id="autopilotBanner">${bits.join(' · ')}</div>`;
}

/** Renders the `Origin: 🤖 Agent` badge in Snap View's header when `meta.origin === 'agent'`. */
export function renderOriginBadge(meta: SnapMeta | undefined): string {
  return meta?.origin === 'agent'
    ? '<span class="origin-badge" id="originBadge">Origin: 🤖 Agent</span>'
    : '';
}

/**
 * The Snap View's "Manual changes" block, between the header and the endpoint split:
 *  - events recorded: a collapsible section with the event list and the four figures;
 *  - none recorded by gg v1.3+: a one-line "No marks or bias changes during this run";
 *  - snapshot predates gg v1.3: a one-line "not recorded" note.
 */
export function renderManualChangesSection(meta: SnapMeta | undefined, collapsed: boolean): string {
  const timeline = buildRunTimeline(meta);
  if (!timeline) {
    const note = absenceNote(meta);
    return note ? `<div class="mc-note" id="manualChangesNote">${esc(note)}</div>` : '';
  }

  const rows = timelineRows(timeline)
    .map((r) => `
        <tr class="mc-row">
          <td class="mc-time">${esc(r.time)}</td>
          <td class="mc-kind"><span class="mc-tag mc-tag-${r.kind}">${tagLabel(r.kind)}</span></td>
          <td class="mc-source">${esc(sourceLabel(r.source))}</td>
          <td class="mc-detail" title="${esc(r.detail)}">${esc(r.detail)}</td>
          <td class="mc-total">${esc(r.total)}</td>
        </tr>`)
    .join('');

  const stats = changeStats(timeline);
  const tiles = stats
    ? `<div class="mc-tiles">${changeTiles(stats, timeline.durationSeconds)
      .map((t) => `
        <div class="mc-tile">
          <div class="mc-tile-label">${esc(t.label)}</div>
          <div class="mc-tile-value">${esc(t.value)}</div>
          <div class="mc-tile-detail">${esc(t.detail)}</div>
        </div>`).join('')}</div>`
    : '';

  return `<details class="manual-changes" id="manualChanges"${collapsed ? '' : ' open'}>
    <summary><span class="mc-title">MANUAL CHANGES</span><span class="mc-summary">${esc(summarizeTimeline(timeline))}</span></summary>
    <div class="mc-body${stats ? ' has-tiles' : ''}">
      <div class="mc-list"><table class="mc-table"><tbody>${rows}
      </tbody></table></div>
      ${tiles}
    </div>
  </details>`;
}

/**
 * The Snap Diff's one-line notice when either snapshot recorded marks or bias
 * changes (no chart: the diff is about endpoints). Empty when neither did.
 */
export function renderManualChangesNotice(baseline: SnapMeta | undefined, target: SnapMeta | undefined): string {
  const notice = describeManualChanges(baseline, target);
  if (!notice) {
    return '';
  }
  const caveat = notice.caveat ? `<br>${esc(notice.caveat)}` : '';
  return `<div class="notice-banner" id="manualChangesNotice"><b>Manual changes during the run:</b> ${esc(notice.summary)}${caveat}</div>`;
}
