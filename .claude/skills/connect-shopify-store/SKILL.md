---
name: connect-shopify-store
description: >
  Connect a Shopify store to workbench (or update an existing store's scopes) by
  minting a non-expiring offline Admin API token via the OAuth authorization code
  grant, storing it where the MCP execute/search tools read it, and verifying it
  live. Use when asked to "connect/add a Shopify store", "set up <store> in
  workbench", "give workbench access to <store>", or "update the scopes for
  <store>". Handles the gotchas: client credentials is blocked on Plus/paid
  stores, and the user's browser is not on this Mac (so the localhost callback
  must be pasted back).
license: MIT
---

# connect-shopify-store — get an Admin API token into workbench

Workbench's `resolveAccessToken()` (packages/shopify-admin/src/utils/resolve-token.ts)
reads an **offline token** from `~/.shopify-mcp/tokens/{shop}__offline.json` when a
store has no client_id/secret in `workbench.config.ts`. The MCP `execute`/`search`
tools then work by passing `shop`. This skill mints and stores that token.

## Why OAuth and not a curl

- **Client credentials grant is blocked** on these stores. They're Shopify **Plus/paid**,
  which returns `400 shop_not_permitted`. There is no setting to enable it. Do not
  retry that path.
- The **authorization code grant** yields a non-expiring **offline** token (`shpca_…`).
  That is the supported path here.

## Token lifetime

Offline tokens **do not expire**. They stay valid until the app is uninstalled, the
token is revoked, or **scopes change AND the user re-authorizes**. Changing requested
scopes alone does nothing — the existing token is frozen at its granted scopes until a
fresh approval. So **updating scopes = re-run this skill** for that store.

## Prerequisites (check, don't assume)

`.env` (gitignored, at repo root) must supply the minting app's credentials. Bun
auto-loads `.env`, so the script picks these up:

```bash
grep -q '^SHOPIFY_API_KEY=' .env && grep -q '^SHOPIFY_API_SECRET=' .env \
  && echo "app creds present" || echo "MISSING SHOPIFY_API_KEY / SHOPIFY_API_SECRET in .env"
```

Current minting app: **"Nate Workbench | Lazer"**, client_id `9e069e4a6cc0f2895573253394d48a17`.
Its `http://localhost:3456/auth/callback` redirect is already whitelisted, and it can
install across the Brooklinen dev stores. A *new* app would need that redirect added
once under Allowed redirection URL(s).

## Run it

Ask the user for the **store handle** (from `admin.shopify.com/store/<handle>`) and,
only if different from `SHOPIFY_DEFAULT_SCOPES`, the **scopes**.

**Step 1 — start the flow** (runs the server in the background so it survives the wait):

```bash
bun run packages/shopify-admin/scripts/oauth-local.ts <store-handle> [scopes]
```

Surface the printed **authorize URL** to the user and ask them to open it in their
browser and approve.

**Step 2 — capture the token.** Two outcomes:

- If their browser is on this Mac, the localhost page loads and the token is captured
  and verified automatically — you'll see `✅ Stored offline token` in the output.
- If their browser is elsewhere (the usual case here), the localhost page won't load.
  Ask them to **paste the full `localhost:3456/auth/callback?...` URL** from the address
  bar, then exchange it directly (the background server can be left to time out, or
  killed via `lsof -nP -iTCP:3456 -sTCP:LISTEN -t | xargs -r kill`):

```bash
bun run packages/shopify-admin/scripts/oauth-local.ts --exchange "<pasted callback URL>"
```

The script verifies HMAC with the app secret, exchanges the code, stores the offline
token, and runs a live `{ shop { name } }` query. Report the granted scope and the
HTTP 200 verification to the user.

## Notes

- Requesting `read_*,write_*` collapses to granted `write_*` (write implies read).
- Auth codes are single-use and short-lived (a few minutes) — exchange promptly.
- If you see `Unauthorized Access` / `redirect_uri is not whitelisted`, the app isn't
  allowed to install on that store (or the redirect URL isn't saved) — surface it; for
  a single-store custom-distribution app you'd add the store as a target or use a
  different app.
- Connected so far: `brooklinen2-dev`, `brooklinen-tech-dev`.
