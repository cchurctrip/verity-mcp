// The database client: how long a read may take, and that a write is never cut off.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DB_READ_TIMEOUT_MS, buildSupabaseClient } from '../src/supabase';

const ENV = { SUPABASE_URL: 'http://db.test', SUPABASE_SERVICE_ROLE_KEY: 'k' };

/** Like fetch: rejects, or breaks off the body, when the signal says so. */
const never = (init?: RequestInit): Promise<Response> =>
  new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
  });
const stalledBody = async (init?: RequestInit): Promise<Response> =>
  new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('['));
        init?.signal?.addEventListener('abort', () => c.error(init.signal!.reason));
      },
    }),
  );

afterEach(() => void vi.restoreAllMocks());

describe('a database that does not answer', () => {
  it.each([['never answers', never], ['stops in the middle of the answer', stalledBody]])(
    '%s: the read ends as a fault',
    async (_n, answer) => {
      const soon = new AbortController();
      const limit = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(soon.signal);
      setTimeout(() => soon.abort(new Error('time is up')), 20);
      const db = buildSupabaseClient(ENV, ((_u: unknown, init?: RequestInit) => answer(init)) as typeof fetch)!;
      expect((await db.select('mcp_oauth_tokens', 'token_hash=eq.x')).kind).toBe('network_error');
      expect(limit).toHaveBeenCalledWith(DB_READ_TIMEOUT_MS);
      expect(DB_READ_TIMEOUT_MS).toBe(5_000);
    },
  );

  it('writes carry no limit, because one that was cut off may still have happened', async () => {
    const signals: unknown[] = [];
    const db = buildSupabaseClient(ENV, (async (_u: unknown, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Response('[]');
    }) as typeof fetch)!;
    await db.insert('t', {});
    await db.update('t', 'a=eq.1', {});
    await db.remove('t', 'a=eq.1');
    expect(signals).toEqual([undefined, undefined, undefined]);
  });
});
