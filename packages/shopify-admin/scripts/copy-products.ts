/**
 * Copy whole products (core fields, options, variants, media, tags, category, product metafields)
 * from a READ-ONLY source store to a destination store, keyed/upserted on handle.
 *
 *   SOURCE: brooklinen2-dev.myshopify.com   (READ-ONLY — never mutated)
 *   DEST:   brooklinen-tech-dev.myshopify.com
 *
 * Built to satisfy the `bundle_component` metaobject, which references these 5 products by handle.
 * Uses `productSet` (async) so the upsert is atomic and re-runnable.
 *
 * What it copies:
 *   - core: title, descriptionHtml, vendor, productType, tags, status, templateSuffix, giftCard,
 *           requiresSellingPlan, SEO, taxonomy category (global GID — verbatim)
 *   - options + ALL variants (optionValues, price, compareAtPrice, sku, barcode, taxable,
 *           inventoryPolicy, inventoryItem{tracked,requiresShipping,weight,cost}, per-variant image)
 *   - ALL media: images ingested by source CDN URL; videos re-uploaded via staged upload
 *   - product metafields: scalars verbatim; metaobject/collection/product references re-mapped to
 *           the dest by handle (drops references whose target doesn't exist in the dest)
 *
 * Not copied (portability/scope): variant-level metafields, inventory quantities, and metafields
 * whose references can't be resolved in the dest (variant_reference, unresolved mixed_reference).
 *
 *   bun run packages/shopify-admin/scripts/copy-products.ts --only=organic-core-sheet-set
 *   bun run packages/shopify-admin/scripts/copy-products.ts            # the 5 default handles
 *
 * Whole-catalog, parallelized across N processes (handles are partitioned by index % N, disjoint):
 *   bun run packages/shopify-admin/scripts/copy-products.ts --prepare              # ONCE: create all metafield defs
 *   bun run packages/shopify-admin/scripts/copy-products.ts --shard=0/8 --skip-existing --skip-defs &
 *   bun run packages/shopify-admin/scripts/copy-products.ts --shard=1/8 --skip-existing --skip-defs &
 *   ... (shards 2..7) ...                                                          # run 8 processes at once
 *
 *   Flags: --all (whole catalog, one process) · --shard=I/N · --skip-existing (resume) ·
 *          --prepare · --skip-defs · --only=h1,h2 · --dry-run
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FileTokenStore } from "../src/utils/shopify-oauth/token-store/file-store.js";

const SOURCE = "brooklinen2-dev.myshopify.com";
const DEST = "brooklinen-tech-dev.myshopify.com";
const API = process.env.SHOPIFY_API_VERSION ?? "2026-04";

const DEFAULT_HANDLES = [
  "luxe-core-sheet-set",
  "classic-core-sheet-set",
  "heathered-cashmere-core-sheet-set",
  "flannel-core-sheet-set",
  "organic-core-sheet-set",
];

const hasFlag = (f: string) => process.argv.includes(f);
const argVal = (k: string) => { const a = process.argv.find((x) => x.startsWith(`${k}=`)); return a ? a.slice(k.length + 1) : null; };

const DRY = hasFlag("--dry-run");
const PREPARE = hasFlag("--prepare");      // create all PRODUCT metafield definitions in dest, then exit
const ALL = hasFlag("--all");              // copy the entire source catalog (single process)
const SKIP_EXISTING = hasFlag("--skip-existing"); // skip products already present in dest (resume)
const SKIP_DEFS = hasFlag("--skip-defs");  // assume defs already prepared (skip per-product ensuring)
const onlyArg = argVal("--only");
const ONLY = onlyArg ? onlyArg.split(",").map((s) => s.trim()).filter(Boolean) : null;

// --shard=I/N  -> process the deterministic slice of handles where (index % N === I). Lets you run
// N independent processes against disjoint partitions with zero coordination (upsert is idempotent).
const shardArg = argVal("--shard");
let SHARD_I = 0, SHARD_N = 1; const SHARDED = !!shardArg;
if (shardArg) {
  const [i, n] = shardArg.split("/").map((x) => parseInt(x, 10));
  if (!Number.isInteger(i) || !Number.isInteger(n) || n < 1 || i < 0 || i >= n) throw new Error(`bad --shard=${shardArg} (expected I/N with 0<=I<N)`);
  SHARD_I = i; SHARD_N = n;
}
const LABEL = SHARDED ? `shard-${SHARD_I}-of-${SHARD_N}` : ONLY ? "only" : ALL ? "all" : "default";

const SIDECAR_DIR = join(process.env.HOME ?? "~", ".shopify-mcp", "migrations");
// per-shard sidecar: products (hence their videos) are disjoint across shards, so no write contention.
const SIDECAR_FILE = join(SIDECAR_DIR, `${SOURCE}__to__${DEST}__product-videos__${LABEL}.json`);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// GraphQL clients
// ---------------------------------------------------------------------------
type Gql = (query: string, variables?: Record<string, unknown>) => Promise<any>;

async function tokenFor(shop: string): Promise<string> {
  const store = new FileTokenStore();
  const t = await store.get(shop, "offline");
  if (!t?.access_token) throw new Error(`No offline token for ${shop}. Mint one with scripts/oauth-local.ts.`);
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
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${shop}: ${(await res.text()).slice(0, 600)}`);
      const json = (await res.json()) as { data?: any; errors?: Array<{ message: string; extensions?: any }> };
      if (json.errors?.length) {
        const throttled = json.errors.some((e) => e.extensions?.code === "THROTTLED" || /throttl/i.test(e.message));
        if (throttled && attempt < 6) { await sleep(2000 * (attempt + 1)); continue; }
        throw new Error(`GraphQL errors from ${shop}: ${json.errors.map((e) => e.message).join("; ")}`);
      }
      return json.data;
    }
  };
}

// ---------------------------------------------------------------------------
// Read a full source product (paginating variants / media / metafields)
// ---------------------------------------------------------------------------
async function readProduct(src: Gql, handle: string) {
  const head = await src(
    `query($h:String!){ productByHandle(handle:$h){
      id handle title descriptionHtml vendor productType tags status templateSuffix isGiftCard requiresSellingPlan
      category{ id }
      seo{ title description }
      options{ name position values }
    } }`,
    { h: handle },
  );
  const p = head.productByHandle;
  if (!p) return null;

  // variants
  const variants: any[] = [];
  let vc: string | null = null;
  do {
    const d = await src(
      `query($h:String!,$c:String){ productByHandle(handle:$h){ variants(first:100, after:$c){
        pageInfo{ hasNextPage endCursor }
        nodes{
          title sku barcode price compareAtPrice taxable inventoryPolicy position
          selectedOptions{ name value }
          image{ url altText }
          inventoryItem{ tracked requiresShipping measurement{ weight{ value unit } } unitCost{ amount } }
        }
      } } }`,
      { h: handle, c: vc },
    );
    const conn = d.productByHandle.variants;
    variants.push(...conn.nodes);
    vc = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (vc);

  // media
  const media: any[] = [];
  let mc: string | null = null;
  do {
    const d = await src(
      `query($h:String!,$c:String){ productByHandle(handle:$h){ media(first:50, after:$c){
        pageInfo{ hasNextPage endCursor }
        nodes{ mediaContentType
          ... on MediaImage{ id image{ url altText } }
          ... on Video{ id filename originalSource{ url } sources{ url mimeType format } }
        }
      } } }`,
      { h: handle, c: mc },
    );
    const conn = d.productByHandle.media;
    media.push(...conn.nodes);
    mc = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (mc);

  // product metafields
  const metafields: any[] = [];
  let fc: string | null = null;
  do {
    const d = await src(
      `query($h:String!,$c:String){ productByHandle(handle:$h){ metafields(first:100, after:$c){
        pageInfo{ hasNextPage endCursor }
        nodes{
          namespace key type value
          reference{ __typename ... on Metaobject{ type handle } ... on Product{ handle } ... on Collection{ handle } }
          references(first:100){ nodes{ __typename ... on Metaobject{ type handle } ... on Product{ handle } ... on Collection{ handle } } }
        }
      } } }`,
      { h: handle, c: fc },
    );
    const conn = d.productByHandle.metafields;
    metafields.push(...conn.nodes);
    fc = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (fc);

  return { ...p, variants, media, metafields };
}

// ---------------------------------------------------------------------------
// Video staged upload (videos can't be ingested from a CDN URL — same as the metaobject copier)
// ---------------------------------------------------------------------------
async function loadSidecar(): Promise<Record<string, string>> {
  try { return JSON.parse(await readFile(SIDECAR_FILE, "utf-8")); } catch { return {}; }
}
async function saveSidecar(map: Record<string, string>) {
  await mkdir(SIDECAR_DIR, { recursive: true });
  await writeFile(SIDECAR_FILE, JSON.stringify(map, null, 2));
}

async function uploadVideoStaged(dest: Gql, src: { url: string; filename?: string }): Promise<string> {
  const filename = src.filename || (src.url.split("/").pop()?.split("?")[0] ?? "video.mp4");
  const resp = await fetch(src.url);
  if (!resp.ok) throw new Error(`download ${src.url} -> HTTP ${resp.status}`);
  const bytes = new Uint8Array(await resp.arrayBuffer());

  const staged = await dest(
    `mutation($input:[StagedUploadInput!]!){
      stagedUploadsCreate(input:$input){ stagedTargets{ url resourceUrl parameters{ name value } } userErrors{ field message } }
    }`,
    { input: [{ resource: "VIDEO", filename, mimeType: "video/mp4", fileSize: String(bytes.length), httpMethod: "POST" }] },
  );
  if (staged.stagedUploadsCreate.userErrors.length) throw new Error(`stagedUploadsCreate: ${JSON.stringify(staged.stagedUploadsCreate.userErrors)}`);
  const target = staged.stagedUploadsCreate.stagedTargets[0];

  const form = new FormData();
  for (const pp of target.parameters) form.append(pp.name, pp.value);
  form.append("file", new Blob([bytes], { type: "video/mp4" }), filename);
  const up = await fetch(target.url, { method: "POST", body: form });
  if (!up.ok) throw new Error(`staged POST -> HTTP ${up.status}: ${(await up.text()).slice(0, 300)}`);

  // NB: omit `filename` here — the staged video resourceUrl has no extension (MISMATCHED_FILENAME_AND_ORIGINAL_SOURCE otherwise).
  const created = await dest(
    `mutation($files:[FileCreateInput!]!){ fileCreate(files:$files){ files{ id } userErrors{ field message code } } }`,
    { files: [{ originalSource: target.resourceUrl, contentType: "VIDEO", duplicateResolutionMode: "APPEND_UUID" }] },
  );
  if (created.fileCreate.userErrors.length) throw new Error(`fileCreate(video): ${JSON.stringify(created.fileCreate.userErrors)}`);
  return created.fileCreate.files[0].id;
}

// ---------------------------------------------------------------------------
// Dest reference resolution (metaobject by type+handle, product/collection by handle)
// ---------------------------------------------------------------------------
function makeResolvers(dest: Gql) {
  const moCache = new Map<string, string | null>();
  const prodCache = new Map<string, string | null>();
  const colCache = new Map<string, string | null>();
  return {
    async metaobject(type: string, handle: string) {
      const k = `${type}::${handle}`;
      if (moCache.has(k)) return moCache.get(k)!;
      const d = await dest(`query($t:String!,$h:String!){ metaobjectByHandle(handle:{type:$t, handle:$h}){ id } }`, { t: type, h: handle });
      const gid = d.metaobjectByHandle?.id ?? null;
      moCache.set(k, gid);
      return gid;
    },
    async product(handle: string) {
      if (prodCache.has(handle)) return prodCache.get(handle)!;
      const d = await dest(`query($h:String!){ productByHandle(handle:$h){ id } }`, { h: handle });
      const gid = d.productByHandle?.id ?? null;
      prodCache.set(handle, gid);
      return gid;
    },
    async collection(handle: string) {
      if (colCache.has(handle)) return colCache.get(handle)!;
      const d = await dest(`query($h:String!){ collectionByHandle(handle:$h){ id } }`, { h: handle });
      const gid = d.collectionByHandle?.id ?? null;
      colCache.set(handle, gid);
      return gid;
    },
  };
}
type Resolvers = ReturnType<typeof makeResolvers>;

async function resolveRefNode(node: any, r: Resolvers): Promise<string | null> {
  if (!node) return null;
  if (node.__typename === "Metaobject") return r.metaobject(node.type, node.handle);
  if (node.__typename === "Product") return r.product(node.handle);
  if (node.__typename === "Collection") return r.collection(node.handle);
  return null; // Variant / Page / etc. — not portable
}

/** Build a productSet MetafieldInput from a source metafield, remapping references. Returns null to skip. */
async function buildMetafield(mf: any, r: Resolvers, skipped: string[], defExists: (k: string) => boolean): Promise<{ namespace: string; key: string; type: string; value: string } | null> {
  const isRef = mf.type.includes("_reference");
  // reference & `id` metafields can't be set without a definition in the dest; drop them if absent.
  if ((isRef || mf.type === "id") && !defExists(`${mf.namespace}.${mf.key}`)) {
    skipped.push(`${mf.namespace}.${mf.key} (${mf.type}: no dest definition)`);
    return null;
  }
  if (!isRef) return { namespace: mf.namespace, key: mf.key, type: mf.type, value: mf.value };

  const list = mf.type.startsWith("list.");
  if (list) {
    const nodes = mf.references?.nodes ?? [];
    const ids = (await Promise.all(nodes.map((n: any) => resolveRefNode(n, r)))).filter(Boolean) as string[];
    if (!ids.length) { skipped.push(`${mf.namespace}.${mf.key} (${mf.type}: no targets resolved)`); return null; }
    return { namespace: mf.namespace, key: mf.key, type: mf.type, value: JSON.stringify(ids) };
  }
  const gid = await resolveRefNode(mf.reference, r);
  if (!gid) { skipped.push(`${mf.namespace}.${mf.key} (${mf.type}: target not in dest)`); return null; }
  return { namespace: mf.namespace, key: mf.key, type: mf.type, value: gid };
}

// ---------------------------------------------------------------------------
// Metafield definitions — reference-type (and `id`) metafields can't be set without one.
// Copy the source PRODUCT definitions, remapping metaobject_definition_id validations to dest GIDs.
// ---------------------------------------------------------------------------
async function readAllProductMetafieldDefs(src: Gql): Promise<Map<string, any>> {
  const out = new Map<string, any>();
  let c: string | null = null;
  do {
    const d = await src(
      `query($c:String){ metafieldDefinitions(first:100, ownerType:PRODUCT, after:$c){
        pageInfo{ hasNextPage endCursor }
        nodes{ namespace key name description type{ name } validations{ name value } }
      } }`,
      { c },
    );
    for (const n of d.metafieldDefinitions.nodes) out.set(`${n.namespace}.${n.key}`, n);
    c = d.metafieldDefinitions.pageInfo.hasNextPage ? d.metafieldDefinitions.pageInfo.endCursor : null;
  } while (c);
  return out;
}

/** Maps for remapping cross-store metaobject-definition GIDs in validations: src GID -> type, dest type -> GID. */
async function metaobjectDefMaps(src: Gql, dest: Gql) {
  const read = async (g: Gql) => {
    const m = new Map<string, string>(); // gid -> type
    let c: string | null = null;
    do {
      const d = await g(`query($c:String){ metaobjectDefinitions(first:100, after:$c){ pageInfo{ hasNextPage endCursor } nodes{ id type } } }`, { c });
      for (const n of d.metaobjectDefinitions.nodes) m.set(n.id, n.type);
      c = d.metaobjectDefinitions.pageInfo.hasNextPage ? d.metaobjectDefinitions.pageInfo.endCursor : null;
    } while (c);
    return m;
  };
  const srcGidToType = await read(src);
  const destTypeToGid = new Map<string, string>();
  for (const [gid, type] of await read(dest)) destTypeToGid.set(type, gid);
  return { srcGidToType, destTypeToGid };
}

const DEF_REF_VALIDATIONS = new Set(["metaobject_definition_id", "metaobject_definition_ids"]);
function remapValidation(v: any, srcGidToType: Map<string, string>, destTypeToGid: Map<string, string>) {
  if (!DEF_REF_VALIDATIONS.has(v.name)) return { name: v.name, value: v.value };
  if (v.name === "metaobject_definition_id") {
    const t = srcGidToType.get(v.value);
    const g = t ? destTypeToGid.get(t) : null;
    return g ? { name: v.name, value: g } : null;
  }
  const mapped = (JSON.parse(v.value) as string[])
    .map((g) => { const t = srcGidToType.get(g); return t ? destTypeToGid.get(t) ?? null : null; })
    .filter(Boolean) as string[];
  return mapped.length ? { name: v.name, value: JSON.stringify(mapped) } : null;
}

async function loadDestDefKeys(dest: Gql): Promise<Set<string>> {
  const existing = new Set<string>();
  let c: string | null = null;
  do {
    const d = await dest(`query($c:String){ metafieldDefinitions(first:100, ownerType:PRODUCT, after:$c){ pageInfo{ hasNextPage endCursor } nodes{ namespace key } } }`, { c });
    for (const n of d.metafieldDefinitions.nodes) existing.add(`${n.namespace}.${n.key}`);
    c = d.metafieldDefinitions.pageInfo.hasNextPage ? d.metafieldDefinitions.pageInfo.endCursor : null;
  } while (c);
  return existing;
}

/** Best-effort create one PRODUCT metafield definition. Returns "created" | "exists" | "denied". */
async function createDef(dest: Gql, def: any, maps: { srcGidToType: Map<string, string>; destTypeToGid: Map<string, string> }): Promise<"created" | "exists" | "denied"> {
  const validations = (def.validations ?? []).map((v: any) => remapValidation(v, maps.srcGidToType, maps.destTypeToGid)).filter(Boolean);
  const input = { name: def.name, namespace: def.namespace, key: def.key, type: def.type.name, ownerType: "PRODUCT", description: def.description ?? undefined, validations };
  try {
    const d = await dest(
      `mutation($d:MetafieldDefinitionInput!){ metafieldDefinitionCreate(definition:$d){ createdDefinition{ id } userErrors{ field message code } } }`,
      { d: input },
    );
    const errs = d.metafieldDefinitionCreate.userErrors;
    const benign = errs.find((e: any) => e.code === "TAKEN" || /taken|already|reserved/i.test(e.message));
    if (benign) return "exists";          // already there (incl. reserved standard defs)
    if (errs.length) return "denied";      // some other userError — treat as not-usable
    return "created";
  } catch {
    return "denied";                        // hard GraphQL error (e.g. app-owned namespace) — skip
  }
}

/** Create ALL source PRODUCT metafield definitions in dest, best-effort (--prepare). */
async function prepareAllDefs(src: Gql, dest: Gql, log: string[]) {
  const srcDefs = await readAllProductMetafieldDefs(src);
  const maps = await metaobjectDefMaps(src, dest);
  const existing = await loadDestDefKeys(dest);
  let created = 0, denied = 0;
  for (const [k, def] of srcDefs) {
    if (existing.has(k)) continue;
    const r = await createDef(dest, def, maps);
    if (r === "created") { created++; log.push(`    created ${k} (${def.type.name})`); }
    else if (r === "denied") { denied++; }
  }
  return { created, denied, total: srcDefs.size };
}

/**
 * Per-process def state: a `defExists(key)` predicate (seeded from the dest) plus an `ensure(product)`
 * that best-effort-creates the defs a product needs. Creation failures (app-owned namespaces) are
 * skipped — the matching reference metafields are dropped at build time rather than failing productSet.
 */
async function loadDefState(src: Gql, dest: Gql, create: boolean) {
  const exists = await loadDestDefKeys(dest);   // keys known to exist in dest
  const tried = new Set<string>();              // keys we attempted and couldn't create — don't retry
  let srcDefs: Map<string, any> | null = null;
  let maps: { srcGidToType: Map<string, string>; destTypeToGid: Map<string, string> } | null = null;
  if (create) { srcDefs = await readAllProductMetafieldDefs(src); maps = await metaobjectDefMaps(src, dest); }

  const ensure = create
    ? async (product: any, log: string[]) => {
        for (const mf of product.metafields) {
          const k = `${mf.namespace}.${mf.key}`;
          if (exists.has(k) || tried.has(k) || !srcDefs!.has(k)) continue;
          const r = await createDef(dest, srcDefs!.get(k), maps!);
          if (r === "denied") { tried.add(k); log.push(`    metafield def ${k}: not creatable (app/reserved namespace) — skipping its metafields`); }
          else exists.add(k); // created or already exists
        }
      }
    : null;

  return { exists: (k: string) => exists.has(k), ensure };
}

/** Every source product handle, in a deterministic order (so shards partition cleanly). */
async function allHandles(src: Gql): Promise<string[]> {
  const out: string[] = [];
  let c: string | null = null;
  do {
    const d = await src(`query($c:String){ products(first:250, after:$c, sortKey:ID){ pageInfo{ hasNextPage endCursor } nodes{ handle } } }`, { c });
    out.push(...d.products.nodes.map((n: any) => n.handle));
    c = d.products.pageInfo.hasNextPage ? d.products.pageInfo.endCursor : null;
  } while (c);
  return out;
}

// ---------------------------------------------------------------------------
// productSet (async) + poll
// ---------------------------------------------------------------------------
async function productSet(dest: Gql, input: any): Promise<{ id: string; handle: string }> {
  const start = await dest(
    `mutation($input:ProductSetInput!,$identifier:ProductSetIdentifiers){
      productSet(input:$input, identifier:$identifier, synchronous:false){
        product{ id handle }
        productSetOperation{ id status }
        userErrors{ field message code }
      }
    }`,
    { input, identifier: { handle: input.handle } }, // upsert by handle — re-runnable
  );
  const r = start.productSet;
  if (r.userErrors.length) throw new Error(`productSet(${input.handle}): ${JSON.stringify(r.userErrors)}`);
  const opId = r.productSetOperation.id;

  for (let i = 0; i < 120; i++) {
    const d = await dest(
      `query($id:ID!){ node(id:$id){ ... on ProductSetOperation{ status product{ id handle } userErrors{ field message code } } } }`,
      { id: opId },
    );
    const op = d.node;
    if (op.status === "COMPLETE" || op.status === "ACTIVE") {
      if (op.userErrors?.length) throw new Error(`productSet(${input.handle}) op errors: ${JSON.stringify(op.userErrors)}`);
      if (op.product?.id) return op.product;
    }
    if (op.status === "FAILED") throw new Error(`productSet(${input.handle}) FAILED: ${JSON.stringify(op.userErrors ?? [])}`);
    await sleep(2000);
  }
  throw new Error(`productSet(${input.handle}) timed out waiting for completion`);
}

// ---------------------------------------------------------------------------
// Build productSet input from a source product
// ---------------------------------------------------------------------------
async function buildInput(p: any, dest: Gql, r: Resolvers, sidecar: Record<string, string>, log: string[], defExists: (k: string) => boolean) {
  // media: dedupe images by URL; pre-upload videos
  const files: any[] = [];
  for (const m of p.media) {
    if (m.mediaContentType === "IMAGE" && m.image?.url) {
      files.push({ originalSource: m.image.url, contentType: "IMAGE", alt: m.image.altText ?? undefined });
    } else if (m.mediaContentType === "VIDEO") {
      const url = m.originalSource?.url ?? m.sources?.find((s: any) => s.format === "mp4")?.url;
      if (!url) continue;
      let gid = sidecar[m.id];
      if (!gid) {
        gid = await uploadVideoStaged(dest, { url, filename: m.filename });
        sidecar[m.id] = gid;
        await saveSidecar(sidecar);
        log.push(`    uploaded video ${m.filename ?? m.id}`);
      }
      files.push({ id: gid });
    }
  }
  // make sure every variant image is also present as product media (dedupe by URL)
  const haveUrls = new Set(files.filter((f) => f.originalSource).map((f) => f.originalSource));
  for (const v of p.variants) {
    if (v.image?.url && !haveUrls.has(v.image.url)) {
      files.push({ originalSource: v.image.url, contentType: "IMAGE", alt: v.image.altText ?? undefined });
      haveUrls.add(v.image.url);
    }
  }

  const variants = p.variants.map((v: any) => {
    const out: any = {
      optionValues: v.selectedOptions.map((o: any) => ({ optionName: o.name, name: o.value })),
      price: v.price ?? undefined,
      compareAtPrice: v.compareAtPrice ?? undefined,
      sku: v.sku ?? undefined,
      barcode: v.barcode ?? undefined,
      taxable: v.taxable,
      inventoryPolicy: v.inventoryPolicy,
      inventoryItem: {
        tracked: v.inventoryItem?.tracked ?? false,
        requiresShipping: v.inventoryItem?.requiresShipping ?? true,
        cost: v.inventoryItem?.unitCost?.amount ?? undefined,
        measurement: v.inventoryItem?.measurement?.weight
          ? { weight: { value: v.inventoryItem.measurement.weight.value, unit: v.inventoryItem.measurement.weight.unit } }
          : undefined,
      },
    };
    if (v.image?.url) out.file = { originalSource: v.image.url, contentType: "IMAGE" };
    return out;
  });

  // product metafields (remap references; drop unresolved)
  const skipped: string[] = [];
  const metafields = (await Promise.all(p.metafields.map((mf: any) => buildMetafield(mf, r, skipped, defExists)))).filter(Boolean);
  if (skipped.length) log.push(`    skipped ${skipped.length} metafield(s): ${skipped.slice(0, 6).join("; ")}${skipped.length > 6 ? " …" : ""}`);

  const input: any = {
    handle: p.handle,
    title: p.title,
    descriptionHtml: p.descriptionHtml ?? undefined,
    vendor: p.vendor ?? undefined,
    productType: p.productType ?? undefined,
    tags: p.tags ?? [],
    status: p.status,
    templateSuffix: p.templateSuffix ?? undefined,
    giftCard: p.isGiftCard ?? undefined,
    requiresSellingPlan: p.requiresSellingPlan ?? undefined,
    category: p.category?.id ?? undefined,
    productOptions: p.options.map((o: any) => ({ name: o.name, position: o.position, values: o.values.map((v: string) => ({ name: v })) })),
    variants,
    files,
    metafields,
  };
  if (p.seo?.title || p.seo?.description) input.seo = { title: p.seo.title ?? undefined, description: p.seo.description ?? undefined };
  return { input, counts: { images: files.filter((f) => f.originalSource).length, videos: files.filter((f) => f.id).length, variants: variants.length, metafields: metafields.length, skippedMetafields: skipped.length } };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const src = makeClient(SOURCE, await tokenFor(SOURCE), { readOnly: true });
  const dest = makeClient(DEST, await tokenFor(DEST));

  // --- --prepare: create ALL source PRODUCT metafield definitions in dest, then exit ---
  // Run this ONCE before launching shard workers so they don't race on definition creation.
  if (PREPARE) {
    console.log(`\nPrepare: ensuring all PRODUCT metafield definitions in ${DEST}`);
    const log: string[] = [];
    const { created, denied, total } = await prepareAllDefs(src, dest, log);
    log.forEach((l) => console.log(l));
    console.log(`\nDefinitions: ${created} created, ${denied} not creatable (app/reserved namespaces), ${total} total in source. Done.\n`);
    return;
  }

  const resolvers = makeResolvers(dest);
  const sidecar = await loadSidecar();

  // --- resolve the handle worklist ---
  let handles: string[];
  let totalCatalog = 0;
  if (ONLY) {
    handles = ONLY;
  } else if (ALL || SHARDED) {
    const all = await allHandles(src);
    totalCatalog = all.length;
    handles = SHARDED ? all.filter((_, i) => i % SHARD_N === SHARD_I) : all;
  } else {
    handles = DEFAULT_HANDLES;
  }

  const tag = SHARDED ? `[shard ${SHARD_I}/${SHARD_N}] ` : "";
  console.log(`\n${tag}${DRY ? "DRY-RUN — " : ""}Copy products: ${SOURCE} (read-only) -> ${DEST}`);
  console.log(`${tag}worklist: ${handles.length} products${SHARDED ? ` (of ${totalCatalog} total)` : ""}; sidecar=${LABEL}; skipExisting=${SKIP_EXISTING}\n`);

  // per-process def state: `defExists` gates reference metafields; `ensure` best-effort creates missing
  // defs (skipped entirely with --skip-defs, e.g. when `--prepare` already ran).
  const defState = await loadDefState(src, dest, !DRY && !SKIP_DEFS);

  let ok = 0, skipped = 0, failed = 0;
  const errors: string[] = [];
  for (const [idx, handle] of handles.entries()) {
    const at = `${tag}[${idx + 1}/${handles.length}]`;
    try {
      if (SKIP_EXISTING && !DRY) {
        const e = await dest(`query($h:String!){ productByHandle(handle:$h){ id } }`, { h: handle });
        if (e.productByHandle) { skipped++; if (idx % 100 === 0) console.log(`${at} skip (exists) ${handle}`); continue; }
      }
      const p = await readProduct(src, handle);
      if (!p) { console.log(`${at} ✗ NOT FOUND in source: ${handle}`); failed++; errors.push(`${handle}: not found`); continue; }

      const log: string[] = [];
      if (defState.ensure) await defState.ensure(p, log);
      const { input, counts } = await buildInput(p, dest, resolvers, sidecar, log, defState.exists);

      if (DRY) { console.log(`${at} (dry) ${handle}: ${counts.variants}v/${counts.images}img/${counts.videos}vid/${counts.metafields}mf`); continue; }

      await productSet(dest, input);
      ok++;
      const extra = counts.skippedMetafields ? `, ${counts.skippedMetafields} mf skipped` : "";
      console.log(`${at} ✓ ${handle} (${counts.variants}v/${counts.images}img/${counts.videos}vid/${counts.metafields}mf${extra})`);
      log.filter((l) => l.includes("ERROR") || l.includes("uploaded video")).forEach((l) => console.log(l));
    } catch (err) {
      failed++;
      errors.push(`${handle}: ${String(err).slice(0, 200)}`);
      console.log(`${at} ✗ ${handle}: ${String(err).slice(0, 200)}`);
    }
  }

  console.log(`\n${tag}================ SUMMARY ================`);
  console.log(`${tag}${DRY ? "(dry-run) " : ""}ok ${ok} · skipped ${skipped} · failed ${failed} · worklist ${handles.length}`);
  if (errors.length) { console.log(`${tag}errors (${errors.length}):`); errors.slice(0, 30).forEach((e) => console.log(`${tag}  - ${e}`)); }
  console.log(`${tag}========================================\n`);
  if (!DRY && failed > 0) process.exitCode = 1;
}

main().catch((e) => { console.error(`\nFATAL: ${e instanceof Error ? e.stack : String(e)}`); process.exit(1); });
