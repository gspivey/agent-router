/**
 * Tier 1 tests: Session-end notification — pure logic.
 * BACKLOG.md § P1.3
 */
import { describe, it, expect, vi } from 'vitest';
import { shouldNotify, buildPayload, sendRunHeldNotification } from '../../src/notify.js';
import type { SessionMeta } from '../../src/session-files.js';
import { BLOCKED_STATUS } from '../../src/session-files.js';
import type { Logger } from '../../src/log.js';

function quietLog(): Logger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as unknown as Logger;
}

describe('sendRunHeldNotification', () => {
  it('testSendRunHeldNotificationPostsPayload: posts the disk_low hold payload to the configured URL', async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    await sendRunHeldNotification({
      config: { url: 'http://relay.test/hook', events: [] },
      repo: 'myorg/myrepo',
      availableGb: 5.25,
      thresholdGb: 20,
      log: quietLog(),
      now: () => 1_700_000_000,
      fetch: fetchFn as unknown as typeof globalThis.fetch,
    });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toBe('http://relay.test/hook');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      event: 'continuous_run_held',
      repo: 'myorg/myrepo',
      hold_reason: 'disk_low',
      available_gb: 5.25,
      threshold_gb: 20,
      held_at: 1_700_000_000,
    });
  });

  it('testHoldNotificationCarriesStatfsError: an unreadable disk sends a null free space and the error', async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    await sendRunHeldNotification({
      config: { url: 'http://relay.test/hook', events: [] },
      repo: 'myorg/myrepo',
      availableGb: null,
      thresholdGb: 20,
      error: 'EACCES: permission denied',
      log: quietLog(),
      now: () => 1,
      fetch: fetchFn as unknown as typeof globalThis.fetch,
    });

    const [, init] = fetchFn.mock.calls[0] as [string, { body: string }];
    const body = JSON.parse(init.body) as Record<string, unknown>;
    expect(body['available_gb']).toBeNull();
    expect(body['error']).toBe('EACCES: permission denied');
  });
});

describe('shouldNotify', () => {
  it('returns false when config is undefined', () => {
    expect(shouldNotify(undefined, 'completed')).toBe(false);
  });

  it('returns false when terminationReason is undefined', () => {
    expect(shouldNotify({ url: 'http://x', events: ['completed'] }, undefined)).toBe(false);
  });

  it('returns true when terminationReason is in events list', () => {
    const cfg = { url: 'http://x', events: ['completed', 'failed'] };
    expect(shouldNotify(cfg, 'completed')).toBe(true);
    expect(shouldNotify(cfg, 'failed')).toBe(true);
  });

  it('returns false when terminationReason is not in events list', () => {
    const cfg = { url: 'http://x', events: ['completed'] };
    expect(shouldNotify(cfg, 'timeout_inactivity')).toBe(false);
  });

  it('testShouldNotifyBlockedWhenListed: sends for a blocked end when events lists blocked', () => {
    const cfg = { url: 'http://x', events: ['completed', BLOCKED_STATUS] };
    expect(shouldNotify(cfg, BLOCKED_STATUS)).toBe(true);
    expect(shouldNotify({ url: 'http://x', events: ['completed'] }, BLOCKED_STATUS)).toBe(false);
  });
});

describe('buildPayload', () => {
  it('builds correct payload from session meta', () => {
    const meta: SessionMeta = {
      session_id: 'abc-123',
      original_prompt: 'Fix CI',
      status: 'completed',
      created_at: 1000,
      completed_at: 2000,
      termination_reason: 'merged',
      prs: [{ repo: 'org/repo', pr_number: 42, registered_at: 1500 }],
    };

    const payload = buildPayload(meta);

    expect(payload).toEqual({
      session_id: 'abc-123',
      status: 'completed',
      termination_reason: 'merged',
      prs: [{ repo: 'org/repo', pr_number: 42, registered_at: 1500 }],
      started_at: 1000,
      ended_at: 2000,
      summary: 'Fix CI',
    });
  });

  it('uses "unknown" when termination_reason is undefined', () => {
    const meta: SessionMeta = {
      session_id: 'xyz',
      original_prompt: 'Test',
      status: 'failed',
      created_at: 100,
      completed_at: 200,
      prs: [],
    };

    const payload = buildPayload(meta);
    expect(payload.termination_reason).toBe('unknown');
  });
});
