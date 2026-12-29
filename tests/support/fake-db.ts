// A stand-in for the sign-in tables, spoken to over the same HTTP dialect
// (PostgREST) as the real ones. It keeps the rules of the real database that
// the connector relies on: primary keys (409), the block on ended connections
// (migration 181 of the parent repo: 400 with SQLSTATE VR962), and filters
// that make an UPDATE match only unused rows.
//
// Not modelled: real transactions. Every request here is atomic.

type Row = Record<string, unknown>;

const PRIMARY_KEY: Record<string, string> = {
  mcp_oauth_codes: 'code_hash',
  mcp_oauth_tokens: 'token_hash',
  mcp_oauth_refresh_tokens: 'token_hash',
  mcp_oauth_revoked_installations: 'installation_id',
};

const DEFAULTS: Record<string, () => Row> = {
  mcp_oauth_codes: () => ({ installation_id: crypto.randomUUID(), used_at: null }),
  mcp_oauth_tokens: () => ({ created_at: new Date().toISOString(), last_used_at: null }),
  mcp_oauth_refresh_tokens: () => ({
    created_at: new Date().toISOString(),
    last_used_at: null,
    revoked_at: null,
  }),
  mcp_oauth_revoked_installations: () => ({ revoked_at: new Date().toISOString() }),
};

export interface DbCall {
  method: string;
  table: string;
  query: string;
  body: Row | null;
}

export class FakeDb {
  readonly tables: Record<string, Row[]> = {
    mcp_oauth_codes: [],
    mcp_oauth_tokens: [],
    mcp_oauth_refresh_tokens: [],
    mcp_oauth_revoked_installations: [],
  };
  readonly calls: DbCall[] = [];
  /** Runs before a request is answered. Return a Response to answer instead. */
  intercept: ((call: DbCall) => Response | void | Promise<Response | void>) | null = null;

  rows(table: string): Row[] {
    const t = this.tables[table];
    if (t === undefined) throw new Error(`no table ${table}`);
    return t;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return this.handle(url, init?.method ?? 'GET', typeof init?.body === 'string' ? init.body : null);
  };

  async handle(url: URL, method: string, rawBody: string | null): Promise<Response> {
    const table = url.pathname.replace('/rest/v1/', '');
    const body = rawBody === null || rawBody === '' ? null : (JSON.parse(rawBody) as Row);
    const call: DbCall = { method, table, query: url.search, body };
    this.calls.push(call);
    const instead = await this.intercept?.(call);
    if (instead) return instead;

    const matches = [...url.searchParams]
      .filter(([k]) => !['select', 'order', 'limit'].includes(k))
      .map(([col, cond]) => (r: Row) =>
        cond === 'is.null' ? r[col] === null : String(r[col]) === cond.replace(/^eq\./, ''),
      );
    const hit = this.rows(table).filter((r) => matches.every((m) => m(r)));

    if (method === 'GET') {
      const by = url.searchParams.get('order')?.replace(/\.asc$/, '');
      if (by) hit.sort((a, b) => Date.parse(String(a[by])) - Date.parse(String(b[by])));
      return json(200, hit.slice(0, Number(url.searchParams.get('limit') ?? hit.length)));
    }
    if (method === 'PATCH') {
      hit.forEach((r) => Object.assign(r, body));
      return json(200, hit);
    }
    if (method === 'DELETE') {
      this.tables[table] = this.rows(table).filter((r) => !hit.includes(r));
      return json(200, hit);
    }
    // POST
    const row: Row = { ...DEFAULTS[table]!(), ...body };
    const isToken = table === 'mcp_oauth_tokens' || table === 'mcp_oauth_refresh_tokens';
    if (isToken && this.isEnded(row['installation_id'])) {
      return json(400, { code: 'VR962', message: 'oauth installation revoked' });
    }
    const pk = PRIMARY_KEY[table]!;
    if (this.rows(table).some((r) => r[pk] === row[pk])) {
      return json(409, { code: '23505', message: `duplicate key: Key (${pk})=(${String(row[pk])})` });
    }
    this.rows(table).push(row);
    return json(201, [row]);
  }

  isEnded(installationId: unknown): boolean {
    return this.rows('mcp_oauth_revoked_installations').some(
      (r) => r['installation_id'] === installationId,
    );
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
