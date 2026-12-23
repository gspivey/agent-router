import { describe, it, expect } from 'vitest';
import { composeCheckRunPrompt } from '../../src/prompt.js';
import type { CheckRunPayload } from '../../src/prompt.js';

function payloadWith(conclusion: string | null): CheckRunPayload {
  return {
    check_run: {
      name: 'ci/build',
      conclusion,
      output: { summary: 'Summary text' },
      pull_requests: [{ number: 42 }],
    },
    repository: { full_name: 'myorg/myrepo' },
  };
}

describe('composeCheckRunPrompt CI check wording (item 186, task 15.1)', () => {
  it('testSkippedCheckWording: describes a skipped check as "was skipped", never "failed"', () => {
    const result = composeCheckRunPrompt(payloadWith('skipped'));
    expect(result).toContain('Check run "ci/build" was skipped (conclusion: skipped).');
    expect(result).not.toContain('failed');
  });

  it('testNeutralCheckWording: describes a neutral check as "finished neutral", never "failed"', () => {
    const result = composeCheckRunPrompt(payloadWith('neutral'));
    expect(result).toContain('Check run "ci/build" finished neutral (conclusion: neutral).');
    expect(result).not.toContain('failed');
  });

  it('testExistingSuccessAndFailureUnchanged: success stays "passed", failure stays "failed"', () => {
    const success = composeCheckRunPrompt(payloadWith('success'));
    expect(success).toContain('Check run "ci/build" passed (conclusion: success).');
    const failure = composeCheckRunPrompt(payloadWith('failure'));
    expect(failure).toContain('Check run "ci/build" failed (conclusion: failure).');
  });

  it('testNullConclusionWordingUnchanged: a null conclusion still renders as "failed (conclusion: unknown)"', () => {
    const result = composeCheckRunPrompt(payloadWith(null));
    expect(result).toContain('Check run "ci/build" failed (conclusion: unknown).');
  });

  it('keeps the existing fallback for other conclusions (cancelled still renders as "failed")', () => {
    const result = composeCheckRunPrompt(payloadWith('cancelled'));
    expect(result).toContain('Check run "ci/build" failed (conclusion: cancelled).');
  });
});
