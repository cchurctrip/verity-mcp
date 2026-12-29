# verity-mcp deploy runbook

Owner-executable steps to ship the MCP server to `mcp.verityskills.com` and start serving agents. Each step lists the exact command, the time it should take, and the verification you should see.

The Worker is built on the Cloudflare Workers **Bundled plan** ($5/mo per account). `wrangler.toml` already pins `[limits].cpu_ms = 50` so Sentry init has headroom on cold start.

## Step 1: Cloudflare account auth (5 min)

```bash
cd ~/workspace/verity-mcp
npx wrangler login
```

A browser tab opens; sign in with the Cloudflare account that owns `verityskills.com`. Confirm the auth scopes Cloudflare requests, then close the tab.

Verify:

```bash
npx wrangler whoami
```

You should see the email and Cloudflare account ID. Note the account ID; you'll need it for the secrets in Step 3 (Wrangler picks it up automatically, but having it handy is useful for the Sentry project setup in Step 2).

## Step 2: Sentry project for verity-mcp (5 min)

Create a new Sentry project at https://sentry.io for the Worker. Settings:

- **Platform:** JavaScript -> Cloudflare Workers
- **Project name:** `verity-mcp`
- **Team:** the team that owns Verity

Copy the DSN from the project's "Client Keys" page. It looks like `https://<key>@<org>.ingest.sentry.io/<project-id>`. Keep it open for Step 3.

If you'd rather defer Sentry to a follow-up PR: skip this step. The Worker handles a missing `SENTRY_DSN` gracefully (returns `undefined` from `buildSentryConfig`; the `Sentry.withSentry` wrap runs the handler unwrapped). Structured logs via `wrangler tail` are the fallback observability surface.

## Step 3: Set Wrangler secrets (5 min)

```bash
# Required: the bearer-auth proxy needs Sentry to surface uncaught exceptions
echo "https://<your-sentry-dsn>" | npx wrangler secret put SENTRY_DSN --env preview
echo "https://<your-sentry-dsn>" | npx wrangler secret put SENTRY_DSN --env production

# Optional: per-tool kill switch (comma-separated). Empty means all tools live.
# Set this only if you need to temporarily disable a tool without redeploying.
# echo "" | npx wrangler secret put MCP_TOOLS_DISABLED --env production

# Optional: global kill switch. Set to "on" to take the whole worker offline.
# Health endpoint stays reachable so the smoke cron records a status=skipped
# instead of paging.
# echo "off" | npx wrangler secret put MCP_KILL_SWITCH --env production
```

Verify each secret was stored:

```bash
npx wrangler secret list --env production
```

You should see `SENTRY_DSN` in the list (the value itself is not displayed).

## Step 4: Preview deploy + manual smoke (10 min)

```bash
npx wrangler deploy --env preview
```

This deploys to `verity-mcp-preview.<account>.workers.dev`. Wrangler prints the worker URL on the last line; copy it. Time: about 20-40 seconds for upload + propagation.

Smoke test from a terminal:

```bash
PREVIEW_URL="https://verity-mcp-preview.<account>.workers.dev"

# 1. Health endpoint (no auth required)
curl -sS "$PREVIEW_URL/health" | python3 -m json.tool
# Expect: { "status": "ok", "uptime_s": N, "kill_switch_engaged": false, ... }

# 2. JSON-RPC initialize
curl -sS -X POST "$PREVIEW_URL/mcp" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  | python3 -m json.tool
# Expect: result with protocolVersion "2025-03-26" + serverInfo verity-mcp 1.0.0

# 3. tools/list
curl -sS -X POST "$PREVIEW_URL/mcp" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | python3 -m json.tool
# Expect: result.tools array with the 6 advertised tools

# 4. coordination-heat with no bearer -> upstream 401 (every tool needs a key now)
curl -sS -X POST "$PREVIEW_URL/mcp" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"coordination-heat","arguments":{"subject":"GME"}}}' \
  | python3 -m json.tool
# Expect: forward of the upstream 401 (no x-verity-key sent). Re-run with
# -H 'authorization: Bearer vtk_<your-token>' to get a scored response.

# 5. Authenticated verity-score (replace vtk_ token with a real one)
curl -sS -X POST "$PREVIEW_URL/mcp" \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer vtk_<your-token>' \
  -d '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"verity-score","arguments":{"subject":"NVDA"}}}' \
  | python3 -m json.tool
# Expect: forward of the upstream verity-score response
```

If any smoke fails, check the worker logs:

```bash
npx wrangler tail --env preview
```

Then trigger the failing request again and watch the structured log line. Every line carries `request_id`, `outcome_kind`, `tool`, `upstream_status`, `error`. Most failures are obvious from these fields.

If Sentry is wired, check the Sentry dashboard for any errors that captured.

## Step 5: DNS CNAME (15 min including propagation)

In Cloudflare DNS for `verityskills.com`, add:

| Type | Name | Target | Proxy |
|---|---|---|---|
| CNAME | `mcp` | `<your-account>.workers.dev` | Proxied (orange cloud) |

The exact CNAME target depends on your Workers domain. Easiest way to find it: run `wrangler whoami` and use `<subdomain>.workers.dev` where subdomain is your account workers subdomain.

Wait for DNS propagation. Verify:

```bash
dig +short mcp.verityskills.com
# Expect: at least one Cloudflare anycast IP
```

## Step 6: Production deploy (5 min)

```bash
npx wrangler deploy --env production
```

This deploys to the custom domain `mcp.verityskills.com` per the `wrangler.toml [env.production.routes]` config. The route + custom_domain entries are already pinned in the repo.

Re-run the smoke commands from Step 4 against `https://mcp.verityskills.com` instead of the preview URL.

## Step 7: Enable synthetic-smoke monitoring (5 min)

Flip the parent-repo Vercel environment variable so the cron stops skipping its checks:

```bash
cd ~/workspace/workspace-verity
# Or use the Vercel dashboard. The CLI:
echo "true" | vercel env add MCP_HEALTH_EXPECTED production
vercel env pull .env.production.local
```

The cron at `cchurctrip/verity:app/api/cron/mcp-synthetic-smoke/route.ts` pings `mcp.verityskills.com/health` every 5 minutes. When `MCP_HEALTH_EXPECTED=true` and the ping fails (or returns `kill_switch_engaged: false` with a non-200), it fires a Sentry alert.

Wait 5-10 minutes after flipping the flag and check Vercel cron logs or Sentry for the first successful smoke.

## Step 8: Smoke check from a real MCP client (10 min)

The Worker is live. Now confirm a real agent can use it.

**Claude Desktop:** edit `~/Library/Application Support/Claude/claude_desktop_config.json` (or paste from `docs/CLAUDE_DESKTOP.md`):

```json
{
  "mcpServers": {
    "verity": {
      "type": "http",
      "url": "https://mcp.verityskills.com/mcp",
      "headers": {
        "Authorization": "Bearer vtk_<your-token>"
      }
    }
  }
}
```

Fully quit Claude Desktop (Cmd-Q), relaunch. Open a new conversation, ask: "Use the verity-score tool to check NVDA." Claude should invoke `tools/call` against the Worker. If your Claude Desktop build is older and rejects `type: "http"`, fall back to the `mcp-remote` stdio bridge per `docs/CLAUDE_DESKTOP.md`.

**Cursor:** Settings -> MCP -> Add Server. URL: `https://mcp.verityskills.com/mcp`. Auth: bearer.

## Operational notes

- **Rotate `SENTRY_DSN`:** repeat Step 3.
- **Roll back a bad deploy:** `npx wrangler rollback <version-id> --env production`, with the id you noted before the deployment. Do not leave the id out: setting a secret also creates a version, so "the previous one" may not be the one you mean.
- **Watch live traffic:** `npx wrangler tail --env production` streams the structured log lines.
- **Disable a single tool:** `echo "<tool-name>" | npx wrangler secret put MCP_TOOLS_DISABLED --env production`. Effects are global immediately.
- **Take the whole worker offline:** `echo "on" | npx wrangler secret put MCP_KILL_SWITCH --env production`. `/health` stays reachable; the smoke cron records `status=skipped`.

## Sign-in update: two deployments

The first makes the Worker accept more and answer repeated refresh tokens. The second publishes the new address and checks sign-in tokens on every request. Leave at least a day between them.

The order protects connections. A 401 on every request makes a client refresh several times at once, and only a Worker with a working `MCP_REFRESH_DERIVATION_SECRET` survives that. It answers a repeat with the same next token, or, if that one was used too, with 429 and without ending the connection. So the pull request "check tokens on every method" is merged only after deployment 1 is live and `/health` shows `refresh_repeat_ready: true`.

### Before each deployment

```bash
cd ~/workspace/verity-mcp && git checkout main && git pull --ff-only && npm ci
npx wrangler deployments status --env production    # note the version id: this is the way back
curl -s https://mcp.verityskills.com/health         # note "commit"
```

### Deployment 1: accept

**Do not deploy a commit whose `/health` has no `refresh_repeat_ready` field.** Such a commit ends connections that send a refresh token twice, and does not answer the repeat yet. Check before you deploy: `grep refresh_repeat_ready src/index.ts` must find it.

```bash
# Makes a random secret and hands it to Cloudflare. It is never shown.
openssl rand -hex 32 | npx wrangler secret put MCP_REFRESH_DERIVATION_SECRET --env production

# Shows the name only. Without the secret nothing is deployed.
npx wrangler secret list --env production | grep MCP_REFRESH_DERIVATION_SECRET && npm run deploy
curl -s https://mcp.verityskills.com/health
```

`secret put` goes live at once, as a new version of the code that is running. That code ignores the secret. `npm run deploy` ends with the probe; every line must say PASS. In `/health`, `commit` must be the new one and `refresh_repeat_ready` must be `true`.

Then use one assistant that was connected BEFORE the deployment, more than an hour after its last use, so that it has to refresh. Watch it:

```bash
npx wrangler tail --env production --format json | grep --line-buffered '\\"kind\\":\\"oauth\\"'
```

Expect a line with `"grant":"refresh_token"` and `"reason":"ok"`, and an answer in the assistant.

### Deployment 2: publish

First check deployment 1. Stop if this does not print `true`:

```bash
curl -s https://mcp.verityskills.com/health | jq .refresh_repeat_ready
```

Merge three pull requests, in this order: "a late repeat of a refresh token no longer ends the connection", "check tokens on every method", and the one that sets `MCP_DISCOVERY_STAGE = "2"` for production in `wrangler.toml`. Deploy them together. Do "Before each deployment" again: the way back is now deployment 1. Then:

```bash
npm run deploy
curl -s https://mcp.verityskills.com/.well-known/oauth-protected-resource/mcp   # "resource" ends in /mcp
```

In the first days, look for two reasons in the log: `repeat_next_used` (a late request; the connection stays) and `refresh_reused` (the connection ended). A few of the first are normal. The first followed by the second more than a minute later, with the same `connection`, can be a stolen token. `connection` is a short hash; it stands for one connection and is not its id.

### Total age of a connection

No new secret, setting or migration. A connection ends 365 days after its sign-in; then the person signs in again. The log says `connection_too_old`, or `refresh_expired` for a token that ran out on that day. Before May 2027 there must be no `connection_too_old`.

### The way back

```bash
npx wrangler rollback <version-id> --env production
curl -s https://mcp.verityskills.com/health
```

- After deployment 1: back to the id noted before it. Connections that worked before stay. Clients that first connected after deployment 1 and send no `resource`, or the `/mcp` address, fail until you deploy again.
- After deployment 2: only back to deployment 1. An older version refuses clients that learned the `/mcp` address.
- If only repeated refresh tokens are the problem: also go back to the id noted before deployment 1. Never delete the secret while the new code is live: that ends connections that send a refresh token twice.
- Before you deploy again after going back: set the secret again, check that its name is listed, and check `refresh_repeat_ready` in `/health` afterwards.

## Dependabot secret-scope mirror (one-time, for Codex CI on bot PRs)

GitHub treats Actions secrets and Dependabot secrets as separate scopes by design. Dependabot-authored PRs cannot read Actions secrets. The Codex CI workflow (`code-review.yml`) needs `OPENAI_API_KEY` available on bot PRs too, otherwise it fails with `OPENAI_API_KEY not set` while the substantive checks still pass (the same scar tissue captured in `feedback_dependabot_secret_scope_mirror.md`).

One-time mirror after VRT-146b ships (and after every secret rotation that affects bot-PR-visible workflows):

```bash
# From a clone of cchurctrip/verity-mcp, with gh authenticated.
gh secret set OPENAI_API_KEY --app dependabot --body "$OPENAI_API_KEY"
gh secret list --app dependabot          # verify the entry exists
```

Repeat for any future secret a workflow reads on bot-authored PRs (none today beyond `OPENAI_API_KEY`).

If a Dependabot PR ever shows the Codex CI check failing with a missing-secret message: re-run the mirror command above. The substantive gates (ci, sast, osv-scanner) do not depend on this and stay green either way.

## Costs

- Cloudflare Workers Bundled plan: $5/mo per account.
- Sentry: free tier covers up to 5k errors/mo per project. Above that, $26/mo per 50k errors.
- DNS: included with Cloudflare.

Total expected: $5-31/mo depending on Sentry tier.

## Time budget

Soup to nuts, deploying for the first time: 45-60 minutes including DNS propagation. Subsequent deploys: 5 minutes.

## Common failures

1. **`wrangler deploy` fails with "Authentication error":** re-run `wrangler login`.
2. **`/mcp` returns 503 KILL_SWITCH_ENGAGED:** unset `MCP_KILL_SWITCH` via `wrangler secret delete MCP_KILL_SWITCH --env production`.
3. **`/mcp` returns INVALID_BEARER_FORMAT:** the bearer regex is strict: `/^Bearer (vtk_[A-Za-z0-9]+)(?![\s\S])/`. The trailing `(?![\s\S])` end-anchor is intentional and stricter than `$`. It rejects trailing newline / CR / LF on top of all other trailing characters (the scar tissue is `feedback_js_regex_dollar_end_anchor_newline.md` from main-repo PR #404). No whitespace, no trailing characters, no quotes. Use the raw token as issued.
4. **DNS not resolving 10 minutes after CNAME add:** Cloudflare proxied records can take up to 24h to fully propagate in rare cases. The Worker is reachable at `<worker>.<account>.workers.dev` immediately; use that as a fallback while DNS propagates.
5. **Bundle size error on deploy:** the worker bundle is 102 KiB gzip on the Bundled plan ceiling of 10 MiB. If you ever hit it, check `node_modules/@sentry` for accidental large transitive deps.
