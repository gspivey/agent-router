/**
 * Opencode event mapper (continuous-mode-papercuts-w4, item 162 / task 1.1).
 *
 * Spec: .kiro/specs/continuous-mode-papercuts-w4/ · requirements 1.1–1.5, design C1.
 *
 * `parseOpencodeEvent` is a pure function: it turns one JSON line printed by
 * `opencode run --format json` into the `ACPNotification` the session manager
 * already understands (`translateNotification` in src/session-mgr.ts reads
 * `params.type` as the stream entry type).
 */
import type { ACPNotification } from '../acp.js';

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

/**
 * Map one opencode JSON line to an ACPNotification.
 *
 * @throws SyntaxError when the line is not valid JSON.
 * @throws TypeError when the JSON value is not an object (null, array, number, string, boolean).
 */
export function parseOpencodeEvent(line: string): ACPNotification {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new SyntaxError('Invalid opencode JSON line');
  }
  if (!isPlainObject(parsed)) {
    throw new TypeError('opencode event line is not a JSON object');
  }

  const part: JsonObject = isPlainObject(parsed['part']) ? parsed['part'] : {};
  const type = typeof parsed['type'] === 'string' ? parsed['type'] : undefined;
  const params: JsonObject = {};

  switch (type) {
    case 'step_start':
      params['type'] = 'step_start';
      break;
    case 'text':
      params['type'] = 'text';
      params['text'] = stringOr(part['text'], '');
      break;
    case 'tool_use': {
      const state: JsonObject = isPlainObject(part['state']) ? part['state'] : {};
      params['type'] = 'tool_use';
      params['tool'] = stringOr(part['tool'], '');
      params['status'] = stringOr(state['status'], '');
      if (state['input'] !== undefined) params['input'] = state['input'];
      if (state['output'] !== undefined) params['output'] = state['output'];
      break;
    }
    case 'step_finish':
      params['type'] = 'step_finish';
      params['reason'] = stringOr(part['reason'], '');
      break;
    default:
      params['type'] = 'opencode_unknown';
      params['eventType'] = type ?? '';
      break;
  }

  if (typeof parsed['sessionID'] === 'string') {
    params['sessionID'] = parsed['sessionID'];
  }

  return { method: 'session/notification', params };
}
