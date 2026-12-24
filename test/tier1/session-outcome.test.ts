/**
 * Tier 1 tests: the session outcome sink (papercuts W2 task 3.1, design C3) and the prompt's
 * blocked-report instructions (task 3.2).
 *
 * Fake session manager, fake session files and a recording logger. No daemon, no network.
 */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import type { SessionManager, SessionBlocker } from '../../src/session-mgr.js';
import type { SessionFiles, SessionMeta, BlockedMeta } from '../../src/session-files.js';
import type { Logger } from '../../src/log.js';
import { createSessionOutcomeSink } from '../../src/session-outcome.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const PROMPT_PATH = path.resolve(__dirname, '../../prompts/agent-router.md');

const SESSION_ID = 'sink-session';

type Payload = Parameters<ReturnType<typeof createSessionOutcomeSink>>[0];

function blockedPayload(blocked: unknown, overrides: Partial<Payload> = {}): Payload {
  return {
    sessionId: SESSION_ID,
    outcome: 'blocked',
    reason_code: null,
    reason: null,
    blocked,
    pr_url: null,
    ...overrides,
  };
}

interface Harness {
  sink: ReturnType<typeof createSessionOutcomeSink>;
  blockSession: ReturnType<typeof vi.fn>;
  readMeta: ReturnType<typeof vi.fn>;
  getActiveSession: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
}

function makeHarness(opts: {
  active?: boolean;
  status?: string;
  readMetaThrows?: boolean;
  blockSessionRejects?: boolean;
  /** The `meta.item` the daemon stored when it started the session (papercuts W2 task 9.1). */
  metaItem?: string;
} = {}): Harness {
  const handle = {} as unknown as NonNullable<ReturnType<SessionManager['getActiveSession']>>;
  const getActiveSession = vi.fn(() => (opts.active === false ? null : handle));
  const blockSession = vi.fn(async (_sessionId: string, _blocked: BlockedMeta): Promise<void> => {
    if (opts.blockSessionRejects === true) throw new Error('boom');
  });
  const meta = {
    status: opts.status ?? 'active',
    ...(opts.metaItem !== undefined ? { item: opts.metaItem } : {}),
  } as unknown as SessionMeta;
  const readMeta = vi.fn(() => {
    if (opts.readMetaThrows === true) throw new Error('meta.json unreadable');
    return meta;
  });
  const warn = vi.fn();
  const error = vi.fn();
  const log: Logger = { debug: vi.fn(), info: vi.fn(), warn, error, child: () => log };

  const sink = createSessionOutcomeSink({
    sessionMgr: { getActiveSession, blockSession } as unknown as Pick<SessionManager, 'getActiveSession'> & SessionBlocker,
    sessionFiles: { readMeta } as unknown as Pick<SessionFiles, 'readMeta'>,
    log,
  });
  return { sink, blockSession, readMeta, getActiveSession, warn, error };
}

describe('session outcome sink: accepted reports', () => {
  it('testSinkBlocksActiveSession: starts blockSession and returns true', () => {
    const h = makeHarness();
    const accepted = h.sink(blockedPayload({ item: '151a', question: 'Which token?', reason_code: 'credential' }));
    expect(accepted).toBe(true);
    expect(h.blockSession).toHaveBeenCalledTimes(1);
    expect(h.blockSession).toHaveBeenCalledWith(SESSION_ID, {
      item: '151a',
      question: 'Which token?',
      reason_code: 'credential',
    });
  });

  it('testSinkAcceptsReportWithoutItem: stores the report with no item key', () => {
    const h = makeHarness();
    expect(h.sink(blockedPayload({ question: 'Run-wide problem' }))).toBe(true);
    const stored = h.blockSession.mock.calls[0]?.[1] as BlockedMeta;
    expect(stored).toEqual({ question: 'Run-wide problem' });
    expect(Object.keys(stored)).not.toContain('item');
  });

  it('testSinkAcceptsChoiceOptions: stores options and needs', () => {
    const h = makeHarness();
    const options = ['rename the API', 'keep the old name'];
    expect(h.sink(blockedPayload({ item: '152', options, needs: 'decision' }))).toBe(true);
    expect(h.blockSession).toHaveBeenCalledWith(SESSION_ID, { item: '152', options, needs: 'decision' });
  });

  it('testSinkAcceptsMissingBlockedArgument: a blocked report with no blocked object is a run-wide hold', () => {
    const h = makeHarness();
    expect(h.sink(blockedPayload(undefined))).toBe(true);
    expect(h.blockSession).toHaveBeenCalledWith(SESSION_ID, {});
  });

  it('testSinkAcceptsNumericItem: a numeric item is stored as its decimal string', () => {
    const h = makeHarness();
    expect(h.sink(blockedPayload({ item: 152 }))).toBe(true);
    expect(h.blockSession).toHaveBeenCalledWith(SESSION_ID, { item: '152' });
  });

  it('testSinkLogsBlockFailure: a rejected blockSession is logged, not thrown', async () => {
    const h = makeHarness({ blockSessionRejects: true });
    expect(h.sink(blockedPayload({ item: '151a' }))).toBe(true);
    await vi.waitFor(() => expect(h.error).toHaveBeenCalledTimes(1));
    expect(h.error).toHaveBeenCalledWith('blocked_session_failed', { sessionId: SESSION_ID, error: 'boom' });
  });
});

describe('session outcome sink: refused reports', () => {
  it('testSinkReturnsFalseForOtherOutcomes: succeeded, failed and cancelled never reach the parser', () => {
    for (const outcome of ['succeeded', 'failed', 'cancelled']) {
      const h = makeHarness();
      expect(h.sink(blockedPayload({ item: '151a' }, { outcome }))).toBe(false);
      expect(h.readMeta).not.toHaveBeenCalled();
      expect(h.blockSession).not.toHaveBeenCalled();
    }
  });

  it('testSinkRejectsBadOptions: non-string options leave the session active', () => {
    const h = makeHarness();
    expect(h.sink(blockedPayload({ item: '151a', options: ['ok', 3] }))).toBe(false);
    expect(h.blockSession).not.toHaveBeenCalled();
    expect(h.warn).toHaveBeenCalledWith('blocked_report_refused', {
      sessionId: SESSION_ID,
      reason: 'invalid_report',
    });
  });

  it('testSinkRejectsBadItem: an item that is not an item id is refused', () => {
    const h = makeHarness();
    expect(h.sink(blockedPayload({ item: '151A' }))).toBe(false);
    expect(h.blockSession).not.toHaveBeenCalled();
    expect(h.warn).toHaveBeenCalledWith('blocked_report_refused', {
      sessionId: SESSION_ID,
      reason: 'invalid_report',
    });
  });

  it('testSinkRejectsNonObjectBlocked: a string blocked argument is refused', () => {
    const h = makeHarness();
    expect(h.sink(blockedPayload('151a'))).toBe(false);
    expect(h.blockSession).not.toHaveBeenCalled();
  });

  it('testSinkRejectsUnreadableMeta: a registered session whose meta.json cannot be read is refused', () => {
    const h = makeHarness({ readMetaThrows: true });
    expect(h.sink(blockedPayload({ item: '151a' }))).toBe(false);
    expect(h.blockSession).not.toHaveBeenCalled();
    expect(h.warn).toHaveBeenCalledWith('blocked_report_refused', {
      sessionId: SESSION_ID,
      reason: 'unreadable_meta',
      error: 'meta.json unreadable',
    });
  });

  it('testSinkRejectsUnknownSession: an unregistered session is refused', () => {
    const h = makeHarness({ active: false });
    expect(h.sink(blockedPayload({ item: '151a' }))).toBe(false);
    expect(h.blockSession).not.toHaveBeenCalled();
    expect(h.warn).toHaveBeenCalledWith('blocked_report_refused', {
      sessionId: SESSION_ID,
      reason: 'unknown_session',
    });
  });

  it('testSinkRejectsSessionAlreadyEnding: a session whose meta is no longer active is refused', () => {
    for (const status of ['blocked', 'completed']) {
      const h = makeHarness({ status });
      expect(h.sink(blockedPayload({ item: '151a' }))).toBe(false);
      expect(h.blockSession).not.toHaveBeenCalled();
      expect(h.warn).toHaveBeenCalledWith('blocked_report_refused', {
        sessionId: SESSION_ID,
        reason: 'not_active',
        status,
      });
    }
  });

  it('testSinkLogsRejectionReason: each refusal logs its own reason code', () => {
    const reasons: Array<[string, Harness, Payload]> = [
      ['invalid_report', makeHarness(), blockedPayload({ item: 'bad id' })],
      ['unknown_session', makeHarness({ active: false }), blockedPayload({ item: '151a' })],
      ['unreadable_meta', makeHarness({ readMetaThrows: true }), blockedPayload({ item: '151a' })],
      ['not_active', makeHarness({ status: 'blocked' }), blockedPayload({ item: '151a' })],
    ];
    for (const [reason, h, payload] of reasons) {
      expect(h.sink(payload)).toBe(false);
      expect(h.warn).toHaveBeenCalledWith('blocked_report_refused', expect.objectContaining({ reason }));
    }
  });
});

/** The text of one bullet of prompts/agent-router.md, from its lead-in to the next bullet or heading. */
function bulletText(text: string, leadIn: string): string {
  const start = text.indexOf(leadIn);
  if (start === -1) throw new Error(`prompt has no bullet starting with ${leadIn}`);
  const rest = text.slice(start + 1);
  const ends = ['\n- ', '\n## ', '\n### ']
    .map((marker) => rest.indexOf(marker))
    .filter((i) => i !== -1);
  return text.slice(start, ends.length === 0 ? undefined : start + 1 + Math.min(...ends));
}

describe('agent-router prompt: blocked reports', () => {
  const prompt = fs.readFileSync(PROMPT_PATH, 'utf8');

  it('testPromptInstructsBlockedReport: the subsection names the blocked fields', () => {
    const heading = '### When you cannot finish the item';
    const at = prompt.indexOf(heading);
    expect(at).toBeGreaterThan(-1);
    const section = prompt.slice(at);
    expect(section).toContain('report_outcome');
    expect(section).toContain('blocked.item');
    expect(section).toContain('blocked.question');
    expect(section).toContain('blocked.reason_code');
  });

  it('testPromptInstructsBlockedReport: each §8 stop bullet calls report_outcome', () => {
    for (const leadIn of [
      '- **Missing toolchain.**',
      '- **Auth failures',
      '- **CI divergence.**',
      '- **No root.**',
    ]) {
      expect(bulletText(prompt, leadIn)).toContain('report_outcome');
    }
  });
});

// Papercuts W2 task 9.1 (design C3, Requirement 1.17): a session the daemon gave an item can only
// report that item, so `deriveHolds` never leaves the picked `meta.item` unheld.
describe('session outcome sink: item mismatch (papercuts W2 task 9.1)', () => {
  it('testSinkRejectsItemMismatch: a different reported item is refused and logged as item_mismatch', () => {
    const h = makeHarness({ metaItem: '151b' });
    expect(h.sink(blockedPayload({ item: '151a', question: 'Stuck' }))).toBe(false);
    expect(h.blockSession).not.toHaveBeenCalled();
    expect(h.warn).toHaveBeenCalledWith(
      'blocked_report_refused',
      expect.objectContaining({ sessionId: SESSION_ID, reason: 'item_mismatch' }),
    );
  });

  it('testSinkAcceptsMatchingItem: the same item as meta.item is accepted', () => {
    const h = makeHarness({ metaItem: '151b' });
    expect(h.sink(blockedPayload({ item: '151b' }))).toBe(true);
    expect(h.blockSession).toHaveBeenCalledTimes(1);
  });

  it('testSinkAcceptsReportWithoutItemWhenMetaHasItem: a report with no item is unaffected', () => {
    const h = makeHarness({ metaItem: '151b' });
    expect(h.sink(blockedPayload({ question: 'Run-wide problem' }))).toBe(true);
    expect(h.blockSession).toHaveBeenCalledTimes(1);
  });
});
