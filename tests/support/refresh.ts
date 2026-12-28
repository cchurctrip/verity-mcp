// One connection with one unused refresh token, and what a client can do with it.

import { afterEach, beforeEach, expect, vi } from 'vitest';
import { CANONICAL_RESOURCE_URI } from '../../src/oauth-canonical';
import { sha256Hex } from '../../src/oauth-crypto';
import { _resetRateLimitForTests } from '../../src/oauth-rate-limit';
import { handleOauthToken, type OauthTokenEnv } from '../../src/oauth-token';
import { FakeDb } from './fake-db';

export const FIRST = 'first-refresh-token';
export const INSTALLATION = '11111111-1111-4111-8111-111111111111';
export const USER = '22222222-2222-4222-8222-222222222222';
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export const w = { db: new FakeDb(), env: {} as OauthTokenEnv, errors: [] as unknown[] };

/** Call once per test file. */
export function useConnection(settings: Partial<OauthTokenEnv> = {}): void {
  beforeEach(async () => {
    vi.useFakeTimers({ now: new Date('2026-12-26T12:00:00Z'), toFake: ['Date'] });
    w.errors = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void w.errors.push(a));
    w.env = { SUPABASE_URL: 'http://db.test', SUPABASE_SERVICE_ROLE_KEY: 'k', ...settings };
    await newConnection();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
}

export async function newConnection(): Promise<void> {
  _resetRateLimitForTests();
  w.db = new FakeDb();
  w.db.rows('mcp_oauth_refresh_tokens').push({
    token_hash: await sha256Hex(FIRST),
    client_id: 'claude_desktop',
    user_id: USER,
    scope: 'mcp:invoke',
    aud_uri: CANONICAL_RESOURCE_URI,
    installation_id: INSTALLATION,
    expires_at: new Date(Date.now() + 30 * DAY).toISOString(),
    created_at: new Date().toISOString(),
    last_used_at: null,
    revoked_at: null,
  });
}

export interface Reply {
  status: number;
  reason: string;
  access: string;
  refresh: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

export async function token(fields: Record<string, string>): Promise<Reply> {
  const res = await handleOauthToken(
    new Request('http://mcp.test/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: 'claude_desktop', ...fields }).toString(),
    }),
    w.env,
    w.db.fetch,
  );
  return {
    status: res.status,
    reason: res.reason,
    access: String(res.body['access_token']),
    refresh: String(res.body['refresh_token']),
    body: res.body,
    headers: res.headers ?? {},
  };
}
export const refresh = (value: string, over: Record<string, string> = {}): Promise<Reply> =>
  token({ grant_type: 'refresh_token', refresh_token: value, ...over });

export const first = (): Record<string, unknown> => w.db.rows('mcp_oauth_refresh_tokens')[0]!;
export const wait = (ms: number): void => void vi.setSystemTime(Date.now() + ms);
export const liveRefresh = (): number =>
  w.db.rows('mcp_oauth_refresh_tokens').filter((r) => r['revoked_at'] === null).length;
export function expectConnectionEnded(): void {
  expect(liveRefresh()).toBe(0);
  expect(w.db.rows('mcp_oauth_tokens')).toHaveLength(0);
  expect(w.db.rows('mcp_oauth_revoked_installations')).toMatchObject([
    { installation_id: INSTALLATION, user_id: USER },
  ]);
}
