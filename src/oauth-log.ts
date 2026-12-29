// One structured log line per registration, sign-in start and token request.
//
// Why: without it nobody can see at which step a client stops. The line says
// which client (from our own list), which callback (cleaned), the result and
// a reason from a fixed list.
//
// What must never be in a line: a code, a token, `state`, a PKCE value, an
// e-mail address, a person's name, the raw `client_name`, an
// `error_description` or any text from the database. Two rules enforce that:
//
//   1. Every field is either a value from a closed list in this file, a
//      boolean, a number, a callback that went through cleanCallback(), or
//      the short hash from connectionMark().
//   2. Reasons are the OauthReason type. There is no free-text field.

import { sha256Hex } from './oauth-crypto';

export const OAUTH_REASONS = [
  'ok',
  'repeat_answered',
  'sent_to_sign_in',
  'killed',
  'misconfigured',
  'body_malformed',
  'client_secret_sent',
  'grant_unsupported',
  'code_missing',
  'verifier_missing',
  'redirect_missing',
  'client_missing',
  'refresh_missing',
  'resource_wrong',
  'code_rate_limited',
  'code_unknown',
  'code_reused',
  'code_race_lost',
  'code_expired',
  'code_method_unsupported',
  'client_mismatch',
  'redirect_mismatch',
  'pkce_mismatch',
  'stored_audience_wrong',
  'refresh_unknown',
  'refresh_expired',
  'refresh_reused',
  'refresh_race_lost',
  'repeat_rate_limited',
  'repeat_next_used',
  'connection_revoked',
  'connection_too_old',
  'db_unreachable',
  'db_error',
] as const;
export type OauthReason = (typeof OAUTH_REASONS)[number];

export type OauthEvent = 'register' | 'authorize' | 'token';
export type ResourceForm = 'missing' | 'short' | 'long' | 'other';
export type ScopeForm = 'missing' | 'invoke' | 'invoke_offline' | 'other';

export interface OauthLogFields {
  event: OauthEvent;
  request_id: string;
  result: 'ok' | 'refused' | 'fault';
  reason: OauthReason;
  client: string;
  callbacks: string[];
  latency_ms: number;
  status: number;
  grant?: 'authorization_code' | 'refresh_token' | 'other';
  resource?: ResourceForm;
  scope?: ScopeForm;
  state_sent?: boolean;
  /** register only: did the client's name match our list, or did it get the default? */
  name_matched?: boolean;
  /** connectionMark(); only on `repeat_next_used` and `refresh_reused`. */
  connection?: string;
}

/**
 * Tells two lines of one connection apart from lines of others, without its
 * id: the first 12 hex characters of the SHA-256 of the installation id.
 */
export async function connectionMark(installationId: string): Promise<string> {
  return (await sha256Hex(installationId)).slice(0, 12);
}

const KNOWN_CLIENTS: ReadonlySet<string> = new Set([
  'claude_desktop',
  'chatgpt_desktop',
  'cursor',
  'gemini_cli',
]);

/** Our own client id, or a word for what was sent instead. Never the sent value. */
export function clientLabel(clientId: unknown): string {
  if (typeof clientId !== 'string' || clientId === '') return 'none';
  if (KNOWN_CLIENTS.has(clientId)) return clientId;
  return clientId.startsWith('https://') ? 'url_identity' : 'other';
}

const MAX_CALLBACK_LENGTH = 200;
const MAX_CALLBACKS = 10;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * scheme://host/path of a callback, safe to log. Anybody can send any
 * callback, so the value is treated as hostile text.
 *
 * Dropped: query, fragment, user part, the port of a loopback address.
 * Replaced by `*`: parts that look like an id, a token or an e-mail address,
 * and ChatGPT's connector id. What stays readable is what a developer writes
 * into a route, for example `/api/mcp/auth_callback`.
 */
export function cleanCallback(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') return 'none';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'unparseable';
  }
  const scheme = maskText(url.protocol.slice(0, -1));
  // mailto:, data:, javascript:, urn: carry free text where a host would be.
  if (!url.pathname.startsWith('/') && url.host === '') return `${scheme}:*`;

  const hostname = url.hostname
    .split('.')
    .map((label) => maskText(label))
    .join('.');
  const port = url.port !== '' && !LOOPBACK_HOSTS.has(url.hostname) ? `:${url.port}` : '';
  const host = LOOPBACK_HOSTS.has(url.hostname) ? url.hostname : hostname;

  // An e-mail address may hold a slash, so one `@` spoils the whole path.
  if (/@|%40/.test(url.pathname)) return `${scheme}://${host}${port}/*`;

  const isChatgpt = url.hostname === 'chatgpt.com';
  const path = url.pathname
    .split('/')
    .map((segment, i, all) =>
      isChatgpt && i === 3 && all[1] === 'connector' && all[2] === 'oauth' && segment !== ''
        ? '*'
        : maskText(segment),
    )
    .join('/');
  return `${scheme}://${host}${port}${path}`.slice(0, MAX_CALLBACK_LENGTH);
}

/** The cleaned callbacks of a registration; at most ten. */
export function cleanCallbacks(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_CALLBACKS).map(cleanCallback);
}

// Keeps the readable start of a path part and masks the rest from the first
// piece that could be an id. `user_bound_custom-mcp-48213377` becomes
// `user_bound_custom-mcp-*`.
function maskText(text: string): string {
  if (text === '') return '';
  // Anything outside this set, `@` and percent-encoding included, is not a
  // route name. Mask the whole part.
  if (!/^[A-Za-z0-9._+~-]+$/.test(text)) return '*';
  // A UUID is cut into short pieces by its dashes, so it is looked for whole.
  if (/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(text)) return '*';
  // A random value with `-` or `_` in it (base64url, as our own codes are)
  // would be cut into short pieces that look harmless one by one.
  if (text.length >= 16 && /[A-Z]/.test(text) && /[0-9_-]/.test(text)) return '*';
  let out = '';
  for (const piece of text.split(/([._+~-])/)) {
    if (/^[._+~-]$/.test(piece) || piece === '') {
      out += piece;
      continue;
    }
    if (looksLikeAnId(piece)) return `${out}*`;
    out += piece;
  }
  return out;
}

function looksLikeAnId(piece: string): boolean {
  if (piece.length > 20) return true;
  const digits = piece.replace(/[^0-9]/g, '').length;
  // `v2` and `oauth2` are route names. Three digits or more are not.
  if (digits >= 3) return true;
  if (digits > 0 && piece.length > 8) return true;
  // Mixed case inside a word (`aZbQx`) that is not plain camelCase.
  const word = piece.replace(/OAuth/g, 'Oauth');
  return /[A-Z][a-z]?[A-Z]/.test(word) && /[a-z]/.test(word);
}

export function resourceForm(raw: string | null | undefined, accepted: boolean): ResourceForm {
  if (raw === null || raw === undefined || raw === '') return 'missing';
  if (!accepted) return 'other';
  return new URL(raw).pathname === '/mcp' ? 'long' : 'short';
}

// Registration and sign-in start need no secret, so anybody can call them as
// often as they like. The budget keeps a flood from burying the lines that
// matter. Each event has its own, so a flood of registrations cannot hide a
// token request. A reused token is always logged, and so is a late repeat that
// did not end its connection: it may be a thief.
const LINES_PER_MINUTE: Record<OauthEvent, number> = { register: 60, authorize: 60, token: 300 };
const windows = new Map<OauthEvent, { startMs: number; lines: number; suppressed: number }>();

export function logOauthEvent(fields: OauthLogFields, nowMs: number = Date.now()): void {
  let w = windows.get(fields.event);
  let suppressedBefore = 0;
  if (w === undefined || nowMs - w.startMs >= 60_000) {
    suppressedBefore = w?.suppressed ?? 0;
    w = { startMs: nowMs, lines: 0, suppressed: 0 };
    windows.set(fields.event, w);
  }
  const always =
    fields.reason === 'refresh_reused' ||
    fields.reason === 'code_reused' ||
    fields.reason === 'repeat_next_used';
  if (!always && w.lines >= LINES_PER_MINUTE[fields.event]) {
    w.suppressed += 1;
    return;
  }
  w.lines += 1;
  try {
    console.log(
      JSON.stringify({
        ts: new Date(nowMs).toISOString(),
        kind: 'oauth',
        ...fields,
        ...(suppressedBefore > 0 ? { suppressed_before: suppressedBefore } : {}),
      }),
    );
  } catch {
    // A log line must never break a sign-in.
  }
}

export function _resetOauthLogForTests(): void {
  windows.clear();
}
