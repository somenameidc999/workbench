/**
 * Connect a Shopify store to workbench via the OAuth authorization code grant.
 * Produces a non-expiring offline Admin API token and stores it where
 * resolveAccessToken() reads it (~/.shopify-mcp/tokens/).
 *
 * Client credentials does NOT work on these stores (Plus/paid -> shop_not_permitted),
 * so this is the supported path. See .claude/skills/connect-shopify-store.
 *
 * Bun auto-loads .env from the repo root, which should supply:
 *   SHOPIFY_API_KEY        app client_id
 *   SHOPIFY_API_SECRET     app client_secret (shpss_...)
 *   SHOPIFY_DEFAULT_SCOPES comma-separated default scopes
 *   SHOPIFY_API_VERSION    used for the verification query
 *
 * Two modes:
 *   1. Start the flow (prints authorize URL, waits on localhost callback):
 *        bun run packages/shopify-admin/scripts/oauth-local.ts <shop> [scopes]
 *   2. Exchange a pasted callback URL (when the browser isn't on this Mac):
 *        bun run packages/shopify-admin/scripts/oauth-local.ts --exchange "<full localhost callback url>"
 */
import { randomUUID } from "node:crypto";
import { buildOAuthUrl } from "../src/utils/shopify-oauth/oauth-url.js";
import { verifyHMAC, isValidShopDomain } from "../src/utils/shopify-oauth/hmac.js";
import { exchangeCodeForToken } from "../src/utils/shopify-oauth/token-exchange.js";
import { FileTokenStore } from "../src/utils/shopify-oauth/token-store/file-store.js";

const apiKey = process.env.SHOPIFY_API_KEY ?? "";
const apiSecret = process.env.SHOPIFY_API_SECRET ?? "";
const apiVersion = process.env.SHOPIFY_API_VERSION ?? "2026-04";
const port = Number(process.env.OAUTH_PORT ?? 3456);
const store = new FileTokenStore();

if (!apiKey || !apiSecret) {
  console.error("Missing SHOPIFY_API_KEY / SHOPIFY_API_SECRET (set them in .env).");
  process.exit(1);
}

function normalizeShop(raw: string): string {
  const h = raw.replace(/^https?:\/\//, "").replace(/\/$/, "").split("/")[0] ?? raw;
  return h.includes(".") ? h : `${h}.myshopify.com`;
}

/** Exchange a callback's params for a token, store it, verify it live. */
async function finish(params: URLSearchParams): Promise<void> {
  const code = params.get("code");
  const shop = params.get("shop");
  if (!code || !shop || !params.get("hmac")) throw new Error("Missing code/shop/hmac in callback.");
  if (!isValidShopDomain(shop)) throw new Error(`Invalid shop domain: ${shop}`);
  if (!verifyHMAC(params, apiSecret)) throw new Error("HMAC validation failed (wrong app secret?).");

  const token = await exchangeCodeForToken({ shop, code, apiKey, apiSecret });
  await store.set({
    access_token: token.access_token,
    scope: token.scope,
    shop,
    app_name: process.env.SHOPIFY_APP_NAME ?? "nate-workbench-lazer",
    created_at: new Date().toISOString(),
    source: "oauth-local-script",
    token_type: "offline",
  });

  const res = await fetch(`https://${shop}/admin/api/${apiVersion}/graphql.json`, {
    method: "POST",
    headers: { "X-Shopify-Access-Token": token.access_token, "Content-Type": "application/json" },
    body: JSON.stringify({ query: "{ shop { name myshopifyDomain plan { displayName } } }" }),
  });
  console.error(`\n✅ Stored offline token for ${shop}`);
  console.error(`   token: ${token.access_token.slice(0, 8)}…   granted scope: ${token.scope}`);
  console.error(`   verify (api ${apiVersion}) HTTP ${res.status}: ${await res.text()}`);
}

const [, , arg1, arg2] = process.argv;

// Mode 2: exchange a pasted callback URL.
if (arg1 === "--exchange") {
  if (!arg2) {
    console.error('Usage: ... --exchange "http://localhost:3456/auth/callback?code=...&shop=...&hmac=..."');
    process.exit(1);
  }
  try {
    await finish(new URL(arg2).searchParams);
    process.exit(0);
  } catch (e) {
    console.error(`\n❌ ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

// Mode 1: start the flow.
if (!arg1) {
  console.error("Usage: ... <shop-handle-or-domain> [scopes]");
  process.exit(1);
}
const shop = normalizeShop(arg1);
const scopes = arg2 ?? process.env.SHOPIFY_DEFAULT_SCOPES ?? "read_products";
const nonce = randomUUID();
const redirectUri = `http://localhost:${port}/auth/callback`;
const authorizeUrl = buildOAuthUrl({ shop, apiKey, scopes, redirectUri, nonce });

console.error("====================================================================");
console.error(`Connecting: ${shop}   scopes: ${scopes}`);
console.error("ADD (once per app) to Allowed redirection URL(s):");
console.error(`   ${redirectUri}`);
console.error("--------------------------------------------------------------------");
console.error("OPEN this URL in your browser and approve:");
console.error(`   ${authorizeUrl}`);
console.error("--------------------------------------------------------------------");
console.error("If localhost loads here, the token is captured automatically.");
console.error("If your browser is on another machine, paste the resulting");
console.error("localhost:3456/auth/callback?... URL and run with --exchange.");
console.error("====================================================================");
console.error("Waiting for callback (5 min timeout)...");

const server = Bun.serve({
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname !== "/auth/callback") return new Response("ok");
    if (url.searchParams.get("state") !== nonce)
      return new Response("State mismatch", { status: 403 });
    try {
      await finish(url.searchParams);
      setTimeout(() => { server.stop(); process.exit(0); }, 300);
      return new Response(
        `<html><body style="font-family:system-ui;max-width:600px;margin:80px auto;text-align:center"><h1>✅ Token captured</h1><p>${url.searchParams.get("shop")}</p><p>You can close this tab.</p></body></html>`,
        { headers: { "Content-Type": "text/html" } },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`\n❌ ${msg}`);
      setTimeout(() => { server.stop(); process.exit(1); }, 300);
      return new Response(`OAuth error: ${msg}`, { status: 500 });
    }
  },
});

setTimeout(() => { console.error("\n⌛ Timed out."); server.stop(); process.exit(1); }, 300_000);
