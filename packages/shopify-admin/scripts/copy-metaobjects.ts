/**
 * Copy ALL metaobjects (definitions + entries + their images) from a READ-ONLY
 * source store to a destination store.
 *
 *   SOURCE: brooklinen2-dev.myshopify.com   (READ-ONLY — never mutated)
 *   DEST:   brooklinen-tech-dev.myshopify.com
 *
 * What it does:
 *   1. Reads every metaobject definition from the source (incl. Shopify-standard `shopify--*`).
 *   2. On the dest: enables standard definitions, creates custom definitions.
 *   3. Re-uploads every referenced image/file into the dest (GIDs are store-specific),
 *      reusing already-migrated files on re-run via a local sidecar map.
 *   4. Two-pass `metaobjectUpsert` of every entry (keyed on type+handle, so re-runnable):
 *        pass 1 — scalar + taxonomy fields (taxonomy GIDs are global, copied verbatim)
 *        pass 2 — file + metaobject reference fields, re-mapped to dest GIDs
 *      Two passes so reference cycles / forward-refs resolve.
 *
 * Tokens come from ~/.shopify-mcp/tokens/ (mint via scripts/oauth-local.ts). The dest
 * token needs write_metaobjects, write_metaobject_definitions, write_files. The source
 * token needs the read_* equivalents.
 *
 *   bun run packages/shopify-admin/scripts/copy-metaobjects.ts --dry-run   # read + plan, no writes
 *   bun run packages/shopify-admin/scripts/copy-metaobjects.ts             # real run
 *   bun run packages/shopify-admin/scripts/copy-metaobjects.ts --only=story_module,scent_notes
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
const SIDECAR_FILE = join(SIDECAR_DIR, `${SOURCE}__to__${DEST}__files.json`);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// GraphQL clients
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
// Field-type classification
// ---------------------------------------------------------------------------
type FieldKind = "scalar" | "taxonomy" | "file" | "metaobject" | "collection" | "product" | "external";

function classify(fieldType: string): { kind: FieldKind; list: boolean } {
  const list = fieldType.startsWith("list.");
  const base = list ? fieldType.slice("list.".length) : fieldType;
  if (!base.endsWith("_reference")) return { kind: "scalar", list };
  if (base === "file_reference") return { kind: "file", list };
  if (base === "metaobject_reference" || base === "mixed_reference") return { kind: "metaobject", list };
  if (base === "product_taxonomy_value_reference") return { kind: "taxonomy", list }; // global GIDs
  if (base === "collection_reference") return { kind: "collection", list }; // remapped to dest by handle
  if (base === "product_reference") return { kind: "product", list }; // remapped to dest by handle
  return { kind: "external", list }; // variant/page/etc. — not migrated
}

// ---------------------------------------------------------------------------
// Read source
// ---------------------------------------------------------------------------
async function readDefinitions(src: Gql) {
  const nodes: any[] = [];
  let cursor: string | null = null;
  do {
    const data = await src(
      `query($c:String){
        metaobjectDefinitions(first:50, after:$c){
          pageInfo{ hasNextPage endCursor }
          nodes{
            id type name description displayNameKey
            access{ admin storefront customerAccount }
            capabilities{
              publishable{ enabled }
              translatable{ enabled }
              renderable{ enabled data{ metaTitleKey metaDescriptionKey } }
              onlineStore{ enabled data{ urlHandle } }
            }
            fieldDefinitions{
              key name description required
              type{ name }
              validations{ name value }
            }
          }
        }
      }`,
      { c: cursor },
    );
    const conn = data.metaobjectDefinitions;
    nodes.push(...conn.nodes);
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  return nodes;
}

async function readEntries(src: Gql, type: string) {
  const nodes: any[] = [];
  let cursor: string | null = null;
  do {
    const data = await src(
      `query($t:String!,$c:String){
        metaobjects(type:$t, first:50, after:$c){
          pageInfo{ hasNextPage endCursor }
          nodes{
            id handle displayName type
            capabilities{ publishable{ status } }
            fields{
              key type value
              reference{ __typename
                ... on MediaImage{ id image{ url altText } }
                ... on GenericFile{ id url }
                ... on Video{ id filename originalSource{ url } sources{ url mimeType format } }
                ... on Metaobject{ id type handle }
                ... on Collection{ id handle }
                ... on Product{ id handle }
              }
              references(first:100){ nodes{ __typename
                ... on MediaImage{ id image{ url altText } }
                ... on GenericFile{ id url }
                ... on Video{ id filename originalSource{ url } sources{ url mimeType format } }
                ... on Metaobject{ id type handle }
                ... on Collection{ id handle }
                ... on Product{ id handle }
              } }
            }
          }
        }
      }`,
      { t: type, c: cursor },
    );
    const conn = data.metaobjects;
    nodes.push(...conn.nodes);
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  return nodes;
}

// ---------------------------------------------------------------------------
// Dest writes — definitions
// ---------------------------------------------------------------------------
// Validations that point at another metaobject *definition* by GID. A metaobject_reference
// field REQUIRES this validation at create time, and the GID is store-specific — so we remap
// it to the dest definition GID (which means the target def must be created first; see topo sort).
const DEF_REF_VALIDATIONS = new Set(["metaobject_definition_id", "metaobject_definition_ids"]);

/** Source MetaobjectDefinition GIDs referenced by a def's validations -> target source types. */
function definitionDeps(def: any, srcDefGidToType: Map<string, string>): Set<string> {
  const types = new Set<string>();
  for (const f of def.fieldDefinitions)
    for (const v of f.validations ?? [])
      if (DEF_REF_VALIDATIONS.has(v.name)) {
        const gids = v.name === "metaobject_definition_id" ? [v.value] : (JSON.parse(v.value) as string[]);
        for (const g of gids) { const t = srcDefGidToType.get(g); if (t) types.add(t); }
      }
  return types;
}

/** Order defs so a referenced definition is created before the one that references it. */
function topoSortDefs(defs: any[], srcDefGidToType: Map<string, string>): any[] {
  const byType = new Map(defs.map((d) => [d.type, d]));
  const visited = new Set<string>();
  const out: any[] = [];
  const visit = (d: any, stack: Set<string>) => {
    if (visited.has(d.type) || stack.has(d.type)) return; // stack guard breaks cycles
    stack.add(d.type);
    for (const dep of definitionDeps(d, srcDefGidToType)) { const td = byType.get(dep); if (td && td !== d) visit(td, stack); }
    stack.delete(d.type);
    visited.add(d.type);
    out.push(d);
  };
  for (const d of defs) if (d.type.startsWith("shopify--")) visit(d, new Set()); // standard first
  for (const d of defs) visit(d, new Set());
  return out;
}

function definitionInput(def: any, remapGid: (g: string) => string | null) {
  const caps: any = {};
  if (def.capabilities?.publishable?.enabled) caps.publishable = { enabled: true };
  if (def.capabilities?.translatable?.enabled) caps.translatable = { enabled: true };
  if (def.capabilities?.renderable?.enabled) {
    caps.renderable = {
      enabled: true,
      data: {
        metaTitleKey: def.capabilities.renderable.data?.metaTitleKey,
        metaDescriptionKey: def.capabilities.renderable.data?.metaDescriptionKey,
      },
    };
  }
  if (def.capabilities?.onlineStore?.enabled) {
    caps.onlineStore = {
      enabled: true,
      data: { urlHandle: def.capabilities.onlineStore.data?.urlHandle, createRedirects: true },
    };
  }
  const remapValidation = (v: any) => {
    if (!DEF_REF_VALIDATIONS.has(v.name)) return { name: v.name, value: v.value };
    if (v.name === "metaobject_definition_id") {
      const g = remapGid(v.value);
      return g ? { name: v.name, value: g } : null; // unresolved target -> drop (create will surface it)
    }
    const mapped = (JSON.parse(v.value) as string[]).map(remapGid).filter(Boolean) as string[];
    return mapped.length ? { name: v.name, value: JSON.stringify(mapped) } : null;
  };
  const input: any = {
    type: def.type,
    name: def.name,
    fieldDefinitions: def.fieldDefinitions.map((f: any) => ({
      key: f.key,
      name: f.name,
      description: f.description ?? undefined,
      required: f.required,
      type: f.type.name,
      validations: (f.validations ?? []).map(remapValidation).filter(Boolean),
    })),
  };
  if (def.description) input.description = def.description;
  if (def.displayNameKey) input.displayNameKey = def.displayNameKey;
  // `access.admin` may ONLY be set on app-reserved ($app:) types — sending it for a
  // merchant type errors ADMIN_ACCESS_INPUT_NOT_ALLOWED. So only carry storefront access
  // (PUBLIC_READ / NONE); admin defaults to merchant read/write, matching the source.
  if (def.access?.storefront) {
    input.access = { storefront: def.access.storefront };
  }
  if (Object.keys(caps).length) input.capabilities = caps;
  return input;
}

/** Ensure a definition exists in the dest; returns its dest GID (for use as a remap target). */
async function ensureDefinition(
  dest: Gql,
  def: any,
  log: string[],
  remapGid: (g: string) => string | null,
): Promise<string | null> {
  if (def.type.startsWith("shopify--")) {
    const data = await dest(
      `mutation($t:String!){
        standardMetaobjectDefinitionEnable(type:$t){
          metaobjectDefinition{ id type }
          userErrors{ field message code }
        }
      }`,
      { t: def.type },
    );
    const errs = data.standardMetaobjectDefinitionEnable.userErrors;
    const taken = errs.find((e: any) => e.code === "TAKEN" || /already/i.test(e.message));
    if (errs.length && !taken) throw new Error(`enable ${def.type}: ${JSON.stringify(errs)}`);
    log.push(`  standard ${def.type}: ${taken ? "already enabled" : "enabled"}`);
    return data.standardMetaobjectDefinitionEnable.metaobjectDefinition?.id ?? null;
  }
  const data = await dest(
    `mutation($d:MetaobjectDefinitionCreateInput!){
      metaobjectDefinitionCreate(definition:$d){
        metaobjectDefinition{ id type }
        userErrors{ field message code }
      }
    }`,
    { d: definitionInput(def, remapGid) },
  );
  const errs = data.metaobjectDefinitionCreate.userErrors;
  const taken = errs.find((e: any) => e.code === "TAKEN");
  if (errs.length && !taken) throw new Error(`create def ${def.type}: ${JSON.stringify(errs)}`);
  log.push(`  custom ${def.type}: ${taken ? "already exists" : "created"} (${def.fieldDefinitions.length} fields)`);
  let gid = data.metaobjectDefinitionCreate.metaobjectDefinition?.id ?? null;
  if (!gid) {
    const q = await dest(`query($t:String!){ metaobjectDefinitionByType(type:$t){ id } }`, { t: def.type });
    gid = q.metaobjectDefinitionByType?.id ?? null;
  }
  return gid;
}

// ---------------------------------------------------------------------------
// Dest writes — files
// ---------------------------------------------------------------------------
async function loadSidecar(): Promise<Record<string, string>> {
  try { return JSON.parse(await readFile(SIDECAR_FILE, "utf-8")); } catch { return {}; }
}
async function saveSidecar(map: Record<string, string>) {
  await mkdir(SIDECAR_DIR, { recursive: true });
  await writeFile(SIDECAR_FILE, JSON.stringify(map, null, 2));
}

/** Collect every unique source file/image/video referenced by any entry field. */
function collectFiles(entriesByType: Map<string, any[]>) {
  const files = new Map<string, { url: string; alt: string | null; contentType: "IMAGE" | "FILE" | "VIDEO"; filename?: string }>();
  let videos = 0;
  const pickVideoUrl = (sources: any[]) => {
    const mp4 = (sources ?? []).find((s) => s.mimeType === "video/mp4" || s.format === "mp4");
    return (mp4 ?? (sources ?? [])[0])?.url ?? null;
  };
  for (const entries of entriesByType.values()) {
    for (const e of entries) {
      for (const f of e.fields) {
        const consider = (ref: any) => {
          if (!ref) return;
          if (ref.__typename === "MediaImage" && ref.image?.url) {
            files.set(ref.id, { url: ref.image.url, alt: ref.image.altText ?? null, contentType: "IMAGE" });
          } else if (ref.__typename === "GenericFile" && ref.url) {
            files.set(ref.id, { url: ref.url, alt: null, contentType: "FILE" });
          } else if (ref.__typename === "Video") {
            // Prefer the untranscoded original (full quality); fall back to a transcoded mp4 rendition.
            const url = ref.originalSource?.url ?? pickVideoUrl(ref.sources);
            if (url) { files.set(ref.id, { url, alt: null, contentType: "VIDEO", filename: ref.filename }); videos++; }
          }
        };
        consider(f.reference);
        f.references?.nodes?.forEach(consider);
      }
    }
  }
  return { files, videos };
}

async function uploadFile(dest: Gql, src: { url: string; alt: string | null; contentType: string; filename?: string }): Promise<string> {
  const data = await dest(
    `mutation($files:[FileCreateInput!]!){
      fileCreate(files:$files){
        files{ id fileStatus alt }
        userErrors{ field message code }
      }
    }`,
    {
      files: [{
        originalSource: src.url,
        contentType: src.contentType,
        alt: src.alt ?? undefined,
        filename: src.filename ?? undefined,
        duplicateResolutionMode: "APPEND_UUID",
      }],
    },
  );
  const r = data.fileCreate;
  if (r.userErrors.length) throw new Error(`fileCreate ${src.url}: ${JSON.stringify(r.userErrors)}`);
  return r.files[0].id;
}

/**
 * Videos can't be created from a URL (Shopify rejects its own transcoded CDN URL). Use the
 * staged-upload flow: download the source bytes, POST them to a staged target, then fileCreate
 * with the staged resourceUrl. Returns the new dest Video GID.
 */
async function uploadVideoStaged(dest: Gql, src: { url: string; filename?: string }): Promise<string> {
  const filename = src.filename || (src.url.split("/").pop()?.split("?")[0] ?? "video.mp4");
  const resp = await fetch(src.url);
  if (!resp.ok) throw new Error(`download ${src.url} -> HTTP ${resp.status}`);
  const bytes = new Uint8Array(await resp.arrayBuffer());

  const staged = await dest(
    `mutation($input:[StagedUploadInput!]!){
      stagedUploadsCreate(input:$input){
        stagedTargets{ url resourceUrl parameters{ name value } }
        userErrors{ field message }
      }
    }`,
    { input: [{ resource: "VIDEO", filename, mimeType: "video/mp4", fileSize: String(bytes.length), httpMethod: "POST" }] },
  );
  if (staged.stagedUploadsCreate.userErrors.length) throw new Error(`stagedUploadsCreate: ${JSON.stringify(staged.stagedUploadsCreate.userErrors)}`);
  const target = staged.stagedUploadsCreate.stagedTargets[0];

  const form = new FormData();
  for (const p of target.parameters) form.append(p.name, p.value);
  form.append("file", new Blob([bytes], { type: "video/mp4" }), filename);
  const up = await fetch(target.url, { method: "POST", body: form });
  if (!up.ok) throw new Error(`staged POST -> HTTP ${up.status}: ${(await up.text()).slice(0, 300)}`);

  // NB: do NOT pass `filename` here. The staged VIDEO resourceUrl is a googleapis URL with no
  // extension (…storage.googleapis.com?external_video_id=…); supplying a *.mp4 filename trips
  // MISMATCHED_FILENAME_AND_ORIGINAL_SOURCE. Shopify infers the name from the staged video.
  const created = await dest(
    `mutation($files:[FileCreateInput!]!){
      fileCreate(files:$files){ files{ id } userErrors{ field message code } }
    }`,
    { files: [{ originalSource: target.resourceUrl, contentType: "VIDEO", duplicateResolutionMode: "APPEND_UUID" }] },
  );
  if (created.fileCreate.userErrors.length) throw new Error(`fileCreate(video): ${JSON.stringify(created.fileCreate.userErrors)}`);
  return created.fileCreate.files[0].id;
}

async function pollFileReady(dest: Gql, id: string): Promise<"READY" | "FAILED" | "PENDING"> {
  for (let i = 0; i < 20; i++) {
    const data = await dest(
      `query($id:ID!){ node(id:$id){ ... on MediaImage{ fileStatus } ... on GenericFile{ fileStatus } ... on Video{ fileStatus } } }`,
      { id },
    );
    const st = data.node?.fileStatus;
    if (st === "READY") return "READY";
    if (st === "FAILED") return "FAILED";
    await sleep(1500);
  }
  return "PENDING"; // still processing; the GID is already valid for references
}

// ---------------------------------------------------------------------------
// Dest writes — entries (two passes)
// ---------------------------------------------------------------------------
const moKey = (type: string, handle: string) => `${type}::${handle}`;

/**
 * Build the dest field list for an entry.
 *   scalar + taxonomy + file references are always included (files are uploaded up-front).
 *   metaobject references are only included when includeMetaobject (pass 2), so reference
 *   cycles / forward-refs resolve once every entry's dest GID is known.
 * `skipped` is only recorded on the metaobject pass to avoid double-counting.
 */
function entryFields(
  e: any,
  includeMetaobject: boolean,
  fileMap: Record<string, string>,
  moMap: Map<string, string>,
  srcMoIndex: Map<string, { type: string; handle: string }>,
  skipped: any[],
  requiredTextKeys: Set<string>, // `${type}::${fieldKey}` — fill these with a placeholder when source is blank
  destRefByHandle: Map<string, string>, // `${kind}:${handle}` (collection/product) -> dest GID
) {
  const note = (key: string, type: string, reason: string) => {
    if (includeMetaobject) skipped.push({ entry: moKey(e.type, e.handle), key, type, reason });
  };
  const out: Array<{ key: string; value: string }> = [];
  for (const f of e.fields) {
    const { kind, list } = classify(f.type);
    if (kind === "scalar" || kind === "taxonomy") {
      if (f.value != null) out.push({ key: f.key, value: f.value }); // verbatim
      else if (requiredTextKeys.has(moKey(e.type, f.key))) {
        // required text field blank in source -> placeholder so the entry can exist
        out.push({ key: f.key, value: e.displayName || e.handle });
      }
    } else if (kind === "external") {
      if (f.value != null) note(f.key, f.type, "non-portable reference (variant/page/etc.)");
    } else if (kind === "collection" || kind === "product") {
      // Collection/product GIDs are store-specific; remap to the dest object that shares the source handle.
      const lookup = (ref: any) => (ref?.handle ? destRefByHandle.get(`${kind}:${ref.handle}`) ?? null : null);
      if (list) {
        const ids = (f.references?.nodes ?? []).map(lookup).filter(Boolean) as string[];
        if (ids.length) out.push({ key: f.key, value: JSON.stringify(ids) });
        else if (f.value != null) note(f.key, f.type, `${kind} reference(s) not present in dest (by handle)`);
      } else if (f.reference) {
        const dgid = lookup(f.reference);
        if (dgid) out.push({ key: f.key, value: dgid });
        else note(f.key, f.type, `${kind} reference not present in dest (by handle)`);
      }
    } else if (kind === "file") {
      if (list) {
        const ids = (f.references?.nodes ?? []).map((n: any) => fileMap[n.id]).filter(Boolean);
        if (ids.length) out.push({ key: f.key, value: JSON.stringify(ids) });
        else if (f.references?.nodes?.length) note(f.key, f.type, "file(s) not uploaded (video/unsupported?)");
      } else if (f.reference?.id) {
        const dgid = fileMap[f.reference.id];
        if (dgid) out.push({ key: f.key, value: dgid });
        else note(f.key, f.type, "file not uploaded (video/unsupported?)");
      }
    } else if (kind === "metaobject" && includeMetaobject) {
      const resolve = (ref: any) => {
        if (ref?.__typename !== "Metaobject") return null;
        const src = srcMoIndex.get(ref.id) ?? { type: ref.type, handle: ref.handle };
        return moMap.get(moKey(src.type, src.handle)) ?? null;
      };
      if (list) {
        const ids = (f.references?.nodes ?? []).map(resolve).filter(Boolean);
        if (ids.length) out.push({ key: f.key, value: JSON.stringify(ids) });
      } else {
        const dgid = resolve(f.reference);
        if (dgid) out.push({ key: f.key, value: dgid });
        else if (f.value != null) note(f.key, f.type, "referenced metaobject not found in dest");
      }
    }
  }
  return out;
}

async function upsertEntry(dest: Gql, type: string, handle: string, fields: any[], publishStatus: string | null) {
  const metaobject: any = { fields };
  if (publishStatus) metaobject.capabilities = { publishable: { status: publishStatus } };
  const data = await dest(
    `mutation($h:MetaobjectHandleInput!,$mo:MetaobjectUpsertInput!){
      metaobjectUpsert(handle:$h, metaobject:$mo){
        metaobject{ id type handle }
        userErrors{ field message code }
      }
    }`,
    { h: { type, handle }, mo: metaobject },
  );
  const r = data.metaobjectUpsert;
  if (r.userErrors.length) throw new Error(`upsert ${type}/${handle}: ${JSON.stringify(r.userErrors)}`);
  return r.metaobject.id as string;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  console.log(`\n${DRY ? "DRY-RUN — " : ""}Copy metaobjects: ${SOURCE} (read-only) -> ${DEST}\n`);

  const src = makeClient(SOURCE, await tokenFor(SOURCE), { readOnly: true });
  const dest = makeClient(DEST, await tokenFor(DEST));

  // --- READ source ---
  let defs = await readDefinitions(src);
  if (ONLY) defs = defs.filter((d) => ONLY.includes(d.type));
  defs.sort((a, b) => (a.type.startsWith("shopify--") === b.type.startsWith("shopify--") ? 0 : a.type.startsWith("shopify--") ? -1 : 1));
  console.log(`Source definitions: ${defs.length}${ONLY ? ` (filtered to ${ONLY.join(", ")})` : ""}`);

  const entriesByType = new Map<string, any[]>();
  const publishableTypes = new Set<string>();
  for (const d of defs) {
    if (d.capabilities?.publishable?.enabled) publishableTypes.add(d.type);
    const entries = await readEntries(src, d.type);
    entriesByType.set(d.type, entries);
    console.log(`  ${d.type}: ${entries.length} entries`);
  }
  const totalEntries = [...entriesByType.values()].reduce((n, e) => n + e.length, 0);

  // index: source metaobject GID -> {type, handle}
  const srcMoIndex = new Map<string, { type: string; handle: string }>();
  for (const [type, entries] of entriesByType) for (const e of entries) srcMoIndex.set(e.id, { type, handle: e.handle });
  // index: source MetaobjectDefinition GID -> type (for remapping cross-definition validations)
  const srcDefGidToType = new Map<string, string>();
  for (const d of defs) if (d.id) srcDefGidToType.set(d.id, d.type);

  // required single/multi-line text fields -> placeholder if blank in source (`${type}::${key}`)
  const TEXT_TYPES = new Set(["single_line_text_field", "multi_line_text_field"]);
  const requiredTextKeys = new Set<string>();
  for (const d of defs)
    for (const f of d.fieldDefinitions)
      if (f.required && TEXT_TYPES.has(f.type.name)) requiredTextKeys.add(`${d.type}::${f.key}`);

  const { files, videos } = collectFiles(entriesByType);
  console.log(`\nUnique files referenced: ${files.size} (images/files/videos), videos: ${videos}`);
  console.log(`Total entries to copy: ${totalEntries}\n`);

  if (DRY) {
    const refCounts: Record<string, number> = {};
    for (const entries of entriesByType.values())
      for (const e of entries) for (const f of e.fields) {
        const { kind } = classify(f.type);
        if (kind !== "scalar") refCounts[kind] = (refCounts[kind] ?? 0) + (f.value != null ? 1 : 0);
      }
    console.log("Reference field usage (non-scalar, non-empty):", refCounts);
    console.log("\nDRY-RUN complete. No writes performed.");
    return;
  }

  const summary = { defsDone: 0, filesUploaded: 0, filesReused: 0, filesFailed: 0, pass1: 0, pass2: 0, entriesDone: 0, errors: [] as string[] };
  const skipped: any[] = [];

  // --- 1. definitions (dependency-ordered; cross-definition validations remapped at create) ---
  console.log("== Definitions ==");
  const defLog: string[] = [];
  // seed dest type -> GID from whatever already exists (idempotent re-runs / pre-existing targets)
  const destTypeToGid = new Map<string, string>();
  let dc: string | null = null;
  do {
    const data = await dest(`query($c:String){ metaobjectDefinitions(first:100, after:$c){ pageInfo{ hasNextPage endCursor } nodes{ id type } } }`, { c: dc });
    for (const n of data.metaobjectDefinitions.nodes) destTypeToGid.set(n.type, n.id);
    dc = data.metaobjectDefinitions.pageInfo.hasNextPage ? data.metaobjectDefinitions.pageInfo.endCursor : null;
  } while (dc);
  const remapGid = (g: string) => { const t = srcDefGidToType.get(g); return t ? destTypeToGid.get(t) ?? null : null; };
  for (const d of topoSortDefs(defs, srcDefGidToType)) {
    try {
      const gid = await ensureDefinition(dest, d, defLog, remapGid);
      if (gid) destTypeToGid.set(d.type, gid); // so dependents created later can remap to it
      summary.defsDone++;
    } catch (err) { summary.errors.push(`def ${d.type}: ${String(err)}`); }
  }
  defLog.forEach((l) => console.log(l));

  // --- 2. files ---
  console.log("\n== Files ==");
  const fileMap = await loadSidecar();
  let fi = 0;
  for (const [srcGid, info] of files) {
    fi++;
    if (fileMap[srcGid]) { summary.filesReused++; continue; }
    try {
      const destGid = info.contentType === "VIDEO" ? await uploadVideoStaged(dest, info) : await uploadFile(dest, info);
      fileMap[srcGid] = destGid;
      summary.filesUploaded++;
      if (fi % 10 === 0) { await saveSidecar(fileMap); console.log(`  uploaded ${fi}/${files.size}...`); }
    } catch (err) { summary.filesFailed++; summary.errors.push(`file ${srcGid}: ${String(err)}`); }
  }
  await saveSidecar(fileMap);
  // best-effort: let processing settle so references resolve to live images
  const sampleIds = Object.values(fileMap).slice(0, 5);
  for (const id of sampleIds) await pollFileReady(dest, id);
  console.log(`  uploaded ${summary.filesUploaded}, reused ${summary.filesReused}, failed ${summary.filesFailed}`);

  // --- 2b. resolve collection/product references against the dest by handle ---
  console.log("\n== Collection/product references ==");
  const destRefByHandle = new Map<string, string>();
  const wantedHandles = new Map<"collection" | "product", Set<string>>([["collection", new Set()], ["product", new Set()]]);
  for (const entries of entriesByType.values())
    for (const e of entries)
      for (const f of e.fields) {
        const { kind } = classify(f.type);
        if (kind !== "collection" && kind !== "product") continue;
        const add = (ref: any) => { if (ref?.handle) wantedHandles.get(kind)!.add(ref.handle); };
        add(f.reference);
        f.references?.nodes?.forEach(add);
      }
  for (const [kind, handles] of wantedHandles) {
    if (!handles.size) continue;
    const field = kind === "collection" ? "collectionByHandle" : "productByHandle";
    let found = 0;
    for (const h of handles) {
      try {
        const d = await dest(`query($h:String!){ ${field}(handle:$h){ id } }`, { h });
        const gid = d[field]?.id;
        if (gid) { destRefByHandle.set(`${kind}:${h}`, gid); found++; }
        else summary.errors.push(`missing dest ${kind} for handle "${h}" (referenced by a metaobject)`);
      } catch (err) { summary.errors.push(`${kind} lookup "${h}": ${String(err)}`); }
    }
    console.log(`  ${kind}: ${found}/${handles.size} resolved in dest`);
  }

  // --- 3. entries, pass 1 (scalars + taxonomy + file references) ---
  console.log("\n== Entries pass 1 (scalars + taxonomy + files) ==");
  const moMap = new Map<string, string>();
  const done = new Set<string>();
  const lastErr = new Map<string, string>();
  for (const [type, entries] of entriesByType) {
    let ok = 0;
    for (const e of entries) {
      const key = moKey(type, e.handle);
      try {
        const fields = entryFields(e, false, fileMap, moMap, srcMoIndex, skipped, requiredTextKeys, destRefByHandle);
        const status = publishableTypes.has(type) ? e.capabilities?.publishable?.status ?? null : null;
        const id = await upsertEntry(dest, type, e.handle, fields, status);
        moMap.set(key, id); done.add(key); summary.pass1++; ok++;
      } catch (err) { lastErr.set(key, String(err)); } // may be a required metaobject ref — retried in pass 2
    }
    console.log(`  ${type}: ${ok}/${entries.length} upserted`);
  }

  // --- 4. entries, pass 2 (metaobject references re-mapped; also creates pass-1 stragglers) ---
  console.log("\n== Entries pass 2 (metaobject references) ==");
  for (const [type, entries] of entriesByType) {
    let touched = 0;
    for (const e of entries) {
      const key = moKey(type, e.handle);
      const fields = entryFields(e, true, fileMap, moMap, srcMoIndex, skipped, requiredTextKeys, destRefByHandle);
      const hasMetaobjectRef = e.fields.some((f: any) => classify(f.type).kind === "metaobject" && f.value != null);
      if (done.has(key) && !hasMetaobjectRef) continue; // pass 1 already complete, nothing to link
      try {
        const status = publishableTypes.has(type) ? e.capabilities?.publishable?.status ?? null : null;
        const id = await upsertEntry(dest, type, e.handle, fields, status);
        moMap.set(key, id); done.add(key); lastErr.delete(key); summary.pass2++; touched++;
      } catch (err) { lastErr.set(key, String(err)); }
    }
    if (touched) console.log(`  ${type}: ${touched} updated/created with references`);
  }
  // anything still not created failed both passes (e.g. required non-portable ref or blank required source field)
  for (const [key, err] of lastErr) if (!done.has(key)) summary.errors.push(`${key}: ${err}`);
  summary.entriesDone = done.size;

  // --- summary ---
  console.log("\n================ SUMMARY ================");
  console.log(`Definitions ensured:   ${summary.defsDone}/${defs.length}`);
  console.log(`Files uploaded:        ${summary.filesUploaded} (reused ${summary.filesReused}, failed ${summary.filesFailed})`);
  console.log(`Entries created:       ${summary.entriesDone}/${totalEntries}   (pass1 ${summary.pass1}, pass2 linked ${summary.pass2})`);
  if (skipped.length) {
    console.log(`\nSkipped non-portable/unresolved fields: ${skipped.length}`);
    const byReason: Record<string, number> = {};
    for (const s of skipped) byReason[s.reason] = (byReason[s.reason] ?? 0) + 1;
    console.log(byReason);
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
