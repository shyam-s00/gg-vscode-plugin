import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import type { UpgradeAction } from '../installer/binarySource';
import { GgVersion } from '../installer/version';
import {
  applyExit,
  applyHeartbeat,
  applyInstalledVersion,
  applyRunStarting,
  applySpawnError,
  createEmptyState,
  renderHtml,
  RunPanel,
  RunPanelState,
} from '../run/panel/panel';
import { GgRunner, HeartbeatPayload, RunExitInfo } from '../run/runner';
import { createPanelWithFakeView } from './panelHarness';
import { loadStream } from './streamFixtures';

suite('runPanel state transitions', () => {
  test('createEmptyState starts idle with no stages/points', () => {
    const state = createEmptyState();
    assert.strictEqual(state.status, 'idle');
    assert.deepStrictEqual(state.stages, []);
    assert.deepStrictEqual(state.points, []);
  });

  test('createEmptyState has empty annotation lists and no control info (undefined, not [])', () => {
    const state = createEmptyState();
    assert.deepStrictEqual(state.marks, []);
    assert.deepStrictEqual(state.biasEvents, []);
    assert.strictEqual(state.capabilities, undefined);
    assert.strictEqual(state.legacyMode, undefined);
    assert.strictEqual(state.bias, undefined);
    assert.strictEqual(state.stopPhase, undefined);
  });

  test('control fields survive the JSON round-trip to the webview (capabilities: [] stays [], undefined stays absent)', () => {
    const none: RunPanelState = { ...createEmptyState(), capabilities: [], bias: 0 };
    const roundTripped = JSON.parse(JSON.stringify(none)) as RunPanelState;
    assert.deepStrictEqual(roundTripped.capabilities, []);
    assert.strictEqual(roundTripped.bias, 0);
    assert.strictEqual('legacyMode' in roundTripped, false);
  });

  suite('applyHeartbeat — started', () => {
    test('resets state, sets running, profile, stages, and computed totalDurationSec', () => {
      const payload: HeartbeatPayload = {
        time: 't',
        event: 'started',
        profile: 'flash-sale',
        message: 'Load test started',
        total_stages: 2,
        stages: [
          { name: 'Ramp-up', duration_seconds: 10, target_rps: 50 },
          { name: 'Sustain', duration_seconds: 20, target_rps: 100 },
        ],
      };

      const next = applyHeartbeat(createEmptyState(), payload, 1_000);

      assert.strictEqual(next.status, 'running');
      assert.strictEqual(next.profile, 'flash-sale');
      assert.strictEqual(next.message, 'Load test started');
      assert.strictEqual(next.totalStages, 2);
      assert.strictEqual(next.totalDurationSec, 30);
      assert.strictEqual(next.startedAtMs, 1_000);
      assert.deepStrictEqual(next.points, []);
    });

    test('leaves totalDurationSec undefined when no stages are present (pre-1.1.0 binaries)', () => {
      const next = applyHeartbeat(createEmptyState(), { time: 't', event: 'started' }, 1_000);
      assert.strictEqual(next.totalDurationSec, undefined);
      assert.deepStrictEqual(next.stages, []);
    });

    test('discards any prior run state — a new started event always starts fresh', () => {
      const dirty: RunPanelState = {
        status: 'finished',
        stages: [],
        points: [{ elapsedSec: 5, actualRps: 1, targetRps: 1 }],
        totalRequests: 999,
        marks: [{ label: 'old', elapsedSec: 3 }],
        biasEvents: [{ amount: 5, cumulative: 5, elapsedSec: 4 }],
        holdEvents: [{ rps: 100, elapsedSec: 2 }],
      };
      const next = applyHeartbeat(dirty, { time: 't', event: 'started', profile: 'smoke' }, 2_000);
      assert.deepStrictEqual(next.marks, []);
      assert.deepStrictEqual(next.biasEvents, []);
      assert.deepStrictEqual(next.holdEvents, []);
      assert.strictEqual(next.status, 'running');
      assert.strictEqual(next.totalRequests, undefined);
      assert.deepStrictEqual(next.points, []);
    });
  });

  suite('applyHeartbeat — heartbeat', () => {
    test('appends a chart point using elapsed time since startedAtMs and updates metrics', () => {
      const started = applyHeartbeat(createEmptyState(), { time: 't0', event: 'started' }, 1_000);
      const next = applyHeartbeat(started, {
        time: 't1',
        event: 'heartbeat',
        stage: 0,
        target_rps: 100,
        actual_rps: 87.5,
        total_requests: 500,
        success_count: 495,
        failure_count: 5,
        error_rate: 0.01,
        p50_ms: 10,
        p95_ms: 40,
        p99_ms: 90,
      }, 4_000);

      assert.strictEqual(next.currentStage, 0);
      assert.strictEqual(next.targetRps, 100);
      assert.strictEqual(next.actualRps, 87.5);
      assert.strictEqual(next.totalRequests, 500);
      assert.strictEqual(next.errorRate, 0.01);
      assert.strictEqual(next.p50, 10);
      assert.strictEqual(next.p95, 40);
      assert.strictEqual(next.p99, 90);
      assert.strictEqual(next.points.length, 1);
      assert.strictEqual(next.points[0].elapsedSec, 3); // (4000 - 1000) / 1000
      assert.strictEqual(next.points[0].actualRps, 87.5);
      assert.strictEqual(next.points[0].targetRps, 100);
    });

    test('accumulates multiple points across successive heartbeats', () => {
      let state = applyHeartbeat(createEmptyState(), { time: 't0', event: 'started' }, 0);
      state = applyHeartbeat(state, { time: 't1', event: 'heartbeat', actual_rps: 10, target_rps: 10 }, 1_000);
      state = applyHeartbeat(state, { time: 't2', event: 'heartbeat', actual_rps: 20, target_rps: 20 }, 2_000);
      assert.strictEqual(state.points.length, 2);
      assert.strictEqual(state.points[0].elapsedSec, 1);
      assert.strictEqual(state.points[1].elapsedSec, 2);
    });

    test('defaults actualRps/targetRps to 0 in the chart point when absent from the payload', () => {
      const started = applyHeartbeat(createEmptyState(), { time: 't0', event: 'started' }, 0);
      const next = applyHeartbeat(started, { time: 't1', event: 'heartbeat' }, 1_000);
      assert.deepStrictEqual(next.points[0], { elapsedSec: 1, actualRps: 0, targetRps: 0 });
    });
  });

  suite('applyHeartbeat — terminal events', () => {
    test('finished sets status and message without touching accumulated points', () => {
      let state = applyHeartbeat(createEmptyState(), { time: 't0', event: 'started' }, 0);
      state = applyHeartbeat(state, { time: 't1', event: 'heartbeat', actual_rps: 1, target_rps: 1 }, 1_000);
      const next = applyHeartbeat(state, { time: 't2', event: 'finished', message: 'Load test completed' }, 2_000);
      assert.strictEqual(next.status, 'finished');
      assert.strictEqual(next.message, 'Load test completed');
      assert.strictEqual(next.points.length, 1);
    });

    test('interrupted and error events set the corresponding status', () => {
      const base = applyHeartbeat(createEmptyState(), { time: 't0', event: 'started' }, 0);
      assert.strictEqual(applyHeartbeat(base, { time: 't', event: 'interrupted', message: 'stopped' }).status, 'interrupted');
      assert.strictEqual(applyHeartbeat(base, { time: 't', event: 'error', message: 'boom' }).status, 'error');
    });

    test('snap sets snapMessage without changing status', () => {
      const running = applyHeartbeat(createEmptyState(), { time: 't0', event: 'started' }, 0);
      const next = applyHeartbeat(running, { time: 't1', event: 'snap', message: 'Snapshot saved' });
      assert.strictEqual(next.status, 'running');
      assert.strictEqual(next.snapMessage, 'Snapshot saved');
    });
  });

  suite('applyExit', () => {
    function runningState(): RunPanelState {
      return applyHeartbeat(createEmptyState(), { time: 't0', event: 'started' }, 0);
    }

    test('marks a still-running state finished on a clean exit', () => {
      const info: RunExitInfo = { code: 0, signal: null, stderrTail: [], stopRequested: false };
      const next = applyExit(runningState(), info);
      assert.strictEqual(next.status, 'finished');
      assert.strictEqual(next.stderrTail, undefined);
    });

    test('marks a still-running state errored on a non-zero exit, with a code-based message', () => {
      const info: RunExitInfo = { code: 1, signal: null, stderrTail: ['boom'], stopRequested: false };
      const next = applyExit(runningState(), info);
      assert.strictEqual(next.status, 'error');
      assert.strictEqual(next.message, 'gg exited with code 1');
      assert.deepStrictEqual(next.stderrTail, ['boom']);
    });

    test('uses a signal-based message when the process was killed by a signal', () => {
      const info: RunExitInfo = { code: null, signal: 'SIGTERM', stderrTail: [], stopRequested: false };
      const next = applyExit(runningState(), info);
      assert.strictEqual(next.status, 'error');
      assert.strictEqual(next.message, 'gg exited via signal SIGTERM');
    });

    test('does not override an already-terminal status from a heartbeat', () => {
      let state = runningState();
      state = applyHeartbeat(state, { time: 't', event: 'finished', message: 'done' });
      const next = applyExit(state, { code: 0, signal: null, stderrTail: [], stopRequested: false });
      assert.strictEqual(next.status, 'finished');
      assert.strictEqual(next.message, 'done');
    });

    test('still attaches stderrTail on non-zero exit even when status was already terminal', () => {
      let state = runningState();
      state = applyHeartbeat(state, { time: 't', event: 'error', message: 'gg-reported error' });
      const next = applyExit(state, { code: 1, signal: null, stderrTail: ['panic: x'], stopRequested: false });
      assert.strictEqual(next.status, 'error');
      assert.strictEqual(next.message, 'gg-reported error');
      assert.deepStrictEqual(next.stderrTail, ['panic: x']);
    });

    test('leaves an idle state alone on a clean exit (e.g. spawn never produced a started event)', () => {
      const next = applyExit(createEmptyState(), { code: 0, signal: null, stderrTail: [], stopRequested: false });
      assert.strictEqual(next.status, 'idle');
    });
  });

  suite('applySpawnError', () => {
    test('sets status to error with a descriptive message', () => {
      const next = applySpawnError(createEmptyState(), new Error('ENOENT'));
      assert.strictEqual(next.status, 'error');
      assert.strictEqual(next.message, 'Failed to start gg: ENOENT');
    });
  });

  suite('live control events', () => {
    const CAPS = ['control.bias', 'control.mark', 'control.stop'];
    const at = (event: HeartbeatPayload['event'], extra: Partial<HeartbeatPayload> = {}): HeartbeatPayload =>
      ({ time: 't', event, ...extra });
    const live = (): RunPanelState =>
      applyHeartbeat(createEmptyState(), at('started', { capabilities: CAPS }), 0);

    suite('handshake', () => {
      test('capabilities present -> stored, not legacy, bias starts at 0', () => {
        const s = live();
        assert.deepStrictEqual(s.capabilities, CAPS);
        assert.strictEqual(s.legacyMode, false);
        assert.strictEqual(s.bias, 0);
      });

      test('capabilities [] (--control none) -> stored as [], not legacy', () => {
        const s = applyHeartbeat(createEmptyState(), at('started', { capabilities: [] }), 0);
        assert.deepStrictEqual(s.capabilities, []);
        assert.strictEqual(s.legacyMode, false);
      });

      test('capabilities absent (pre-1.3) -> legacy, undefined capabilities and bias', () => {
        const s = applyHeartbeat(createEmptyState(), at('started'), 0);
        assert.strictEqual(s.capabilities, undefined);
        assert.strictEqual(s.legacyMode, true);
        assert.strictEqual(s.bias, undefined);
      });

      test('started keeps installedVersion but resets everything else of the previous run', () => {
        const dirty: RunPanelState = {
          ...createEmptyState(),
          status: 'stopped',
          installedVersion: 'v1.2.0',
          bias: 15,
          stopPhase: 'finalizing',
          controlNote: 'old',
          marks: [{ label: 'x', elapsedSec: 1 }],
        };
        const s = applyHeartbeat(dirty, at('started', { capabilities: CAPS }), 5);
        assert.strictEqual(s.installedVersion, 'v1.2.0');
        assert.strictEqual(s.stopPhase, undefined);
        assert.strictEqual(s.controlNote, undefined);
        assert.deepStrictEqual(s.marks, []);
        assert.strictEqual(s.bias, 0);
      });
    });

    suite('bias', () => {
      test('heartbeat stores gg\'s bias; absent bias leaves the previous value', () => {
        let s = live();
        s = applyHeartbeat(s, at('heartbeat', { bias: 10 }), 1_000);
        assert.strictEqual(s.bias, 10);
        s = applyHeartbeat(s, at('heartbeat'), 2_000);
        assert.strictEqual(s.bias, 10);
        s = applyHeartbeat(s, at('heartbeat', { bias: 0 }), 3_000);
        assert.strictEqual(s.bias, 0, 'a real 0 must override');
      });

      test('bias ack sets bias and records an event with the delta derived from cumulative values', () => {
        let s = live();
        s = applyHeartbeat(s, at('ack', { command: 'bias', id: 'b_1', bias: 10 }), 2_000);
        s = applyHeartbeat(s, at('ack', { command: 'bias', id: 'b_2', bias: 20 }), 3_500);
        s = applyHeartbeat(s, at('ack', { command: 'bias', id: 'b_3', bias: 15 }), 4_000);
        assert.strictEqual(s.bias, 15);
        assert.deepStrictEqual(s.biasEvents, [
          { amount: 10, cumulative: 10, elapsedSec: 2 },
          { amount: 10, cumulative: 20, elapsedSec: 3.5 },
          { amount: -5, cumulative: 15, elapsedSec: 4 },
        ]);
      });

      test('reset back to 0 is recorded as a negative amount', () => {
        let s = live();
        s = applyHeartbeat(s, at('ack', { command: 'bias', bias: 15 }), 1_000);
        s = applyHeartbeat(s, at('ack', { command: 'bias', bias: 0 }), 2_000);
        assert.strictEqual(s.bias, 0);
        assert.strictEqual(s.biasEvents[1].amount, -15);
      });

      test('an ack never adds a chart point or touches the metrics (its metric fields are zeroed)', () => {
        let s = live();
        s = applyHeartbeat(s, at('heartbeat', { target_rps: 10, actual_rps: 9, bias: 0 }), 1_000);
        const next = applyHeartbeat(s, at('ack', { command: 'bias', bias: 5, target_rps: 0, actual_rps: 0, stage: 0 }), 2_000);
        assert.strictEqual(next.points.length, 1);
        assert.strictEqual(next.targetRps, 10);
        assert.strictEqual(next.actualRps, 9);
      });

      test('acks are ignored when no run is live', () => {
        const idle = applyHeartbeat(createEmptyState(), at('ack', { command: 'bias', bias: 5 }), 0);
        assert.deepStrictEqual(idle.biasEvents, []);
        const done = applyHeartbeat(live(), at('finished'));
        assert.deepStrictEqual(applyHeartbeat(done, at('ack', { command: 'bias', bias: 5 })).biasEvents, []);
      });
    });

    suite('marks', () => {
      test('mark is recorded with gg\'s elapsed_s, sorted chronologically', () => {
        let s = live();
        s = applyHeartbeat(s, at('mark', { id: 'm_1', label: 'later-mark', elapsed_s: 11.03 }), 12_000);
        s = applyHeartbeat(s, at('mark', { id: 'm_2', label: 'earlier-click-mark', elapsed_s: 6.01 }), 13_000);
        assert.deepStrictEqual(s.marks, [
          { label: 'earlier-click-mark', elapsedSec: 6.01 },
          { label: 'later-mark', elapsedSec: 11.03 },
        ]);
      });

      test('clamped mark records clamped: true', () => {
        const s = applyHeartbeat(live(), at('mark', { id: 'm_1', label: 'clamped', elapsed_s: 5.5, clamped: true }), 6_000);
        assert.deepStrictEqual(s.marks, [{ label: 'clamped', elapsedSec: 5.5, clamped: true }]);
      });

      test('heartbeat and bias ack prefer payload.elapsed_s over wall clock when present', () => {
        let s = live();
        s = applyHeartbeat(s, at('heartbeat', { actual_rps: 20, target_rps: 20, elapsed_s: 2.5 }), 9_000);
        s = applyHeartbeat(s, at('ack', { command: 'bias', bias: 5, elapsed_s: 3.25 }), 10_000);
        assert.strictEqual(s.points[0].elapsedSec, 2.5);
        assert.strictEqual(s.biasEvents[0].elapsedSec, 3.25);
      });

      test('mark without elapsed_s falls back to the run clock; without a label it is ignored', () => {
        let s = applyHeartbeat(live(), at('mark', { label: 'x' }), 4_000);
        assert.strictEqual(s.marks[0].elapsedSec, 4);
        s = applyHeartbeat(s, at('mark'), 5_000);
        assert.strictEqual(s.marks.length, 1);
      });

      test('mark does not add a chart point or touch metrics', () => {
        const s = applyHeartbeat(live(), at('mark', { label: 'x', elapsed_s: 1, target_rps: 0 }), 1_000);
        assert.deepStrictEqual(s.points, []);
        assert.strictEqual(s.targetRps, undefined);
      });
    });

    suite('errors', () => {
      test('command error (has reason) keeps the run running and sets a note', () => {
        const s = applyHeartbeat(live(), at('error', {
          id: 'b_9', command: 'bias', reason: 'invalid_argument', message: 'amount must be a non-zero integer',
        }));
        assert.strictEqual(s.status, 'running');
        assert.strictEqual(s.controlNote, 'amount must be a non-zero integer');
        assert.strictEqual(s.message, undefined);
      });

      test('command error without a message still produces a note', () => {
        const s = applyHeartbeat(live(), at('error', { reason: 'parse_error' }));
        assert.strictEqual(s.controlNote, 'Command failed (parse_error)');
      });

      test('fatal error (no reason) ends the run as before', () => {
        const s = applyHeartbeat(live(), at('error', { message: 'engine exploded' }));
        assert.strictEqual(s.status, 'error');
        assert.strictEqual(s.message, 'engine exploded');
        assert.strictEqual(s.controlNote, undefined);
      });

      test('the next successful command clears a stale note', () => {
        let s = applyHeartbeat(live(), at('error', { reason: 'invalid_argument', message: 'nope' }));
        s = applyHeartbeat(s, at('ack', { command: 'bias', bias: 5 }), 1_000);
        assert.strictEqual(s.controlNote, undefined);
        s = applyHeartbeat(s, at('error', { reason: 'invalid_argument', message: 'nope' }));
        s = applyHeartbeat(s, at('mark', { label: 'ok', elapsed_s: 2 }));
        assert.strictEqual(s.controlNote, undefined);
      });
    });

    suite('stop', () => {
      test('stop ack -> stopping / finalizing', () => {
        const s = applyHeartbeat(live(), at('ack', { command: 'stop', id: 's_1' }));
        assert.strictEqual(s.status, 'stopping');
        assert.strictEqual(s.stopPhase, 'finalizing');
      });

      test('heartbeats during stopping keep the stopping status', () => {
        let s = applyHeartbeat(live(), at('ack', { command: 'stop' }));
        s = applyHeartbeat(s, at('heartbeat', { target_rps: 5, bias: 0 }), 1_000);
        assert.strictEqual(s.status, 'stopping');
        assert.strictEqual(s.points.length, 1);
      });

      test('stopped is terminal, clears the phase and applies the final stats', () => {
        let s = applyHeartbeat(live(), at('heartbeat', { total_requests: 300, p95_ms: 1 }), 1_000);
        s = applyHeartbeat(s, at('ack', { command: 'stop' }));
        s = applyHeartbeat(s, at('stopped', {
          message: 'Snapshot saved', total_requests: 318, error_rate: 0.01, p50_ms: 2, p95_ms: 3, p99_ms: 4,
        }));
        assert.strictEqual(s.status, 'stopped');
        assert.strictEqual(s.stopPhase, undefined);
        assert.strictEqual(s.message, 'Snapshot saved');
        assert.deepStrictEqual([s.totalRequests, s.errorRate, s.p50, s.p95, s.p99], [318, 0.01, 2, 3, 4]);
        assert.strictEqual(s.points.length, 1, 'stopped must not add a chart point');
      });

      test('finished right after stopped or interrupted does not flip the status back', () => {
        const stopped = applyHeartbeat(applyHeartbeat(live(), at('stopped')), at('finished', { message: 'saved' }));
        assert.strictEqual(stopped.status, 'stopped');
        assert.strictEqual(stopped.message, 'saved');

        const interrupted = applyHeartbeat(applyHeartbeat(live(), at('interrupted', { message: 'sig' })), at('finished'));
        assert.strictEqual(interrupted.status, 'interrupted');
        assert.strictEqual(interrupted.message, 'sig', 'a finished without a message keeps the earlier one');
      });

      test('a natural finished while stopping ends as finished, once', () => {
        const s = applyHeartbeat(applyHeartbeat(live(), at('ack', { command: 'stop' })), at('finished'));
        assert.strictEqual(s.status, 'finished');
        assert.strictEqual(s.stopPhase, undefined);
      });

      test('interrupted after a stop request is interrupted, and a late interrupted never overrides stopped', () => {
        const a = applyHeartbeat(applyHeartbeat(live(), at('ack', { command: 'stop' })), at('interrupted'));
        assert.strictEqual(a.status, 'interrupted');
        assert.strictEqual(a.stopPhase, undefined);
        const b = applyHeartbeat(applyHeartbeat(live(), at('stopped')), at('interrupted'));
        assert.strictEqual(b.status, 'stopped');
      });

      test('process exit while stopping: clean exit -> stopped, failure -> error, stopPhase cleared', () => {
        const stopping = applyHeartbeat(live(), at('ack', { command: 'stop' }));
        const clean = applyExit(stopping, { code: 0, signal: null, stderrTail: [], stopRequested: false });
        assert.strictEqual(clean.status, 'stopped');
        assert.strictEqual(clean.stopPhase, undefined);
        const failed = applyExit(stopping, { code: null, signal: 'SIGKILL', stderrTail: [], stopRequested: false });
        assert.strictEqual(failed.status, 'error');
        assert.strictEqual(failed.message, 'gg exited via signal SIGKILL');
      });

      test('process exit after stopped leaves the status alone', () => {
        const s = applyExit(applyHeartbeat(live(), at('stopped')), { code: 0, signal: null, stderrTail: [], stopRequested: false });
        assert.strictEqual(s.status, 'stopped');
      });
    });

    suite('replaying real gg output', () => {
      function replay(name: string): RunPanelState {
        let state = createEmptyState();
        let now = 0;
        for (const payload of loadStream(name)) {
          now += 1_000;
          state = applyHeartbeat(state, payload, now);
        }
        return state;
      }

      test('v1.3 control session: bias, marks, command errors, clean stop', () => {
        const s = replay('stream-v130-control');
        const heartbeats = loadStream('stream-v130-control').filter((p) => p.event === 'heartbeat').length;
        assert.strictEqual(s.status, 'stopped');
        assert.strictEqual(s.legacyMode, false);
        assert.strictEqual(s.points.length, heartbeats, 'only heartbeats become chart points');
        assert.deepStrictEqual(s.biasEvents.map((e) => [e.amount, e.cumulative]), [[10, 10], [10, 20], [-5, 15]]);
        assert.deepStrictEqual(s.marks.map((m) => m.label), ['cache-warm', 'canary-deploy']);
        assert.strictEqual(s.bias, 15);
        assert.strictEqual(s.totalRequests, 318);
        assert.strictEqual(s.controlNote, undefined, 'a later successful mark cleared the error notes');
        assert.strictEqual(s.stopPhase, undefined);
      });

      test('v1.3 --control none: not legacy, no capabilities, finishes normally', () => {
        const s = replay('stream-v130-control-none');
        assert.deepStrictEqual(s.capabilities, []);
        assert.strictEqual(s.legacyMode, false);
        assert.strictEqual(s.status, 'finished');
        assert.deepStrictEqual(s.biasEvents, []);
      });

      test('v1.2.0 stream: legacy, finishes normally, no control state', () => {
        const s = replay('stream-v120');
        assert.strictEqual(s.legacyMode, true);
        assert.strictEqual(s.capabilities, undefined);
        assert.strictEqual(s.bias, undefined);
        assert.strictEqual(s.status, 'finished');
        assert.deepStrictEqual(s.marks, []);
      });

      test('v1.5.0 streams: parse cleanly, keep marks sorted chronologically, honor clamped', () => {
        const auto = replay('stream-v150-autopilot');
        assert.strictEqual(auto.legacyMode, false);
        assert.ok(auto.capabilities?.includes('control.mark.elapsed'));
        assert.ok(auto.capabilities?.includes('control.autopilot'));
        assert.ok(auto.points.length > 0);
        assert.strictEqual(auto.autopilotMode, 'slo-guard');
        assert.strictEqual(auto.autopilotState, 'done');
        assert.strictEqual(auto.autopilotOutcome, 'stopped');
        assert.ok(auto.windowHealth !== undefined);
        for (let i = 1; i < auto.marks.length; i++) {
          assert.ok(auto.marks[i].elapsedSec >= auto.marks[i - 1].elapsedSec, 'marks sorted');
        }

        const ceil = replay('stream-v150-find-ceiling');
        assert.strictEqual(ceil.legacyMode, false);
        assert.strictEqual(ceil.autopilotMode, 'find-ceiling');
        assert.ok(ceil.points.length > 0);
        assert.ok(ceil.marks.some((m) => m.source === 'autopilot'), 'unsolicited autopilot marks ingested');

        const errs = replay('stream-v150-errors');
        assert.strictEqual(errs.status, 'stopped');
        assert.strictEqual(errs.marks.find((m) => m.label === 'clicked-early')?.elapsedSec, 1.25);
        assert.strictEqual(errs.marks.find((m) => m.label === 'future-clamped')?.clamped, true);
        assert.strictEqual(errs.holdEvents.length, 2, 'hold and release recorded');
        assert.strictEqual(errs.holdRps, undefined, 'released before end');
        assert.ok((errs.errorMix?.http_4xx ?? 0) > 0 && (errs.errorMix?.http_5xx ?? 0) > 0);
      });
    });

    suite('v1.5 hold, autopilot & error_mix state transitions', () => {
      test('autopilot event never adds a chart point and preserves hold_rps across autopilot stop', () => {
        let s = live();
        s = applyHeartbeat(s, at('autopilot', { mode: 'slo-guard', state: 'clamped', hold_rps: 280, elapsed_s: 0.5 }), 10_000);
        assert.strictEqual(s.points.length, 0, 'autopilot elapsed_s never plotted');
        assert.strictEqual(s.holdRps, 280);
        assert.strictEqual(s.autopilotMode, 'slo-guard');
        assert.strictEqual(s.autopilotState, 'clamped');

        s = applyHeartbeat(s, at('ack', { command: 'autopilot', message: 'autopilot stopped; the current hold stays until released' }), 11_000);
        assert.strictEqual(s.autopilotState, 'done');
        assert.strictEqual(s.holdRps, 280, 'hold preserved after autopilot stop');
      });

      test('errorMix clears when a subsequent heartbeat carries window without error_mix', () => {
        let s = live();
        s = applyHeartbeat(s, at('heartbeat', {
          window: { seconds: 5, p99_ms: 10, error_rate: 0.5, samples: 20 },
          error_mix: { window_s: 10, sampled: 10, transport: 0, http_4xx: 0, http_5xx: 10, extract: 0, capped: false },
        }), 1_000);
        assert.strictEqual(s.errorMix?.http_5xx, 10);

        s = applyHeartbeat(s, at('heartbeat', {
          window: { seconds: 5, p99_ms: 5, error_rate: 0, samples: 20 },
        }), 2_000);
        assert.strictEqual(s.errorMix, undefined);
      });
    });
  });

  suite('installed version', () => {
    test('applyRunStarting clears the previous binary version and nothing else', () => {
      const before: RunPanelState = { ...createEmptyState(), status: 'finished', installedVersion: 'v1.2.0', totalRequests: 5 };
      const after = applyRunStarting(before);
      assert.strictEqual(after.installedVersion, undefined);
      assert.strictEqual(after.status, 'finished');
      assert.strictEqual(after.totalRequests, 5);
    });

    test('applyInstalledVersion sets or clears it', () => {
      const s = applyInstalledVersion(createEmptyState(), 'v1.3.0');
      assert.strictEqual(s.installedVersion, 'v1.3.0');
      assert.strictEqual(applyInstalledVersion(s, undefined).installedVersion, undefined);
    });

    suite('upgrade action', () => {
      const ACTION: UpgradeAction = {
        kind: 'installManaged', source: 'path', label: 'Install managed gg', command: 'gg.checkForUpdates',
        binaryPath: 'gg', blockedWhileRunning: false, hint: 'h',
      };

      test('applyRunStarting sets (or clears) the action', () => {
        const withAction = applyRunStarting(createEmptyState(), ACTION);
        assert.deepStrictEqual(withAction.upgradeAction, ACTION);
        assert.strictEqual(applyRunStarting(withAction).upgradeAction, undefined);
      });

      test('`started` keeps the action (it describes the binary, not the run)', () => {
        const s = applyHeartbeat(applyRunStarting(createEmptyState(), ACTION), { time: 't', event: 'started' }, 0);
        assert.deepStrictEqual(s.upgradeAction, ACTION);
      });
    });

    suite('RunPanel wiring', () => {
      const SCRIPT = [
        'console.log(JSON.stringify({ time: "t", event: "started" }));',
        'console.log(JSON.stringify({ time: "t", event: "finished" }));',
      ].join('\n');
      function makePanel(runner: GgRunner, resolve?: (bin: string) => Promise<GgVersion | undefined>, resolveUpgradeAction?: (bin: string) => UpgradeAction) {
        return createPanelWithFakeView(runner, { resolveVersion: resolve, resolveUpgradeAction });
      }

      async function runOnce(runner: GgRunner): Promise<void> {
        await new Promise<void>((resolve) => {
          const off = runner.onExit(() => { off(); resolve(); });
          runner.start(process.execPath, ['-e', SCRIPT]);
        });
      }
      const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

      function deferred<T>() {
        let resolve!: (v: T) => void;
        let reject!: (e: unknown) => void;
        const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
        return { promise, resolve, reject };
      }

      test('looks up the version of the binary being started and keeps it through `started`', async () => {
        const runner = new GgRunner();
        const asked: string[] = [];
        const { panel, posted } = makePanel(runner, async (bin) => { asked.push(bin); return GgVersion.parse('1.2.0'); });
        await runOnce(runner);
        await tick();
        assert.deepStrictEqual(asked, [process.execPath]);
        assert.strictEqual(panel.state.installedVersion, 'v1.2.0');
        assert.strictEqual(panel.state.status, 'finished');
        assert.strictEqual(posted[posted.length - 1].installedVersion, 'v1.2.0', 'the webview is told');
        panel.dispose();
      });

      test('an unreadable version leaves installedVersion undefined and does not affect the run', async () => {
        const runner = new GgRunner();
        const { panel } = makePanel(runner, async () => undefined);
        await runOnce(runner);
        await tick();
        assert.strictEqual(panel.state.installedVersion, undefined);
        assert.strictEqual(panel.state.status, 'finished');
        panel.dispose();
      });

      test('a failing lookup is swallowed', async () => {
        const runner = new GgRunner();
        const { panel } = makePanel(runner, () => Promise.reject(new Error('boom')));
        await runOnce(runner);
        await tick();
        assert.strictEqual(panel.state.installedVersion, undefined);
        assert.strictEqual(panel.state.status, 'finished');
        panel.dispose();
      });

      test('resolves the upgrade action for the binary being started, keeps it through the run, and tells the webview', async () => {
        const runner = new GgRunner();
        const asked: string[] = [];
        const action: UpgradeAction = {
          kind: 'update', source: 'managed', label: 'Update gg', command: 'gg.checkForUpdates',
          binaryPath: process.execPath, blockedWhileRunning: true, hint: 'h',
        };
        const { panel, posted } = makePanel(runner, undefined, (bin) => { asked.push(bin); return action; });
        await runOnce(runner);
        assert.deepStrictEqual(asked, [process.execPath]);
        assert.deepStrictEqual(panel.state.upgradeAction, action);
        assert.deepStrictEqual(posted[posted.length - 1].upgradeAction, action);
        panel.dispose();
      });

      test('a throwing upgrade-action resolver is swallowed and the run proceeds', async () => {
        const runner = new GgRunner();
        const { panel } = makePanel(runner, undefined, () => { throw new Error('bad config'); });
        await runOnce(runner);
        assert.strictEqual(panel.state.upgradeAction, undefined);
        assert.strictEqual(panel.state.status, 'finished');
        panel.dispose();
      });

      test('works without a resolver', async () => {
        const runner = new GgRunner();
        const { panel } = makePanel(runner);
        await runOnce(runner);
        assert.strictEqual(panel.state.installedVersion, undefined);
        assert.strictEqual(panel.state.status, 'finished');
        panel.dispose();
      });

      test('a slow lookup from an older run cannot overwrite the newer run\'s version', async () => {
        const runner = new GgRunner();
        const lookups = [deferred<GgVersion | undefined>(), deferred<GgVersion | undefined>()];
        let n = 0;
        const { panel } = makePanel(runner, () => lookups[n++].promise);
        await runOnce(runner);
        await runOnce(runner);

        lookups[1].resolve(GgVersion.parse('1.3.0'));
        await tick();
        lookups[0].resolve(GgVersion.parse('1.2.0'));
        await tick();
        assert.strictEqual(panel.state.installedVersion, 'v1.3.0');
        panel.dispose();
      });

      test('starting a new run drops the previous binary\'s version until the new lookup lands', async () => {
        const runner = new GgRunner();
        const second = deferred<GgVersion | undefined>();
        let n = 0;
        const { panel } = makePanel(runner, async () => (n++ === 0 ? GgVersion.parse('1.2.0') : second.promise));
        await runOnce(runner);
        await tick();
        assert.strictEqual(panel.state.installedVersion, 'v1.2.0');

        await runOnce(runner);
        assert.strictEqual(panel.state.installedVersion, undefined);
        second.resolve(GgVersion.parse('1.3.0'));
        await tick();
        assert.strictEqual(panel.state.installedVersion, 'v1.3.0');
        panel.dispose();
      });
    });
  });

  suite('renderHtml', () => {
    // The webview's own JS/canvas logic can't run outside a real webview, but
    // this at least catches template typos (unresolved `{{...}}`, mismatched
    // nonce, broken embedded JSON) that would otherwise only surface as a
    // silently blank panel at runtime.
    const fakeWebview = {
      cspSource: 'vscode-webview://fake',
      asWebviewUri: (uri: vscode.Uri) => uri,
    } as unknown as vscode.Webview;
    // Must be a real path — readTemplate() reads dist/<relDir>/view.html from
    // it, and `pretest` builds dist/ before the test run.
    const fakeExtensionUri = vscode.Uri.file(path.join(__dirname, '..', '..'));

    test('produces a complete HTML document with no unresolved template placeholders', () => {
      const html = renderHtml(fakeWebview, fakeExtensionUri, createEmptyState());
      assert.ok(html.startsWith('<!DOCTYPE html>'));
      assert.ok(html.includes('</html>'));
      assert.ok(!html.includes('{{'), 'found an unresolved template placeholder');
    });

    test('uses the same nonce in the CSP meta tag and the script tags', () => {
      const html = renderHtml(fakeWebview, fakeExtensionUri, createEmptyState());
      const cspNonceMatch = /script-src 'nonce-([^']+)'/.exec(html);
      const scriptNonceMatches = [...html.matchAll(/<script nonce="([^"]+)"/g)];
      assert.ok(cspNonceMatch);
      assert.strictEqual(scriptNonceMatches.length, 2, 'expected the init data-island and the src-loaded client script');
      for (const m of scriptNonceMatches) {
        assert.strictEqual(m[1], cspNonceMatch![1]);
      }
    });

    test('embeds the initial state as valid, matching JSON', () => {
      const state: RunPanelState = {
        ...createEmptyState(),
        status: 'running',
        profile: 'flash-sale',
        points: [{ elapsedSec: 1, actualRps: 10, targetRps: 20 }],
      };
      const html = renderHtml(fakeWebview, fakeExtensionUri, state);
      const match = /window\.__GG_INIT__ = (\{.*?\});/.exec(html);
      assert.ok(match, 'could not find embedded initial state');
      const embedded = JSON.parse(match![1]);
      assert.deepStrictEqual(embedded, state);
    });

    test('references every statically-named DOM element id the client script queries by getElementById', () => {
      const html = renderHtml(fakeWebview, fakeExtensionUri, createEmptyState());
      const clientSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'run', 'panel', 'client.ts'), 'utf8');
      const args = [...clientSrc.matchAll(/(?:getElementById|byId)(?:<[^>]*>)?\(([^)]+)\)/g)].map((m) => m[1].trim());
      const staticIds = args.filter((arg) => /^'[^']+'$/.test(arg)).map((arg) => arg.slice(1, -1));

      assert.ok(staticIds.length > 10, 'expected the client to query many statically-named elements');
      for (const id of ['liveControlBar', 'biasBadge', 'biasReset', 'dropMarkBtn', 'lastMark', 'controlNote', 'legacyBanner', 'upgradeBtn', 'stopBtn']) {
        assert.ok(staticIds.includes(id), `expected the client to use #${id}`);
      }
      for (const id of staticIds) {
        assert.ok(html.includes(`id="${id}"`), `no element with id="${id}" found in the HTML`);
      }
    });
  });
});
