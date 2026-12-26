/**
 * One-shot cron item selection (papercuts W2 task 11.1, design C12).
 *
 * A one-shot cron (a repo without `continuous: true`) fires one session. Before this, that
 * session was given no ROADMAP item and chose one itself. Now the daemon reads the ROADMAP,
 * picks the first open `### <id>.` item, and names it in the session prompt and in `meta.item`.
 */
import type { GitHubClient } from './github.js';
import type { Logger } from './log.js';
import type { SessionManager } from './session-mgr.js';
import { composeCronPrompt } from './prompt.js';
import { parseRoadmap, pickFirstOpenItem, unnamedOpenTasks } from './roadmap.js';

export type OneShotPick =
  | { kind: 'picked'; item: string; held: string[] }
  | { kind: 'none' }
  | { kind: 'fetch_failed'; error: string };

/**
 * Fetch the ROADMAP for `repo` and pick its first open item. A thrown fetch error gives
 * `fetch_failed`; every open task without an item heading is logged at warn level first.
 */
export async function pickOneShotItem(deps: {
  github: Pick<GitHubClient, 'getFileContents'>;
  log: Logger;
  repo: string;
  roadmapPath?: string | undefined;
  baseBranch?: string | undefined;
}): Promise<OneShotPick> {
  const { github, log, repo } = deps;
  const [owner = '', name = ''] = repo.split('/');
  const roadmapPath = deps.roadmapPath ?? 'ROADMAP.md';
  const baseBranch = deps.baseBranch ?? 'development';

  let roadmapContent: string;
  try {
    roadmapContent = await github.getFileContents(owner, name, roadmapPath, baseBranch);
  } catch (err: unknown) {
    const error = err instanceof Error ? err.message : String(err);
    log.error('One-shot cron: failed to fetch ROADMAP', { repo, roadmapPath, baseBranch, error });
    return { kind: 'fetch_failed', error };
  }

  const tasks = parseRoadmap(roadmapContent);
  for (const task of unnamedOpenTasks(tasks)) {
    log.warn('One-shot cron: skipped ROADMAP task with no item heading', {
      repo,
      line: task.line + 1,
      task: task.text,
    });
  }

  const next = pickFirstOpenItem(tasks);
  if (next === null) {
    return { kind: 'none' };
  }
  return { kind: 'picked', item: next.item, held: [] };
}

/**
 * Run the one-shot decision: pick an item, create the session with it, then mark the cron fired.
 * Returns the new session id, or `null` when no session was created. A `createSession` rejection
 * propagates to the caller's `try`/`catch`.
 */
export async function fireOneShotCron(deps: {
  github: Pick<GitHubClient, 'getFileContents'>;
  sessionMgr: Pick<SessionManager, 'createSession'>;
  log: Logger;
  repo: string;
  promptContent: string;
  markFired: () => void;
  roadmapPath?: string | undefined;
  baseBranch?: string | undefined;
}): Promise<string | null> {
  const pick = await pickOneShotItem(deps);
  if (pick.kind !== 'picked') {
    deps.log.warn('One-shot cron: no session created', { repo: deps.repo, reason: pick.kind });
    return null;
  }

  const prompt = composeCronPrompt(deps.promptContent, deps.repo, { id: pick.item, held: pick.held });
  const handle = await deps.sessionMgr.createSession(prompt, deps.repo, undefined, pick.item);
  deps.markFired();
  return handle.sessionId;
}
