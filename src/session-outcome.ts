/**
 * Session-mode `reportOutcomeSink` (papercuts W2 task 3.1, design C3).
 *
 * The agent server calls the sink for every `report_outcome` tool call. Only `blocked` reports
 * for an active session are accepted: the sink starts `blockSession` and returns `true`. Every
 * other call returns `false`, which the agent server answers as `{ ok: false, accepted: false }`.
 * The reason for a refused `blocked` report is logged, not returned to the agent.
 */
import type { AgentServerDeps } from './agent-server.js';
import type { Logger } from './log.js';
import type { SessionBlocker, SessionManager } from './session-mgr.js';
import { parseBlockedReport, type SessionFiles, type SessionMeta } from './session-files.js';

/** Why a `blocked` report was refused. Logged with `log.warn`; never returned to the agent. */
export type BlockedReportRefusal =
  | 'invalid_report'
  | 'unknown_session'
  | 'unreadable_meta'
  | 'not_active'
  | 'item_mismatch';

export interface SessionOutcomeSinkDeps {
  sessionMgr: Pick<SessionManager, 'getActiveSession'> & SessionBlocker;
  sessionFiles: Pick<SessionFiles, 'readMeta'>;
  log: Logger;
}

export function createSessionOutcomeSink(
  deps: SessionOutcomeSinkDeps,
): NonNullable<AgentServerDeps['reportOutcomeSink']> {
  const { sessionMgr, sessionFiles, log } = deps;

  return (payload) => {
    if (payload.outcome !== 'blocked') return false;

    const refuse = (reason: BlockedReportRefusal, fields: Record<string, unknown> = {}): false => {
      log.warn('blocked_report_refused', { sessionId: payload.sessionId, reason, ...fields });
      return false;
    };

    const blocked = parseBlockedReport(payload.blocked);
    if (blocked === null) return refuse('invalid_report');

    if (sessionMgr.getActiveSession(payload.sessionId) === null) return refuse('unknown_session');

    let meta: SessionMeta;
    try {
      meta = sessionFiles.readMeta(payload.sessionId);
    } catch (err: unknown) {
      return refuse('unreadable_meta', { error: err instanceof Error ? err.message : String(err) });
    }
    if (meta.status !== 'active') return refuse('not_active', { status: meta.status });
    // A session the daemon gave an item can only report that item (papercuts W2 task 9.1).
    if (blocked.item !== undefined && meta.item !== undefined && blocked.item !== meta.item) {
      return refuse('item_mismatch', { item: blocked.item, meta_item: meta.item });
    }

    sessionMgr.blockSession(payload.sessionId, blocked).catch((err: unknown) => {
      log.error('blocked_session_failed', {
        sessionId: payload.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return true;
  };
}
