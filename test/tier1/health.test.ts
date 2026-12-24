import { describe, it, expect } from 'vitest';
import { buildHealthResponse } from '../../src/health.js';

describe('buildHealthResponse', () => {
  const baseState = {
    startedAtMs: 1000,
    nowMs: 61_000,
    activeSessionCount: 3,
    dbOk: true,
  };

  it('returns 200 with correct shape when DB is ok', () => {
    const result = buildHealthResponse(baseState);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      status: 'ok',
      uptime_seconds: 60,
      active_sessions: 3,
      db_ok: true,
    });
  });

  it('returns 503 when DB is unreachable', () => {
    const result = buildHealthResponse({ ...baseState, dbOk: false });
    expect(result.status).toBe(503);
    expect(result.body).toEqual({
      status: 'degraded',
      uptime_seconds: 60,
      active_sessions: 3,
      db_ok: false,
    });
  });

  it('computes uptime_seconds as floor of (nowMs - startedAtMs) / 1000', () => {
    const result = buildHealthResponse({ ...baseState, nowMs: 1500 });
    expect(result.body.uptime_seconds).toBe(0);
  });

  it('handles zero active sessions', () => {
    const result = buildHealthResponse({ ...baseState, activeSessionCount: 0 });
    expect(result.body.active_sessions).toBe(0);
  });
});

describe('buildHealthResponse CI repo lists (papercuts W2 task 6.2)', () => {
  const baseState = {
    startedAtMs: 1000,
    nowMs: 61_000,
    activeSessionCount: 0,
    dbOk: true,
  };

  it('testHealthIncludesCiRepoLists', () => {
    const result = buildHealthResponse({
      ...baseState,
      ciHealth: { degraded_repos: ['acme/api'], blind_repos: ['acme/api'] },
    });
    expect(result.body.degraded_repos).toEqual(['acme/api']);
    expect(result.body.blind_repos).toEqual(['acme/api']);
  });

  it('testHealthOmitsCiRepoListsWhenAbsent', () => {
    const result = buildHealthResponse(baseState);
    expect(result.body).not.toHaveProperty('degraded_repos');
    expect(result.body).not.toHaveProperty('blind_repos');
  });
});
