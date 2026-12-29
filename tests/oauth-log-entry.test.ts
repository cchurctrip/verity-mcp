// The log lines of a sign-in, seen from outside: requests go to the Worker,
// the database is a stub, and the lines are what `wrangler tail` would show.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createExecutionContext } from 'cloudflare:test';
import worker, { type Env } from '../src/index';
import { CANONICAL_RESOURCE_URI } from '../src/oauth-canonical';
import { _resetOauthLogForTests } from '../src/oauth-log';
import { sha256Hex } from '../src/oauth-crypto';
import { _resetRateLimitForTests } from '../src/oauth-rate-limit';
import { FakeDb } from './support/fake-db';

const HOST = 'https://mcp.verityskills.com';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const DB_TEXT = 'SECRET DB TEXT';
const SECRETS = {
  code: 'COdeCodeCOdeCodeCOdeCodeCOdeCode1',
  state: 'STateSTateSTateSTate2',
  verifier: 'v'.repeat(43) + 'SECRETVERIFIER9',
  refresh: 'REfreshREfreshREfreshREfresh3',
  email: 'jane@mail.example',
  name: 'Claude for Jane Doe',
};
/** The S256 challenge of SECRETS.verifier. */
const CHALLENGE = 'gle_rewGKOvMsBcJU-TQoohvPlVq3XYOgyrE6HOk7Ys';
const LATER = new Date(Date.now() + 600_000).toISOString();
const PAST = new Date(0).toISOString();

let env: Env;
let lines: string[];
let answer: (method: string) => Response;

beforeEach(() => {
  _resetOauthLogForTests();
  _resetRateLimitForTests();
  lines = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void lines.push(JSON.stringify(a)));
  }
  answer = () => new Response('[]');
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => answer(init?.method ?? 'GET'));
  env = { SUPABASE_URL: 'http://db.test', SUPABASE_SERVICE_ROLE_KEY: 'k' };
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const send = (path: string, init: RequestInit = {}): Promise<Response> =>
  Promise.resolve(worker.fetch!(new Request(HOST + path, init) as never, env, createExecutionContext()));
const register = (body: unknown): Promise<Response> =>
  send('/oauth/register', { method: 'POST', body: JSON.stringify(body) });
const token = (fields: Record<string, string>, type = 'application/x-www-form-urlencoded'): Promise<Response> =>
  send('/oauth/token', { method: 'POST', headers: { 'content-type': type }, body: new URLSearchParams(fields).toString() });
const oauthLines = (): Array<Record<string, unknown>> =>
  lines.map((l) => JSON.parse(l)[0]).filter((l) => String(l).includes('"kind":"oauth"')).map((l) => JSON.parse(l));

const CODE = {
  grant_type: 'authorization_code', code: SECRETS.code, code_verifier: SECRETS.verifier,
  redirect_uri: CALLBACK, client_id: 'claude_desktop', resource: HOST,
};
const REFRESH = { grant_type: 'refresh_token', refresh_token: SECRETS.refresh, client_id: 'claude_desktop', resource: HOST };
const ROW = {
  client_id: 'claude_desktop', user_id: 'u', scope: 'mcp:invoke', installation_id: 'i', expires_at: LATER,
  redirect_uri: CALLBACK, code_challenge: 'x', code_challenge_method: 'S256', resource_uri: CANONICAL_RESOURCE_URI,
  used_at: null, aud_uri: CANONICAL_RESOURCE_URI, revoked_at: null, last_used_at: null, created_at: new Date().toISOString(),
};

it('shows each step of a sign-in, and none of its secrets', async () => {
  await register({ client_name: SECRETS.name, redirect_uris: [CALLBACK, `${CALLBACK}?u=${SECRETS.email}`] });
  await send(`/authorize?${new URLSearchParams({ client_id: 'claude_desktop', redirect_uri: `${CALLBACK}?login_hint=${SECRETS.email}`, state: SECRETS.state, scope: 'mcp:invoke offline_access' })}`, { redirect: 'manual' });
  await token({ ...CODE, redirect_uri: `${CALLBACK}#${SECRETS.state}` });
  expect(oauthLines()).toMatchObject([
    { event: 'register', result: 'ok', client: 'claude_desktop', name_matched: true, callbacks: [CALLBACK, CALLBACK] },
    { event: 'authorize', result: 'ok', reason: 'sent_to_sign_in', client: 'claude_desktop', callbacks: [CALLBACK], resource: 'missing', scope: 'invoke_offline', state_sent: true },
    { event: 'token', result: 'refused', reason: 'code_unknown', grant: 'authorization_code', callbacks: [CALLBACK], resource: 'short', status: 400 },
  ]);
  for (const s of [...Object.values(SECRETS), 'Jane']) expect(lines.join('\n')).not.toContain(s);
});

it('an unknown client shows its callback but not its name', async () => {
  const callback = 'https://grok.com/connectors-oauth-exchange-code/';
  const res = await register({ client_name: 'Grok', redirect_uris: [callback] });
  expect(oauthLines()).toMatchObject([{ client: 'cursor', name_matched: false, callbacks: [callback] }]);
  expect(lines.join('')).not.toContain('Grok');
  // What was meant for the log stays out of the reply.
  expect(Object.keys((await res.json()) as object)).not.toContain('log');
});

it.each<[string, Record<string, string>, Record<string, unknown> | null]>([
  ['grant_unsupported', { grant_type: 'password' }, null],
  ['client_secret_sent', { ...CODE, client_secret: 'x' }, null],
  ['code_missing', { ...CODE, code: '' }, null],
  ['verifier_missing', { ...CODE, code_verifier: '' }, null],
  ['redirect_missing', { ...CODE, redirect_uri: '' }, null],
  ['client_missing', { ...CODE, client_id: '' }, null],
  ['resource_wrong', { ...CODE, resource: 'https://evil.example' }, null],
  ['code_unknown', CODE, null],
  ['code_reused', CODE, { used_at: PAST }],
  ['code_expired', CODE, { expires_at: PAST }],
  ['client_mismatch', CODE, { client_id: 'cursor' }],
  ['redirect_mismatch', CODE, { redirect_uri: 'http://localhost:1/cb' }],
  ['stored_audience_wrong', CODE, { resource_uri: 'https://evil.example' }],
  ['code_method_unsupported', CODE, { code_challenge_method: 'plain' }],
  ['pkce_mismatch', CODE, {}],
  ['refresh_missing', { ...REFRESH, refresh_token: '' }, null],
  ['client_missing', { ...REFRESH, client_id: '' }, null],
  ['resource_wrong', { ...REFRESH, resource: 'https://evil.example' }, null],
  ['refresh_unknown', REFRESH, null],
  ['refresh_expired', REFRESH, { expires_at: PAST }],
  ['client_mismatch', REFRESH, { client_id: 'cursor' }],
  ['stored_audience_wrong', REFRESH, { aud_uri: 'https://evil.example' }],
  ['refresh_reused', REFRESH, { revoked_at: PAST }],
])('a refusal is named: %s %j %j', async (reason, fields, row) => {
  answer = () => new Response(JSON.stringify(row === null ? [] : [{ ...ROW, ...row }]));
  expect((await token(fields)).status).toBe(400);
  expect(oauthLines()).toMatchObject([{ result: 'refused', reason, status: 400 }]);
});

it.each<[string, Record<string, string>, (method: string) => Response | null]>([
  ['code_race_lost', CODE, (m) => (m === 'PATCH' ? new Response('[]') : null)],
  ['refresh_race_lost', REFRESH, (m) => (m === 'PATCH' ? new Response('[]') : null)],
  ['connection_revoked', CODE, (m) => (m === 'POST' ? new Response('{"code":"VR962"}', { status: 400 }) : null)],
  ['connection_revoked', REFRESH, (m) => (m === 'POST' ? new Response('{"code":"VR962"}', { status: 400 }) : null)],
])('a refusal by the database is named: %s %j', async (reason, fields, refusal) => {
  answer = (m) => refusal(m) ?? new Response(JSON.stringify([{ ...ROW, code_challenge: CHALLENGE }]));
  expect((await token(fields)).status).toBe(400);
  expect(oauthLines()).toMatchObject([{ result: 'refused', reason }]);
});

it('a connection past its last day is named', async () => {
  answer = () => new Response(JSON.stringify([{ ...ROW, created_at: PAST }]));
  expect((await token(REFRESH)).status).toBe(400);
  expect(oauthLines()).toMatchObject([{ result: 'refused', reason: 'connection_too_old', status: 400 }]);
});

it('a code that is sent too often is named', async () => {
  for (let i = 0; i < 10; i++) await token(CODE);
  expect((await token(CODE)).status).toBe(429);
  expect(oauthLines().at(-1)).toMatchObject({ result: 'refused', reason: 'code_rate_limited', status: 429 });
});

it('a body that cannot be read, the off switch and a missing setting are named too', async () => {
  await token(CODE, 'text/plain');
  delete env.SUPABASE_URL;
  await token(CODE);
  env.MCP_OAUTH_KILL_SWITCH = 'on';
  await token(CODE);
  await send('/authorize');
  await register({});
  expect(oauthLines().map((l) => `${String(l['event'])} ${String(l['result'])} ${String(l['reason'])}`)).toEqual([
    'token refused body_malformed', 'token fault misconfigured', 'token fault killed',
    'authorize fault killed', 'register fault killed',
  ]);
});

it.each([['code', CODE], ['refresh', REFRESH]])('%s: no text of the database in a reply or a line', async (_n, fields) => {
  const row = { ...ROW, code_challenge: CHALLENGE };
  const broken = (): Response => new Response(JSON.stringify({ message: DB_TEXT }), { status: 500 });
  const down = (): Response => { throw new Error(DB_TEXT); };
  // The read fails; the read works and the next write fails.
  for (const [readWorks, fail, status, reason] of [
    [false, broken, 503, 'db_error'], [false, down, 503, 'db_unreachable'], [true, broken, 503, 'db_error'],
  ] as const) {
    answer = (method) => (method === 'GET' && readWorks ? new Response(JSON.stringify([row])) : fail());
    const res = await token(fields);
    expect([res.status, oauthLines().at(-1)]).toMatchObject([status, { result: 'fault', reason }]);
    expect(await res.text()).not.toContain(DB_TEXT);
  }
  // A reuse whose clean-up fails is reported, without the text.
  answer = (method) => (method === 'GET' ? new Response(JSON.stringify([{ ...row, used_at: PAST, revoked_at: PAST }])) : broken());
  expect((await token(fields)).status).toBe(400);
  expect(lines.join('')).toContain('oauth_connection_end_incomplete');
  expect(lines.join('')).not.toContain(DB_TEXT);
});

it('a late repeat and the end of the same connection carry the same mark, and never its id', async () => {
  const db = new FakeDb();
  vi.stubGlobal('fetch', db.fetch);
  env.MCP_REFRESH_DERIVATION_SECRET = 'test-only-secret-test-only-secret-0001';
  vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
  try {
    const ids = ['11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333'];
    const marks: unknown[] = [];
    for (const id of ids) {
      lines = [];
      const first = `${SECRETS.refresh}-${id}`;
      db.rows('mcp_oauth_refresh_tokens').push({
        ...ROW, token_hash: await sha256Hex(first), installation_id: id, created_at: new Date().toISOString(),
      });
      const send = async (value: string): Promise<string> =>
        ((await (await token({ ...REFRESH, refresh_token: value })).json()) as Record<string, string>)['refresh_token']!;
      await send(await send(first));
      await send(first);
      vi.setSystemTime(Date.now() + 60_001);
      await send(first);
      expect(oauthLines().map((l) => l['reason'])).toEqual(['ok', 'ok', 'repeat_next_used', 'refresh_reused']);
      const [, , late, ended] = oauthLines();
      expect(late!['connection']).toBe((await sha256Hex(id)).slice(0, 12));
      expect(ended!['connection']).toBe(late!['connection']);
      expect(lines.join('')).not.toContain(id);
      marks.push(late!['connection']);
    }
    expect(new Set(marks).size).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});
