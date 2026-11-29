import type { RunPanelState } from './panel';
import {
  annotationAt,
  buildControlBar,
  buildErrorMixStrip,
  buildStatusText,
  buildStopButton,
  buildWindowTooltips,
  chartPeak,
  computeAxis,
  computeXAxisTicks,
  formatClock,
  layoutAnnotations,
} from './runView';

declare global {
  interface Window {
    __GG_INIT__: RunPanelState;
  }
}

const vscodeApi = acquireVsCodeApi<RunPanelState>();
let state: RunPanelState = window.__GG_INIT__;

/** When the run entered 'stopping' (client clock), for the Stop → Stopping… → Force Stop label. */
let stoppingSinceMs: number | undefined = state.status === 'stopping' ? Date.now() : undefined;

const byId = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

byId('stopBtn').addEventListener('click', () => {
  vscodeApi.postMessage({ command: 'stop' });
});
document.querySelectorAll<HTMLButtonElement>('.btn-stepper[data-delta]').forEach((btn) => {
  btn.addEventListener('click', () => {
    vscodeApi.postMessage({ command: 'bias', amount: Number(btn.dataset.delta) });
  });
});
byId('biasReset').addEventListener('click', () => {
  vscodeApi.postMessage({ command: 'biasReset' });
});
byId('dropMarkBtn').addEventListener('click', () => {
  vscodeApi.postMessage({ command: 'requestMark' });
});
byId('holdBtn').addEventListener('click', () => {
  vscodeApi.postMessage({ command: 'requestHold' });
});
byId('releaseHoldBtn').addEventListener('click', () => {
  vscodeApi.postMessage({ command: 'releaseHold' });
});
byId('guardSloBtn').addEventListener('click', () => {
  vscodeApi.postMessage({ command: 'requestGuardSlo' });
});
byId('stopAutopilotBtn').addEventListener('click', () => {
  vscodeApi.postMessage({ command: 'stopAutopilot' });
});
byId<HTMLInputElement>('allowAiSteerCheckbox').addEventListener('change', (e) => {
  const checked = (e.currentTarget as HTMLInputElement).checked;
  vscodeApi.postMessage({ command: 'setAgentSteer', allow: checked });
});
byId('upgradeBtn').addEventListener('click', () => {
  vscodeApi.postMessage({ command: 'upgrade' });
});

window.addEventListener('message', (event: MessageEvent<{ type?: string; state?: RunPanelState }>) => {
  const msg = event.data;
  if (msg && msg.type === 'state' && msg.state) {
    const wasStopping = state.status === 'stopping';
    state = msg.state;
    if (state.status !== 'stopping') {
      stoppingSinceMs = undefined;
    } else if (!wasStopping || stoppingSinceMs === undefined) {
      stoppingSinceMs = Date.now();
    }
    render();
  }
});

function formatElapsed(s: RunPanelState): string {
  if (s.startedAtMs === undefined) { return ''; }
  const live = s.status === 'running' || s.status === 'stopping';
  const endMs = live ? Date.now() : (s.startedAtMs + (s.points.length ? s.points[s.points.length - 1].elapsedSec * 1000 : 0));
  return formatClock((endMs - s.startedAtMs) / 1000);
}

function setMetric(id: string, value: unknown): void {
  document.getElementById('metric-' + id)!.textContent = (value === undefined || value === null) ? '—' : String(value);
}

// Fixed at 2 decimals so the latency tile's width stays constant between
// updates instead of jumping as gg's raw float precision varies.
function fmtMs(value: unknown): string {
  return (typeof value === 'number' ? value : 0).toFixed(2);
}

function actualRpsClass(s: RunPanelState): string {
  if (s.targetRps === undefined || s.actualRps === undefined || s.targetRps === 0) { return ''; }
  const ratio = s.actualRps / s.targetRps;
  if (ratio >= 0.9) { return 'metric-good'; }
  if (ratio >= 0.5) { return 'metric-warn'; }
  return 'metric-bad';
}

function renderTimeline(container: HTMLElement, s: RunPanelState): void {
  container.innerHTML = '';
  const stages = s.stages || [];
  const elapsedSec = s.points.length ? s.points[s.points.length - 1].elapsedSec : 0;

  if (stages.length && s.totalDurationSec) {
    stages.forEach((stage, idx) => {
      const dur = stage.duration_seconds || 0;
      const widthPct = (dur / s.totalDurationSec!) * 100;
      const seg = document.createElement('div');
      seg.className = 'stage-segment' + (idx === s.currentStage ? ' active' : '');
      seg.style.width = widthPct + '%';
      seg.textContent = widthPct > 8 ? (stage.name || ('Stage ' + (idx + 1))) : '';
      container.appendChild(seg);
    });
    const marker = document.createElement('div');
    marker.className = 'timeline-marker';
    marker.style.left = Math.min(100, (elapsedSec / s.totalDurationSec) * 100) + '%';
    container.appendChild(marker);
  } else if (s.totalStages) {
    for (let i = 0; i < s.totalStages; i++) {
      const seg = document.createElement('div');
      seg.className = 'stage-segment' + (i === s.currentStage ? ' active' : '');
      seg.style.width = (100 / s.totalStages) + '%';
      seg.textContent = 'Stage ' + (i + 1);
      container.appendChild(seg);
    }
  }
}

function cssVar(name: string, fallback: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

/** Last drawn annotation positions, for the hover tooltip. */
let placedAnnotations: ReturnType<typeof layoutAnnotations> = { marks: [], ticks: [], holds: [] };

function drawChart(canvas: HTMLCanvasElement, s: RunPanelState): void {
  const ctx = canvas.getContext('2d')!;
  // Draw in CSS pixels on a bitmap sized for the display's pixel density, so lines and labels stay crisp on high-DPI screens.
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (w <= 0 || h <= 0) { return; }
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  placedAnnotations = { marks: [], ticks: [], holds: [] };

  const axis = computeAxis(s);
  if (!axis) { return; }

  const axisColor = cssVar('--vscode-descriptionForeground', '#888');
  const markColor = cssVar('--vscode-charts-yellow', '#d29922');
  const holdColor = cssVar('--vscode-charts-blue', '#58a6ff');
  const upColor = cssVar('--vscode-charts-green', '#3fb950');
  const downColor = cssVar('--vscode-charts-red', '#f85149');

  const padding = { left: 44, right: 14, top: 10, bottom: 24 };
  const plotW = w - padding.left - padding.right;
  if (plotW <= 0) { return; }

  ctx.font = '10px sans-serif';
  placedAnnotations = layoutAnnotations({
    marks: s.marks,
    biasEvents: s.biasEvents,
    holdEvents: s.holdEvents,
    axis,
    plotLeft: padding.left,
    plotWidth: plotW,
    measure: (text) => ctx.measureText(text).width,
  });
  const labelRows = placedAnnotations.marks.reduce((m, p) => Math.max(m, p.row + 1), 0);
  padding.top += labelRows * 12; // headroom for staggered mark labels
  const plotH = h - padding.top - padding.bottom;
  if (plotH <= 0) { return; }

  const peak = chartPeak(s);
  const { visible, xOffset, xMax } = axis;

  function xPos(elapsedSec: number): number { return padding.left + ((elapsedSec - xOffset) / xMax) * plotW; }
  function yPos(value: number): number { return padding.top + plotH - (Math.min(value, peak) / peak) * plotH; }

  // Horizontal gridlines + Y-axis RPS labels
  ctx.strokeStyle = 'rgba(128,128,128,0.28)';
  ctx.fillStyle = axisColor;
  ctx.textAlign = 'left';
  [0, 0.5, 1].forEach((frac) => {
    const y = padding.top + plotH - frac * plotH;
    ctx.beginPath();
    ctx.moveTo(padding.left, y);
    ctx.lineTo(w - padding.right, y);
    ctx.stroke();
    ctx.fillText(Math.round(peak * frac).toString(), 2, y + 3);
  });

  // Vertical gridlines + X-axis elapsed time (mm:ss) ticks
  const xTicks = computeXAxisTicks(axis, plotW);
  const axisY = padding.top + plotH;
  xTicks.forEach((tick) => {
    const x = padding.left + tick.frac * plotW;
    ctx.strokeStyle = 'rgba(128,128,128,0.16)';
    ctx.beginPath();
    ctx.moveTo(x, padding.top);
    ctx.lineTo(x, axisY);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(128,128,128,0.45)';
    ctx.beginPath();
    ctx.moveTo(x, axisY);
    ctx.lineTo(x, axisY + 4);
    ctx.stroke();

    ctx.fillStyle = axisColor;
    ctx.textAlign = tick.frac <= 0.02 ? 'left' : tick.frac >= 0.98 ? 'right' : 'center';
    ctx.fillText(tick.label, x, axisY + 14);
  });
  ctx.textAlign = 'left';

  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = '#888';
  ctx.lineWidth = 1;
  ctx.beginPath();
  visible.forEach((p, i) => {
    const x = xPos(p.elapsedSec), y = yPos(p.targetRps);
    if (i === 0) { ctx.moveTo(x, y); } else { ctx.lineTo(x, y); }
  });
  ctx.stroke();

  ctx.setLineDash([]);
  ctx.strokeStyle = '#3fb950';
  ctx.lineWidth = 2;
  ctx.beginPath();
  visible.forEach((p, i) => {
    const x = xPos(p.elapsedSec), y = yPos(p.actualRps);
    if (i === 0) { ctx.moveTo(x, y); } else { ctx.lineTo(x, y); }
  });
  ctx.stroke();

  // Mark lines: dashed verticals with a (staggered) label at the top.
  ctx.lineWidth = 1;
  placedAnnotations.marks.forEach((m) => {
    ctx.strokeStyle = markColor;
    ctx.fillStyle = markColor;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(m.x, padding.top - 2);
    ctx.lineTo(m.x, padding.top + plotH);
    ctx.stroke();
    ctx.setLineDash([]);
    const labelX = m.labelOnLeft ? m.x - 4 - m.labelWidth : m.x + 4;
    ctx.fillText(m.text, labelX, 10 + m.row * 12 + 8);
  });

  // Bias ticks: a short bar across the target line where each change landed.
  ctx.setLineDash([]);
  ctx.lineWidth = 2;
  placedAnnotations.ticks.forEach((t) => {
    let nearest = visible[0];
    for (const p of visible) {
      if (Math.abs(xPos(p.elapsedSec) - t.x) < Math.abs(xPos(nearest.elapsedSec) - t.x)) { nearest = p; }
    }
    const y = yPos(nearest.targetRps);
    ctx.strokeStyle = t.amount > 0 ? upColor : downColor;
    ctx.beginPath();
    ctx.moveTo(t.x, y - 6);
    ctx.lineTo(t.x, y + 6);
    ctx.stroke();
  });

  // Hold / release ticks: short pin bar with `📌 N` near the bottom of the plot.
  ctx.setLineDash([]);
  ctx.lineWidth = 1.5;
  placedAnnotations.holds.forEach((hd) => {
    ctx.strokeStyle = holdColor;
    ctx.fillStyle = holdColor;
    ctx.beginPath();
    ctx.moveTo(hd.x, padding.top + plotH - 12);
    ctx.lineTo(hd.x, padding.top + plotH);
    ctx.stroke();
    ctx.fillText(hd.text, hd.x + 3, padding.top + plotH - 3);
  });
}

function paintDynamic(): void {
  byId('elapsedText').textContent = formatElapsed(state);
  const stop = buildStopButton(state, stoppingSinceMs === undefined ? 0 : Date.now() - stoppingSinceMs);
  const stopBtn = byId<HTMLButtonElement>('stopBtn');
  stopBtn.textContent = stop.label;
  stopBtn.disabled = !stop.enabled;
  stopBtn.title = stop.title ?? '';
  stopBtn.classList.toggle('force', stop.label === 'Force Stop');
}

function paintControls(): void {
  const bar = buildControlBar(state);

  byId('liveControlBar').hidden = !bar.showBar;
  const badge = byId('biasBadge');
  badge.textContent = bar.biasText;
  badge.className = 'bias-badge ' + bar.biasClass;
  document.querySelectorAll<HTMLButtonElement>('.btn-stepper[data-delta]').forEach((btn) => {
    btn.disabled = !bar.steppersEnabled;
    if (bar.lockTitle) {
      btn.title = bar.lockTitle;
    }
  });
  const resetBtn = byId<HTMLButtonElement>('biasReset');
  resetBtn.disabled = !bar.resetEnabled;
  if (bar.lockTitle) {
    resetBtn.title = bar.lockTitle;
  }

  byId('holdGroup').hidden = !bar.showHold;
  const holdBadge = byId('holdBadge');
  holdBadge.hidden = !bar.holdBadgeText;
  holdBadge.textContent = bar.holdBadgeText;
  const holdBtn = byId<HTMLButtonElement>('holdBtn');
  holdBtn.disabled = !bar.holdEnabled;
  holdBtn.title = bar.lockTitle || 'Pin the target rate to a fixed RPS until released';
  const releaseBtn = byId<HTMLButtonElement>('releaseHoldBtn');
  releaseBtn.hidden = bar.holdRps === undefined;
  releaseBtn.disabled = !bar.releaseEnabled;
  releaseBtn.title = bar.lockTitle || 'Release the active rate hold';

  byId('autopilotGroup').hidden = !bar.showAutopilot;
  const autopilotPill = byId('autopilotPill');
  autopilotPill.hidden = !bar.autopilotPillText;
  autopilotPill.textContent = bar.autopilotPillText;
  const guardSloBtn = byId<HTMLButtonElement>('guardSloBtn');
  guardSloBtn.hidden = bar.autopilotActive;
  guardSloBtn.disabled = !bar.guardSloEnabled;
  const stopAutopilotBtn = byId<HTMLButtonElement>('stopAutopilotBtn');
  stopAutopilotBtn.hidden = !bar.autopilotActive;
  stopAutopilotBtn.disabled = !bar.stopAutopilotEnabled;

  byId<HTMLButtonElement>('dropMarkBtn').disabled = !bar.markEnabled;
  byId('allowAiSteerLabel').hidden = !bar.showAllowAiSteer;
  byId<HTMLInputElement>('allowAiSteerCheckbox').checked = bar.allowAiSteerChecked;
  const lastMark = byId('lastMark');
  lastMark.textContent = bar.lastMarkText;
  lastMark.title = bar.lastMarkTitle;
  byId('controlNote').textContent = bar.noteText;
  byId('v15Hint').textContent = bar.v15HintText;

  byId('legacyBanner').hidden = !bar.showLegacyBanner;
  byId('legacyVersionText').textContent = bar.legacyVersionText;
  const upgradeBtn = byId<HTMLButtonElement>('upgradeBtn');
  upgradeBtn.hidden = bar.upgrade === undefined;
  if (bar.upgrade) {
    upgradeBtn.textContent = bar.upgrade.label;
    upgradeBtn.disabled = !bar.upgrade.enabled;
    upgradeBtn.title = bar.upgrade.title ?? '';
  }
}

function render(): void {
  byId('statusDot').className = 'status-dot status-' + state.status;
  byId('statusText').textContent = buildStatusText(state);
  byId('agentOriginPill').hidden = state.origin !== 'agent';
  byId('profileText').textContent = state.profile ? ('profile: ' + state.profile) : '';
  paintDynamic();
  paintControls();

  setMetric('targetRps', state.targetRps);
  setMetric('actualRps', state.actualRps);
  byId('metric-actualRps').className = 'metric-value ' + actualRpsClass(state);
  setMetric('errorRate', state.errorRate !== undefined ? (state.errorRate * 100).toFixed(2) + '%' : undefined);
  byId('metric-errorRate').className = 'metric-value ' + (state.errorRate ? 'metric-bad' : '');
  setMetric('totalRequests', state.totalRequests);
  setMetric('latency', state.p50 !== undefined
    ? (fmtMs(state.p50) + ' / ' + fmtMs(state.p95) + ' / ' + fmtMs(state.p99) + ' ms')
    : undefined);

  const tooltips = buildWindowTooltips(state);
  byId('card-errorRate').title = tooltips.errorRateTitle;
  byId('card-latency').title = tooltips.latencyTitle;

  const strip = buildErrorMixStrip(state);
  const stripEl = byId('errorMixStrip');
  stripEl.hidden = !strip.visible;
  if (strip.visible) {
    stripEl.textContent = strip.text;
    stripEl.title = strip.title;
    stripEl.className = 'error-mix-strip ' + (strip.clean ? 'clean' : 'errors');
  }

  // The snapshot status line: from a `snap` event, or — for a clean stop — gg's closing message.
  const snapText = state.snapMessage || (state.status === 'stopped' ? state.message : undefined);
  const snapEl = byId('snapMessage');
  if (snapText) {
    snapEl.style.display = 'block';
    snapEl.textContent = snapText;
  } else {
    snapEl.style.display = 'none';
  }

  const errorEl = byId('errorBanner');
  if (state.status === 'error' && (state.message || (state.stderrTail && state.stderrTail.length))) {
    errorEl.style.display = 'block';
    errorEl.textContent = [state.message, ...(state.stderrTail || [])].filter(Boolean).join('\n');
  } else {
    errorEl.style.display = 'none';
  }

  renderTimeline(byId('timeline'), state);
  drawChart(byId<HTMLCanvasElement>('rpsChart'), state);
}

byId('rpsChart').addEventListener('mousemove', (e: MouseEvent) => {
  const canvas = e.currentTarget as HTMLCanvasElement;
  canvas.title = annotationAt(placedAnnotations, e.offsetX) ?? '';
});

// Redraw the canvas crisply whenever the panel is resized horizontally or vertically.
let resizeRaf: number | undefined;
const scheduleChartRedraw = (): void => {
  if (resizeRaf !== undefined) {
    cancelAnimationFrame(resizeRaf);
  }
  resizeRaf = requestAnimationFrame(() => {
    resizeRaf = undefined;
    drawChart(byId<HTMLCanvasElement>('rpsChart'), state);
  });
};
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(scheduleChartRedraw).observe(byId('chartContainer'));
}
window.addEventListener('resize', scheduleChartRedraw);

// Keeps the clock and the Stop button's Stopping… → Force Stop flip current between state messages.
setInterval(() => {
  if (state.status === 'running' || state.status === 'stopping') {
    paintDynamic();
  }
}, 250);

render();
