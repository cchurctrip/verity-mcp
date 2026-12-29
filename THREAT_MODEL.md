# verity-mcp Threat Model

**Surface:** Cloudflare Worker bearer-auth proxy at `mcp.verityskills.com`. Translates inbound `Authorization: Bearer vtk_*` (MCP client) into upstream `x-verity-key: vtk_*` (Verity skill routes on `verityskills.com`). Zero database credentials. Zero application state. JSON-RPC 2.0 over HTTPS.

**Methodology:** STRIDE (Spoofing, Tampering, Repudiation, Information disclosure, Denial of service, Elevation of privilege). One row per attack surface. Mitigations point to specific source files or operational controls.

**Last-reviewed:** 2026-05-14 (whole file); 2026-12-26 (OAuth section, with an independent code and security review); 2026-12-29 (total age, database faults at the token endpoint; review of the final text pending)

**Review cadence:** quarterly + on any of: bearer-auth code change (`src/auth.ts`, `src/upstream.ts`), upstream rewrite logic change (`rewriteUpgradeUrl`), Sentry scrubber change (`src/observability.ts`), CORS posture change, kill-switch parser change.

---

## Scope

| In scope | Out of scope |
|---|---|
| Bearer extraction + header translation (`src/auth.ts`) | Upstream skill-route logic (lives on `cchurctrip/verity` repo) |
| JSON-RPC envelope handling (`src/mcp.ts`) | API-key issuance / rotation (lives on main repo dashboard) |
| Upstream proxy + dual 402 rewrite (`src/upstream.ts`) | Stripe / billing (lives on main repo) |
| Structured logs + Sentry scrubber (`src/observability.ts`) | Database access (Worker has none) |
| Per-tool + global kill switches (`MCP_TOOLS_DISABLED`, `MCP_KILL_SWITCH`) | Marketplace-side auth (Smithery, Cursor, Claude Desktop manage their own) |
| Cloudflare DNS for `mcp.verityskills.com` | Cloudflare account security (Cloudflare's responsibility) |

---

## STRIDE matrix

### S. Spoofing

| Threat | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Attacker presents a forged `vtk_*` bearer to impersonate a legitimate user. | Low | High | Worker does NOT validate the bearer. It forwards verbatim to `app/api/skills/*` which calls `hashApiKey()` then JOINs `verity_users.api_key_hash`. A forged token fails the hash JOIN upstream, returns 401. Worker preserves the upstream 401 envelope unchanged. |
| Attacker presents a `Bearer ` prefix on a non-`vtk_` token to bypass the Worker's regex. | Low | Medium | `src/auth.ts` `readBearer` returns `{ kind: 'invalid' }` for any value that does not match the strict `/^Bearer (vtk_[A-Za-z0-9]+)(?![\s\S])/` regex (Gate 2 BLOCKING #3). The literal `Bearer ` prefix is required; the token body is `vtk_` followed by one-or-more alphanumerics only (no underscore, no hyphen in the body); the `(?![\s\S])` end-anchor rejects any trailing character including newline / CR / LF. Worker returns 401 with `code: 'INVALID_BEARER_FORMAT'`. No silent downgrade. |
| Attacker calls `coordination-heat` with a forged-looking bearer to claim a higher tier. | Low | Low | `coordination-heat` is anonymous-allowed: when no `Authorization` header is present, the Worker forwards WITHOUT `x-verity-key`. When a header IS present, it gets validated upstream. Forging the bearer just routes the request through the auth'd path which fails upstream. No tier escalation possible at the Worker layer. |

### T. Tampering

| Threat | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Attacker injects a malicious `upgrade_url` into a 402 response body to phish trial-cap users. | Low (requires upstream compromise) | High | Worker rewrites `upgrade_url` to absolute `https://verityskills.com/upgrade...` on every 402 of both shapes. The original upstream `upgrade_url` is never echoed back to the client. Property test `tests/upstream.property.test.ts` verifies idempotency and no-extraneous-keys (Gate 4 target 2 of 3). |
| Attacker crafts a JSON-RPC body with extra fields to smuggle data into upstream. | Low | Medium | `src/mcp.ts` validates JSON-RPC envelope: three method names only (`initialize`, `tools/list`, `tools/call`); strict parameter shape check per method; malformed envelopes return `-32700` parse error or `-32600` invalid request without forwarding upstream; notification-shaped requests (missing `id`) are rejected with `-32600` (notifications are not supported). |
| Attacker mutates `x-verity-key` header in-flight (TLS-strip MITM). | Negligible | High | Cloudflare manages TLS termination. `mcp.verityskills.com` is HTTPS-only (HSTS via custom-domain default). Upstream fetch from Worker to `verityskills.com` also TLS. No plain-text path. |
| Attacker injects `Authorization` value containing newline / CRLF to break header parsing. | Negligible | Medium | `src/auth.ts` regex strictness with `(?![\s\S])` end anchor rejects any input with trailing newline / CR / LF. Codex caught this on PR #404 of `cchurctrip/verity` (see `feedback_js_regex_dollar_end_anchor_newline.md`). Same anchor pattern used here from day 1. |

### R. Repudiation

| Threat | Likelihood | Impact | Mitigation |
|---|---|---|---|
| User claims they never made a request (audit gap). | Low | Low | Structured logs per request with UUIDv7 `request_id` propagated to upstream as `x-request-id`. Cloudflare retains logs 7+ days; Sentry retains exceptions 90 days. Cross-correlation by `request_id` ties Worker logs to upstream logs to upstream Sentry events. |
| Insider attempts to modify Worker logs to hide a bypass. | Negligible | Medium | Cloudflare Worker logs are append-only from the application's perspective (no log-mutation API). Sentry events likewise. Both surfaces require Cloudflare / Sentry account access to alter, not Worker-deployable changes. |

### I. Information disclosure

| Threat | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Bearer token leaks into Sentry breadcrumb / event body. | Medium (without mitigation) | Critical | `src/observability.ts` `scrubAuthorization` recursively walks the event object and replaces any `authorization` / `x-verity-key` field with the literal string `'[redacted]'` (lowercase; case is load-bearing for log grep). WeakSet-based cycle tracking for nested objects. Used as Sentry `beforeSend`. Pure function; unit + property tests in `tests/observability.test.ts`. |
| Bearer token leaks into Cloudflare logs via structured log fields. | Low | Critical | Structured-log builder in `src/observability.ts` accepts a typed `LogLineFields` shape that has NO `authorization` field. The builder emits only `auth_present: boolean`, never the token value. Codified by review on PR #2 (`readBearer` discriminated union refactor). |
| Bearer token leaks into JSON-RPC error body (`error.data`) on internal exception. | Low | Critical | JSON-RPC error envelopes built by `src/mcp.ts` carry only one of three field sets: `{ upstream_status, upstream_body }` (upstream 5xx path), `{ error_name, cause }` (network-error / AbortSignal-timeout path), `{ tool }` (unknown-tool path with `truncateEchoedIdent` applied). None of these fields are sourced from the bearer or `Authorization` header. The bearer never traverses the error-envelope construction path. |
| Verbose error message reveals upstream URL structure to attacker. | Low | Low | Upstream URLs are documented public knowledge (`app/api/skills/<name>`). `mcp.verityskills.com` resolution leaks no additional information. |
| CORS posture leaks Worker presence to attacker probing for MCP servers. | Negligible | Negligible | CORS is permissive by design (`Access-Control-Allow-Origin: *`) per Gate 2 REQUIRED #6. MCP clients across the open web need this. The Worker is intended to be publicly discoverable. |

### D. Denial of service

| Threat | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Single malicious client floods the Worker to exhaust upstream capacity. | Medium | High | Cloudflare Workers free-tier rate limit (100k req/day on Bundled plan baseline). Upstream `app/api/skills/*` enforces per-key rate limit via `lib/apiKeyAuth.ts` + `lib/rateLimitMcp.ts`. Worker is a pass-through; rate limit decisions land upstream and propagate as 429 envelopes. |
| Slowloris-style request keeping the Worker busy on one isolate. | Low | Medium | `wrangler.toml [limits].cpu_ms = 50` caps per-request CPU. `fetch` to upstream uses `AbortSignal.timeout(30_000)` (`src/upstream.ts`) for a 30s wall-clock cap. Cloudflare automatically scales isolates horizontally. |
| Per-tool kill-switch attacker abuse: legitimate tool disabled, others available. | Negligible | Low | `MCP_TOOLS_DISABLED` is operator-controlled via Wrangler secret. Not user-controllable. Kill switches are mitigation, not attack surface. |
| Global kill switch flipped by compromised Cloudflare account. | Negligible | High | Cloudflare account is owner-controlled with 2FA mandatory. Mitigated by Cloudflare's own access controls, not the Worker. |
| Upstream goes down; Worker returns garbled responses. | Medium | Medium | `src/upstream.ts` handles upstream 5xx + network errors + AbortError (timeout) + non-Error throws. All map to JSON-RPC error envelopes with `error.data.upstream_status`. No partial / garbled responses. |

### E. Elevation of privilege

| Threat | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Anonymous user escalates to authenticated tier via coordination-heat path. | Negligible | Low | Coordination-heat is anonymous-allowed by design (preserves VRT-098 policy). It is the ONLY tool that does not require a bearer. Other tools route through the auth'd path. No cross-tool privilege bleed. |
| Trial-tier user escalates to Fund-tier via paid-tier-gating bypass. | Low | High | Tier gating happens upstream on `app/api/skills/*` via `lib/apiKeyAuth.ts` → `getEffectiveLimits()` → upstream 402 with `TRIAL_CAP_REACHED`. Worker forwards the 402 verbatim with `upgrade_url` injected. No tier authority at the Worker layer. Worker cannot be tricked into granting paid access. |
| Worker-level role-gate bypass (the `feedback_role_gate_required_after_bearer_to_validate.md` scar). | N/A | N/A | The Worker has zero role concept. There is no `validateAdminAuth` analog in `src/`. The scar tissue from PR audit on `cchurctrip/verity` does not apply here because the Worker does not differentiate roles. If a future change introduces role differentiation, re-review this row. |

---

## Operational controls

- **Kill switches** (Gate 8): `MCP_KILL_SWITCH=on` returns 503 for all tools (any value other than the literal string `on` is treated as off, so a misfire with `true` / `1` / `yes` is a no-op); `MCP_TOOLS_DISABLED=verity-score,morning-brief` returns 503 for listed tools only. Both are Wrangler secrets, hot-toggleable without redeploy.
- **Synthetic smoke** (Gate 5): `cchurctrip/verity:app/api/cron/mcp-synthetic-smoke/route.ts` pings `/health` every 5 minutes. Behind `MCP_HEALTH_EXPECTED` env flag (default false; flipped true post DNS propagation).
- **Property-based tests** (Gate 4): 3 targets in `tests/*.property.test.ts`: bearer regex (auth), upgrade_url rewrite (upstream), JSON-RPC envelope validator (mcp).
- **CI** (Gate 1 + 2): SAST (Semgrep + CodeQL), OSV-Scanner on dep PRs, Renovate weekly bumps, Dependabot security-only.
- **Sentry scrubber** (information disclosure mitigation): `scrubAuthorization` `beforeSend` hook with WeakSet cycle tracking + recursive structural walk.

## Out-of-band incident response

1. Suspected bearer leak: rotate the user's API key via main-repo dashboard (`app/dashboard/api-keys`). Worker has no in-memory state; the next request from the leaked key fails upstream hash JOIN.
2. Suspected Worker compromise: flip the kill switch via `echo "on" | wrangler secret put MCP_KILL_SWITCH --env production`. The value must be the literal string `on`. All tool calls return 503 immediately.
3. Suspected upstream skill-route compromise: out of scope here; see `cchurctrip/verity:THREAT_MODEL.md` (separate doc).
4. Suspected Cloudflare account compromise: owner action per Cloudflare's account recovery process. Worker can be redeployed from `cchurctrip/verity-mcp` source.

---

## OAuth 2.1 Authorization Surface (VRT-166 Phase 1)

**Surface added 2026-05-22.** The Worker becomes both an OAuth resource server (validates `vto_*` access tokens on every method) and an OAuth authorization-server token endpoint (`POST /oauth/token`). The consent UI lives on the Next.js side (`verityskills.com/oauth/mcp/authorize`, Phase 2) and is reviewed in `cchurctrip/verity:THREAT_MODEL.md`. The pre-existing `vtk_*` user-API-key path stays as a parallel install option indefinitely.

**Storage**: five tables on the Verity Supabase project (`mcp_oauth_clients`, `mcp_oauth_codes`, `mcp_oauth_tokens`, `mcp_oauth_refresh_tokens`, and `mcp_oauth_revoked_installations`, the block list of ended connections), all RLS-on, service-role only. The schema is owned by the parent repo.

**Token format**: `vto_<base62>` for access tokens (1h TTL). Refresh tokens (30d TTL) have no prefix: random base62 at the first sign-in, then 64 hex characters derived from the token before (see "Repeated refresh tokens"). All are stored as SHA-256 hex hashes. Raw tokens never appear in a database column or a log line.

**Canonical resource URI**: `https://mcp.verityskills.com` (lowercase, no path, no trailing slash, no fragment). `https://mcp.verityskills.com/mcp` is accepted as a second name of the same server in requests. Only the canonical form is ever stored, and only it passes the audience check (RFC 8707; `src/oauth-canonical.ts`).

### S. Spoofing (OAuth)

| Threat | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Attacker registers a malicious `client_id` (e.g. `claude_desktop`) and intercepts authorization codes by claiming the same name. | Low | High | v1 allowlist-only registration. `client_id` is operator-controlled; no self-service path. Redirect-URI allowlist per client (arch review R4) limits where codes can land. |
| Attacker presents a stolen refresh token. | Medium | High | Every refresh token works once (rotation). A second use ends the connection (RFC 6819 §5.2.2.3): its installation id goes on the block list first, then access tokens are deleted and refresh tokens revoked (`src/oauth-store.ts:revokeInstallationFamily`). For 60 seconds after a rotation a repeat does not end the connection: it gets the same next token, or, if that one was used too, a refusal without a token. The limits of that are in "Repeated refresh tokens" below. |
| Attacker presents a forged or dead `vto_*` access token. | Negligible | High | The token is stored as a SHA-256 hash; the hash of the bearer is looked up (`src/upstream.ts:checkOauthToken`), then expiry and audience are checked. This runs before every method of `/mcp` and `POST /sse`, not only before a tool call. A failure is 401 with `error="invalid_token"`. A database fault is 503, never 401, so an outage does not sign people out. `vtk_*` keys cannot be judged here; Verity judges them on the call. |

### T. Tampering (OAuth)

| Threat | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Attacker tampers `code_challenge` in flight between client and authorize endpoint to substitute their own verifier. | Negligible | High | HTTPS-only on `verityskills.com` and `mcp.verityskills.com` (HSTS via Cloudflare custom-domain default). PKCE S256 verifies `base64url(sha256(code_verifier)) === stored code_challenge` at the token endpoint (`src/oauth-crypto.ts:verifyPkceS256` with constant-time compare); substitution fails. |
| Attacker tampers `resource` parameter to bind the token to a different MCP server. | Low | High | There is one resource, and every token is bound to the constant canonical URI. A `resource` that names another server is refused with `invalid_target` (RFC 8707). A missing one means the resource stored with the code or token, so leaving it out changes nothing. The Worker re-checks `aud_uri` on every request. |

### R. Repudiation (OAuth)

| Threat | Likelihood | Impact | Mitigation |
|---|---|---|---|
| User claims they never authorized Claude Desktop / ChatGPT / Cursor / Gemini. | Low | Medium | `mcp_oauth_tokens.created_at` + `last_used_at` timestamps; consent decision logged with `installation_id` at issuance. Future "Apps connected to your account" UI groups by `(client_id, installation_id)` for per-device audit + revoke. |
| Insider revokes a token line to claim a user never had access. | Negligible | Low | Refresh-token revocation is additive (`revoked_at` column, no DELETE); access-token revocation is hard-delete but the audit signal lives on the parallel refresh-token row. Cloudflare + Supabase audit logs capture admin-side operations. |

### I. Information disclosure (OAuth)

| Threat | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Authorization code leaks via Referer header from consent screen to attacker site. | Low | High | Consent screen at `verityskills.com` (Phase 2) sets `Referrer-Policy: strict-origin-when-cross-origin` (middleware-side); the redirect-to-client uses 302 with `Location` set to the client's pre-registered redirect URI; the redirect-target page does not see the consent-screen URL. |
| A token, code or PKCE value leaks via a Sentry event or log line. | Medium (without mitigation) | Critical | Sentry (`src/observability.ts:scrubAuthorization`): the body, query and cookies of the request are removed; `vto_*` values and values named `code`, `state`, `refresh_token`, `access_token`, `code_verifier` or `client_secret` are replaced inside texts; credential keys and the headers `cookie`, `set-cookie` and `x-worker-shared-secret` are redacted. Logs (`src/oauth-log.ts`): every field is a word from a fixed list, a number, a boolean, a cleaned callback, or the mark of a connection (the first 12 hex characters of the SHA-256 of its id). The id itself is in one other line only, `oauth_connection_end_incomplete`: somebody has to finish that clean-up by hand. There is no free-text field. |
| Personal data or database text leaks via the sign-in log. | Low | Medium | The raw client name and `error_description` are never logged. Callbacks are reduced to scheme, host and path, at most 200 characters; parts that look like an id or token become `*`, and an `@` masks the whole path. A plain name in a path (`/jane/cb`) is not recognized. Replies of the token endpoint carry no database text. |
| Refresh token leaks via authorize endpoint redirect on error. | Negligible | High | Refresh tokens are never issued at the authorize endpoint; they only come back from `POST /oauth/token` response body. Authorize endpoint redirects only carry `code` + `state`. |
| Consent UI leaks user's email to client via the authorization code. | N/A | N/A | Authorization codes carry no user data; they are opaque random strings looked up server-side. User identity is bound at token validation, not in the code itself. |

### D. Denial of service (OAuth)

| Threat | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Attacker hammers `/oauth/token` with a single scraped code brute-forcing PKCE. | Medium | Medium | Per-code rate limit at `src/oauth-rate-limit.ts`: 11th request on one code hash returns 429 with `Retry-After: 60`. In-isolate map for Phase 1; KV upgrade is a follow-up. Authorization-code single-use plus PKCE constant-time compare already cover the brute-force class. |
| Attacker hammers `/oauth/token` with junk codes to exhaust DB. | Medium | Medium | Hash-lookup on `mcp_oauth_codes.code_hash` is O(1) with B-tree index. Expired codes cleaned via cron (deferred Phase 1+ follow-up; TTL is 10 minutes per spec). Cloudflare WAF rule per-IP is a follow-up hardening. |
| Refresh-token grant abuse: attacker holding 1 leaked token rotates infinitely. | Low | Medium | A rotation marks the redeemed row as revoked and KEEPS it, so a later second use is recognized and ends the connection. If the owner never refreshes again, nothing exposes the thief until the owner revokes or the connection is 365 days old (`CONNECTION_MAX_AGE_DAYS`, counted from the sign-in): no refresh token outlives that day. A repeat inside the 60 seconds adds an access token (1h), at most 20 of them per isolate, and no second refresh token. That gives a thief nothing new: the first answer already holds the refresh token, and all access tokens of the connection are deleted together when it ends (except those being stored at that very moment, see below). |
| Discovery endpoints (`.well-known/oauth-*`) hammered for fingerprinting. | Low | Negligible | Static JSON responses, cacheable; Cloudflare CDN absorbs. |
| Attacker floods registration or sign-in start, which need no secret, to bury log lines. | Medium | Low | 60 lines a minute per event and isolate, 300 for token requests, with a count of the lines left out (`src/oauth-log.ts`). Each event has its own budget. A late repeat and a second use of a token are always logged. |

### Repeated refresh tokens

Honest clients send one refresh token twice: a reply gets lost, or two servers of one cloud refresh together. Treating each repeat as theft signs people out. Handing out a new token for a repeat would give a thief a line of his own that nobody ever notices. So a repeat gets the SAME next token.

- **How:** next token = HMAC-SHA256(`MCP_REFRESH_DERIVATION_SECRET`, installation id + the time the presented token was stored + presented token). Nothing is stored in plain text.
- **When:** only after the address, the client, the audience and the expiry passed; at most 60 seconds after the first use; only if the first use was a rotation with a derived token (`last_used_at` = `revoked_at`); only while the next token is unused. After 20 repeats the answer is 429 and the connection stays (`src/oauth-rate-limit.ts`, per isolate).
- **If the next token was used too:** several servers refreshed close together and one request is late. Inside the same 60 seconds the answer is 429 `too_many_requests`, without a token, and the connection stays. Only if the next token was used by a normal rotation of the same connection. The 60 seconds count from the first use of the token that is sent; nothing makes them longer. The log always has a line with the reason `repeat_next_used`. It carries `connection`, the same mark as the line `refresh_reused` of that connection.
- **Anything else ends the connection**, in particular every repeat after the 60 seconds. This departs from RFC 6819 section 5.2.2.3 and RFC 9700 section 4.14, which describe ending it at the first repeat, for at most 60 seconds per token.
- **If the database gives no usable answer** (an error status, a network error, a read that takes more than 5 seconds, or one that is not a list of rows): 503 `temporarily_unavailable` with `Retry-After: 5`, and the client keeps its tokens. The word matters: for `server_error` the official client library starts a new sign-in. The time is short because a half-done first try can only be repaired within the 60 seconds.
- **Invariant:** with one secret, a connection never has two live refresh tokens. Property tests in `tests/oauth-refresh-repeat.test.ts`.

| Remaining risk | Likelihood | Impact | Position |
|---|---|---|---|
| A thief sends the stolen token within the 60 seconds (or first), and then holds the same next token as the owner. | Low | High | Accepted. Noticed when that token is used twice more than 60 seconds apart, normally at the next refresh. A thief who always refreshes within 60 seconds of the owner is not noticed. |
| A thief rotates twice within 60 seconds, and the owner sends the old token in that time. | Low | High | Accepted, and weaker than ending the connection at once. The owner gets 429 and the thief keeps his token until the old one is sent again after the 60 seconds, normally at the owner's next call. If the owner never sends it again, or signs in anew, the thief stays unnoticed until the connection is revoked or 365 days old. Watch `repeat_next_used` in the log. |
| An honest server sends an old token after the 60 seconds, for example because a slow reply overwrote the newer token in a shared store. | Low | Medium | Accepted. It cannot be told from theft, so the connection ends and the person signs in again. |
| The secret leaks. | Low | High | The secret alone gives nothing. With it AND one refresh token of a connection, the next token can only be computed by someone who also knows when the database stored that token, to the microsecond. Answer: new secret, and end the connections concerned. |
| The secret is missing or shorter than 32 characters. | Low | Low | Random tokens and no repeats. One case is worse than before: a second request that arrives while the first is still storing ends the connection. So never deploy without the secret. `/health` shows `refresh_repeat_ready: false`. |
| The secret is changed. | Low | Low | A repeat across the change ends that one connection. Two requests at the very moment of the change can open a second line. Change the secret only if it leaked. |
| A token insert that already passed the block-list check commits just after the deletion. | Negligible | Medium | At most the tokens being stored at that very moment; access tokens among them work for up to 1 hour. Its connection cannot get new tokens. The admin revoke avoids this with a row lock and a second pass; the Worker has neither. |

### E. Elevation of privilege (OAuth)

| Threat | Likelihood | Impact | Mitigation |
|---|---|---|---|
| OAuth token issued for scope `mcp:invoke` is used to call admin endpoints. | Negligible | High | Admin endpoints (`app/api/admin/*` on the upstream) require `validateAdminAuth` (cookie-based session, not bearer); the OAuth bearer is never accepted at admin routes. Worker only forwards to `app/api/skills/*` per `TOOL_ROUTES` (`src/upstream.ts`). |
| Trial-tier OAuth user uses the token to bypass tier limits at the skill route. | Low | Medium | Tier gating happens upstream at `app/api/skills/*` via `getEffectiveLimits()`. The Worker forwards the OAuth token's resolved `user_id` via `x-verity-user-id` header (NOT the raw OAuth token). Upstream skills look up the user and apply tier limits regardless of how the request arrived. |
| Forwarding the OAuth token to upstream as-is (token passthrough). | N/A (banned by MCP 2025-06-18) | Critical | `src/upstream.ts:buildUpstreamHeadersForOauth` MUST NOT set `x-verity-key: vto_<token>` or include the raw token in any URL or header. Instead, the Worker validates the OAuth token before it dispatches the request (`src/upstream.ts:checkOauthToken`), resolves to `user_id`, and forwards `x-verity-user-id: <uuid>`. The OAuth token never leaves the Worker. Pinned by integration test (`tests/oauth-integration.test.ts`) that asserts no `vto_*` value ever appears in any upstream-fetch URL or header. Same posture as the `vtk_*` user-key path: upstream knows the user, never sees the credential format the client used. |

### Redirect-URI exact-match (Phase 1 boundary, Phase 2 validator)

Per arch review R4: the redirect-URI exact-match logic must special-case `http://localhost:*/oauth/callback` for installed-app clients (Claude Desktop, Cursor, Gemini CLI) per RFC 8252 §7.3. The seeded sentinel `http://localhost:0/oauth/callback` in `mcp_oauth_clients.redirect_uris` is recognized by Phase 2's port-wildcard comparator at `lib/oauthMcp.ts`. Phase 1's `/oauth/token` validates `redirect_uri` strictly via equality against the stored value on the code row (`src/oauth-token.ts:handleAuthorizationCodeGrant`); the looser localhost-port-wildcard match runs at the authorize step on the Next.js side. Phase 1 documents the boundary; Phase 2 owns the validator implementation.

### Which tokens are checked, and when

Every `POST /mcp` and `POST /sse` with an `Authorization` header is judged before the body is read, for every method.

| Sent | Answer | Why |
|---|---|---|
| `vto_*`: unknown, expired, or issued for another server | 401 with `error="invalid_token"` | The client refreshes or signs in again, instead of showing "connected" while no call can work. |
| Any other malformed `Bearer` value | 401 with `error="invalid_token"` | Same. |
| Another scheme, or no header on `/mcp` | 401 without `error` | No token of ours was sent (RFC 6750 section 3.1). |
| `vto_*`, and the database, a setting or the off switch is the problem. Also a database that takes more than 5 seconds, or answers with anything but a list of rows | 503 with `Retry-After` | The token is not at fault. A 401 would make every client throw its sign-in away. |
| `vtk_*` | not checked here | Only the upstream can judge it, on a tool call. Until then `initialize` and `tools/list` answer 200. They hold nothing private. |

The result is not cached, so an ended connection is refused on its next request. The price is one database lookup (primary key) for each request with a `vto_*` value, also for junk ones. Before, only `tools/call` cost one.

### Published names (`MCP_DISCOVERY_STAGE`)

Clients keep what they read in the metadata and send it back later. So the Worker first accepts a new value and publishes it in a later deployment. Production is at stage `2`; preview and local runs are not. From stage `2` on, do not go back to a version that does not accept `https://mcp.verityskills.com/mcp`: it would refuse those clients at every refresh.

### Kill switches

- `MCP_KILL_SWITCH=on` (existing) returns 503 for everything except `/health` and OPTIONS preflight, including the OAuth surface. Operator-level off-switch for an incident.
- `MCP_OAUTH_KILL_SWITCH=on` (VRT-166 new) returns 503 from `/oauth/token`, omits OAuth fields from the discovery doc, and rejects `vto_*` bearers at `/mcp` (returns 503 OAUTH_KILLED). `vtk_*` user-key bearers continue to work. Used to disable OAuth alone without breaking the API-key path.

### References (OAuth-specific)

- Parent spec: `cchurctrip/verity:mydocs/specs/2026-05-22_VRT-166_oauth-21-mcp-server.md`
- Phase 1 sub-spec: `docs/specs/2026-05-22_VRT-166-phase1_oauth-worker.md`
- Arch review R1-R8: `cchurctrip/verity:docs/arch-review-vrt-166-oauth.md`
- MCP 2025-06-18 Authorization: https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization
- RFC 6749 OAuth 2.0; RFC 6750 Bearer Token Usage; RFC 6819 OAuth 2.0 Threat Model; RFC 7636 PKCE; RFC 8252 OAuth for Native Apps; RFC 8414 AS Metadata; RFC 8707 Resource Indicators; RFC 9728 Protected Resource Metadata.

## References

- `~/.claude/PIPELINE.md` Gate 7 STRIDE requirement
- Gate 2 cold-context review: `cchurctrip/verity:docs/arch-review-vrt-146-mcp-worker.md` BLOCKING #2, BLOCKING #3, REQUIRED #6, REQUIRED #7, REQUIRED #8, REQUIRED #11
- VRT-166 Gate 2 cold-context review: `cchurctrip/verity:docs/arch-review-vrt-166-oauth.md`
- Scar-tissue memories: `feedback_role_gate_required_after_bearer_to_validate.md`, `feedback_js_regex_dollar_end_anchor_newline.md`, `feedback_rate_limiter_retry_after_unix_timestamp_class.md`
