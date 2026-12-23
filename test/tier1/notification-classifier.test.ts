/**
 * Tier 1 tests for the pure notification classifier (task 1.2, C1).
 *
 * One test per row of the design's C1 category table, plus the default row:
 * every unlisted notification is agent activity, so a live turn is never
 * treated as quiet because the classifier did not know its shape.
 *
 * Requirements: 1.2
 */
import { describe, it, expect } from 'vitest';
import { classifyNotification } from '../../src/session-mgr.js';
import type { ACPNotification } from '../../src/acp.js';

function n(method: string, params?: unknown): ACPNotification {
  return { method, params };
}

describe('classifyNotification', () => {
  it('testClassifyAgentMessageCarriesText', () => {
    expect(
      classifyNotification(
        n('session/update', {
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hi there' } },
        }),
      ),
    ).toEqual({ category: 'agent_message', text: 'Hi there' });

    // Legacy flat agent_message entry: text comes from params.content.
    expect(classifyNotification(n('session/notification', { type: 'agent_message', content: 'Legacy' }))).toEqual({
      category: 'agent_message',
      text: 'Legacy',
    });
  });

  it('testClassifyToolCalls', () => {
    for (const type of ['tool_call', 'mcp_call', 'tool_result', 'tool_call_update']) {
      expect(classifyNotification(n('session/notification', { type }))).toEqual({ category: 'tool_call' });
    }
  });

  it('testClassifySessionUpdateToolCall', () => {
    for (const sessionUpdate of ['tool_call', 'tool_call_update']) {
      expect(classifyNotification(n('session/update', { update: { sessionUpdate } }))).toEqual({
        category: 'tool_call',
      });
    }
  });

  it('testClassifyThoughtChunkIsActivity', () => {
    expect(
      classifyNotification(n('session/update', { update: { sessionUpdate: 'agent_thought_chunk' } })),
    ).toEqual({ category: 'agent_activity' });
  });

  it('testClassifyMetadataIsUsageUpdate', () => {
    const c = classifyNotification(n('_kiro.dev/metadata', { contextUsagePercentage: 12 }));
    expect(c.category).toBe('usage');
    expect(c.quotaExceeded).toBeFalsy();
  });

  it('testClassifyQuotaStatusUpdateEventIsUsageUpdate', () => {
    expect(classifyNotification(n('quota/status_update', { pools: [] })).category).toBe('usage');
    expect(classifyNotification(n('session/notification', { type: 'quota/status_update' })).category).toBe('usage');
  });

  it('testClassifyQuotaExceededMeterSetsFlag', () => {
    const exceeded = classifyNotification(
      n('quota/status_update', {
        pools: [{ meters: [{ status: 'ok' }, { status: 'exceeded' }] }],
      }),
    );
    expect(exceeded).toEqual({ category: 'usage', quotaExceeded: true });

    const ok = classifyNotification(
      n('quota/status_update', { pools: [{ meters: [{ status: 'ok' }] }, { meters: [] }] }),
    );
    expect(ok.category).toBe('usage');
    expect(ok.quotaExceeded).toBeFalsy();
  });

  it('testClassifyUnlistedIsActivity', () => {
    expect(classifyNotification(n('session/request_permission', {}))).toEqual({ category: 'agent_activity' });
    expect(classifyNotification(n('_kiro.dev/something_else', {}))).toEqual({ category: 'agent_activity' });
    expect(
      classifyNotification(n('session/update', { update: { sessionUpdate: 'plan' } })),
    ).toEqual({ category: 'agent_activity' });
    expect(classifyNotification(n('session/notification', undefined))).toEqual({ category: 'agent_activity' });
  });
});
