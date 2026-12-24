/**
 * Tier 1 tests for parseOpencodeEvent (continuous-mode-papercuts-w4, task 1.1).
 *
 * Spec: .kiro/specs/continuous-mode-papercuts-w4/ · requirements 1.1–1.5, 1.7
 * Each row of the "Event mapping" table in requirements.md has a case below.
 */
import { describe, it, expect } from 'vitest';
import { parseOpencodeEvent } from '../../src/adapters/opencode.js';

function mapLine(obj: unknown): unknown {
  return parseOpencodeEvent(JSON.stringify(obj)).params;
}

describe('parseOpencodeEvent — mapping table', () => {
  it('returns method session/notification', () => {
    const n = parseOpencodeEvent('{"type":"step_start","sessionID":"ses_1"}');
    expect(n.method).toBe('session/notification');
  });

  it('step_start maps to { type, sessionID }', () => {
    expect(mapLine({ type: 'step_start', sessionID: 'S' })).toEqual({
      type: 'step_start',
      sessionID: 'S',
    });
  });

  it('text maps part.text to text', () => {
    expect(
      mapLine({ type: 'text', sessionID: 'S', part: { text: 'hello' } }),
    ).toEqual({ type: 'text', sessionID: 'S', text: 'hello' });
  });

  it('text uses "" when part.text is not a string', () => {
    expect(mapLine({ type: 'text', sessionID: 'S', part: { text: 42 } })).toEqual({
      type: 'text',
      sessionID: 'S',
      text: '',
    });
    expect(mapLine({ type: 'text', sessionID: 'S' })).toEqual({
      type: 'text',
      sessionID: 'S',
      text: '',
    });
  });

  it('tool_use maps tool, status, input and output', () => {
    expect(
      mapLine({
        type: 'tool_use',
        sessionID: 'S',
        part: {
          tool: 'bash',
          state: { status: 'completed', input: { command: 'ls' }, output: 'a.txt' },
        },
      }),
    ).toEqual({
      type: 'tool_use',
      sessionID: 'S',
      tool: 'bash',
      status: 'completed',
      input: { command: 'ls' },
      output: 'a.txt',
    });
  });

  it('tool_use omits input and output when absent', () => {
    const params = mapLine({
      type: 'tool_use',
      sessionID: 'S',
      part: { tool: 'read', state: { status: 'running' } },
    }) as Record<string, unknown>;
    expect(params).toEqual({ type: 'tool_use', sessionID: 'S', tool: 'read', status: 'running' });
    expect('input' in params).toBe(false);
    expect('output' in params).toBe(false);
  });

  it('tool_use uses "" for tool and status when not strings', () => {
    expect(
      mapLine({
        type: 'tool_use',
        sessionID: 'S',
        part: { tool: 7, state: { status: null } },
      }),
    ).toEqual({ type: 'tool_use', sessionID: 'S', tool: '', status: '' });
  });

  it('step_finish maps part.reason to reason', () => {
    expect(
      mapLine({ type: 'step_finish', sessionID: 'S', part: { reason: 'stop' } }),
    ).toEqual({ type: 'step_finish', sessionID: 'S', reason: 'stop' });
  });

  it('step_finish uses "" when part.reason is not a string', () => {
    expect(mapLine({ type: 'step_finish', sessionID: 'S', part: {} })).toEqual({
      type: 'step_finish',
      sessionID: 'S',
      reason: '',
    });
  });

  it('omits sessionID when the line has none or a non-string one', () => {
    expect(mapLine({ type: 'step_start' })).toEqual({ type: 'step_start' });
    expect(mapLine({ type: 'step_start', sessionID: 5 })).toEqual({ type: 'step_start' });
  });

  it('copies a string sessionID into params', () => {
    expect(mapLine({ type: 'step_start', sessionID: 'ses_fake1' })).toEqual({
      type: 'step_start',
      sessionID: 'ses_fake1',
    });
  });
});

describe('parseOpencodeEvent — unknown and missing type', () => {
  it('maps an unknown type to opencode_unknown with eventType', () => {
    expect(mapLine({ type: 'banana', sessionID: 'S' })).toEqual({
      type: 'opencode_unknown',
      sessionID: 'S',
      eventType: 'banana',
    });
  });

  it('maps a missing type to opencode_unknown with eventType ""', () => {
    expect(mapLine({ sessionID: 'S' })).toEqual({
      type: 'opencode_unknown',
      sessionID: 'S',
      eventType: '',
    });
  });

  it('maps a non-string type to opencode_unknown with eventType ""', () => {
    expect(mapLine({ type: 3 })).toEqual({ type: 'opencode_unknown', eventType: '' });
  });
});

describe('parseOpencodeEvent — errors', () => {
  it('throws SyntaxError on invalid JSON', () => {
    expect(() => parseOpencodeEvent('not json')).toThrow(SyntaxError);
    expect(() => parseOpencodeEvent('not json')).toThrow('Invalid opencode JSON line');
  });

  it.each([
    ['null', 'null'],
    ['an array', '[]'],
    ['a number', '42'],
    ['a string', '"x"'],
    ['a boolean', 'true'],
  ])('throws TypeError when the line is %s', (_label, line) => {
    expect(() => parseOpencodeEvent(line)).toThrow(TypeError);
    expect(() => parseOpencodeEvent(line)).toThrow('opencode event line is not a JSON object');
  });
});
