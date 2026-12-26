// Structured logging + Sentry config for the verity-mcp Worker.
//
// The structured-log builder is wired into the /mcp dispatch path in
// src/index.ts. Sentry wrapping via `Sentry.withSentry(buildSentryConfig)` is
// wired in src/index.ts; when `SENTRY_DSN` is unset (the default pre-deploy
// and the local-dev path), `buildSentryConfig` returns undefined and the
// withSentry callback gracefully no-ops.
//
// Per VRT-146a spec hidden coupling #9: every request gets a UUIDv7
// request_id that propagates to upstream as x-request-id, so on-call can
// cross-reference Worker logs to main-repo Sentry + PostHog events without
// time-window joins.
//
// Log lines NEVER contain token values. The auth_present boolean is
// sufficient to classify a request's auth disposition without leaking the
// secret.
//
// Sentry beforeSend redaction is a defense-in-depth measure. Tokens should
// never reach Sentry events in the first place (the Worker doesn't put them
// in breadcrumbs or extras), but if a future bug ever passes raw req.headers
// to Sentry.captureException(), the scrubAuthorization hook strips them
// before the event leaves the Worker.

import type { CloudflareOptions } from '@sentry/cloudflare';
import type { ErrorEvent, EventHint } from '@sentry/core';

export interface ObservabilityEnv {
  SENTRY_DSN?: string;
  COMMIT_SHA?: string;
  // Tagged on every Sentry event so events from this Worker can be filtered
  // separately from events posted by the main verityskills.com Next.js app
  // when the same SENTRY_DSN is shared between the two surfaces. Set via
  // wrangler secret per environment ('verity-mcp-production' /
  // 'verity-mcp-preview'). Falls back to 'verity-mcp-unknown' when unset OR
  // when set to an empty string (operator misconfiguration); either is an
  // actionable signal in the Sentry UI.
  SENTRY_ENVIRONMENT?: string;
}

// OutcomeKind is the canonical classifier for every /mcp dispatch result.
// Each variant maps to a distinct log line + Sentry event shape. Matching the
// ProxyOutcome.kind variants for the proxy outcomes lets the entry-layer log
// line flow through without re-classification.
export type OutcomeKind =
  | 'initialize_ok'
  | 'tools_list_ok'
  | 'parse_error'
  | 'invalid_envelope'
  | 'method_not_found'
  | 'invalid_params'
  | 'forward'
  | 'bearer_invalid'
  | 'tool_disabled'
  | 'unknown_tool'
  | 'upstream_5xx'
  | 'upstream_network_error'
  | 'oauth_token_invalid';

// LogLineFields is the canonical shape of every structured log line emitted
// from src/index.ts. Keeping the OutcomeKind formal on the line (instead of
// a free-form string) makes it greppable from on-call alerting.
//
// `tool` is `string | null` because not every outcome has a tool:
// parse_error and invalid_envelope happen before method dispatch. `tools/list`
// and `initialize` use the method name as `tool` (so log queries that filter
// by tool surface those too). method_not_found uses the sentinel 'unknown'.
//
// `upstream_status` is `number | null` because only the outcomes that
// reached the upstream and got a response back populate it (`forward`,
// `upstream_5xx`). `upstream_network_error` and the worker-edge rejections
// (`bearer_invalid`, `tool_disabled`, `unknown_tool`) leave it null.
//
// `error` is optional but carries a short, scrubbed detail string when set.
// On-call uses this to triage; bearer values never appear here.
export interface LogLineFields {
  request_id: string;
  outcome_kind: OutcomeKind;
  tool: string | null;
  upstream_status: number | null;
  latency_ms: number;
  auth_present: boolean;
  error?: string;
}

// UUIDv7: 48 bits of unix-time-ms (sortable) + 74 bits of random + 4 bits
// version + 2 bits variant. Per draft-ietf-uuidrev-rfc4122bis. JS bitwise
// operators are 32-bit so the timestamp split uses Math.floor for the high
// half.
//
// Intentional fail-loud: if `crypto.getRandomValues` throws (entropy
// exhaustion, CSP, future runtime restriction), we let it propagate. A
// `Math.random` fallback would silently break UUIDv7 uniqueness and the
// cross-system trace-correlation invariant of coupling #9. The Worker
// request handler will surface this as a 500 and Sentry will capture it.
export function generateRequestId(): string {
  const ts = Date.now();
  const bytes = new Uint8Array(16);

  let tsTemp = ts;
  for (let i = 5; i >= 0; i--) {
    bytes[i] = tsTemp & 0xff;
    tsTemp = Math.floor(tsTemp / 256);
  }

  const randBytes = new Uint8Array(10);
  crypto.getRandomValues(randBytes);
  bytes.set(randBytes, 6);

  // Version 7 in the high nibble of byte 6
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  // RFC 4122 variant (10xx) in the top 2 bits of byte 8
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function buildLogLine(fields: LogLineFields): Record<string, unknown> {
  return {
    ts: new Date().toISOString(),
    ...fields,
  };
}

// logRequest emits the structured log line to console.log (Cloudflare Workers
// tail). Defensive: JSON.stringify can throw on BigInt or cyclic objects. A
// logging-path crash must NEVER take down the request handler, so the catch
// emits a minimal fallback record with the request_id (if available) so the
// log timeline isn't silently broken.
export function logRequest(line: Record<string, unknown>): void {
  try {
    console.log(JSON.stringify(line));
  } catch (err) {
    const requestId = typeof line['request_id'] === 'string' ? line['request_id'] : 'unknown';
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        request_id: requestId,
        log_error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

// scrubAuthorization is the Sentry beforeSend hook. Walks the event
// recursively and replaces any Authorization-shaped header value with
// '[redacted]'. Also strips x-verity-key (which would carry the raw vtk_
// token if a future bug ever passed upstream Headers to Sentry).
//
// Cyclic-reference safe: uses a WeakSet to track visited objects. Without
// this guard, a Cloudflare Request-shaped payload containing a back-
// reference (request.response.request, or operator-set context with
// cycles) would stack-overflow inside beforeSend. Sentry's documented
// behavior when beforeSend throws is to DROP the event, which is exactly
// the silent-failure pattern this Worker exists to avoid.
//
// Signature matches the real @sentry/core Options.beforeSend type:
// (event: ErrorEvent, hint: EventHint) => ErrorEvent | null. The hint
// argument is unused (the hook only inspects + mutates the event) but
// kept in the signature so the function is assignable to the SDK's
// expected type without a cast.
//
// Failure mode: on scrubber crash, we emit a structured warn-log line
// (so on-call can see the scrubber stopped working) and return null,
// which signals Sentry to drop the event (fail closed: lose one event
// rather than risk leaking an unscrubbed token to the upstream Sentry
// service).
export function scrubAuthorization(
  event: ErrorEvent | null,
  _hint?: EventHint,
): ErrorEvent | null {
  if (event === null) return event;
  try {
    dropRequestDetails(event as unknown as Record<string, unknown>);
    scrubInObject(event as unknown as Record<string, unknown>, new WeakSet());
  } catch (err) {
    // Log the scrubber crash so on-call doesn't silently lose Sentry signal.
    // The warn line carries no event content, only the failure cause; the
    // event itself is dropped (returning null is the Sentry contract for
    // "drop this event").
    try {
      console.warn(
        JSON.stringify({
          ts: new Date().toISOString(),
          kind: 'sentry_scrubber_crash',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } catch {
      // Even the warn-log path failed (JSON.stringify of an unstringifiable
      // err?). Suppress: returning null below is more important than logging.
    }
    return null;
  }
  return event;
}

// VRT-166 Phase 1 extension (per arch review STRIDE Info-disclosure row 2):
// also strip unambiguously OAuth-credential body keys (refresh_token,
// access_token, code_verifier, client_secret) whose values would otherwise
// carry the raw token / PKCE-verifier into Sentry breadcrumbs if any
// future handler ever passed the parsed body to captureException.
//
// `code` and `state` are not in this set, because they are also ordinary
// words (an error code, a state of something). scrubInObject redacts them
// when the value is long and is not a plain word.
const REDACTED_HEADER_NAMES = new Set([
  'authorization',
  'x-verity-key',
  // Lets the holder act as any customer upstream.
  'x-worker-shared-secret',
  'cookie',
  'set-cookie',
  'refresh_token',
  'access_token',
  'code_verifier',
  'client_secret',
]);

// VRT-166 Phase 1: value-level scrub patterns. Catches a raw OAuth access
// token (vto_<...>) that ends up in a string field whose key is NOT in the
// redacted-name set (e.g. a free-form error message, a URL query string, a
// SQL fragment in an exception .message). The `vtk_*` user-API-key pattern
// is intentionally NOT scrubbed here: the existing structured log path
// never emits the token (only auth_present boolean), and a value-level
// scrub on vtk_ would corrupt structured fields like `error_detail`
// strings that quote-and-truncate the token for debugging.
//
// The vto_ pattern is anchored with a non-alphanumeric or end-of-string
// boundary so it does not over-match identifiers like `mvto_foo`.
const VTO_TOKEN_VALUE_PATTERN = /\bvto_[A-Za-z0-9]+/g;

// Refresh tokens, codes and PKCE values have no prefix to recognize them by.
// So the places where they travel are removed as a whole: the body and the
// query of a request. The Worker needs neither to explain a fault.
function dropRequestDetails(event: Record<string, unknown>): void {
  const request = event['request'];
  if (typeof request !== 'object' || request === null) return;
  const r = request as Record<string, unknown>;
  delete r['data'];
  delete r['query_string'];
  delete r['cookies'];
  if (typeof r['url'] === 'string') r['url'] = r['url'].replace(/[?#][\s\S]*$/, '');
}

// The same values inside a text: `refresh_token=abc`, `"code":"abc"`,
// `code: 'abc'`, `code%3Dabc`. `code` and `state` are also ordinary words, so
// only long values count there.
const NAMED_SECRET_PATTERNS: readonly RegExp[] = [
  /((?:\b|%3F|%26)(?:refresh_token|access_token|code_verifier|client_secret)(?:=|%3D|\\?["']?\s*:\s*\\?["']?))[^&\s"'\\]+/gi,
  /((?:\b|%3F|%26)(?:code|state)(?:=|%3D|\\?["']?\s*:\s*\\?["']?))[^&\s"'\\]{16,}/gi,
];

/** A long `code` or `state` that is no plain word such as `oauth_misconfigured`. */
function isCodeOrState(key: string, value: unknown): boolean {
  return (
    /^(?:code|state)$/i.test(key) &&
    typeof value === 'string' &&
    value.length >= 16 &&
    !/^(?:[a-z_]+|[A-Z_]+)$/.test(value)
  );
}

function scrubText(text: string): string {
  let out = text.replace(VTO_TOKEN_VALUE_PATTERN, '[redacted]');
  for (const pattern of NAMED_SECRET_PATTERNS) out = out.replace(pattern, '$1[redacted]');
  return out;
}

/** Headers may come as a list of pairs: `['cookie', '...']`. */
function scrubPair(list: unknown[]): void {
  const [name, value] = list;
  if (list.length !== 2 || typeof name !== 'string') return;
  if (REDACTED_HEADER_NAMES.has(name.toLowerCase()) || isCodeOrState(name, value)) {
    list[1] = '[redacted]';
  }
}

function scrubInObject(obj: Record<string, unknown>, seen: WeakSet<object>): void {
  if (seen.has(obj)) return;
  seen.add(obj);
  if (Array.isArray(obj)) scrubPair(obj);
  for (const key of Object.keys(obj)) {
    if (REDACTED_HEADER_NAMES.has(key.toLowerCase())) {
      obj[key] = '[redacted]';
      continue;
    }
    const value = obj[key];
    if (isCodeOrState(key, value)) {
      obj[key] = '[redacted]';
    } else if (typeof value === 'string') {
      // Strip any embedded vto_ token from free-form string fields.
      const scrubbed = scrubText(value);
      if (scrubbed !== value) obj[key] = scrubbed;
    } else if (Array.isArray(value)) {
      scrubPair(value);
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (typeof item === 'string') {
          const scrubbedItem = scrubText(item);
          if (scrubbedItem !== item) value[i] = scrubbedItem;
        } else if (typeof item === 'object' && item !== null) {
          scrubInObject(item as Record<string, unknown>, seen);
        }
      }
    } else if (typeof value === 'object' && value !== null) {
      scrubInObject(value as Record<string, unknown>, seen);
    }
  }
}

// Pure config builder. src/index.ts passes this to Sentry.withSentry to wrap
// the worker handler. Keeping the builder pure (no init side effects) means
// it is testable without mocking the Sentry SDK.
//
// Returns `undefined` (not null) when SENTRY_DSN is unset so the value can
// flow directly to Sentry.withSentry's optionsCallback contract (which
// accepts `CloudflareOptions | undefined`).
export function buildSentryConfig(env: ObservabilityEnv): CloudflareOptions | undefined {
  if (!env.SENTRY_DSN) return undefined;
  return {
    dsn: env.SENTRY_DSN,
    release: env.COMMIT_SHA ?? 'unknown',
    environment: env.SENTRY_ENVIRONMENT || 'verity-mcp-unknown',
    beforeSend: scrubAuthorization,
  };
}
