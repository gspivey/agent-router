import { describe, it, expect, vi } from 'vitest';
import { sendRunStoppedNotification } from '../../src/notify.js';
import type { Logger } from '../../src/log.js';

function makeLog(): Logger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as unknown as Logger;
}

describe('sendRunStoppedNotification', () => {
  it('POSTs the run-stopped payload to the configured URL', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    await sendRunStoppedNotification({
      config: { url: 'https://hooks.example.test/x', events: ['merged'] },
      repo: 'myorg/myrepo',
      stopReason: 'repeated_failure',
      lastSessionId: 'sess-3',
      log: makeLog(),
      now: () => 1_700_000_000,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://hooks.example.test/x');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      event: 'continuous_run_stopped',
      repo: 'myorg/myrepo',
      stop_reason: 'repeated_failure',
      last_session_id: 'sess-3',
      stopped_at: 1_700_000_000,
    });
  });

  it('sends even when the events list does not name repeated_failure (not filtered)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    await sendRunStoppedNotification({
      config: { url: 'https://hooks.example.test/x', events: [] },
      repo: 'myorg/myrepo',
      stopReason: 'repeated_failure',
      lastSessionId: 'sess-3',
      log: makeLog(),
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('logs and does not throw when the request fails', async () => {
    const log = makeLog();
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    await expect(
      sendRunStoppedNotification({
        config: { url: 'https://hooks.example.test/x', events: [] },
        repo: 'myorg/myrepo',
        stopReason: 'repeated_failure',
        lastSessionId: 'sess-3',
        log,
        fetch: fetchMock as unknown as typeof globalThis.fetch,
      }),
    ).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalled();
  });
});
