// The Worker entry with a full environment and a stand-in database: what a
// 401 says, what the metadata publishes in stage 1 and 2, and what goes on to the sign-in page.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExecutionContext } from 'cloudflare:test';
import worker, { type Env } from '../src/index';
import { sha256Hex } from '../src/oauth-crypto';
import { CANONICAL_RESOURCE_URI } from '../src/oauth-canonical';
import { FakeDb } from './support/fake-db';

const HOST = 'https://mcp.verityskills.com';
const SHORT_DOC = `${HOST}/.well-known/oauth-protected-resource`;
const VERIFIER = 'v'.repeat(43);

let db: FakeDb;
let env: Env;

beforeEach(() => {
  db = new FakeDb();
  vi.spyOn(console, 'log').mockReturnValue();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host === 'db.test') return db.fetch(input, init);
    return new Response('{"status":"ok"}', { status: 200 });
  });
  env = {
    SUPABASE_URL: 'http://db.test',
    SUPABASE_SERVICE_ROLE_KEY: 'k',
    WORKER_SHARED_SECRET: 's',
  };
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const send = (path: string, init: RequestInit = {}): Promise<Response> =>
  Promise.resolve(worker.fetch!(new Request(HOST + path, init) as never, env, createExecutionContext()));

const CALL = { method: 'tools/call', id: 1, params: { name: 'verity-score', arguments: {} } };
const rpc = (path: string, message: unknown, authorization?: string): Promise<Response> =>
  send(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', ...(message as object) }),
  });

describe('what is published', () => {
  const doc = async (path: string): Promise<Record<string, unknown>> => (await send(path)).json();
  const challengeOf = async (path: string, auth?: string): Promise<string> =>
    (await rpc(path, CALL, auth)).headers.get('www-authenticate') ?? '';

  it.each([undefined, '1', 'on', ' 2'])('stage %j: exactly what older versions published', async (stage) => {
    if (stage !== undefined) env.MCP_DISCOVERY_STAGE = stage;
    expect((await doc('/.well-known/oauth-protected-resource'))['resource']).toBe(HOST);
    expect((await doc('/.well-known/oauth-protected-resource/mcp'))['resource']).toBe(HOST);
    expect((await doc('/.well-known/oauth-authorization-server'))['scopes_supported']).toEqual(['mcp:invoke']);
    expect(await challengeOf('/mcp')).toContain(`resource_metadata="${SHORT_DOC}"`);
  });

  it('stage 2: the 401 of /mcp leads to a document that names /mcp; /sse and the host document stay', async () => {
    env.MCP_DISCOVERY_STAGE = '2';
    for (const auth of [undefined, 'Bearer vto_unknown']) {
      const target = /resource_metadata="([^"]+)"/.exec(await challengeOf('/mcp', auth))![1]!;
      expect(target).toBe(`${SHORT_DOC}/mcp`);
      expect((await doc(new URL(target).pathname))['resource']).toBe(`${HOST}/mcp`);
    }
    expect(await challengeOf('/sse', 'Bearer vto_unknown')).toContain(`resource_metadata="${SHORT_DOC}"`);
    const host = await doc('/.well-known/oauth-protected-resource');
    expect(host['resource']).toBe(HOST);
    // offline_access: in the server document only.
    expect((await doc('/.well-known/oauth-authorization-server'))['scopes_supported']).toEqual(['mcp:invoke', 'offline_access']);
    expect(JSON.stringify([host, await challengeOf('/mcp')])).not.toContain('offline_access');
  });
});

describe('sign-in start', () => {
  const start = async (q: Record<string, string>): Promise<URLSearchParams> => {
    const res = await send(`/authorize?${new URLSearchParams(q)}`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    return new URL(res.headers.get('location')!).searchParams;
  };

  it.each([
    ['mcp:invoke', 'mcp:invoke'],
    ['mcp:invoke offline_access', 'mcp:invoke'],
    ['offline_access mcp:invoke', 'mcp:invoke'],
    ['mcp:invoke mcp:invoke  offline_access', 'mcp:invoke'],
    ['', 'mcp:invoke'],
    // Passed on unchanged; the sign-in page refuses them.
    ['offline_access', 'offline_access'],
    ['mcp:invoke admin', 'mcp:invoke admin'],
    ['mcp:invoke offline_access admin', 'mcp:invoke offline_access admin'],
  ])('scope %j goes on as %j', async (scope, want) => {
    expect((await start({ scope })).get('scope')).toBe(want);
  });

  it('the /mcp address goes on as the short one; a foreign one goes on unchanged', async () => {
    expect((await start({ resource: `${HOST}/mcp` })).get('resource')).toBe(HOST);
    expect((await start({ resource: '' })).get('resource')).toBe(HOST);
    expect((await start({ resource: 'https://evil.example/mcp' })).get('resource')).toBe('https://evil.example/mcp');
  });

  it('a missing state stays missing; a missing or empty challenge method is filled in', async () => {
    expect((await start({ client_id: 'cursor' })).has('state')).toBe(false);
    for (const q of [{}, { code_challenge_method: '' }]) {
      expect((await start(q as Record<string, string>)).get('code_challenge_method')).toBe('S256');
    }
  });
});

describe('a sign-in code', () => {
  it('works without resource; a foreign one is refused', async () => {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(VERIFIER)));
    const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    db.rows('mcp_oauth_codes').push({
      code_hash: await sha256Hex('the-code'), client_id: 'cursor', user_id: 'u',
      redirect_uri: 'http://127.0.0.1:9/cb', code_challenge: challenge, code_challenge_method: 'S256',
      scope: 'mcp:invoke', resource_uri: CANONICAL_RESOURCE_URI, installation_id: 'inst',
      expires_at: new Date(Date.now() + 60_000).toISOString(), used_at: null,
    });
    const redeem = (over: Record<string, string> = {}): Promise<Response> =>
      send('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: 'the-code', code_verifier: VERIFIER, redirect_uri: 'http://127.0.0.1:9/cb', client_id: 'cursor', ...over }).toString(),
      });
    expect((await redeem({ resource: 'https://evil.example' })).status).toBe(400);
    expect((await redeem()).status).toBe(200);
    // Stored in the short form, whatever was sent.
    expect(db.rows('mcp_oauth_tokens').at(-1)).toMatchObject({ installation_id: 'inst', aud_uri: HOST });
  });
});

describe('a refresh', () => {
  it.each([[undefined], [''], [HOST], [`${HOST}/mcp`]])('works with resource %j, and the short form is stored', async (resource) => {
    db.rows('mcp_oauth_refresh_tokens').push({
      token_hash: await sha256Hex('the-token'), client_id: 'cursor', user_id: 'u', scope: 'mcp:invoke',
      aud_uri: CANONICAL_RESOURCE_URI, installation_id: 'inst', created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(), last_used_at: null, revoked_at: null,
    });
    const res = await send('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'the-token', client_id: 'cursor', ...(resource === undefined ? {} : { resource }) }).toString(),
    });
    expect(res.status).toBe(200);
    for (const t of ['mcp_oauth_tokens', 'mcp_oauth_refresh_tokens']) {
      expect(db.rows(t).at(-1)).toMatchObject({ installation_id: 'inst', aud_uri: HOST });
    }
  });
});
