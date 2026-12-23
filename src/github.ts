/**
 * Minimal GitHub REST API client.
 *
 * Two operations only — enough to support merge_pr and the open-PR check in
 * complete_session. Built as a thin fetch wrapper rather than pulling in
 * @octokit/rest so the production dependency surface stays small (per
 * CLAUDE.md guidance).
 *
 * Token resolution: a `tokenResolver(owner, repo)` is consulted on every
 * call. If no resolver is provided, the default reads GITHUB_TOKEN from
 * process.env at call time (preserving the original lazy-env behavior so
 * env-rotation still works for callers that don't configure per-repo
 * tokens). The daemon (src/index.ts) builds a config-aware resolver that
 * implements the per-repo → default → env hierarchy.
 *
 * The baseUrl is configurable so the Tier 2 harness can point this at a
 * FakeGitHubBackend; production uses https://api.github.com.
 */

export interface PullState {
  number: number;
  state: 'open' | 'closed';
  merged: boolean;
  /** GitHub's merge_commit_sha. Null when not yet computed or PR was closed unmerged. */
  mergeCommitSha: string | null;
  /** The head sha of the PR branch. */
  headSha: string | null;
}

export interface MergeResult {
  sha: string;
  merged: true;
  message: string;
}

export interface CheckRunSummary {
  id: number;
  name: string;
  status: 'queued' | 'in_progress' | 'completed';
  conclusion: string | null;
}

/** Result of a CI probe: the HTTP status (0 on timeout) and the mapped body, or null when it failed. */
export interface ProbeResult<T> {
  /** HTTP status; 0 when the request timed out. */
  status: number;
  data: T | null;
}

export interface CombinedStatusSummary {
  statuses: Array<{ context: string; state: string }>;
}

/**
 * Status-tolerant CI reads used by the check watchdog. Kept off `GitHubClient`
 * so existing test doubles of `GitHubClient` keep compiling.
 */
export interface CiProbeClient {
  probeCheckRuns(owner: string, repo: string, ref: string): Promise<ProbeResult<CheckRunSummary[]>>;
  probeActionsRuns(owner: string, repo: string, ref: string): Promise<ProbeResult<CheckRunSummary[]>>;
  probeCombinedStatus(owner: string, repo: string, ref: string): Promise<ProbeResult<CombinedStatusSummary>>;
}

export interface GitHubClient {
  getPullState(owner: string, repo: string, prNumber: number): Promise<PullState>;
  mergePullRequest(
    owner: string,
    repo: string,
    prNumber: number,
    options?: { commitTitle?: string; commitMessage?: string },
  ): Promise<MergeResult>;
  getCheckRunsForRef(owner: string, repo: string, ref: string): Promise<CheckRunSummary[]>;
  /**
   * Fetch the raw text content of a file from a repo at a given ref.
   * Throws if the file is not found, is too large, or the request fails.
   */
  getFileContents(owner: string, name: string, filePath: string, ref: string): Promise<string>;
}

export type TokenResolver = (owner: string, repo: string) => string;

export interface GitHubClientOptions {
  /** Base URL for the GitHub API. Defaults to https://api.github.com. */
  baseUrl?: string;
  /** Override fetch (for tests). Defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
  /** Per-request timeout in milliseconds. Default 5000 (5s). */
  requestTimeoutMs?: number;
  /** Number of post-merge state polls. Default 10. */
  pollAttempts?: number;
  /** Delay between polls in milliseconds. Default 300. */
  pollIntervalMs?: number;
  /** Resolves the bearer token for a (owner, repo) pair. Default reads GITHUB_TOKEN from env at call time. */
  tokenResolver?: TokenResolver;
}

export class GitHubApiError extends Error {
  status: number;
  body: string;
  constructor(message: string, status: number, body: string) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
    this.body = body;
  }
}

const defaultTokenResolver: TokenResolver = (_owner, _repo) => {
  const token = process.env['GITHUB_TOKEN'];
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('GITHUB_TOKEN environment variable is not set');
  }
  return token;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface TokenResolverConfig {
  /** Map of "owner/repo" → token. Per-repo overrides win over `defaultToken`. */
  perRepoTokens?: Record<string, string>;
  /** Token used when a repo has no override. */
  defaultToken?: string;
  /**
   * If true, fall back to `process.env.GITHUB_TOKEN` (read at call time) when
   * neither a per-repo nor default token is set. Preserves the original
   * lazy-env behavior so unconfigured deployments still work.
   */
  envFallback?: boolean;
}

/**
 * Build a TokenResolver that consults: per-repo → default → (optional) env →
 * throw. Pure given its inputs (env fallback is only consulted at call time
 * when explicitly enabled).
 */
export function createTokenResolver(cfg: TokenResolverConfig): TokenResolver {
  const perRepo = cfg.perRepoTokens ?? {};
  const defaultToken = cfg.defaultToken;
  const envFallback = cfg.envFallback ?? false;
  return (owner: string, repo: string): string => {
    const key = `${owner}/${repo}`;
    const repoToken = perRepo[key];
    if (typeof repoToken === 'string' && repoToken.length > 0) return repoToken;
    if (typeof defaultToken === 'string' && defaultToken.length > 0) return defaultToken;
    if (envFallback) {
      const envToken = process.env['GITHUB_TOKEN'];
      if (typeof envToken === 'string' && envToken.length > 0) return envToken;
    }
    throw new Error(
      `No GitHub token available for ${key}: no per-repo token, no defaultGithubToken${envFallback ? ', GITHUB_TOKEN env unset' : ''}`,
    );
  };
}

/**
 * Build the environment overrides for a spawned agent session: the GitHub token
 * resolved for the session's bound repo, injected as `GITHUB_TOKEN` so the
 * agent's git/`gh` operations use the correct per-repo credential instead of
 * whatever `GITHUB_TOKEN` the daemon happened to inherit from its own process.
 *
 * Returns an empty object — no override, child inherits the daemon env unchanged
 * — when no repo is bound, the repo is malformed, or no token can be resolved.
 * This preserves the daemon's prior behavior rather than failing the spawn, and
 * leaves any logging to the caller. Pure given (repo, resolver).
 */
export function resolveSessionTokenEnv(
  repo: string | undefined,
  tokenResolver: TokenResolver,
): Record<string, string> {
  if (repo === undefined) return {};
  const slash = repo.indexOf('/');
  if (slash < 1 || slash === repo.length - 1) return {};
  try {
    const token = tokenResolver(repo.slice(0, slash), repo.slice(slash + 1));
    return token.length > 0 ? { GITHUB_TOKEN: token } : {};
  } catch {
    return {};
  }
}

/**
 * Map a check-run or workflow-run body entry to a CheckRunSummary. Actions run
 * statuses `waiting`, `pending` and `requested` (and any unknown value) become `queued`.
 */
function toCheckRunSummary(cr: Record<string, unknown>): CheckRunSummary {
  const raw = cr['status'];
  const status: CheckRunSummary['status'] = raw === 'in_progress' || raw === 'completed' ? raw : 'queued';
  return {
    id: typeof cr['id'] === 'number' ? cr['id'] : 0,
    name: typeof cr['name'] === 'string' ? cr['name'] : '',
    status,
    conclusion: typeof cr['conclusion'] === 'string' ? cr['conclusion'] : null,
  };
}

export function createGitHubClient(opts: GitHubClientOptions = {}): GitHubClient & CiProbeClient {
  const baseUrl = (opts.baseUrl ?? 'https://api.github.com').replace(/\/$/, '');
  const fetchImpl = opts.fetchImpl ?? fetch;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 5000;
  const pollAttempts = opts.pollAttempts ?? 10;
  const pollIntervalMs = opts.pollIntervalMs ?? 300;
  const tokenResolver = opts.tokenResolver ?? defaultTokenResolver;

  async function request(
    method: 'GET' | 'PUT',
    path: string,
    auth: { owner: string; repo: string },
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const token = tokenResolver(auth.owner, auth.repo);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), requestTimeoutMs);

    const init: RequestInit = { method, headers, signal: ac.signal };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }

    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, init);
    } catch (err: unknown) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'AbortError') {
        throw new GitHubApiError(`GitHub API ${method} ${path} timeout after ${requestTimeoutMs}ms`, 0, '');
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    if (!res.ok) {
      throw new GitHubApiError(
        `GitHub API ${method} ${path} failed: ${res.status} ${res.statusText}`,
        res.status,
        text,
      );
    }
    if (text.length === 0) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`GitHub API ${method} ${path} returned non-JSON body: ${text.slice(0, 200)}`);
    }
  }

  /** GET a path and map its body; a GitHub HTTP error (incl. timeout, status 0) becomes a status-only result. */
  async function probe<T>(
    path: string,
    auth: { owner: string; repo: string },
    map: (data: Record<string, unknown>) => T,
  ): Promise<ProbeResult<T>> {
    try {
      const data = (await request('GET', path, auth)) as Record<string, unknown>;
      return { status: 200, data: map(data) };
    } catch (err: unknown) {
      if (err instanceof GitHubApiError) return { status: err.status, data: null };
      throw err;
    }
  }

  const client: GitHubClient & CiProbeClient = {
    async getPullState(owner, repo, prNumber): Promise<PullState> {
      const data = (await request('GET', `/repos/${owner}/${repo}/pulls/${prNumber}`, { owner, repo })) as Record<string, unknown>;
      const stateRaw = data['state'];
      const mergedRaw = data['merged'];
      const numberRaw = data['number'];
      const shaRaw = data['merge_commit_sha'];
      const headRaw = data['head'];
      const headShaRaw = typeof headRaw === 'object' && headRaw !== null
        ? (headRaw as Record<string, unknown>)['sha']
        : null;
      // GitHub returns state='closed' for both merged and closed-unmerged PRs;
      // 'merged' is the boolean discriminator.
      const state: 'open' | 'closed' = stateRaw === 'open' ? 'open' : 'closed';
      const merged: boolean = mergedRaw === true;
      const number: number = typeof numberRaw === 'number' ? numberRaw : prNumber;
      const mergeCommitSha: string | null = typeof shaRaw === 'string' && shaRaw.length > 0 ? shaRaw : null;
      const headSha: string | null = typeof headShaRaw === 'string' && headShaRaw.length > 0 ? headShaRaw : null;
      return { number, state, merged, mergeCommitSha, headSha };
    },

    async mergePullRequest(owner, repo, prNumber, options): Promise<MergeResult> {
      const body: Record<string, unknown> = { merge_method: 'squash' };
      if (options?.commitTitle !== undefined) body['commit_title'] = options.commitTitle;
      if (options?.commitMessage !== undefined) body['commit_message'] = options.commitMessage;

      let data: Record<string, unknown>;
      try {
        data = (await request('PUT', `/repos/${owner}/${repo}/pulls/${prNumber}/merge`, { owner, repo }, body)) as Record<
          string,
          unknown
        >;
      } catch (err) {
        // Idempotency: 405 may mean "already merged." Disambiguate via GET.
        if (err instanceof GitHubApiError && err.status === 405) {
          const state = await client.getPullState(owner, repo, prNumber);
          if (state.merged) {
            return {
              sha: state.mergeCommitSha ?? '',
              merged: true,
              message: 'already merged',
            };
          }
        }
        throw err;
      }

      const sha = typeof data['sha'] === 'string' ? data['sha'] : '';
      const merged = data['merged'] === true;
      const message = typeof data['message'] === 'string' ? data['message'] : '';
      if (!merged) {
        throw new Error(`GitHub reported merge=false for ${owner}/${repo}#${prNumber}: ${message}`);
      }

      // Post-merge polling: GitHub's merge response can race with the PR-state
      // surface. Confirm via GET before returning so complete_session doesn't
      // race against a not-yet-updated PR object.
      for (let i = 0; i < pollAttempts; i++) {
        const state = await client.getPullState(owner, repo, prNumber);
        if (state.merged) {
          return { sha: state.mergeCommitSha ?? sha, merged: true, message };
        }
        if (i < pollAttempts - 1) {
          await sleep(pollIntervalMs);
        }
      }
      // Best-effort: GitHub said 200 with merged=true, but the state hasn't
      // caught up within the polling budget. Return the original response —
      // session-level verification will retry later if needed.
      return { sha, merged: true, message };
    },

    async getCheckRunsForRef(owner, repo, ref): Promise<CheckRunSummary[]> {
      const data = (await request('GET', `/repos/${owner}/${repo}/commits/${ref}/check-runs`, { owner, repo })) as Record<string, unknown>;
      const checkRuns = data['check_runs'];
      if (!Array.isArray(checkRuns)) return [];
      return checkRuns.map((cr: Record<string, unknown>) => ({
        id: typeof cr['id'] === 'number' ? cr['id'] : 0,
        name: typeof cr['name'] === 'string' ? cr['name'] : '',
        status: (cr['status'] as CheckRunSummary['status']) ?? 'queued',
        conclusion: typeof cr['conclusion'] === 'string' ? cr['conclusion'] : null,
      }));
    },

    async probeCheckRuns(owner, repo, ref): Promise<ProbeResult<CheckRunSummary[]>> {
      return probe(`/repos/${owner}/${repo}/commits/${ref}/check-runs`, { owner, repo }, (data) => {
        const checkRuns = data['check_runs'];
        return Array.isArray(checkRuns) ? checkRuns.map(toCheckRunSummary) : [];
      });
    },

    async probeActionsRuns(owner, repo, ref): Promise<ProbeResult<CheckRunSummary[]>> {
      return probe(`/repos/${owner}/${repo}/actions/runs?head_sha=${encodeURIComponent(ref)}`, { owner, repo }, (data) => {
        const runs = data['workflow_runs'];
        return Array.isArray(runs) ? runs.map(toCheckRunSummary) : [];
      });
    },

    async probeCombinedStatus(owner, repo, ref): Promise<ProbeResult<CombinedStatusSummary>> {
      return probe(`/repos/${owner}/${repo}/commits/${ref}/status`, { owner, repo }, (data) => {
        const statuses = data['statuses'];
        return {
          statuses: Array.isArray(statuses)
            ? statuses.map((s: Record<string, unknown>) => ({
                context: typeof s['context'] === 'string' ? s['context'] : '',
                state: typeof s['state'] === 'string' ? s['state'] : '',
              }))
            : [],
        };
      });
    },

    async getFileContents(owner, name, filePath, ref): Promise<string> {
      const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
      const encodedRef = encodeURIComponent(ref);
      const path = `/repos/${owner}/${name}/contents/${encodedPath}?ref=${encodedRef}`;
      const token = tokenResolver(owner, name);
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github.raw',
        'X-GitHub-Api-Version': '2022-11-28',
      };

      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), requestTimeoutMs);

      let res: Response;
      try {
        res = await fetchImpl(`${baseUrl}${path}`, {
          method: 'GET',
          headers,
          signal: ac.signal,
        });
      } catch (err: unknown) {
        const errName = err instanceof Error ? err.name : '';
        if (errName === 'AbortError') {
          throw new GitHubApiError(`GitHub API GET ${path} timeout after ${requestTimeoutMs}ms`, 0, '');
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }

      if (!res.ok) {
        const body = await res.text();
        throw new GitHubApiError(
          `GitHub API GET ${path} failed: ${res.status} ${res.statusText}`,
          res.status,
          body,
        );
      }

      // When Accept: application/vnd.github.raw is used GitHub returns raw text directly
      const contentType = res.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) {
        // Fallback: JSON response — check encoding
        const text = await res.text();
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(text) as Record<string, unknown>;
        } catch {
          throw new Error(`GitHub API GET ${path} returned non-JSON body: ${text.slice(0, 200)}`);
        }
        if (data['type'] !== 'file') {
          throw new Error(`GitHub API GET ${path}: not a file (type=${String(data['type'])})`);
        }
        if (data['encoding'] === 'none') {
          throw new Error(`File too large for contents API: ${filePath}`);
        }
        if (data['encoding'] !== 'base64' || typeof data['content'] !== 'string') {
          throw new Error(`GitHub API GET ${path}: unexpected encoding=${String(data['encoding'])}`);
        }
        return Buffer.from(data['content'].replace(/\n/g, ''), 'base64').toString('utf-8');
      }

      return await res.text();
    },
  };
  return client;
}
