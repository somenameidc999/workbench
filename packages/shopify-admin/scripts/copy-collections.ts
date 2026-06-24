/**
 * Copy ALL collections (smart + manual, incl. their images, SEO, rules, and product
 * membership) from a READ-ONLY source store to a destination store.
 *
 *   SOURCE: brooklinen2-dev.myshopify.com   (READ-ONLY — never mutated)
 *   DEST:   brooklinen-tech-dev.myshopify.com
 *
 * Mirrors copy-metaobjects.ts: FileTokenStore tokens, a read-only source guard, a
 * throttle-retry GraphQL client, a --dry-run flag, handle-keyed idempotent upserts,
 * image re-upload via fileCreate (originalSource = source CDN url) with a sidecar map
 * for re-runnable idempotency, and a SUMMARY at the end.
 *
 * What it does, per source collection (keyed on `handle`):
 *   1. SMART (ruleSet != null): create/update with `collectionCreate`/`collectionUpdate`
 *      passing the portable ruleSet. Rules whose conditionObject is a store-specific GID
 *      (metafield-definition / category) are detected and REPORTED, not silently shipped.
 *   2. MANUAL (ruleSet == null): create/update the collection, then map its product
 *      membership by PRODUCT HANDLE to dest product GIDs and add via collectionAddProductsV2.
 *      Members whose product handle doesn't exist in the dest are REPORTED (counted), not failed.
 *   3. IMAGE: if present, re-upload to dest via fileCreate (IMAGE, originalSource=src url),
 *      reuse via sidecar on re-run, and set it with collectionUpdate(image:{ src }).
 *
 * Tokens come from ~/.shopify-mcp/tokens/. The dest token needs write_products (+ files).
 * The source token only needs read access. brooklinen2-dev is NEVER written to.
 *
 *   bun run packages/shopify-admin/scripts/copy-collections.ts --dry-run   # read + plan, no writes
 *   bun run packages/shopify-admin/scripts/copy-collections.ts             # real run
 *   bun run packages/shopify-admin/scripts/copy-collections.ts --only=last-call,frontpage
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FileTokenStore } from "../src/utils/shopify-oauth/token-store/file-store.js";

const SOURCE = "brooklinen2-dev.myshopify.com";
const DEST = "brooklinen-tech-dev.myshopify.com";
const API = process.env.SHOPIFY_API_VERSION ?? "2026-04";

const DRY = process.argv.includes("--dry-run");
const onlyArg = process.argv.find((a) => a.startsWith("--only="));
const ONLY = onlyArg ? onlyArg.slice("--only=".length).split(",").map((s) => s.trim()).filter(Boolean) : null;

const SIDECAR_DIR = join(process.env.HOME ?? "~", ".shopify-mcp", "migrations");
const SIDECAR_FILE = join(SIDECAR_DIR, `${SOURCE}__to__${DEST}__collection-images.json`);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// GraphQL clients (identical pattern to copy-metaobjects.ts)
// ---------------------------------------------------------------------------
type Gql = (query: string, variables?: Record<string, unknown>) => Promise<any>;

async function tokenFor(shop: string): Promise<string> {
  const store = new FileTokenStore();
  const t = await store.get(shop, "offline");
  if (!t?.access_token) {
    throw new Error(`No offline token for ${shop}. Mint one with scripts/oauth-local.ts.`);
  }
  return t.access_token;
}

function makeClient(shop: string, token: string, opts: { readOnly?: boolean } = {}): Gql {
  const url = `https://${shop}/admin/api/${API}/graphql.json`;
  return async function gql(query, variables) {
    if (opts.readOnly && /(^|\s)mutation(\s|\{)/i.test(query)) {
      throw new Error(`READ-ONLY guard: refusing to send a mutation to ${shop}`);
    }
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, {
        method: "POST",
        headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables }),
      });
      if (res.status === 429 || res.status >= 500) {
        if (attempt < 6) { await sleep(1500 * (attempt + 1)); continue; }
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from ${shop}: ${(await res.text()).slice(0, 600)}`);
      }
      const json = (await res.json()) as { data?: any; errors?: Array<{ message: string; extensions?: any }> };
      if (json.errors?.length) {
        const throttled = json.errors.some(
          (e) => e.extensions?.code === "THROTTLED" || /throttl/i.test(e.message),
        );
        if (throttled && attempt < 6) { await sleep(2000 * (attempt + 1)); continue; }
        throw new Error(`GraphQL errors from ${shop}: ${json.errors.map((e) => e.message).join("; ")}`);
      }
      return json.data;
    }
  };
}

// ---------------------------------------------------------------------------
// Read source
// ---------------------------------------------------------------------------
/**
 * Read every source collection. The `conditionObject` union carries the store-specific
 * GID (metafield-definition / category) for non-text rules; we read its __typename so we
 * can detect and report rules that won't port cleanly to the dest.
 */
async function readCollections(src: Gql) {
  const nodes: any[] = [];
  let cursor: string | null = null;
  do {
    const data = await src(
      `query($c:String){
        collections(first:50, after:$c){
          pageInfo{ hasNextPage endCursor }
          nodes{
            id handle title descriptionHtml sortOrder templateSuffix
            image{ url altText }
            seo{ title description }
            ruleSet{
              appliedDisjunctively
              rules{
                column relation condition
                conditionObject{ __typename
                  ... on CollectionRuleMetafieldCondition{ metafieldDefinition{ id key namespace } }
                }
              }
            }
          }
        }
      }`,
      { c: cursor },
    );
    const conn = data.collections;
    nodes.push(...conn.nodes);
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  return nodes;
}

/** For a manual collection, read its product membership as product HANDLES (store-portable). */
async function readMemberHandles(src: Gql, collectionId: string): Promise<string[]> {
  const handles: string[] = [];
  let cursor: string | null = null;
  do {
    const data = await src(
      `query($id:ID!,$c:String){
        collection(id:$id){
          products(first:250, after:$c){
            pageInfo{ hasNextPage endCursor }
            nodes{ handle }
          }
        }
      }`,
      { id: collectionId, c: cursor },
    );
    const conn = data.collection.products;
    for (const p of conn.nodes) handles.push(p.handle);
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  return handles;
}

// ---------------------------------------------------------------------------
// Rule portability
// ---------------------------------------------------------------------------
/**
 * A rule is non-portable when its conditionObject references a store-specific GID:
 *   - CollectionRuleMetafieldCondition  -> metafield definition GID
 *   - CollectionRule*CategoryCondition  -> Shopify taxonomy/category node (carried in `condition`)
 * Text conditions (CollectionRuleTextCondition / no conditionObject) are fully portable.
 * We still SEND the rule (Shopify recreates category rules from the `condition` string), but we
 * REPORT metafield-definition rules because their GID won't resolve on the dest.
 */
function ruleNonPortableReason(rule: any): string | null {
  const co = rule.conditionObject;
  if (!co) return null;
  if (co.__typename === "CollectionRuleMetafieldCondition") {
    return `metafield-definition rule (${co.metafieldDefinition?.namespace}.${co.metafieldDefinition?.key}) — GID is store-specific`;
  }
  return null;
}

/** Build the portable CollectionRuleSetInput from a source ruleSet. */
function ruleSetInput(ruleSet: any) {
  return {
    appliedDisjunctively: ruleSet.appliedDisjunctively,
    rules: ruleSet.rules.map((r: any) => ({
      column: r.column,
      relation: r.relation,
      condition: r.condition,
    })),
  };
}

// ---------------------------------------------------------------------------
// Sidecar (collection-image idempotency)
// ---------------------------------------------------------------------------
async function loadSidecar(): Promise<Record<string, string>> {
  try { return JSON.parse(await readFile(SIDECAR_FILE, "utf-8")); } catch { return {}; }
}
async function saveSidecar(map: Record<string, string>) {
  await mkdir(SIDECAR_DIR, { recursive: true });
  await writeFile(SIDECAR_FILE, JSON.stringify(map, null, 2));
}

/** Re-upload a source image CDN url into the dest; returns the new MediaImage GID + its url. */
async function uploadImage(dest: Gql, srcUrl: string, alt: string | null): Promise<string> {
  const data = await dest(
    `mutation($files:[FileCreateInput!]!){
      fileCreate(files:$files){
        files{ id fileStatus alt }
        userErrors{ field message code }
      }
    }`,
    {
      files: [{
        originalSource: srcUrl,
        contentType: "IMAGE",
        alt: alt ?? undefined,
        duplicateResolutionMode: "APPEND_UUID",
      }],
    },
  );
  const r = data.fileCreate;
  if (r.userErrors.length) throw new Error(`fileCreate ${srcUrl}: ${JSON.stringify(r.userErrors)}`);
  return r.files[0].id;
}

/** Resolve a dest MediaImage GID to its READY CDN url (image upload is async). */
async function imageUrlForMediaId(dest: Gql, mediaId: string): Promise<string | null> {
  for (let i = 0; i < 20; i++) {
    const data = await dest(
      `query($id:ID!){ node(id:$id){ ... on MediaImage{ fileStatus image{ url } } } }`,
      { id: mediaId },
    );
    const st = data.node?.fileStatus;
    const url = data.node?.image?.url;
    if (st === "READY" && url) return url;
    if (st === "FAILED") return null;
    await sleep(1500);
  }
  return null; // still processing — image not yet available to attach
}

// ---------------------------------------------------------------------------
// Dest writes — collections
// ---------------------------------------------------------------------------
function baseInput(c: any) {
  const input: any = { title: c.title, handle: c.handle };
  if (c.descriptionHtml != null) input.descriptionHtml = c.descriptionHtml;
  if (c.sortOrder) input.sortOrder = c.sortOrder;
  if (c.templateSuffix != null) input.templateSuffix = c.templateSuffix;
  if (c.seo && (c.seo.title || c.seo.description)) {
    input.seo = { title: c.seo.title ?? undefined, description: c.seo.description ?? undefined };
  }
  return input;
}

/** Find an existing dest collection GID by handle (idempotency). */
async function destCollectionByHandle(dest: Gql, handle: string): Promise<string | null> {
  const data = await dest(`query($h:String!){ collectionByHandle(handle:$h){ id } }`, { h: handle });
  return data.collectionByHandle?.id ?? null;
}

/** Resolve dest product GIDs for a list of source product handles. Returns {map, missing}. */
async function mapHandlesToDestProducts(dest: Gql, handles: string[]) {
  const map = new Map<string, string>();
  const missing: string[] = [];
  for (const h of handles) {
    if (map.has(h)) continue;
    const data = await dest(`query($h:String!){ productByHandle(handle:$h){ id } }`, { h });
    const id = data.productByHandle?.id;
    if (id) map.set(h, id);
    else missing.push(h);
  }
  return { map, missing };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  console.log(`\n${DRY ? "DRY-RUN — " : ""}Copy collections: ${SOURCE} (read-only) -> ${DEST}\n`);

  const src = makeClient(SOURCE, await tokenFor(SOURCE), { readOnly: true });
  const dest = makeClient(DEST, await tokenFor(DEST));

  // --- READ source ---
  let cols = await readCollections(src);
  if (ONLY) cols = cols.filter((c) => ONLY.includes(c.handle));
  const smart = cols.filter((c) => c.ruleSet);
  const manual = cols.filter((c) => !c.ruleSet);
  const withImage = cols.filter((c) => c.image?.url);
  console.log(`Source collections: ${cols.length}${ONLY ? ` (filtered to ${ONLY.join(", ")})` : ""}`);
  console.log(`  smart: ${smart.length}   manual: ${manual.length}   with image: ${withImage.length}`);

  // detect non-portable rules
  const nonPortableRules: Array<{ handle: string; reason: string }> = [];
  for (const c of smart)
    for (const r of c.ruleSet.rules) {
      const reason = ruleNonPortableReason(r);
      if (reason) nonPortableRules.push({ handle: c.handle, reason });
    }

  // read manual memberships (as handles) up front so dry-run can report them too
  const memberHandlesByCol = new Map<string, string[]>();
  let totalMemberships = 0;
  for (const c of manual) {
    const handles = await readMemberHandles(src, c.id);
    memberHandlesByCol.set(c.handle, handles);
    totalMemberships += handles.length;
  }
  const distinctMemberHandles = new Set<string>();
  for (const hs of memberHandlesByCol.values()) for (const h of hs) distinctMemberHandles.add(h);
  console.log(`  manual memberships: ${totalMemberships} (${distinctMemberHandles.size} distinct product handles)`);
  if (nonPortableRules.length) console.log(`  non-portable smart rules: ${nonPortableRules.length}`);

  // probe dest product overlap (so the plan is honest about what membership can be set)
  const { map: destProductMap, missing: missingHandles } =
    await mapHandlesToDestProducts(dest, [...distinctMemberHandles]);
  console.log(
    `  dest products matching member handles: ${destProductMap.size}/${distinctMemberHandles.size}` +
    ` (missing in dest: ${missingHandles.length})`,
  );

  if (DRY) {
    console.log("\nDRY-RUN plan:");
    console.log(`  would create/update ${cols.length} collections (${smart.length} smart, ${manual.length} manual)`);
    console.log(`  would re-upload ${withImage.length} collection images`);
    console.log(`  would set ${destProductMap.size} of ${totalMemberships} memberships (rest missing-in-dest)`);
    if (nonPortableRules.length) {
      console.log(`  non-portable rules (reported, still attempted):`);
      for (const n of nonPortableRules.slice(0, 20)) console.log(`    - ${n.handle}: ${n.reason}`);
    }
    console.log("\nDRY-RUN complete. No writes performed.");
    return;
  }

  const summary = {
    created: 0, updated: 0, smart: 0, manual: 0,
    imagesUploaded: 0, imagesReused: 0, imagesFailed: 0,
    membershipsSet: 0, membershipsSkipped: 0,
    errors: [] as string[],
  };
  const imageMap = await loadSidecar(); // source image url -> dest MediaImage GID

  // --- collections ---
  console.log("\n== Collections ==");
  let i = 0;
  for (const c of cols) {
    i++;
    try {
      const existing = await destCollectionByHandle(dest, c.handle);
      const input = baseInput(c);
      if (c.ruleSet) input.ruleSet = ruleSetInput(c.ruleSet);

      let destId: string;
      if (existing) {
        input.id = existing;
        const data = await dest(
          `mutation($input:CollectionInput!){
            collectionUpdate(input:$input){ collection{ id } userErrors{ field message } }
          }`,
          { input },
        );
        const r = data.collectionUpdate;
        if (r.userErrors.length) throw new Error(`update ${c.handle}: ${JSON.stringify(r.userErrors)}`);
        destId = r.collection.id;
        summary.updated++;
      } else {
        const data = await dest(
          `mutation($input:CollectionInput!){
            collectionCreate(input:$input){ collection{ id } userErrors{ field message } }
          }`,
          { input },
        );
        const r = data.collectionCreate;
        if (r.userErrors.length) throw new Error(`create ${c.handle}: ${JSON.stringify(r.userErrors)}`);
        destId = r.collection.id;
        summary.created++;
      }
      if (c.ruleSet) summary.smart++; else summary.manual++;

      // image: re-upload (sidecar-idempotent) and attach by src url
      if (c.image?.url) {
        try {
          let mediaId = imageMap[c.image.url];
          if (mediaId) summary.imagesReused++;
          else {
            mediaId = await uploadImage(dest, c.image.url, c.image.altText ?? null);
            imageMap[c.image.url] = mediaId;
            summary.imagesUploaded++;
            await saveSidecar(imageMap);
          }
          const readyUrl = await imageUrlForMediaId(dest, mediaId);
          if (readyUrl) {
            const data = await dest(
              `mutation($input:CollectionInput!){
                collectionUpdate(input:$input){ collection{ id } userErrors{ field message } }
              }`,
              { input: { id: destId, image: { src: readyUrl, altText: c.image.altText ?? undefined } } },
            );
            const r = data.collectionUpdate;
            if (r.userErrors.length) throw new Error(JSON.stringify(r.userErrors));
          } else {
            summary.imagesFailed++;
            summary.errors.push(`image not READY for ${c.handle} (${c.image.url})`);
          }
        } catch (err) {
          summary.imagesFailed++;
          summary.errors.push(`image ${c.handle}: ${String(err)}`);
        }
      }

      // manual membership: map handles -> dest product GIDs, add the ones that exist
      if (!c.ruleSet) {
        const handles = memberHandlesByCol.get(c.handle) ?? [];
        const ids: string[] = [];
        for (const h of handles) {
          const gid = destProductMap.get(h);
          if (gid) ids.push(gid);
          else summary.membershipsSkipped++;
        }
        if (ids.length) {
          // collectionAddProductsV2 is async (returns a job) but idempotent — re-adding is a no-op
          for (let off = 0; off < ids.length; off += 250) {
            const batch = ids.slice(off, off + 250);
            const data = await dest(
              `mutation($id:ID!,$productIds:[ID!]!){
                collectionAddProductsV2(id:$id, productIds:$productIds){
                  job{ id } userErrors{ field message }
                }
              }`,
              { id: destId, productIds: batch },
            );
            const r = data.collectionAddProductsV2;
            if (r.userErrors.length) throw new Error(`addProducts ${c.handle}: ${JSON.stringify(r.userErrors)}`);
            summary.membershipsSet += batch.length;
          }
        }
      }
    } catch (err) {
      summary.errors.push(`collection ${c.handle}: ${String(err)}`);
    }
    if (i % 25 === 0) console.log(`  ...${i}/${cols.length} processed`);
  }
  await saveSidecar(imageMap);

  // --- summary ---
  console.log("\n================ SUMMARY ================");
  console.log(`Collections:           ${summary.created + summary.updated}/${cols.length}  (created ${summary.created}, updated ${summary.updated})`);
  console.log(`  smart / manual:      ${summary.smart} / ${summary.manual}`);
  console.log(`Images:                uploaded ${summary.imagesUploaded}, reused ${summary.imagesReused}, failed ${summary.imagesFailed}`);
  console.log(`Manual memberships:    set ${summary.membershipsSet}, skipped ${summary.membershipsSkipped} (product missing in dest)`);
  if (missingHandles.length) {
    console.log(`\nProduct handles missing in dest (${missingHandles.length}):`);
    missingHandles.slice(0, 30).forEach((h) => console.log(`  - ${h}`));
    if (missingHandles.length > 30) console.log(`  ...and ${missingHandles.length - 30} more`);
  }
  if (nonPortableRules.length) {
    console.log(`\nNon-portable smart rules attempted but flagged (${nonPortableRules.length}):`);
    nonPortableRules.slice(0, 20).forEach((n) => console.log(`  - ${n.handle}: ${n.reason}`));
  }
  if (summary.errors.length) {
    console.log(`\nERRORS (${summary.errors.length}):`);
    summary.errors.slice(0, 40).forEach((e) => console.log(`  - ${e}`));
    if (summary.errors.length > 40) console.log(`  ...and ${summary.errors.length - 40} more`);
    process.exitCode = 1;
  }
  console.log("========================================\n");
}

main().catch((e) => { console.error(`\nFATAL: ${e instanceof Error ? e.stack : String(e)}`); process.exit(1); });
