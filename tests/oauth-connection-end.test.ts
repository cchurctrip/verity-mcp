// What ends a connection, what does not, and in which order it happens.

import { describe, expect, it } from 'vitest';
import { deriveNextRefreshToken, sha256Hex } from '../src/oauth-crypto';
import { CANONICAL_RESOURCE_URI } from '../src/oauth-canonical';
import { noteRepeatForRefreshToken } from '../src/oauth-rate-limit';
import { DAY, FIRST, HOUR, USER, INSTALLATION, expectConnectionEnded, first, liveRefresh, refresh, token, useConnection, w, wait } from './support/refresh';

useConnection();

/** A connection whose first token was used an hour ago. */
async function afterOneRefresh(): Promise<string> {
  const next = (await refresh(FIRST)).refresh;
  wait(HOUR);
  w.db.calls.length = 0;
  return next;
}
const answerBlockWith = (status: number, body: object): void => {
  w.db.intercept = (c) =>
    c.table === 'mcp_oauth_revoked_installations' ? new Response(JSON.stringify(body), { status }) : undefined;
};

describe('a refresh token is used a second time', () => {
  it('ends the connection: block first, then access tokens, then refresh tokens', async () => {
    await afterOneRefresh();
    const r = await refresh(FIRST);
    expect(r).toMatchObject({ status: 400, reason: 'refresh_reused', body: { error: 'invalid_grant' } });
    expectConnectionEnded();
    expect(w.db.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.table}`)).toEqual([
      'POST mcp_oauth_revoked_installations',
      'DELETE mcp_oauth_tokens',
      'PATCH mcp_oauth_refresh_tokens',
    ]);
    expect(w.errors).toHaveLength(0);
  });

  it('also when the token has expired by then', async () => {
    await afterOneRefresh();
    wait(31 * DAY);
    expect((await refresh(FIRST)).reason).toBe('refresh_reused');
    expectConnectionEnded();
  });

  it('a block that fails is reported without database text, and does not stop the deletion', async () => {
    await afterOneRefresh();
    answerBlockWith(403, { message: 'SECRET DB TEXT' });
    expect((await refresh(FIRST)).reason).toBe('refresh_reused');
    expect(liveRefresh()).toBe(0);
    expect(w.db.rows('mcp_oauth_tokens')).toHaveLength(0);
    expect(JSON.stringify(w.errors)).toContain('http_403');
    expect(JSON.stringify(w.errors)).not.toContain('SECRET DB TEXT');
  });

  it.each([
    ['23505', 0], // the row is there already
    ['23503', 1], // a foreign key is missing: nothing was stored
  ])('a 409 with SQLSTATE %s on the block is reported %i times', async (code, reports) => {
    await afterOneRefresh();
    answerBlockWith(409, { code });
    expect((await refresh(FIRST)).reason).toBe('refresh_reused');
    expect(w.errors).toHaveLength(reports);
  });

  it('a refresh under way cannot bring an ended connection back', async () => {
    const next = await afterOneRefresh();
    // The refresh of the good token has claimed it. Before its inserts, an
    // old token is used again and the connection ends.
    let done = false;
    w.db.intercept = async (c) => {
      if (done || c.method !== 'POST' || c.table !== 'mcp_oauth_tokens') return;
      done = true;
      expect((await refresh(FIRST)).reason).toBe('refresh_reused');
    };
    expect(await refresh(next)).toMatchObject({ status: 400, reason: 'connection_revoked' });
    expectConnectionEnded();
  });
});

describe('what never ends a connection', () => {
  it.each([
    ['another client', { client_id: 'cursor' }, 'client_mismatch'],
    ['another server', { resource: 'https://evil.example/mcp' }, 'resource_wrong'],
  ])('%s sends a used token', async (_n, over, reason) => {
    const next = await afterOneRefresh();
    expect(await refresh(FIRST, over)).toMatchObject({ status: 400, reason });
    expect((await refresh(next)).status).toBe(200);
  });

  it.each([0, 31 * DAY])('a used token that is bound to another audience, %i ms later', async (ms) => {
    await afterOneRefresh();
    first()['aud_uri'] = 'https://other.example';
    wait(ms);
    expect(await refresh(FIRST)).toMatchObject({ status: 400, reason: 'stored_audience_wrong' });
    expect(liveRefresh()).toBe(1);
  });

  it('an unused token that is expired, or has an unreadable date', async () => {
    for (const expires_at of [new Date(Date.now() - 1).toISOString(), 'not a date']) {
      first()['expires_at'] = expires_at;
      expect(await refresh(FIRST)).toMatchObject({ status: 400, reason: 'refresh_expired' });
    }
    expect(liveRefresh()).toBe(1);
  });
});

it('a sign-in code that is used twice ends its connection, block first', async () => {
  const verifier = 'v'.repeat(43);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  w.db.rows('mcp_oauth_refresh_tokens').length = 0;
  w.db.rows('mcp_oauth_codes').push({
    code_hash: await sha256Hex('the-code'), client_id: 'claude_desktop', user_id: USER,
    redirect_uri: 'http://127.0.0.1:9/cb', code_challenge_method: 'S256',
    code_challenge: btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
    scope: 'mcp:invoke', resource_uri: CANONICAL_RESOURCE_URI, installation_id: INSTALLATION,
    expires_at: new Date(Date.now() + 60_000).toISOString(), used_at: null,
  });
  const redeem = (): ReturnType<typeof token> =>
    token({ grant_type: 'authorization_code', code: 'the-code', code_verifier: verifier, redirect_uri: 'http://127.0.0.1:9/cb' });
  expect((await redeem()).status).toBe(200);
  expect(await redeem()).toMatchObject({ status: 400, reason: 'code_reused' });
  expectConnectionEnded();
});

it('the next refresh token depends on the secret, the token, the connection and the time it was stored', async () => {
  const SECRET = 'test-only-secret-test-only-secret-0001';
  const base = await deriveNextRefreshToken(SECRET, 'a', 'i', 't');
  expect(await deriveNextRefreshToken('too-short', 'a', 'i', 't')).toBeNull();
  expect(base).toMatch(/^[0-9a-f]{64}$/);
  expect(await deriveNextRefreshToken(SECRET, 'a', 'i', 't')).toBe(base);
  expect(await deriveNextRefreshToken(`${SECRET}x`, 'a', 'i', 't')).not.toBe(base);
  expect(await deriveNextRefreshToken(SECRET, 'b', 'i', 't')).not.toBe(base);
  expect(await deriveNextRefreshToken(SECRET, 'a', 'j', 't')).not.toBe(base);
  expect(await deriveNextRefreshToken(SECRET, 'a', 'i', 'u')).not.toBe(base);
  expect(base).not.toBe(await sha256Hex('a'));
});

it('a refresh token may be repeated 20 times, each token for itself', () => {
  for (let i = 1; i <= 20; i++) expect(noteRepeatForRefreshToken('a')).toBe(false);
  expect(noteRepeatForRefreshToken('a')).toBe(true);
  expect(noteRepeatForRefreshToken('b')).toBe(false);
});
