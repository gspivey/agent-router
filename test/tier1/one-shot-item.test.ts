import { describe, it, expect, vi } from 'vitest';
import { pickOneShotItem, fireOneShotCron } from '../../src/one-shot-item.js';
import type { Logger } from '../../src/log.js';
import type { GitHubClient } from '../../src/github.js';
import type { SessionManager } from '../../src/session-mgr.js';
import type { SessionMeta } from '../../src/session-files.js';

const ROADMAP = [
  '# ROADMAP',
  '',
  '## Active Roadmap',
  '',
  '### 151a. Done item',
  '',
  '- [x] Complete · PR: #1',
  '',
  '### 152. Open item',
  '',
  '- [ ] Complete · PR: —',
  '',
  '### 153. Later item',
  '',
  '- [ ] Complete · PR: —',
].join('\n');

const ALL_CHECKED = [
  '### 151. Done',
  '',
  '- [x] Complete · PR: #1',
].join('\n');

function makeLog(): Logger & { warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> } {
  const log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  };
  log.child.mockReturnValue(log);
  return log as unknown as Logger & { warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
}

function makeGitHub(content: string | Error): Pick<GitHubClient, 'getFileContents'> & { getFileContents: ReturnType<typeof vi.fn> } {
  const getFileContents = vi.fn(async () => {
    if (content instanceof Error) throw content;
    return content;
  });
  return { getFileContents } as unknown as Pick<GitHubClient, 'getFileContents'> & { getFileContents: ReturnType<typeof vi.fn> };
}

function makeSessionMgr(): Pick<SessionManager, 'createSession'> & { createSession: ReturnType<typeof vi.fn> } {
  const createSession = vi.fn(async () => ({ sessionId: 'sess-1' }));
  return { createSession } as unknown as Pick<SessionManager, 'createSession'> & { createSession: ReturnType<typeof vi.fn> };
}

describe('pickOneShotItem', () => {
  it('testPickOneShotItemReturnsFirstOpen', async () => {
    const github = makeGitHub(ROADMAP);
    const result = await pickOneShotItem({
      github, log: makeLog(), repo: 'owner/name', roadmapPath: 'docs/ROADMAP.md', baseBranch: 'main',
    });
    expect(result).toEqual({ kind: 'picked', item: '152', held: [] });
    expect(github.getFileContents).toHaveBeenCalledWith('owner', 'name', 'docs/ROADMAP.md', 'main');
  });

  it('testPickOneShotItemFetchFailure', async () => {
    const log = makeLog();
    const github = makeGitHub(new Error('GitHub 503'));
    const result = await pickOneShotItem({ github, log, repo: 'owner/name' });
    expect(result).toEqual({ kind: 'fetch_failed', error: 'GitHub 503' });
    expect(log.error).toHaveBeenCalled();
  });

  it('testPickOneShotItemNoOpenItem', async () => {
    const result = await pickOneShotItem({
      github: makeGitHub(ALL_CHECKED), log: makeLog(), repo: 'owner/name',
    });
    expect(result).toEqual({ kind: 'none' });
  });

  it('testPickOneShotItemDefaultsWithoutRepoConfig', async () => {
    const github = makeGitHub(ROADMAP);
    const result = await pickOneShotItem({ github, log: makeLog(), repo: 'owner/name' });
    expect(result.kind).toBe('picked');
    expect(github.getFileContents).toHaveBeenCalledWith('owner', 'name', 'ROADMAP.md', 'development');
  });

  it('testPickOneShotItemLogsSkippedTaskWithoutItem', async () => {
    const log = makeLog();
    const content = [
      '- [ ] Orphan task with no heading',
      '',
      '### 152. Open item',
      '',
      '- [ ] Complete · PR: —',
    ].join('\n');
    const result = await pickOneShotItem({ github: makeGitHub(content), log, repo: 'owner/name' });
    expect(result).toEqual({ kind: 'picked', item: '152', held: [] });
    expect(log.warn).toHaveBeenCalledWith(
      'One-shot cron: skipped ROADMAP task with no item heading',
      expect.objectContaining({ repo: 'owner/name', line: 1, task: 'Orphan task with no heading' }),
    );
  });
});

describe('fireOneShotCron', () => {
  it('testFireOneShotCronCreatesSessionWithItem', async () => {
    const sessionMgr = makeSessionMgr();
    const markFired = vi.fn();
    const sessionId = await fireOneShotCron({
      github: makeGitHub(ROADMAP),
      sessionMgr,
      log: makeLog(),
      repo: 'owner/name',
      promptContent: 'Do the work.',
      markFired,
    });
    expect(sessionId).toBe('sess-1');
    expect(sessionMgr.createSession).toHaveBeenCalledTimes(1);
    const [prompt, repo, readRepos, item] = sessionMgr.createSession.mock.calls[0] as unknown as [string, string, undefined, string];
    expect(prompt).toContain('Work on ROADMAP item 152.');
    expect(prompt).toContain('Repository: owner/name');
    expect(prompt).toContain('Do the work.');
    expect(repo).toBe('owner/name');
    expect(readRepos).toBeUndefined();
    expect(item).toBe('152');
    expect(markFired).toHaveBeenCalledTimes(1);
  });

  it('testFireOneShotCronSkipsOnFetchFailure', async () => {
    const sessionMgr = makeSessionMgr();
    const markFired = vi.fn();
    const sessionId = await fireOneShotCron({
      github: makeGitHub(new Error('network down')),
      sessionMgr,
      log: makeLog(),
      repo: 'owner/name',
      promptContent: 'Do the work.',
      markFired,
    });
    expect(sessionId).toBeNull();
    expect(sessionMgr.createSession).not.toHaveBeenCalled();
    expect(markFired).not.toHaveBeenCalled();
  });

  it('testFireOneShotCronSkipsWhenNoOpenItem', async () => {
    const sessionMgr = makeSessionMgr();
    const markFired = vi.fn();
    const sessionId = await fireOneShotCron({
      github: makeGitHub(ALL_CHECKED),
      sessionMgr,
      log: makeLog(),
      repo: 'owner/name',
      promptContent: 'Do the work.',
      markFired,
    });
    expect(sessionId).toBeNull();
    expect(sessionMgr.createSession).not.toHaveBeenCalled();
    expect(markFired).not.toHaveBeenCalled();
  });
});

function blockedMeta(
  id: string,
  createdAt: number,
  blocked: { item?: string; released_at?: number },
): SessionMeta {
  return {
    session_id: id,
    original_prompt: 'p',
    repo: 'owner/name',
    status: 'blocked',
    created_at: createdAt,
    completed_at: createdAt + 1,
    prs: [],
    blocked,
  };
}

describe('pickOneShotItem holds (papercuts W2 task 16.1)', () => {
  it('testPickOneShotItemSkipsHeldItem', async () => {
    const sessions = [blockedMeta('s-152', 100, { item: '152' })];
    const result = await pickOneShotItem({
      github: makeGitHub(ROADMAP), log: makeLog(), repo: 'owner/name', sessions,
    });
    expect(result).toEqual({ kind: 'picked', item: '153', held: ['152'] });
  });

  it('testPickOneShotItemPicksReleasedItemAgain', async () => {
    const sessions = [blockedMeta('s-152', 100, { item: '152', released_at: 150 })];
    const result = await pickOneShotItem({
      github: makeGitHub(ROADMAP), log: makeLog(), repo: 'owner/name', sessions,
    });
    expect(result).toEqual({ kind: 'picked', item: '152', held: [] });
  });

  it('testPickOneShotItemRunHeld', async () => {
    const sessions = [blockedMeta('s-run', 100, {})];
    const result = await pickOneShotItem({
      github: makeGitHub(ROADMAP), log: makeLog(), repo: 'owner/name', sessions,
    });
    expect(result).toEqual({ kind: 'run_held' });
  });

  it('testPickOneShotItemAllHeld', async () => {
    const sessions = [
      blockedMeta('s-152', 100, { item: '152' }),
      blockedMeta('s-153', 200, { item: '153' }),
    ];
    const result = await pickOneShotItem({
      github: makeGitHub(ROADMAP), log: makeLog(), repo: 'owner/name', sessions,
    });
    expect(result).toEqual({ kind: 'all_held' });
  });
});

describe('fireOneShotCron holds (papercuts W2 task 16.1)', () => {
  it('testFireOneShotCronSkipsRunHeld', async () => {
    const sessionMgr = makeSessionMgr();
    const markFired = vi.fn();
    const sessionId = await fireOneShotCron({
      github: makeGitHub(ROADMAP),
      sessionMgr,
      log: makeLog(),
      repo: 'owner/name',
      promptContent: 'Do the work.',
      markFired,
      sessions: [blockedMeta('s-run', 100, {})],
    });
    expect(sessionId).toBeNull();
    expect(sessionMgr.createSession).not.toHaveBeenCalled();
    expect(markFired).not.toHaveBeenCalled();
  });
});
