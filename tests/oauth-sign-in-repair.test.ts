// The Worker entry with a full environment and a stand-in database: which
// tokens are checked on which method, what a 401 says, what the metadata publishes in stage 1 and 2, and what goes on to the sign-in page.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExecutionContext } from 'cloudflare:test';
import worker, { type Env } from '../src/index';
import { sha256Hex } from '../src/oauth-crypto';
import { CANONICAL_RESOURCE_URI } from '../src/oauth-canonical';
import { FakeDb } from './support/fake-db';

const HOST = 'https://mcp.verityskills.com';
const SHORT_DOC = `${HOST}/.well-known/oauth-protected-resource`;
const LIVE = 'vto_liveliveliveliveliveliveLIVE0001';
const VERIFIER = 'v'.repeat(43);

let db: FakeDb;
let env: Env;
let upstreamCalls: number;

beforeEach(async () => {
  db = new FakeDb();
  upstreamCalls = 0;
  vi.spyOn(console, 'log').mockReturnValue();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host === 'db.test') return db.fetch(input, init);
    upstreamCalls += 1;
    return new Response('{"status":"ok"}', { status: 200 });
  });
  env = {
    SUPABASE_URL: 'http://db.test',
    SUPABASE_SERVICE_ROLE_KEY: 'k',
    WORKER_SHARED_SECRET: 's',
  };
  await access(LIVE);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function access(token: string, over: Record<string, unknown> = {}): Promise<void> {
  db.rows('mcp_oauth_tokens').push({
    token_hash: await sha256Hex(token), client_id: 'cursor', user_id: 'u', scope: 'mcp:invoke',
    aud_uri: CANONICAL_RESOURCE_URI, installation_id: 'i',
    expires_at: new Date(Date.now() + 60_000).toISOString(), ...over,
  });
}

const send = (path: string, init: RequestInit = {}): Promise<Response> =>
  Promise.resolve(worker.fetch!(new Request(HOST + path, init) as never, env, createExecutionContext()));

const METHODS: Array<[string, unknown]> = [
  ['initialize', { method: 'initialize', id: 1, params: {} }],
  ['tools/list', { method: 'tools/list', id: 1 }],
  ['tools/call', { method: 'tools/call', id: 1, params: { name: 'verity-score', arguments: {} } }],
  ['an unknown tool', { method: 'tools/call', id: 1, params: { name: 'nope' } }],
  ['ping', { method: 'ping', id: 1 }],
  ['a notification', { method: 'notifications/initialized' }],
];
const rpc = (path: string, message: unknown, authorization?: string): Promise<Response> =>
  send(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', ...(message as object) }),
  });

describe('a dead token is refused on every method', () => {
  beforeEach(async () => {
    await access('vto_expired', { expires_at: new Date(Date.now() - 1).toISOString() });
    await access('vto_unreadable', { expires_at: 'x' });
    await access('vto_foreign', { aud_uri: 'https://other.example' });
  });

  for (const path of ['/mcp', '/sse']) {
    for (const [name, message] of METHODS) {
      it(`${path} ${name}`, async () => {
        for (const bearer of ['vto_unknown', 'vto_expired', 'vto_unreadable', 'vto_foreign', 'rubbish']) {
          const res = await rpc(path, message, `Bearer ${bearer}`);
          expect([bearer, res.status]).toEqual([bearer, 401]);
          expect(res.headers.get('www-authenticate')).toBe(
            `Bearer realm="mcp.verityskills.com", error="invalid_token", resource_metadata="${SHORT_DOC}"`,
          );
        }
        expect(upstreamCalls).toBe(0);
      });
    }
  }

  it('an unparseable body does not get around the check', async () => {
    const res = await send('/mcp', { method: 'POST', headers: { authorization: 'Bearer vto_unknown' }, body: '{' });
    expect(res.status).toBe(401);
  });
});

describe('what stays a success or a fault', () => {
  it('a live token works on every method and is read from the database once per request', async () => {
    for (const [name, message] of METHODS.slice(0, 3)) {
      db.calls.length = 0;
      expect([name, (await rpc('/mcp', message, `Bearer ${LIVE}`)).status]).toEqual([name, 200]);
      expect(db.calls).toHaveLength(1);
    }
    expect(upstreamCalls).toBe(1);
  });

  it('a vtk_ key cannot be checked here: list works without a database, a call goes to Verity', async () => {
    db.calls.length = 0;
    expect((await rpc('/mcp', METHODS[1]![1], 'Bearer vtk_whatever')).status).toBe(200);
    expect((await rpc('/mcp', METHODS[2]![1], 'Bearer vtk_whatever')).status).toBe(200);
    expect(db.calls).toHaveLength(0);
    expect(upstreamCalls).toBe(1);
  });

  it.each<[string, () => void]>([
    ['the database answers 500', () => { db.intercept = () => new Response('{}', { status: 500 }); }],
    ['the database answers 401', () => { db.intercept = () => new Response('{}', { status: 401 }); }],
    ['the database does not answer', () => { db.intercept = () => { throw new Error('down'); }; }],
    ['the database answers rubbish', () => { db.intercept = () => new Response('<html>'); }],
    ...['', '{}', '{"message":"gateway"}', 'null', '[null]', '[{}]', '[{"expires_at":"2999-01-01T00:00:00Z","aud_uri":"https://mcp.verityskills.com","user_id":""}]'].map(
      (text): [string, () => void] => [`the database answers 200 with ${text || 'nothing'}`, () => { db.intercept = () => new Response(text); }],
    ),
    ['a setting is missing', () => { delete env.SUPABASE_URL; }],
    ['the shared secret is missing', () => { delete env.WORKER_SHARED_SECRET; }],
    ['sign-in is switched off', () => { env.MCP_OAUTH_KILL_SWITCH = 'on'; }],
  ])('%s: 503 on every method, so nobody is signed out', async (_n, arrange) => {
    arrange();
    for (const [name, message] of METHODS) {
      const res = await rpc('/mcp', message, `Bearer ${LIVE}`);
      expect([name, res.status, res.headers.get('www-authenticate')]).toEqual([name, 503, null]);
      expect(res.headers.get('retry-after')).toBe('60');
    }
  });

  it('an empty list is a real answer: the token is unknown', async () => {
    db.intercept = () => new Response('[]');
    expect((await rpc('/mcp', METHODS[0]![1], `Bearer ${LIVE}`)).status).toBe(401);
  });

  it('another scheme is refused, and is not called a dead token', async () => {
    const res = await rpc('/mcp', METHODS[0]![1], 'Basic abc');
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).not.toContain('error=');
  });

  it('the first 401, without a token, names no error', async () => {
    const res = await rpc('/mcp', METHODS[0]![1]);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer realm="mcp.verityskills.com", resource_metadata="${SHORT_DOC}"`,
    );
  });
});

describe('what is published', () => {
  const doc = async (path: string): Promise<Record<string, unknown>> => (await send(path)).json();
  const challengeOf = async (path: string, auth?: string): Promise<string> =>
    (await rpc(path, METHODS[0]![1], auth)).headers.get('www-authenticate') ?? '';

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
