// POST /oauth/token endpoint for VRT-166 Phase 1.
//
// Grants supported (RFC 6749 §4.1, §6):
//   - authorization_code: exchange a one-time code + PKCE verifier for an
//     access token (1h) + refresh token (30d). Audience-bound per RFC 8707.
//   - refresh_token:      rotate the refresh token; mint a fresh access +
//     refresh pair sharing the same `installation_id`. RFC 6819 §5.2.2.3
//     family-revocation on replay.
//
// Request shapes (RFC 6749 §3.2):
//   - Content-Type: application/x-www-form-urlencoded (canonical)
//   - Content-Type: application/json also tolerated for client resilience.
//
// Response shape (RFC 6749 §5.1):
//   { access_token, token_type: "Bearer", expires_in, refresh_token, scope }
//
// Error shape (RFC 6749 §5.2):
//   { error: "<code>", error_description?: "<human>" }
//   With HTTP 400 for invalid_request / invalid_grant / invalid_client /
//   invalid_target / unsupported_grant_type, and HTTP 429 for rate limit,
//   HTTP 503 for kill switch / oauth_misconfigured / any database fault.
//
// PKCE (RFC 7636): only S256 is supported. plain is explicitly NOT supported
// (downgrade attack class). Mismatch returns invalid_grant.
//
// Token format: vto_<32-byte-base62> for access tokens, opaque random base62
// suffix for refresh tokens. Both stored as SHA-256 hex hashes. Raw tokens
// never touch the DB (mirrors the vtk_* posture in cchurctrip/verity
// lib/apiKeyAuth.ts).
//
// Token passthrough (parent spec line 387): tokens issued here never get
// forwarded to upstream. The Worker's tools/call path validates the OAuth
// bearer, resolves to user_id, then forwards `x-verity-user-id: <uuid>` to
// the upstream skill routes. NEVER `x-verity-key: vto_*`.

import {
  deriveNextRefreshToken,
  randomTokenSuffix,
  sha256Hex,
  verifyPkceS256,
} from './oauth-crypto';
import { connectionMark, type OauthReason } from './oauth-log';
import {
  CANONICAL_RESOURCE_URI,
  isCanonicalEquivalentResource,
  isCanonicalResourceUri,
} from './oauth-canonical';
import { noteRepeatForRefreshToken, noteRequestForCode } from './oauth-rate-limit';
import {
  OAUTH_MISCONFIGURED_BODY,
  buildSupabaseClient,
  type SupabaseEnv,
} from './supabase';
import {
  claimRefreshTokenForRotation,
  findCodeByHash,
  findLiveRefreshTokens,
  findOldestRefreshToken,
  findRefreshTokenByHash,
  insertAccessToken,
  insertRefreshToken,
  isDuplicateRow,
  markCodeUsedIfUnused,
  revokeInstallationFamily,
  sqlState,
  type OauthRefreshTokenRow,
  type RevokeOutcome,
} from './oauth-store';

export interface OauthTokenEnv extends SupabaseEnv {
  MCP_OAUTH_KILL_SWITCH?: string;
  /**
   * Worker secret for deriveNextRefreshToken(). At least 32 characters. Used
   * for nothing else. Missing or shorter: a repeated refresh token ends the
   * connection, so do not deploy without it.
   */
  MCP_REFRESH_DERIVATION_SECRET?: string;
}

/** How long after a rotation the same refresh token may be sent again. */
export const REFRESH_REPEAT_WINDOW_MS = 60_000;

/**
 * How long a connection may live, counted from the sign-in, however often it
 * is refreshed. Then the person signs in again. Without it, a thief whom
 * nobody notices could go on without end. The number is the owner's decision.
 */
export const CONNECTION_MAX_AGE_DAYS = 365;
const CONNECTION_MAX_AGE_MS = CONNECTION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

type Db = NonNullable<ReturnType<typeof buildSupabaseClient>>;

export const ACCESS_TOKEN_TTL_SECONDS = 3600;
const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30;
const ACCESS_TOKEN_PREFIX = 'vto_';

export interface OauthTokenResponse {
  body: Record<string, unknown>;
  status: number;
  headers?: Record<string, string>;
  /** Why, from a fixed list. For the log line; never sent to the client. */
  reason: OauthReason;
  /** connectionMark() of a connection with a repeated token. For the log line only. */
  connection?: string;
  /** The parsed request, for the log line. Holds secrets: log only cleaned parts. */
  params?: Record<string, string>;
}

/**
 * Top-level handler. Parses the body, dispatches by grant_type, returns the
 * RFC 6749 §5.1 success or §5.2 error envelope. The caller wraps in a
 * Response and adds CORS headers.
 */
export async function handleOauthToken(
  req: Request,
  env: OauthTokenEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<OauthTokenResponse> {
  if (env.MCP_OAUTH_KILL_SWITCH === 'on') {
    return {
      body: {
        error: 'temporarily_unavailable',
        error_description: 'OAuth temporarily disabled by operator.',
      },
      status: 503,
      headers: { 'Retry-After': '60' },
      reason: 'killed',
    };
  }

  const db = buildSupabaseClient(env, fetchImpl);
  if (db === null) {
    return {
      body: OAUTH_MISCONFIGURED_BODY as unknown as Record<string, unknown>,
      status: 503,
      headers: { 'Retry-After': '60' },
      reason: 'misconfigured',
    };
  }

  let params: Record<string, string>;
  try {
    params = await parseTokenRequestBody(req);
  } catch (err) {
    return errorResponse(
      'invalid_request',
      err instanceof Error ? err.message : 'malformed body',
      400,
      'body_malformed',
    );
  }

  return { ...(await handleParsedRequest(params, env, db)), params };
}

async function handleParsedRequest(
  params: Record<string, string>,
  env: OauthTokenEnv,
  db: Db,
): Promise<OauthTokenResponse> {
  const clientSecret = params['client_secret'];
  if (typeof clientSecret === 'string' && clientSecret.length > 0) {
    // Arch review Q4: we are a public-client server (PKCE). Reject any
    // non-empty client_secret with invalid_client so a misconfigured client
    // gets a loud signal rather than a silent partial-auth scenario.
    return errorResponse(
      'invalid_client',
      'This token endpoint serves public clients with PKCE. Do not send client_secret.',
      400,
      'client_secret_sent',
    );
  }

  const grantType = params['grant_type'];
  if (grantType === 'authorization_code') {
    return handleAuthorizationCodeGrant(params, db);
  }
  if (grantType === 'refresh_token') {
    return handleRefreshTokenGrant(params, db, env.MCP_REFRESH_DERIVATION_SECRET);
  }
  return errorResponse(
    'unsupported_grant_type',
    `Supported grants: authorization_code, refresh_token. Received: ${grantType ?? '(missing)'}`,
    400,
    'grant_unsupported',
  );
}

/**
 * Parse the token-request body. Accepts both application/x-www-form-urlencoded
 * (canonical per RFC 6749 §3.2) and application/json (resilience). Returns
 * a flat string→string map; non-string values in JSON bodies are rejected
 * with invalid_request so a JSON-typed code or number cannot bypass the
 * string-comparison validators downstream.
 */
async function parseTokenRequestBody(req: Request): Promise<Record<string, string>> {
  const ct = req.headers.get('content-type') ?? '';
  // The full content-type string may carry parameters (charset, boundary).
  // Match on the bare type/subtype.
  const lowerCt = ct.split(';')[0]?.trim().toLowerCase() ?? '';

  if (lowerCt === 'application/x-www-form-urlencoded') {
    const text = await req.text();
    const out: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(text).entries()) {
      out[k] = v;
    }
    return out;
  }

  if (lowerCt === 'application/json' || lowerCt === '') {
    let parsed: unknown;
    try {
      parsed = await req.json();
    } catch (err) {
      throw new Error(
        `body parse failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('body must be a JSON object or form-urlencoded');
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== 'string') {
        throw new Error(`field "${k}" must be a string`);
      }
      out[k] = v;
    }
    return out;
  }

  throw new Error(`unsupported content-type: ${lowerCt}`);
}

/**
 * authorization_code grant: validate the code, PKCE, redirect_uri, resource,
 * client_id; mint access + refresh tokens; mark the code used.
 */
async function handleAuthorizationCodeGrant(
  params: Record<string, string>,
  db: Db,
): Promise<OauthTokenResponse> {
  const code = params['code'];
  const codeVerifier = params['code_verifier'];
  const redirectUri = params['redirect_uri'];
  const resource = params['resource'];
  const clientId = params['client_id'];

  if (typeof code !== 'string' || code.length === 0) {
    return errorResponse('invalid_request', 'code is required', 400, 'code_missing');
  }
  if (typeof codeVerifier !== 'string' || codeVerifier.length === 0) {
    return errorResponse('invalid_request', 'code_verifier is required (PKCE)', 400, 'verifier_missing');
  }
  if (typeof redirectUri !== 'string' || redirectUri.length === 0) {
    return errorResponse('invalid_request', 'redirect_uri is required', 400, 'redirect_missing');
  }
  if (typeof clientId !== 'string' || clientId.length === 0) {
    return errorResponse('invalid_request', 'client_id is required', 400, 'client_missing');
  }

  // Per-code rate limit BEFORE DB work so a flood of requests on one code
  // does not stress the DB. Hash the raw code first so the rate-limit map
  // never holds plaintext code values.
  const codeHash = await sha256Hex(code);
  if (noteRequestForCode(codeHash)) {
    return errorResponse('rate_limited', 'Too many requests for this code.', 429, 'code_rate_limited', {
      'Retry-After': '60',
    });
  }

  // Audience-canonical-form check on the request resource. Mismatch is
  // invalid_target per RFC 8707 §3. We accept any canonical-equivalent
  // form here (notably the trailing-slash variant the WHATWG URL parser
  // hands back to spec-conformant clients like mcp-remote, the official
  // @modelcontextprotocol/sdk, and Claude Desktop) and normalize to the
  // canonical constant for downstream byte-equality compares. The
  // stored row.resource_uri is re-checked with the STRICT
  // isCanonicalResourceUri below to keep audience binding tight at the
  // storage boundary.
  //
  // A missing `resource` is not an error: the code is already bound to one
  // resource, and that one is used. Only a wrong value is refused.
  if (namesAnotherResource(resource)) return wrongResource();

  const codeResult = await findCodeByHash(db, codeHash);
  if (codeResult.kind !== 'ok') return storageFault(codeResult);
  if (codeResult.rows.length === 0) {
    return errorResponse('invalid_grant', 'authorization code not recognized', 400, 'code_unknown');
  }

  const row = codeResult.rows[0]!;

  // Defense in depth (spec line 26): if the code was already used, revoke
  // every token whose installation_id matches THIS code. The legitimate
  // client's tokens get torched too, surfacing the breach loudly.
  // Awaited (iter-5: silent-failure review) so a partial-revoke lastError
  // is logged before the response goes out. Adds a single DB round-trip
  // to the unhappy path; correctness wins over latency on a replay.
  if (row.used_at !== null) {
    await endConnection(db, 'authorization_code_replay', row);
    return errorResponse('invalid_grant', 'authorization code already used', 400, 'code_reused');
  }
  if (isExpired(row.expires_at)) {
    return errorResponse('invalid_grant', 'authorization code expired', 400, 'code_expired');
  }
  if (row.client_id !== clientId) {
    return errorResponse('invalid_grant', 'client_id does not match code', 400, 'client_mismatch');
  }
  if (row.redirect_uri !== redirectUri) {
    return errorResponse('invalid_grant', 'redirect_uri does not match code', 400, 'redirect_mismatch');
  }
  // RFC 8707 binding: the request resource MUST equal the stored
  // resource_uri. We enforce this through canonical-form equivalence (both
  // sides canonicalize to the constant CANONICAL_RESOURCE_URI). The
  // request was already canonical-checked above; verifying the stored
  // value also passes the canonical check makes the two sides
  // functionally equal even if they differ on case / port / trailing-slash
  // (Bugbot findings #2 + #3 on PR #17). Equivalent canonical values
  // produce equivalent issued tokens; mixed-form storage cannot lead to
  // mint-then-reject-at-mcp loops because the issued token's aud_uri
  // ALSO canonical-checks at validation time (see src/upstream.ts).
  if (!isCanonicalResourceUri(row.resource_uri)) {
    return errorResponse(
      'invalid_target',
      'stored resource_uri is not canonical',
      400,
      'stored_audience_wrong',
    );
  }
  if (row.code_challenge_method !== 'S256') {
    // Phase 0 migration's CHECK constraint should make this unreachable, but
    // we re-check at the application layer in case schema drift ever lands.
    return errorResponse(
      'invalid_grant',
      'unsupported code_challenge_method on stored code',
      400,
      'code_method_unsupported',
    );
  }

  // PKCE verification: base64url(sha256(code_verifier)) === stored code_challenge.
  // Constant-time string compare inside verifyPkceS256.
  const pkceOk = await verifyPkceS256(codeVerifier, row.code_challenge);
  if (!pkceOk) {
    return errorResponse('invalid_grant', 'PKCE verification failed', 400, 'pkce_mismatch');
  }

  // Compare-and-set: stamp used_at IFF it is still null. PostgREST translates
  // this to a single UPDATE with WHERE used_at IS NULL, which is atomic at
  // the row level. If two concurrent requests with the same code race past
  // the application-layer row.used_at === null snapshot check above, only
  // one of them will see a 1-row update; the loser sees 0 rows and we deny
  // the second pair. Without this guard both isolates would mint a token
  // pair for the same code (Bugbot HIGH on PR #17).
  const nowIso = new Date().toISOString();
  const usedMark = await markCodeUsedIfUnused(db, codeHash, nowIso);
  if (usedMark.kind !== 'ok') return storageFault(usedMark);
  if (usedMark.rows.length === 0) {
    // The race loser. The winning request will mint tokens; this request
    // must not. Treat as invalid_grant from the caller's perspective.
    return errorResponse('invalid_grant', 'authorization code already used', 400, 'code_race_lost');
  }

  // Normalize the audience binding to the canonical constant before minting.
  // The stored row.resource_uri already passed isCanonicalResourceUri above,
  // so it is functionally equivalent to CANONICAL_RESOURCE_URI; storing the
  // constant verbatim closes the iter-4 Bugbot drift where the resource-
  // server check at src/upstream.ts compares the stored aud_uri to the
  // constant via canonical-form equivalence (now the strings always match
  // byte-for-byte too).
  const grant = {
    clientId: row.client_id,
    userId: row.user_id,
    scope: row.scope,
    audUri: CANONICAL_RESOURCE_URI,
    installationId: row.installation_id,
  };
  return mintTokenPair(db, grant, Date.now() + CONNECTION_MAX_AGE_MS);
}

/**
 * refresh_token grant.
 *
 * Every refresh token works once and is then replaced (rotation). A second
 * use is the sign that somebody stole one, and ends the connection (RFC 6819
 * §5.2.2.3).
 *
 * One exception, because honest clients also send a token twice (the reply
 * got lost, or two servers of one cloud refresh together): within
 * REFRESH_REPEAT_WINDOW_MS the repeat gets the SAME next token. It never gets
 * a token of its own. So there is always one line of tokens, and a thief who
 * took part in it is found when that one next token is used twice.
 *
 * If the next token was itself used by then, the repeat gets nothing, and the
 * connection ends only when the repeat comes after REFRESH_REPEAT_WINDOW_MS.
 * This postpones the detection of a thief on purpose: see "Repeated refresh
 * tokens" in THREAT_MODEL.md before you change it.
 *
 * The order of the checks is part of the protection: the address, the client,
 * the audience and the expiry are checked before a repeat is answered.
 */
async function handleRefreshTokenGrant(
  params: Record<string, string>,
  db: Db,
  secret: string | undefined,
): Promise<OauthTokenResponse> {
  const refreshToken = params['refresh_token'];
  const resource = params['resource'];
  const clientId = params['client_id'];

  if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
    return errorResponse('invalid_request', 'refresh_token is required', 400, 'refresh_missing');
  }
  // A missing `resource` means the one this token is bound to. See the
  // authorization_code grant.
  if (namesAnotherResource(resource)) return wrongResource();
  if (typeof clientId !== 'string' || clientId.length === 0) {
    return errorResponse('invalid_request', 'client_id is required', 400, 'client_missing');
  }

  const refreshHash = await sha256Hex(refreshToken);
  const lookup = await findRefreshTokenByHash(db, refreshHash);
  if (lookup.kind !== 'ok') return storageFault(lookup);
  const row = lookup.rows[0];
  if (row === undefined) {
    // Without the row we do not know the connection, so there is nothing to end.
    return errorResponse('invalid_grant', 'refresh token not recognized', 400, 'refresh_unknown');
  }

  // Wrong client: refuse and change nothing.
  if (row.client_id !== clientId) {
    return errorResponse(
      'invalid_grant',
      'client_id does not match refresh token',
      400,
      'client_mismatch',
    );
  }
  // Before the expiry, because an expired token can end the connection.
  if (!isCanonicalResourceUri(row.aud_uri)) {
    return errorResponse(
      'invalid_target',
      'stored refresh aud_uri is not canonical',
      400,
      'stored_audience_wrong',
    );
  }
  if (isExpired(row.expires_at)) {
    // Used AND expired is still a second use. Without this, a customer who
    // comes back after 30 days would not expose a thief who kept refreshing.
    if (row.revoked_at !== null) return refuseReuse(db, row);
    return errorResponse('invalid_grant', 'refresh token expired', 400, 'refresh_expired');
  }

  const next = await deriveNextRefreshToken(
    secret,
    refreshToken,
    row.installation_id,
    row.created_at,
  );
  if (row.revoked_at !== null) return answerRepeat(db, row, next);

  // After the reuse checks, so that a second use still ends the connection.
  // Before the claim, so that a fault here changes nothing.
  const endsAtMs = await connectionEnd(db, row);
  if (typeof endsAtMs !== 'number') return endsAtMs;
  if (endsAtMs <= Date.now()) {
    return errorResponse(
      'invalid_grant',
      'this connection is too old; connect again to continue',
      400,
      'connection_too_old',
    );
  }

  // Claim the token with one UPDATE that only matches an unused row. Of two
  // requests at the same moment exactly one gets a row back. The row stays,
  // so that a later second use is recognized.
  const claim = await claimRefreshTokenForRotation(
    db,
    refreshHash,
    new Date().toISOString(),
    next !== null,
  );
  if (claim.kind !== 'ok') return storageFault(claim);
  if (claim.rows.length === 0) {
    // Somebody else used or revoked it after our read. Read again to see
    // which, and treat a normal rotation as the repeat it is.
    if (next === null) return raceLost();
    const again = await findRefreshTokenByHash(db, refreshHash);
    if (again.kind !== 'ok') return storageFault(again);
    const now = again.rows[0];
    if (now === undefined || !isRepeatableRotation(now)) return raceLost();
    return answerRepeat(db, now, next);
  }

  return mintTokenPair(db, grantOf(row), endsAtMs, next);
}

/**
 * A refresh token that was used before. It gets the same next token again, or
 * a refusal that changes nothing, or its connection ends.
 */
async function answerRepeat(
  db: Db,
  row: OauthRefreshTokenRow,
  next: string | null,
): Promise<OauthTokenResponse> {
  if (next === null || !isRepeatableRotation(row)) return refuseReuse(db, row);

  const found = await findRefreshTokenByHash(db, await sha256Hex(next));
  if (found.kind !== 'ok') return storageFault(found);
  const successor = found.rows[0];

  if (successor !== undefined) {
    if (!sameConnection(successor, row)) return refuseReuse(db, row);
    if (successor.revoked_at !== null) {
      return isRepeatableRotation(successor) ? nextAlreadyUsed(row.installation_id) : refuseReuse(db, row);
    }
    if (noteRepeatForRefreshToken(row.token_hash)) return tooManyRepeats();
    const access = await mintAccessToken(db, grantOf(row));
    if (typeof access !== 'string') return access;
    return tokenReply(access, next, row.scope, 'repeat_answered');
  }

  // The first try claimed the token but its next one is not stored: it
  // failed on the way, or it is still running. Storing it here is safe,
  // because both would store the same value. But if this connection has
  // another live refresh token, the next one was made with another secret,
  // and storing a second would open a second line.
  const live = await findLiveRefreshTokens(db, row.installation_id);
  if (live.kind !== 'ok') return storageFault(live);
  const nextHash = await sha256Hex(next);
  if (live.rows.some((r) => r.token_hash !== nextHash)) {
    // Or the next token was stored and used between our two reads.
    const again = await findRefreshTokenByHash(db, nextHash);
    if (again.kind !== 'ok') return storageFault(again);
    const now = again.rows[0];
    return now !== undefined && isRepeatableRotation(now)
      ? nextAlreadyUsed(row.installation_id)
      : refuseReuse(db, row);
  }
  if (noteRepeatForRefreshToken(row.token_hash)) return tooManyRepeats();
  const endsAtMs = await connectionEnd(db, row);
  if (typeof endsAtMs !== 'number') return endsAtMs;
  return mintTokenPair(db, grantOf(row), endsAtMs, next, 'repeat_answered');
}

/** When this connection ends for good, in ms, or the fault that hid it. */
async function connectionEnd(db: Db, row: OauthRefreshTokenRow): Promise<number | OauthTokenResponse> {
  const oldest = await findOldestRefreshToken(db, row.installation_id);
  if (oldest.kind !== 'ok') return storageFault(oldest);
  const signedInMs = Date.parse((oldest.rows[0] ?? row).created_at);
  // Every row has a date. Without one the answer is broken, not the connection.
  if (Number.isNaN(signedInMs)) return storageFault({ kind: 'network_error' });
  return signedInMs + CONNECTION_MAX_AGE_MS;
}

/** Rotated by this version, with a derived next token, a moment ago. */
function isRepeatableRotation(row: OauthRefreshTokenRow): boolean {
  if (row.revoked_at === null || row.last_used_at === null) return false;
  const revokedMs = Date.parse(row.revoked_at);
  // One stamp for both columns is the mark of a rotation. NaN never matches.
  if (revokedMs !== Date.parse(row.last_used_at)) return false;
  return Math.abs(Date.now() - revokedMs) <= REFRESH_REPEAT_WINDOW_MS;
}

function sameConnection(a: OauthRefreshTokenRow, b: OauthRefreshTokenRow): boolean {
  return (
    a.installation_id === b.installation_id &&
    a.client_id === b.client_id &&
    a.user_id === b.user_id
  );
}

async function refuseReuse(db: Db, row: OauthRefreshTokenRow): Promise<OauthTokenResponse> {
  await endConnection(db, 'refresh_token_replay', row);
  return {
    ...errorResponse('invalid_grant', 'refresh token revoked', 400, 'refresh_reused'),
    connection: await connectionMark(row.installation_id),
  };
}

/**
 * Refuses, and leaves the connection alone. No `Retry-After`: a client that
 * waits past the 60 seconds and then sends the token again ends its own
 * connection.
 */
function tooManyRepeats(): OauthTokenResponse {
  return errorResponse(
    // The official client library knows this word and keeps its tokens. For an
    // unknown word it starts a new sign-in.
    'too_many_requests',
    'Too many requests with this refresh token. Use the newest one.',
    429,
    'repeat_rate_limited',
  );
}

/**
 * The token that follows was itself used a moment ago, by a normal rotation:
 * several servers refreshed close together and this request is late. No token
 * and no end of the connection. A thief can cause the same picture, so the
 * reason is always logged, with the mark of the connection. No `Retry-After`,
 * as in tooManyRepeats().
 */
async function nextAlreadyUsed(installationId: string): Promise<OauthTokenResponse> {
  return {
    ...errorResponse(
      'too_many_requests',
      'This refresh token was already replaced. Use the newest one.',
      429,
      'repeat_next_used',
    ),
    connection: await connectionMark(installationId),
  };
}

function raceLost(): OauthTokenResponse {
  return errorResponse(
    'invalid_grant',
    'refresh token already consumed or revoked',
    400,
    'refresh_race_lost',
  );
}

interface Grant {
  clientId: string;
  userId: string;
  scope: string;
  audUri: string;
  installationId: string;
}

// The audience is always stored as the canonical constant. The row passed
// isCanonicalResourceUri before we get here.
function grantOf(row: OauthRefreshTokenRow): Grant {
  return {
    clientId: row.client_id,
    userId: row.user_id,
    scope: row.scope,
    audUri: CANONICAL_RESOURCE_URI,
    installationId: row.installation_id,
  };
}

/** Stores a new access token and returns it, or the refusal. */
async function mintAccessToken(db: Db, grant: Grant): Promise<string | OauthTokenResponse> {
  const accessToken = `${ACCESS_TOKEN_PREFIX}${randomTokenSuffix(32)}`;
  const inserted = await insertAccessToken(db, {
    token_hash: await sha256Hex(accessToken),
    client_id: grant.clientId,
    user_id: grant.userId,
    scope: grant.scope,
    aud_uri: grant.audUri,
    installation_id: grant.installationId,
    expires_at: new Date(Date.now() + ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString(),
  });
  if (inserted.kind === 'ok') return accessToken;
  return isFencedInstallation(inserted) ? fencedGrant() : storageFault(inserted);
}

/**
 * Stores and returns a new access token and refresh token of one connection.
 * The refresh token never outlives `endsAtMs`, the last day of the connection.
 * `derived` is the refresh token to store; null means a random one (first
 * sign-in, or no secret).
 */
async function mintTokenPair(
  db: Db,
  grant: Grant,
  endsAtMs: number,
  derived: string | null = null,
  reason: OauthReason = 'ok',
): Promise<OauthTokenResponse> {
  const access = await mintAccessToken(db, grant);
  if (typeof access !== 'string') return access;

  const refreshToken = derived ?? randomTokenSuffix(32);
  const refreshHash = await sha256Hex(refreshToken);
  const inserted = await insertRefreshToken(db, {
    token_hash: refreshHash,
    client_id: grant.clientId,
    user_id: grant.userId,
    scope: grant.scope,
    aud_uri: grant.audUri,
    installation_id: grant.installationId,
    expires_at: new Date(
      Math.min(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000, endsAtMs),
    ).toISOString(),
  });
  if (inserted.kind !== 'ok') {
    // The access row may already exist; it is never returned, and the admin revoke's second pass removes it.
    if (isFencedInstallation(inserted)) return fencedGrant();
    // Two requests with one refresh token store the same next token. The
    // second insert hits the primary key: the token is there, as wanted.
    const storedByTwin = derived !== null && isDuplicateRow(inserted);
    if (!storedByTwin) return storageFault(inserted);
    const twin = await findRefreshTokenByHash(db, refreshHash);
    if (twin.kind !== 'ok') return storageFault(twin);
    const stored = twin.rows[0];
    if (stored === undefined) return raceLost();
    if (stored.revoked_at !== null) {
      return isRepeatableRotation(stored) ? nextAlreadyUsed(grant.installationId) : raceLost();
    }
    return tokenReply(access, refreshToken, grant.scope, 'repeat_answered');
  }
  return tokenReply(access, refreshToken, grant.scope, reason);
}

function tokenReply(
  accessToken: string,
  refreshToken: string,
  scope: string,
  reason: OauthReason,
): OauthTokenResponse {
  return {
    body: {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope,
    },
    status: 200,
    reason,
  };
}

/** True for a value that names another server. Missing or empty is fine. */
function namesAnotherResource(resource: string | undefined): boolean {
  return resource !== undefined && resource !== '' && !isCanonicalEquivalentResource(resource);
}

function wrongResource(): OauthTokenResponse {
  return errorResponse(
    'invalid_target',
    `resource must be the canonical URI ${CANONICAL_RESOURCE_URI}`,
    400,
    'resource_wrong',
  );
}

/** An unreadable date counts as expired. */
function isExpired(expiresAt: string): boolean {
  return !(Date.parse(expiresAt) > Date.now());
}

/**
 * A database fault. The reply and the log carry no text from the database.
 *
 * Always `temporarily_unavailable`, also for a 4xx of the database, because the
 * client can do nothing about it: the official client library then keeps its
 * tokens and tries again later. For `server_error` it starts a new sign-in.
 *
 * `Retry-After` is short on purpose. If the first try was half done, only a
 * repeat within REFRESH_REPEAT_WINDOW_MS saves the connection.
 */
function storageFault(
  result: { kind: 'http_error'; status: number } | { kind: 'network_error' },
): OauthTokenResponse {
  return errorResponse(
    'temporarily_unavailable',
    'Sign-in storage is not available right now. Try again.',
    503,
    result.kind === 'network_error' ? 'db_unreachable' : 'db_error',
    { 'Retry-After': '5' },
  );
}

function errorResponse(
  code: string,
  description: string,
  status: number,
  reason: OauthReason,
  extraHeaders?: Record<string, string>,
): OauthTokenResponse {
  return {
    body: { error: code, error_description: description },
    status,
    reason,
    ...(extraHeaders !== undefined ? { headers: extraHeaders } : {}),
  };
}

/**
 * VRT-968: since migration 181 in the parent repo, a token insert for an installation an admin revoked is refused in the
 * database with SQLSTATE VR962, which PostgREST answers as HTTP 400 with `{"code":"VR962",...}` (measured against a real
 * PostgREST, 2026-09-29; an unfenced insert on the same table answers 201). That is a revoked grant, not a server fault, so
 * the client gets `invalid_grant` and re-authorises on the first answer instead of retrying a fault.
 * Matched on the SQLSTATE in the body, never on the status alone: other 400s (a bad column, a CHECK) are database faults, 503.
 */
export function isFencedInstallation(result: { kind: string; status?: unknown; body?: unknown }): boolean {
  if (result.kind !== 'http_error' || result.status !== 400 || typeof result.body !== 'string') return false;
  return sqlState(result.body) === 'VR962';
}

function fencedGrant(): OauthTokenResponse {
  return errorResponse('invalid_grant', 'this connection was revoked; connect again to continue', 400, 'connection_revoked');
}

/**
 * Ends a connection and reports a step that failed, so on-call sees that a
 * reuse was not fully answered. No database text in the line.
 */
async function endConnection(
  db: Db,
  cause: 'authorization_code_replay' | 'refresh_token_replay',
  row: { installation_id: string; user_id: string },
): Promise<void> {
  const outcome: RevokeOutcome = await revokeInstallationFamily(
    db,
    row.installation_id,
    row.user_id,
    new Date().toISOString(),
  );
  if (outcome.fence !== 'ok' || outcome.access !== 'ok' || outcome.refresh !== 'ok') {
    console.error(
      JSON.stringify({
        ts: new Date().toISOString(),
        kind: 'oauth_connection_end_incomplete',
        cause,
        installation_id: row.installation_id,
        ...outcome,
      }),
    );
  }
}
