import type { Logger } from './log.js';
import type { SessionMeta } from './session-files.js';

export interface NotifyOnSessionEndConfig {
  url: string;
  events: string[];
}

export interface SessionEndPayload {
  session_id: string;
  status: SessionMeta['status'];
  termination_reason: string;
  prs: SessionMeta['prs'];
  started_at: number;
  ended_at: number | null;
  summary: string;
}

/**
 * Determines if a notification should be sent for a given termination reason.
 */
export function shouldNotify(
  config: NotifyOnSessionEndConfig | undefined,
  terminationReason: string | undefined,
): boolean {
  if (config === undefined || terminationReason === undefined) return false;
  return config.events.includes(terminationReason);
}

/**
 * Builds the session-end payload from session metadata.
 */
export function buildPayload(meta: SessionMeta): SessionEndPayload {
  return {
    session_id: meta.session_id,
    status: meta.status,
    termination_reason: meta.termination_reason ?? 'unknown',
    prs: meta.prs,
    started_at: meta.created_at,
    ended_at: meta.completed_at,
    summary: meta.original_prompt,
  };
}

/**
 * Sends a session-end notification. Best-effort: logs warning on failure,
 * never throws, never retries, never blocks cleanup.
 */
export async function sendSessionEndNotification(deps: {
  config: NotifyOnSessionEndConfig;
  meta: SessionMeta;
  log: Logger;
  fetch?: typeof globalThis.fetch;
}): Promise<void> {
  const { config, meta, log } = deps;
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const payload = buildPayload(meta);

  try {
    const response = await fetchFn(config.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      log.warn('Session-end notification failed', {
        session_id: meta.session_id,
        url: config.url,
        status: response.status,
      });
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('Session-end notification error', {
      session_id: meta.session_id,
      url: config.url,
      error: msg,
    });
  }
}

/** Payload for a continuous run that stopped with `repeated_failure`. */
export interface RunStoppedPayload {
  event: 'continuous_run_stopped';
  repo: string;
  stop_reason: string;
  last_session_id: string;
  stopped_at: number;
}

/**
 * Sends a continuous-run stop notification. Not filtered by `events`: a run that
 * stops on repeated failures always notifies when `notifyOnSessionEnd` is configured.
 * Best-effort, same failure handling as sendSessionEndNotification.
 */
export async function sendRunStoppedNotification(deps: {
  config: NotifyOnSessionEndConfig;
  repo: string;
  stopReason: string;
  lastSessionId: string;
  log: Logger;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
}): Promise<void> {
  const { config, log } = deps;
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const payload: RunStoppedPayload = {
    event: 'continuous_run_stopped',
    repo: deps.repo,
    stop_reason: deps.stopReason,
    last_session_id: deps.lastSessionId,
    stopped_at: now(),
  };

  try {
    const response = await fetchFn(config.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      log.warn('Run-stopped notification failed', { repo: deps.repo, url: config.url, status: response.status });
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('Run-stopped notification error', { repo: deps.repo, url: config.url, error: msg });
  }
}

/** Payload for a continuous run whose spawn is held by the disk check (continuous-mode-papercuts-w3 2.1). */
export interface RunHeldPayload {
  event: 'continuous_run_held';
  repo: string;
  hold_reason: 'disk_low';
  available_gb: number | null;
  threshold_gb: number;
  error?: string;
  held_at: number;
}

/**
 * Sends a notification when a continuous run is held on a low or unreadable disk. Not filtered by
 * `events`. Best-effort, same failure handling as sendRunStoppedNotification.
 */
export async function sendRunHeldNotification(deps: {
  config: NotifyOnSessionEndConfig;
  repo: string;
  availableGb: number | null;
  thresholdGb: number;
  error?: string;
  log: Logger;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
}): Promise<void> {
  const { config, log } = deps;
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const payload: RunHeldPayload = {
    event: 'continuous_run_held',
    repo: deps.repo,
    hold_reason: 'disk_low',
    available_gb: deps.availableGb,
    threshold_gb: deps.thresholdGb,
    ...(deps.error !== undefined ? { error: deps.error } : {}),
    held_at: now(),
  };

  try {
    const response = await fetchFn(config.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      log.warn('Run-held notification failed', { repo: deps.repo, url: config.url, status: response.status });
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('Run-held notification error', { repo: deps.repo, url: config.url, error: msg });
  }
}
