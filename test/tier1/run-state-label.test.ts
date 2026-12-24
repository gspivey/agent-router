/**
 * Tier 1 tests: the run-state labels of continuous-mode-papercuts-w3 task 3.1.
 *
 * Pure functions only: no daemon, no filesystem.
 */
import { describe, it, expect } from 'vitest';
import { runStateLabel, continuousRunStopLabel } from '../../src/run-state-label.js';
import { formatContinuousRunLine, type ContinuousRunLine } from '../../src/ls-format.js';

const BASE_LINE: ContinuousRunLine = {
  repo: 'myorg/myrepo',
  status: 'running',
  items_completed: 2,
  current_session_id: null,
  started_at: 1_700_000_000,
};

describe('runStateLabel', () => {
  it('testRunStateLabelCases: no run, disk_low, running, and stopped runs', () => {
    expect(runStateLabel(null)).toBe('-');
    expect(runStateLabel(undefined)).toBe('-');
    expect(runStateLabel({ status: 'running' })).toBe('running');
    expect(runStateLabel({ status: 'running', phase: 'disk_low' })).toBe('disk_low');
    expect(runStateLabel({ status: 'stopped', stop_reason: 'queue_empty' })).toBe('stopped (queue_empty)');
    expect(runStateLabel({ status: 'stopped' })).toBe('stopped');
  });

  it('a stopped run with a stale disk_low phase shows its stop, not the hold', () => {
    expect(runStateLabel({ status: 'stopped', phase: 'disk_low', stop_reason: 'operator_request' }))
      .toBe('stopped (operator_request)');
  });
});

describe('continuousRunStopLabel', () => {
  it('testContinuousRunStopLabelShowsDiskLow: a held run shows disk_low in the stop-reason column', () => {
    expect(continuousRunStopLabel({ phase: 'disk_low' })).toBe('disk_low');
  });

  it('keeps the pacing hold and the stop reason', () => {
    expect(continuousRunStopLabel({ phase: 'held_pacing' })).toBe('held_pacing');
    expect(continuousRunStopLabel({ stop_reason: 'item_failed' })).toBe('item_failed');
  });

  it('is empty for a running run with no hold', () => {
    expect(continuousRunStopLabel({})).toBe('');
    expect(continuousRunStopLabel({ phase: 'session_active' })).toBe('');
  });
});

describe('agent-router ls line of a continuous run', () => {
  it('shows disk_low in the stop-reason column while held', () => {
    const line = formatContinuousRunLine({ ...BASE_LINE, phase: 'disk_low' });
    expect(line).toContain('disk_low');
    expect(line).toContain('RUNNING');
  });

  it('shows no stop-reason text for a running run without a hold', () => {
    const line = formatContinuousRunLine(BASE_LINE);
    expect(line).not.toContain('disk_low');
    expect(line).not.toContain('held_pacing');
  });
});
