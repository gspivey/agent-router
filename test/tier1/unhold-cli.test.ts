/**
 * Tier 1 tests: the pure argument parser and output formatter of `agent-router unhold`
 * (papercuts W2 task 13.1, requirements 5.12, 5.13, 5.16).
 */
import { describe, it, expect } from 'vitest';
import { parseUnholdArgs, formatUnholdOutput } from '../../src/unhold-cli.js';

describe('parseUnholdArgs', () => {
  it('testParseUnholdArgsRejectsBadRepo', () => {
    const result = parseUnholdArgs(['--repo', 'my-org']);
    expect(result).toEqual({
      error: 'Error: --repo must be in "owner/name" format, got "my-org"',
    });
  });

  it('testParseUnholdArgsRejectsRepoWithExtraSlash', () => {
    const result = parseUnholdArgs(['--repo', 'my-org/my/repo']);
    expect(result).toEqual({
      error: 'Error: --repo must be in "owner/name" format, got "my-org/my/repo"',
    });
  });

  it('returns the usage text when --repo is missing', () => {
    expect(parseUnholdArgs([])).toEqual({
      error: 'Usage: agent-router unhold --repo <owner/repo> [--item <id>]',
    });
  });

  it('testParseUnholdArgsRejectsBadItem', () => {
    const result = parseUnholdArgs(['--repo', 'my-org/my-repo', '--item', '151A']);
    expect(result).toEqual({
      error: 'Error: --item must be a ROADMAP item id such as 152 or 151a, got "151A"',
    });
  });

  it('testParseUnholdArgsAcceptsItem', () => {
    expect(parseUnholdArgs(['--repo', 'my-org/my-repo', '--item', '151a'])).toEqual({
      repo: 'my-org/my-repo',
      item: '151a',
    });
  });

  it('accepts a repo without --item (every hold is released)', () => {
    expect(parseUnholdArgs(['--repo', 'my-org/my-repo'])).toEqual({ repo: 'my-org/my-repo' });
  });

  it('reads the flags in either order', () => {
    expect(parseUnholdArgs(['--item', '152', '--repo', 'my-org/my-repo'])).toEqual({
      repo: 'my-org/my-repo',
      item: '152',
    });
  });
});

describe('formatUnholdOutput', () => {
  it('testFormatUnholdOutput', () => {
    expect(formatUnholdOutput('my-org/my-repo', 2)).toBe('Released 2 hold(s) for my-org/my-repo.');
  });
});
