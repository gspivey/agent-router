/**
 * Tier 1 stub for the session-file view the continuous runner reads (papercuts W2, design C14).
 * Returns the given sessions from `listSessions`; `readMeta` finds one by id and throws when absent.
 */
import type { SessionFiles, SessionMeta } from '../../../src/session-files.js';

export function makeSessionFilesStub(
  sessions: SessionMeta[] = [],
): Pick<SessionFiles, 'listSessions' | 'readMeta'> {
  return {
    listSessions: () => sessions,
    readMeta: (sessionId: string): SessionMeta => {
      const found = sessions.find((s) => s.session_id === sessionId);
      if (found === undefined) throw new Error(`No session: ${sessionId}`);
      return found;
    },
  };
}
