// Typed accessors for the four OAuth tables on the Verity Supabase project.
//
// Schema is owned by Phase 0 migrations 046/047/048 (shipped) on
// cchurctrip/verity:
//
//   mcp_oauth_clients         client_id, display_name, redirect_uris, software_id, software_version, created_at
//   mcp_oauth_codes           code_hash, client_id, user_id, redirect_uri,
//                             code_challenge, code_challenge_method, scope,
//                             resource_uri, installation_id,
//                             expires_at, used_at
//   mcp_oauth_tokens          token_hash, client_id, user_id, scope, aud_uri,
//                             installation_id, expires_at, created_at,
//                             last_used_at
//   mcp_oauth_refresh_tokens  token_hash, client_id, user_id, scope, aud_uri,
//                             installation_id, expires_at, created_at,
//                             last_used_at, revoked_at
//
// Every helper here returns a discriminated-union result so the caller
// (src/oauth-token.ts) can exhaustively switch on the outcome and map to the
// right OAuth error code. The SupabaseClient layer surfaces network errors
// as a distinct kind so the caller can return 503 rather than 400/401 when
// the DB is unreachable.

import type { SupabaseClient, SupabaseResult } from './supabase';

export interface OauthCodeRow {
  code_hash: string;
  client_id: string;
  user_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  scope: string;
  resource_uri: string;
  installation_id: string;
  expires_at: string;
  used_at: string | null;
}

export interface OauthTokenRow {
  token_hash: string;
  client_id: string;
  user_id: string;
  scope: string;
  aud_uri: string;
  installation_id: string;
  expires_at: string;
  created_at: string;
  last_used_at: string | null;
}

export interface OauthRefreshTokenRow {
  token_hash: string;
  client_id: string;
  user_id: string;
  scope: string;
  aud_uri: string;
  installation_id: string;
  expires_at: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

/**
 * Lookup an authorization code by its sha256(raw_code) hash. Returns the
 * row, or null if no row matches.
 */
export async function findCodeByHash(
  db: SupabaseClient,
  codeHash: string,
): Promise<SupabaseResult<OauthCodeRow>> {
  return db.select<OauthCodeRow>(
    'mcp_oauth_codes',
    `code_hash=eq.${encodeURIComponent(codeHash)}`,
  );
}

/**
 * Atomically mark a code row as used IFF it is currently unused. The
 * `used_at=is.null` filter makes the UPDATE a compare-and-set: PostgREST
 * generates `UPDATE ... WHERE code_hash = ? AND used_at IS NULL`, so two
 * concurrent /oauth/token requests with the same code can only have ONE
 * succeed; the loser sees an empty `rows` array and the caller treats that
 * as a redemption race + denies the second pair.
 *
 * Caller MUST check `rows.length === 1` to confirm it won the race.
 * Without this guard, two isolates racing the same code would both pass
 * the application-layer `row.used_at === null` check (snapshot reads),
 * both call markCodeUsed, and both mint a token pair (Bugbot HIGH on PR #17).
 */
export async function markCodeUsedIfUnused(
  db: SupabaseClient,
  codeHash: string,
  usedAtIso: string,
): Promise<SupabaseResult<OauthCodeRow>> {
  return db.update<OauthCodeRow>(
    'mcp_oauth_codes',
    `code_hash=eq.${encodeURIComponent(codeHash)}&used_at=is.null`,
    { used_at: usedAtIso },
  );
}

/**
 * Insert a new access-token row. Caller pre-hashes the raw token.
 */
export async function insertAccessToken(
  db: SupabaseClient,
  row: Omit<OauthTokenRow, 'created_at' | 'last_used_at'>,
): Promise<SupabaseResult<OauthTokenRow>> {
  return db.insert<OauthTokenRow>('mcp_oauth_tokens', row);
}

/**
 * Insert a new refresh-token row. Caller pre-hashes the raw token.
 */
export async function insertRefreshToken(
  db: SupabaseClient,
  row: Omit<OauthRefreshTokenRow, 'created_at' | 'last_used_at' | 'revoked_at'>,
): Promise<SupabaseResult<OauthRefreshTokenRow>> {
  return db.insert<OauthRefreshTokenRow>('mcp_oauth_refresh_tokens', row);
}

/**
 * Lookup an access-token row by hash. Returns the row, or null if no row
 * matches. Caller checks expires_at and aud_uri.
 */
export async function findAccessTokenByHash(
  db: SupabaseClient,
  tokenHash: string,
): Promise<SupabaseResult<OauthTokenRow>> {
  return db.select<OauthTokenRow>(
    'mcp_oauth_tokens',
    `token_hash=eq.${encodeURIComponent(tokenHash)}`,
  );
}

/**
 * Lookup a refresh-token row by hash.
 */
export async function findRefreshTokenByHash(
  db: SupabaseClient,
  tokenHash: string,
): Promise<SupabaseResult<OauthRefreshTokenRow>> {
  return db.select<OauthRefreshTokenRow>(
    'mcp_oauth_refresh_tokens',
    `token_hash=eq.${encodeURIComponent(tokenHash)}`,
  );
}

/**
 * Hard-delete a refresh-token row by hash. Used during refresh rotation: the
 * presented refresh token is consumed (deleted) and a fresh one is issued.
 * Returns the deleted rows so the caller can confirm exactly one row was
 * removed.
 */
export async function deleteRefreshToken(
  db: SupabaseClient,
  tokenHash: string,
): Promise<SupabaseResult<OauthRefreshTokenRow>> {
  return db.remove<OauthRefreshTokenRow>(
    'mcp_oauth_refresh_tokens',
    `token_hash=eq.${encodeURIComponent(tokenHash)}`,
  );
}

/**
 * Atomic claim-via-revoke on a refresh-token row. Single-statement UPDATE
 * setting revoked_at, scoped by token_hash AND revoked_at=is.null. Returns
 * the updated rows so the caller can verify it won the race.
 *
 * Two concurrent refresh-token grants presenting the same token can both
 * see the row as non-revoked in their snapshot SELECT; without an atomic
 * claim, both would proceed to mintTokenPair and emit two pairs against
 * one stolen refresh. PostgREST UPDATE with `Prefer: return=representation`
 * returns the updated rows, giving us a compare-and-claim via the filter.
 * Loser sees 0 rows and aborts.
 *
 * UPDATE instead of DELETE is the iter-5 fix for the refresh-family revoke
 * gap: leaving the row in place (with revoked_at set) means a subsequent
 * replay of the same token (an RFC 6819 §5.2.2.3 reuse-detection signal)
 * lands at the revoked-row branch in handleRefreshTokenGrant, which fires
 * `revokeInstallationFamily`. A hard-DELETE rotation would leave the
 * replay returning "not recognized" with no family revoke. A periodic
 * cleanup cron on revoked_at + age is a follow-up issue.
 */
export async function claimRefreshTokenForRotation(
  db: SupabaseClient,
  tokenHash: string,
  revokedAtIso: string,
  repeatable: boolean = false,
): Promise<SupabaseResult<OauthRefreshTokenRow>> {
  return db.update<OauthRefreshTokenRow>(
    'mcp_oauth_refresh_tokens',
    `token_hash=eq.${encodeURIComponent(tokenHash)}&revoked_at=is.null`,
    // Both stamps with one time mark a rotation whose next token was derived,
    // so a repeat can be answered. An admin revoke, a deletion for reuse and
    // the older code set revoked_at alone, and never get a repeat.
    repeatable
      ? { revoked_at: revokedAtIso, last_used_at: revokedAtIso }
      : { revoked_at: revokedAtIso },
  );
}

/**
 * The first refresh token of one connection, so the time of its sign-in.
 * Rotation keeps every row. A clean-up job must keep this one.
 */
export async function findOldestRefreshToken(
  db: SupabaseClient,
  installationId: string,
): Promise<SupabaseResult<Pick<OauthRefreshTokenRow, 'created_at'>>> {
  return db.select<Pick<OauthRefreshTokenRow, 'created_at'>>(
    'mcp_oauth_refresh_tokens',
    `installation_id=eq.${encodeURIComponent(installationId)}&order=created_at.asc&limit=1`,
    'created_at',
  );
}

/** Refresh tokens of one connection that still work. */
export async function findLiveRefreshTokens(
  db: SupabaseClient,
  installationId: string,
): Promise<SupabaseResult<OauthRefreshTokenRow>> {
  return db.select<OauthRefreshTokenRow>(
    'mcp_oauth_refresh_tokens',
    `installation_id=eq.${encodeURIComponent(installationId)}&revoked_at=is.null`,
  );
}

/** What each step of a deletion answered. No database text: these go into a log line. */
export type RevokeStep = 'ok' | 'network' | `http_${number}`;
export interface RevokeOutcome {
  fence: RevokeStep;
  access: RevokeStep;
  refresh: RevokeStep;
}

/**
 * Ends one connection: used when a refresh token or a sign-in code is used
 * twice (RFC 6819 §5.2.2.3).
 *
 * Order matters:
 *   1. Record the connection in mcp_oauth_revoked_installations. A trigger in
 *      the database refuses any token stored after this row is committed. An
 *      insert running at the same moment can still get through; see the
 *      follow-up (B6).
 *   2. Delete the access tokens (they have no revoked_at; a missing row reads
 *      as 401).
 *   3. Mark the refresh tokens as revoked, and keep the rows.
 *
 * A failed step never stops the next one. A later sign-in gets a new
 * installation id, so the person can connect again at once.
 */
export async function revokeInstallationFamily(
  db: SupabaseClient,
  installationId: string,
  userId: string,
  revokedAtIso: string,
): Promise<RevokeOutcome> {
  const filter = `installation_id=eq.${encodeURIComponent(installationId)}`;

  const fence = await db.insert('mcp_oauth_revoked_installations', {
    installation_id: installationId,
    user_id: userId,
  });
  const access = await db.remove<OauthTokenRow>('mcp_oauth_tokens', filter);
  const refresh = await db.update<OauthRefreshTokenRow>(
    'mcp_oauth_refresh_tokens',
    `${filter}&revoked_at=is.null`,
    { revoked_at: revokedAtIso },
  );

  return {
    // A duplicate means the row is there already, which is what we want.
    fence: isDuplicateRow(fence) ? 'ok' : step(fence),
    access: step(access),
    refresh: step(refresh),
  };
}

/**
 * True when an insert failed because the row exists (SQLSTATE 23505). The
 * status alone does not say so: PostgREST also answers 409 for a missing
 * foreign key (23503), and then nothing was stored.
 */
export function isDuplicateRow(result: SupabaseResult<unknown>): boolean {
  return result.kind === 'http_error' && result.status === 409 && sqlState(result.body) === '23505';
}

/** The SQLSTATE in a PostgREST error body, or null. */
export function sqlState(body: string): string | null {
  try {
    const code = (JSON.parse(body) as { code?: unknown } | null)?.code;
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  }
}

function step(result: SupabaseResult<unknown>): RevokeStep {
  if (result.kind === 'ok') return 'ok';
  return result.kind === 'http_error' ? `http_${result.status}` : 'network';
}
