import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import type { ErrorEvent } from '@sentry/core';
import {
  OAUTH_REASONS,
  _resetOauthLogForTests,
  cleanCallback,
  cleanCallbacks,
  clientLabel,
  logOauthEvent,
  resourceForm,
  type OauthLogFields,
} from '../src/oauth-log';
import { scrubAuthorization } from '../src/observability';

describe('cleanCallback', () => {
  it.each([
    // The callbacks we need to read in the log, exactly.
    ['https://claude.ai/api/mcp/auth_callback', 'https://claude.ai/api/mcp/auth_callback'],
    ['https://claude.com/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'],
    ['https://www.perplexity.ai/rest/connections/oauth_callback', 'https://www.perplexity.ai/rest/connections/oauth_callback'],
    ['https://grok.com/connectors-oauth-exchange-code/', 'https://grok.com/connectors-oauth-exchange-code/'],
    ['https://console.x.ai/connectors-oauth-exchange-code/', 'https://console.x.ai/connectors-oauth-exchange-code/'],
    ['cursor://anysphere.cursor-mcp/oauth/callback', 'cursor://anysphere.cursor-mcp/oauth/callback'],
    ['https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-48213377', 'https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-*'],
    ['https://a.example/oauthCallbackHandler', 'https://a.example/oauthCallbackHandler'],
    // Dropped or masked.
    ['https://a.example/cb/abcd-Efgh_ijkl-m', 'https://a.example/cb/*'],
    ['http://localhost:49866/callback', 'http://localhost/callback'],
    ['http://127.0.0.1:3334/oauth/callback', 'http://127.0.0.1/oauth/callback'],
    ['http://[::1]:3334/oauth/callback', 'http://[::1]/oauth/callback'],
    ['https://a.example:8443/cb', 'https://a.example:8443/cb'],
    // One of our own codes (base64url): short pieces, none of them suspicious.
    ['https://a.example/cb/abcde-fghij_klmno-Pqrst_uvwxy-zabcd_efghi-jklm', 'https://a.example/cb/*'],
    ['https://chatgpt.com/connector/oauth/abc-DEF_1', 'https://chatgpt.com/connector/oauth/*'],
    ['https://user:pass@a.example/cb?code=1#frag', 'https://a.example/cb'],
    ['https://a.example/u/jane@mail.example/cb', 'https://a.example/*'],
    ['https://a.example/jane/doe%40mail.example/cb', 'https://a.example/*'],
    ['https://a.example/9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d/cb', 'https://a.example/*/cb'],
    ['https://vto-Ab3dEf6hIj9.a.example/cb', 'https://vto-ab3def6hij9.a.example/cb'.replace('ab3def6hij9', '*')],
    ['mailto:jane@mail.example', 'mailto:*'],
    ['javascript:alert(1)', 'javascript:*'],
    ['not a url', 'unparseable'],
    ['', 'none'],
    [42, 'none'],
  ])('%s', (raw, want) => {
    expect(cleanCallback(raw)).toBe(want);
  });

  it('is at most 200 characters', () => {
    expect(cleanCallback(`https://a.example/${'ab/'.repeat(500)}`)).toHaveLength(200);
  });

  it('never lets a token, a code or an address through, wherever it is put', () => {
    const b62 = fc
      .array(fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'), { minLength: 32, maxLength: 64 })
      .map((a) => a.join(''));
    const secret = fc.oneof(
      b62,
      b62.map((t) => `vto_${t}`),
      b62.map((t) => t.toLowerCase()),
      fc.uuid(),
      // The form of our own sign-in codes: 32 bytes as base64url, 43 characters.
      fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) =>
        btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
      ),
      // `?` and `#` in an address end the path of a URL unless encoded.
      fc.emailAddress().filter((a) => !/[?#]/.test(a)),
    );
    const place = fc.constantFrom(
      (s: string) => `https://a.example/cb/${s}`,
      (s: string) => `https://a.example/${s}/cb`,
      (s: string) => `https://a.example/cb?x=${s}`,
      (s: string) => `https://a.example/cb#${s}`,
      (s: string) => `https://${encodeURIComponent(s)}@a.example/cb`,
      (s: string) => `https://chatgpt.com/connector/oauth/${s}`,
      (s: string) => `myapp:${s}`,
    );
    fc.assert(
      fc.property(secret, place, (s, put) => {
        const out = cleanCallback(put(s)).toLowerCase();
        expect(out).not.toContain(s.toLowerCase());
        expect(out).not.toContain('@');
        // Not even a long piece of it.
        for (let i = 0; i + 12 <= s.length; i++) {
          expect(out).not.toContain(s.slice(i, i + 12).toLowerCase());
        }
      }),
      { numRuns: 1000 },
    );
  }, 90_000);

  it('takes ten callbacks of a registration and survives junk', () => {
    expect(cleanCallbacks(Array(50).fill('https://a.example/cb'))).toHaveLength(10);
    expect(cleanCallbacks('https://a.example/cb')).toEqual([]);
    expect(cleanCallbacks([null, {}, 'https://a.example/cb'])).toEqual(['none', 'none', 'https://a.example/cb']);
  });
});

describe('clientLabel', () => {
  it('names only our own clients', () => {
    expect(clientLabel('claude_desktop')).toBe('claude_desktop');
    expect(clientLabel('jane@mail.example')).toBe('other');
    expect(clientLabel('https://grok.com/oauth/mcp-client.json')).toBe('url_identity');
    expect(clientLabel(undefined)).toBe('none');
  });
});

it('resourceForm names the form of an address, never the address', () => {
  expect(resourceForm('https://mcp.verityskills.com/', true)).toBe('short');
  expect(resourceForm('https://mcp.verityskills.com/mcp', true)).toBe('long');
  expect(resourceForm('https://jane.example', false)).toBe('other');
  for (const none of [null, undefined, '']) expect(resourceForm(none, false)).toBe('missing');
});

describe('logOauthEvent', () => {
  const line: OauthLogFields = {
    event: 'register', request_id: 'r', result: 'ok', reason: 'ok', client: 'cursor',
    callbacks: [], latency_ms: 1, status: 201,
  };
  let out: Array<Record<string, unknown>>;
  beforeEach(() => {
    _resetOauthLogForTests();
    out = [];
    vi.spyOn(console, 'log').mockImplementation((s: string) => void out.push(JSON.parse(s)));
  });
  afterEach(() => void vi.restoreAllMocks());

  it('a flood of registrations stops at 60 lines a minute and hides no token request', () => {
    for (let i = 0; i < 500; i++) logOauthEvent(line, 1_000);
    logOauthEvent({ ...line, event: 'token' }, 1_000);
    expect(out.filter((l) => l['event'] === 'register')).toHaveLength(60);
    expect(out.filter((l) => l['event'] === 'token')).toHaveLength(1);
    logOauthEvent(line, 61_000);
    expect(out.at(-1)).toMatchObject({ event: 'register', suppressed_before: 440 });
  });

  it('a reused token is logged even when the budget is used up', () => {
    for (let i = 0; i < 400; i++) logOauthEvent({ ...line, event: 'token' }, 1_000);
    logOauthEvent({ ...line, event: 'token', reason: 'refresh_reused' }, 1_000);
    expect(out.at(-1)).toMatchObject({ reason: 'refresh_reused' });
    logOauthEvent({ ...line, event: 'token', reason: 'repeat_next_used' }, 1_000);
    expect(out.at(-1)).toMatchObject({ reason: 'repeat_next_used' });
    expect(out).toHaveLength(302);
  });

  it('reasons are short words, no sentences', () => {
    for (const r of OAUTH_REASONS) expect(r).toMatch(/^[a-z_]{2,30}$/);
  });
});

describe('Sentry events', () => {
  const REFRESH = 'Zk3vQ9xT7bLmN2pRsW5yHc8dFgJ4aEuV';
  const CODE = 'q8W-x_3nVt6YbKd1LmPz0RsFhJgCuEoAiTvBwXyNkQ4';

  it('hold no refresh token, code, verifier or state, wherever they stood', () => {
    const event = {
      request: {
        url: `https://mcp.verityskills.com/authorize?state=${CODE}&x=1`,
        // These three are written so that the text patterns alone would miss them.
        query_string: `state ${CODE}`,
        cookies: { a: CODE },
        data: `grant_type refresh_token ${REFRESH}`,
        headers: {
          authorization: `Bearer ${REFRESH}`,
          Cookie: `sid=${CODE}`,
          'set-cookie': `sid=${CODE}`,
          'X-Worker-Shared-Secret': REFRESH,
        },
      },
      message: `bad body grant_type=refresh_token&refresh_token=${REFRESH}&code=${CODE}`,
      extra: { body: JSON.stringify({ code: CODE, code_verifier: CODE, refresh_token: REFRESH }) },
      breadcrumbs: [
        { message: `GET /cb?code=${CODE}&state=${CODE}` },
        { message: `refresh_token: ${REFRESH}, code: '${CODE}', next=%2Fcb%3Fcode%3D${CODE}` },
        { data: { pair: ['cookie', `sid ${CODE}`], code: CODE, state: CODE, headers: [['Cookie', `sid ${CODE}`], ['x', 'y']] } },
      ],
    };
    const out = JSON.stringify(scrubAuthorization(event as unknown as ErrorEvent));
    expect(out).not.toContain(REFRESH);
    expect(out).not.toContain(CODE);
    expect(out).toContain('https://mcp.verityskills.com/authorize"');
  });

  it('keep ordinary words readable', () => {
    const event = {
      message: 'exit code=500 state=open code: 42',
      extra: { code: 'oauth_misconfigured', state: 'open', list: [['accept', 'text/html'], ['a', 'b', 'c']] },
    };
    // A copy, because the filter changes the event in place.
    const before = structuredClone(event);
    expect(scrubAuthorization(event as unknown as ErrorEvent)).toEqual(before);
  });
});
