import { ITEM_ID_PATTERN } from './session-files.js';

export const UNHOLD_USAGE = 'Usage: agent-router unhold --repo <owner/repo> [--item <id>]';

/**
 * Parses the arguments of `agent-router unhold`. Pure, so it can be tested without importing
 * `bin/agent-router.ts` (which calls `main()` on import). `--item`, when given, must be a ROADMAP
 * item id (digits with an optional lowercase letter): a typo such as `151A` is refused instead of
 * silently releasing nothing.
 */
export function parseUnholdArgs(
  args: string[],
): { repo: string; item?: string } | { error: string } {
  let repo: string | undefined;
  let item: string | undefined;
  let itemGiven = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--repo') {
      repo = args[++i];
    } else if (arg === '--item') {
      itemGiven = true;
      item = args[++i];
    }
  }

  if (repo === undefined || repo.length === 0) {
    return { error: UNHOLD_USAGE };
  }

  const slashCount = (repo.match(/\//g) ?? []).length;
  if (slashCount !== 1 || repo.startsWith('/') || repo.endsWith('/')) {
    return { error: `Error: --repo must be in "owner/name" format, got "${repo}"` };
  }

  if (!itemGiven) {
    return { repo };
  }
  if (item === undefined || !ITEM_ID_PATTERN.test(item)) {
    return {
      error: `Error: --item must be a ROADMAP item id such as 152 or 151a, got "${item ?? ''}"`,
    };
  }
  return { repo, item };
}

/** The one-line result `agent-router unhold` prints after the daemon releases holds. */
export function formatUnholdOutput(repo: string, released: number): string {
  return `Released ${released} hold(s) for ${repo}.`;
}
