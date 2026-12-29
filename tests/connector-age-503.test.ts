// The total age of a connection, and what a database fault may say at the token
// endpoint. See docs/specs/2026-12-29_1732_connector-age-503.md.

import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { sha256Hex } from '../src/oauth-crypto';
import { CONNECTION_MAX_AGE_DAYS } from '../src/oauth-token';
import { DAY, FIRST, INSTALLATION, expectConnectionEnded, first, liveRefresh, refresh, useConnection, w, wait } from './support/refresh';

const SECRET = 'test-only-secret-test-only-secret-0001';
useConnection({ MCP_REFRESH_DERIVATION_SECRET: SECRET });

describe('the total age of a connection', () => {
  const MAX = CONNECTION_MAX_AGE_DAYS * DAY;

  it('is one year', () => expect(CONNECTION_MAX_AGE_DAYS).toBe(365));

  it('daily use works until the last day, then the client must sign in again', async () => {
    const start = Date.now();
    let t = FIRST;
    for (let day = 1; day < CONNECTION_MAX_AGE_DAYS; day++) {
      wait(DAY);
      const r = await refresh(t);
      expect([day, r.status]).toEqual([day, 200]);
      t = r.refresh;
    }
    const ends = w.db.rows('mcp_oauth_refresh_tokens').map((r) => Date.parse(String(r['expires_at'])));
    expect(Math.max(...ends)).toBe(start + MAX);
    wait(DAY);
    expect(await refresh(t)).toMatchObject({ status: 400, reason: 'refresh_expired', body: { error: 'invalid_grant' } });
  });

  it('holds for a token that was stored with a later expiry', async () => {
    w.db.rows('mcp_oauth_refresh_tokens').push({
      ...first(), token_hash: 'older', created_at: new Date(Date.now() - MAX).toISOString(), revoked_at: 'x',
    });
    expect(await refresh(FIRST)).toMatchObject({ status: 400, reason: 'connection_too_old', body: { error: 'invalid_grant' } });
    expect(first()['revoked_at']).toBeNull();
    expect(w.db.rows('mcp_oauth_tokens')).toHaveLength(0);
  });

  it('a second use of an old token still ends the connection', async () => {
    await refresh(FIRST);
    wait(MAX);
    expect(await refresh(FIRST)).toMatchObject({ reason: 'refresh_reused' });
    expectConnectionEnded();
  });

  it('a repaired rotation gets no extra time', async () => {
    first()['created_at'] = new Date(Date.now() - MAX + DAY).toISOString();
    w.db.intercept = (c) =>
      c.method === 'POST' && c.table === 'mcp_oauth_refresh_tokens' ? new Response('{}', { status: 500 }) : undefined;
    await refresh(FIRST);
    w.db.intercept = null;
    expect((await refresh(FIRST)).reason).toBe('repeat_answered');
    expect(w.db.rows('mcp_oauth_refresh_tokens').at(-1)!['expires_at']).toBe(new Date(Date.now() + DAY).toISOString());
  });

  it.each(['fault', 'rubbish'])('if the age cannot be read (%s): try again, and nothing changed', async (kind) => {
    w.db.intercept = (c) =>
      c.query.includes('order=')
        ? kind === 'fault' ? new Response('{}', { status: 500 }) : new Response('[{"created_at":"x"}]')
        : undefined;
    expect((await refresh(FIRST)).status).toBe(503);
    expect(first()['revoked_at']).toBeNull();
    w.db.intercept = null;
    expect((await refresh(FIRST)).status).toBe(200);
  });

  it('whatever the rhythm: no refresh token outlives the last day', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.integer({ min: 1, max: 29 }), { minLength: 1, maxLength: 20 }), async (days) => {
        const age = MAX - 200 * DAY;
        const signIn = Date.now() - age;
        const value = crypto.randomUUID();
        w.db.tables['mcp_oauth_refresh_tokens'] = [{
          ...first(), token_hash: await sha256Hex(value), installation_id: INSTALLATION, revoked_at: null, last_used_at: null,
          created_at: new Date(signIn).toISOString(), expires_at: new Date(Date.now() + 30 * DAY).toISOString(),
        }];
        let t = value;
        for (const d of days) {
          wait(d * DAY);
          const r = await refresh(t);
          expect(r.status).toBe(Date.now() < signIn + MAX ? 200 : 400);
          if (r.status !== 200) break;
          t = r.refresh;
          expect(Date.parse(String(w.db.rows('mcp_oauth_refresh_tokens').at(-1)!['expires_at']))).toBeLessThanOrEqual(signIn + MAX);
        }
      }),
      { numRuns: 40 },
    );
  });
});

describe('a database fault never signs anybody out', () => {
  it.each([400, 401, 403, 404, 429, 500, 502, 503, 504])('token endpoint, the database answers %d: 503, try again soon', async (status) => {
    for (const method of ['GET', 'PATCH', 'POST']) {
      w.db.intercept = (c) => (c.method === method ? new Response('{}', { status }) : undefined);
      expect(await refresh(FIRST)).toMatchObject({
        status: 503, reason: 'db_error', body: { error: 'temporarily_unavailable' }, headers: { 'Retry-After': '5' },
      });
    }
    w.db.intercept = null;
    expect((await refresh(FIRST)).status).toBe(200);
    expect(liveRefresh()).toBe(1);
  });
});
