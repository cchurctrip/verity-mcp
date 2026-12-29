// The refresh step against a stand-in database that behaves like the real
// one. Each test states what a client sends and what must be true afterwards.

import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { hasRefreshSecret, sha256Hex } from '../src/oauth-crypto';
import { CANONICAL_RESOURCE_URI } from '../src/oauth-canonical';
import { DAY, FIRST, HOUR, expectConnectionEnded, first, liveRefresh, newConnection, refresh, useConnection, w, wait, type Reply } from './support/refresh';

const SECRET = 'test-only-secret-test-only-secret-0001';
useConnection({ MCP_REFRESH_DERIVATION_SECRET: SECRET });

const accessWorks = async (token: string): Promise<boolean> => {
  const hash = await sha256Hex(token);
  return w.db.rows('mcp_oauth_tokens').some((r) => r['token_hash'] === hash);
};

describe('a client sends the same refresh token twice', () => {
  it('gets the same next refresh token and a fresh access token; both access tokens work', async () => {
    const a = await refresh(FIRST);
    wait(20_000);
    const b = await refresh(FIRST);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(b.refresh).toBe(a.refresh);
    expect(b.access).not.toBe(a.access);
    expect(b.reason).toBe('repeat_answered');
    expect(liveRefresh()).toBe(1);
    expect(await accessWorks(a.access)).toBe(true);
    expect(await accessWorks(b.access)).toBe(true);
    const ends = w.db.rows('mcp_oauth_tokens').map((r) => Date.parse(String(r['expires_at'])) - Date.now());
    expect(ends).toEqual([HOUR - 20_000, HOUR]);
  });

  it('repeat 20 is answered, repeat 21 is refused, and the connection stays', async () => {
    const seen = new Set<string>();
    for (let i = 0; i <= 20; i++) seen.add((await refresh(FIRST)).refresh);
    expect(seen.size).toBe(1);
    for (let i = 0; i < 5; i++) {
      // This word keeps the official client library from starting a new sign-in.
      expect(await refresh(FIRST)).toMatchObject({ status: 429, reason: 'repeat_rate_limited', body: { error: 'too_many_requests' } });
    }
    expect(w.db.rows('mcp_oauth_tokens')).toHaveLength(21);
    expect(liveRefresh()).toBe(1);
    // The limit belongs to that one token: the next one works, and a second
    // use of the old one is still recognized.
    expect((await refresh([...seen][0]!)).status).toBe(200);
    expect((await refresh([...seen][0]!)).reason).toBe('repeat_answered');
    expect((await refresh(FIRST)).reason).toBe('repeat_next_used');
    wait(60_001);
    expect((await refresh(FIRST)).reason).toBe('refresh_reused');
  });

  it('is answered at 60 seconds and ends the connection one millisecond later', async () => {
    await refresh(FIRST);
    wait(60_000);
    expect((await refresh(FIRST)).status).toBe(200);
    wait(1);
    const late = await refresh(FIRST);
    expect(late).toMatchObject({ status: 400, reason: 'refresh_reused' });
    expect(late.body['error']).toBe('invalid_grant');
    expectConnectionEnded();
  });

  it('is not answered when the next token was revoked', async () => {
    await refresh(FIRST);
    for (const r of w.db.rows('mcp_oauth_refresh_tokens')) r['revoked_at'] ??= new Date().toISOString();
    expect(await refresh(FIRST)).toMatchObject({ status: 400, reason: 'refresh_reused' });
  });

  it('two servers at the same moment both succeed, whatever the order of their steps', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.integer({ min: 2, max: 4 }), async (s, n) => {
        await newConnection();
        // Hold every database request until the scheduler lets it go.
        w.db.intercept = () => s.schedule(Promise.resolve()).then(() => undefined);
        const all = Promise.all(Array.from({ length: n }, () => refresh(FIRST)));
        await s.waitFor(all);
        const replies = await all;
        expect(replies.map((r) => r.status)).toEqual(Array(n).fill(200));
        expect(new Set(replies.map((r) => r.refresh)).size).toBe(1);
        expect(liveRefresh()).toBe(1);
        expect(w.db.rows('mcp_oauth_revoked_installations')).toHaveLength(0);
      }),
      { numRuns: 40 },
    );
  }, 30_000);
});

describe('a repeat arrives after the next token was used', () => {
  // No token, and a word that lets the official client library keep its own.
  const LATE = { status: 429, reason: 'repeat_next_used', body: { error: 'too_many_requests' } };
  const expectNoToken = (r: Reply): void => {
    expect(Object.keys(r.body).sort()).toEqual(['error', 'error_description']);
  };

  it('inside the 60 seconds: refused without a token, and the newest token still works', async () => {
    const a = await refresh(FIRST);
    const b = await refresh(a.refresh);
    const access = w.db.rows('mcp_oauth_tokens').length;
    wait(60_000);
    const late = await refresh(FIRST);
    expect(late).toMatchObject(LATE);
    expectNoToken(late);
    expect(w.db.rows('mcp_oauth_tokens')).toHaveLength(access);
    expect(w.db.rows('mcp_oauth_revoked_installations')).toHaveLength(0);
    expect(await accessWorks(b.access)).toBe(true);
    expect((await refresh(b.refresh)).status).toBe(200);
  });

  it('one millisecond after the 60 seconds it ends the connection, however far the line went', async () => {
    let t = (await refresh(FIRST)).refresh;
    for (let i = 0; i < 3; i++) {
      wait(10_000);
      t = (await refresh(t)).refresh;
    }
    // Later uses of newer tokens do not make the time of the first one longer.
    wait(30_001);
    expect(await refresh(FIRST)).toMatchObject({ status: 400, reason: 'refresh_reused' });
    expectConnectionEnded();
  });

  it('a thief who rotates twice at once is cut off at the first repeat after the 60 seconds, not before', async () => {
    const thief = await refresh((await refresh(FIRST)).refresh);
    wait(5_000);
    expect(await refresh(FIRST)).toMatchObject(LATE);
    expect((await refresh(thief.refresh)).status).toBe(200);
    wait(55_001);
    expect((await refresh(FIRST)).reason).toBe('refresh_reused');
    expectConnectionEnded();
  });

  it('the same for the second token of the line', async () => {
    const stolen = (await refresh(FIRST)).refresh;
    wait(HOUR);
    await refresh((await refresh(stolen)).refresh);
    expect(await refresh(stolen)).toMatchObject(LATE);
    // The first token is out of its time, and still a sign of theft.
    expect((await refresh(FIRST)).reason).toBe('refresh_reused');
    expectConnectionEnded();
  });

  it.each([
    ['revoked, not rotated', { last_used_at: null }],
    ['of another connection', { installation_id: '99999999-9999-4999-8999-999999999999' }],
    ['of another person', { user_id: '99999999-9999-4999-8999-999999999999' }],
  ])('the next token is used but %s: ends the connection', async (_n, over) => {
    const a = await refresh(FIRST);
    await refresh(a.refresh);
    Object.assign(w.db.rows('mcp_oauth_refresh_tokens')[1]!, over);
    expect((await refresh(FIRST)).reason).toBe('refresh_reused');
    expect(w.db.rows('mcp_oauth_revoked_installations')).toHaveLength(1);
  });

  it.each([
    ['used', {}, LATE],
    ['revoked, not rotated', { last_used_at: null }, { status: 400, reason: 'refresh_reused' }],
  ])('the next token is stored and %s between two reads of the repeat', async (_n, over, answer) => {
    const a = await refresh(FIRST);
    // Not stored yet when the repeat looks for it.
    const [stored] = w.db.rows('mcp_oauth_refresh_tokens').splice(1, 1);
    let ran = false;
    w.db.intercept = async (c) => {
      if (ran || c.method !== 'GET' || !c.query.includes('revoked_at=is.null')) return;
      ran = true;
      w.db.rows('mcp_oauth_refresh_tokens').push(stored!);
      expect((await refresh(a.refresh)).status).toBe(200);
      Object.assign(stored!, over);
    };
    const late = await refresh(FIRST);
    expect(late).toMatchObject(answer);
    expect(ran).toBe(true);
    if (late.status === 429) expect(liveRefresh()).toBe(1);
    else expectConnectionEnded();
  });

  /**
   * Runs the servers one step at a time; a step ends at the next database
   * request. Each turn lets one server do some steps, so a request can stay on
   * its way while others finish theirs.
   */
  async function inTurns(
    servers: Array<(pause: () => Promise<void>) => Promise<void>>,
    turns: Array<{ who: number; steps: number }>,
  ): Promise<void> {
    const paused = new Map<number, () => void>();
    let current = 0;
    let stepDone = (): void => {};
    const pause = (): Promise<void> =>
      new Promise((go) => {
        paused.set(current, go);
        stepDone();
      });
    const step = (who: number, run: () => void): Promise<void> =>
      new Promise((done) => {
        current = who;
        stepDone = done;
        run();
      });
    w.db.intercept = pause;
    const all = servers.map(() => Promise.resolve());
    for (const [i, server] of servers.entries()) {
      await step(i, () => void (all[i] = server(pause).then(() => stepDone())));
    }
    for (let t = 0; paused.size > 0; t++) {
      const { who, steps } = turns[t % turns.length]!;
      const chosen = [...paused.keys()].sort()[who % paused.size]!;
      for (let i = 0; i < steps && paused.has(chosen); i++) {
        const go = paused.get(chosen)!;
        paused.delete(chosen);
        await step(chosen, go);
      }
    }
    await Promise.all(all);
  }

  it('servers that share one store never end their connection during the burst, whatever the order', async () => {
    let late = 0;
    const turn = fc.record({ who: fc.nat(5), steps: fc.integer({ min: 1, max: 12 }) });
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 3, max: 6 }),
        fc.array(turn, { minLength: 4, maxLength: 20 }),
        async (n, turns) => {
          await newConnection();
          let store = FIRST;
          const replies: Reply[] = [];
          const server = async (pause: () => Promise<void>): Promise<void> => {
            await pause();
            const token = store;
            await pause();
            const r = await refresh(token);
            replies.push(r);
            if (r.status === 200) store = r.refresh;
          };
          await inTurns(Array(n).fill(server), turns);
          expect(replies).toHaveLength(n);
          for (const r of replies.filter((x) => x.status !== 200)) {
            expect(r).toMatchObject(LATE);
            late += 1;
          }
          expect(w.db.rows('mcp_oauth_revoked_installations')).toHaveLength(0);
          expect(liveRefresh()).toBe(1);
        },
      ),
      { numRuns: 200 },
    );
    // Otherwise this test never reached the case it is about.
    expect(late).toBeGreaterThan(0);
  }, 30_000);
});

describe('a second request finishes while the first one is about to store the next token', () => {
  /** Runs `meanwhile` right before the first insert into the refresh table. */
  function beforeStoring(meanwhile: () => Promise<void>): void {
    let ran = false;
    w.db.intercept = async (c) => {
      if (ran || c.method !== 'POST' || c.table !== 'mcp_oauth_refresh_tokens') return;
      ran = true;
      await meanwhile();
    };
  }

  it('both get the same next token, stored once', async () => {
    let second: Reply | undefined;
    beforeStoring(async () => void (second = await refresh(FIRST)));
    const first = await refresh(FIRST);
    expect([first.status, second!.status]).toEqual([200, 200]);
    expect(first.refresh).toBe(second!.refresh);
    expect(liveRefresh()).toBe(1);
    expect(await accessWorks(first.access)).toBe(true);
  });

  it('if the next token is used by then, the late one is refused and the connection stays', async () => {
    beforeStoring(async () => {
      const second = await refresh(FIRST);
      expect((await refresh(second.refresh)).status).toBe(200);
    });
    // Not invalid_grant: the client library would then delete the newest token too.
    expect(await refresh(FIRST)).toMatchObject({ status: 429, reason: 'repeat_next_used', body: { error: 'too_many_requests' } });
    expect(liveRefresh()).toBe(1);
  });

  it('if the next token was revoked by then, the late one is refused for good', async () => {
    beforeStoring(async () => {
      await refresh(FIRST);
      for (const r of w.db.rows('mcp_oauth_refresh_tokens')) r['revoked_at'] ??= new Date().toISOString();
    });
    expect(await refresh(FIRST)).toMatchObject({ status: 400, reason: 'refresh_race_lost' });
  });
});

describe('the first try failed half way', () => {
  it.each(['mcp_oauth_tokens', 'mcp_oauth_refresh_tokens'])(
    'a retry repairs a failed insert into %s',
    async (table) => {
      let failed = false;
      w.db.intercept = (c) => {
        if (failed || c.method !== 'POST' || c.table !== table) return;
        failed = true;
        return new Response('{"message":"SECRET DB TEXT"}', { status: 500 });
      };
      const first = await refresh(FIRST);
      expect(first).toMatchObject({ status: 503, reason: 'db_error' });
      expect(JSON.stringify(first.body)).not.toContain('SECRET DB TEXT');
      expect(liveRefresh()).toBe(0);
      const second = await refresh(FIRST);
      expect(second.status).toBe(200);
      expect(liveRefresh()).toBe(1);
      expect((await refresh(second.refresh)).status).toBe(200);
    },
  );

  it('retries are limited too, while the next token cannot be stored', async () => {
    w.db.intercept = (c) =>
      c.method === 'POST' && c.table === 'mcp_oauth_refresh_tokens' ? new Response('{}', { status: 500 }) : undefined;
    for (let i = 0; i <= 20; i++) expect((await refresh(FIRST)).status).toBe(503);
    expect((await refresh(FIRST)).status).toBe(429);
    expect(w.db.rows('mcp_oauth_tokens')).toHaveLength(21);
  });
});

describe('a stolen refresh token', () => {
  it('used within the window shares the owner\'s next token and is found at the next refresh', async () => {
    const owner = await refresh(FIRST);
    wait(20_000);
    const thief = await refresh(FIRST);
    expect(thief.refresh).toBe(owner.refresh);
    wait(HOUR);
    expect((await refresh(owner.refresh)).status).toBe(200);
    wait(10 * 60_000);
    expect(await refresh(thief.refresh)).toMatchObject({ status: 400, reason: 'refresh_reused' });
    expectConnectionEnded();
  });

  it('is also found when the thief was first', async () => {
    const thief = await refresh(FIRST);
    wait(DAY);
    expect((await refresh(thief.refresh)).status).toBe(200);
    expect((await refresh(FIRST)).reason).toBe('refresh_reused');
    expectConnectionEnded();
  });

  it('is found even if the owner comes back after the old token expired', async () => {
    let t = (await refresh(FIRST)).refresh;
    for (let i = 0; i < 31; i++) {
      wait(DAY);
      t = (await refresh(t)).refresh;
    }
    expect(liveRefresh()).toBe(1);
    expect((await refresh(FIRST)).reason).toBe('refresh_reused');
    expectConnectionEnded();
  });

  it('whatever the timing: never two live refresh tokens for one connection', async () => {
    const step = fc.record({
      who: fc.constantFrom('owner', 'thief'),
      waitMs: fc.constantFrom(0, 1_000, 59_000, 61_000, HOUR, DAY),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 12 }), async (steps) => {
        await newConnection();
        const holds: Record<string, string> = { owner: FIRST, thief: FIRST };
        for (const { who, waitMs } of steps) {
          wait(waitMs);
          const r = await refresh(holds[who]!);
          if (r.status === 200) holds[who] = r.refresh;
          expect(liveRefresh()).toBeLessThanOrEqual(1);
        }
      }),
      { numRuns: 100 },
    );
  }, 30_000);

  it('a 409 that is not a duplicate is a fault, not a lost race', async () => {
    w.db.intercept = (c) =>
      c.method === 'POST' && c.table === 'mcp_oauth_refresh_tokens'
        ? new Response('{"code":"23503"}', { status: 409 })
        : undefined;
    expect(await refresh(FIRST)).toMatchObject({ status: 503, reason: 'db_error' });
  });
});

describe('checks that come before a repeat is answered', () => {
  it.each([
    ['another client', { client_id: 'cursor' }, 'client_mismatch'],
    ['another server', { resource: 'https://evil.example/mcp' }, 'resource_wrong'],
  ])('%s: refused, and the connection stays', async (_n, over, reason) => {
    const a = await refresh(FIRST);
    expect(await refresh(FIRST, over)).toMatchObject({ status: 400, reason });
    expect(liveRefresh()).toBe(1);
    expect((await refresh(a.refresh)).status).toBe(200);
  });

  it('a token that expired inside the window gets no repeat', async () => {
    first()['expires_at'] = new Date(Date.now() + 5_000).toISOString();
    await refresh(FIRST);
    wait(6_000);
    expect(await refresh(FIRST)).toMatchObject({ status: 400, reason: 'refresh_reused' });
  });

  it('an unused token that is expired, or has an unreadable date, is refused', async () => {
    for (const expires_at of [new Date(Date.now() - 1).toISOString(), 'not a date']) {
      first()['expires_at'] = expires_at;
      expect(await refresh(FIRST)).toMatchObject({ status: 400, reason: 'refresh_expired' });
    }
  });
});

describe('only a normal rotation by this version can be repeated', () => {
  const now = (): string => new Date().toISOString();

  it.each([
    ['rotated by the older code', () => ({ revoked_at: now() })],
    ['revoked by an admin after an earlier use', () => ({
      revoked_at: now(),
      last_used_at: new Date(Date.now() - 1_000).toISOString(),
    })],
    ['a stamp from the future', () => {
      const at = new Date(Date.now() + 61_000).toISOString();
      return { revoked_at: at, last_used_at: at };
    }],
    ['unreadable stamps', () => ({ revoked_at: 'x', last_used_at: 'x' })],
  ])('%s: ends the connection, as before', async (_n, over) => {
    Object.assign(first(), over());
    expect(await refresh(FIRST)).toMatchObject({ status: 400, reason: 'refresh_reused' });
    expectConnectionEnded();
  });

  it('an admin revoke between read and claim: refused, no new token', async () => {
    w.db.intercept = (c) => {
      if (c.method === 'PATCH') first()['revoked_at'] ??= now();
    };
    expect(await refresh(FIRST)).toMatchObject({ status: 400, reason: 'refresh_race_lost' });
    expect(liveRefresh()).toBe(0);
    expect(w.db.rows('mcp_oauth_tokens')).toHaveLength(0);
  });
});

describe('the secret', () => {
  it.each([undefined, '', 'too-short', ' '.repeat(64)])(
    'missing or too short (%j): random tokens, and a repeat ends the connection',
    async (secret) => {
      if (secret === undefined) delete w.env.MCP_REFRESH_DERIVATION_SECRET;
      else w.env.MCP_REFRESH_DERIVATION_SECRET = secret;
      expect(hasRefreshSecret(secret)).toBe(false);
      const a = await refresh(FIRST);
      expect(a.status).toBe(200);
      expect(first()['last_used_at']).toBeNull();
      expect((await refresh(FIRST)).reason).toBe('refresh_reused');
      expectConnectionEnded();
    },
  );

  it.each([
    ['changed', 'another-secret-another-secret-000002'],
    ['removed', ''],
  ])('%s between the two tries: never a second line', async (_n, secret) => {
    await refresh(FIRST);
    w.env.MCP_REFRESH_DERIVATION_SECRET = secret;
    expect((await refresh(FIRST)).reason).toBe('refresh_reused');
    expectConnectionEnded();
  });

  it('set between the two tries: the first rotation was random, so no repeat', async () => {
    delete w.env.MCP_REFRESH_DERIVATION_SECRET;
    await refresh(FIRST);
    w.env.MCP_REFRESH_DERIVATION_SECRET = SECRET;
    expect((await refresh(FIRST)).reason).toBe('refresh_reused');
    expectConnectionEnded();
  });

  it('no table ever holds a token in plain text', async () => {
    const a = await refresh(FIRST);
    const b = await refresh(FIRST);
    const all = JSON.stringify([w.db.tables, w.db.calls]);
    for (const t of [FIRST, a.refresh, a.access, b.access]) expect(all).not.toContain(t);
  });
});

describe('tokens from the older version keep working', () => {
  it('a random refresh token rotates into a derived one', async () => {
    const a = await refresh(FIRST);
    wait(HOUR);
    const b = await refresh(a.refresh);
    expect(b.status).toBe(200);
    expect(b.refresh).not.toBe(a.refresh);
  });

  it('resource may be missing, empty, short or long; the stored audience stays short', async () => {
    let token = FIRST;
    const forms: Array<Record<string, string>> = [
      {},
      { resource: '' },
      { resource: 'https://mcp.verityskills.com' },
      { resource: 'https://mcp.verityskills.com/' },
      { resource: 'https://mcp.verityskills.com/mcp' },
    ];
    for (const over of forms) {
      const r = await refresh(token, over);
      expect(r.status).toBe(200);
      token = r.refresh;
    }
    for (const t of ['mcp_oauth_tokens', 'mcp_oauth_refresh_tokens']) {
      expect(new Set(w.db.rows(t).map((r) => r['aud_uri']))).toEqual(new Set([CANONICAL_RESOURCE_URI]));
    }
  });

  // Not server_error: for that word the official client library starts a new sign-in.
  const DOWN = { status: 503, reason: 'db_unreachable', body: { error: 'temporarily_unavailable' } };

  it.each(['GET', 'PATCH', 'POST'])('a %s that runs out of time says try again, and the token still works', async (method) => {
    w.db.intercept = (c) => {
      if (c.method === method) throw new DOMException('The operation timed out.', 'TimeoutError');
    };
    const r = await refresh(FIRST);
    expect(r).toMatchObject(DOWN);
    // A client that waited out the 60 seconds would end its own connection.
    expect(Number(r.headers['Retry-After'])).toBeLessThan(30);
    w.db.intercept = null;
    expect((await refresh(FIRST)).status).toBe(200);
  });

  it('a database that does not answer is a 5xx and changes nothing', async () => {
    w.db.intercept = () => {
      throw new Error('SECRET DB TEXT');
    };
    const r = await refresh(FIRST);
    expect(r).toMatchObject(DOWN);
    expect(JSON.stringify(r.body)).not.toContain('SECRET DB TEXT');
    w.db.intercept = null;
    expect((await refresh(FIRST)).status).toBe(200);
  });

  it.each(['', '{}', '{"message":"gateway"}', 'null', '[null]'])(
    'a read answered with 200 and %j is a fault, not an unknown token',
    async (text) => {
      w.db.intercept = () => new Response(text);
      expect(await refresh(FIRST)).toMatchObject(DOWN);
      w.db.intercept = null;
      expect((await refresh(FIRST)).status).toBe(200);
    },
  );
});
