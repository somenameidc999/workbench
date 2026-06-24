/** Verify metaobject copy: compares true per-type entry counts between source and dest. */
import { FileTokenStore } from "../src/utils/shopify-oauth/token-store/file-store.js";

const SOURCE = "brooklinen2-dev.myshopify.com";
const DEST = "brooklinen-tech-dev.myshopify.com";
const API = process.env.SHOPIFY_API_VERSION ?? "2026-04";
const store = new FileTokenStore();

async function client(shop: string) {
  const t = await store.get(shop, "offline");
  const token = t!.access_token;
  return async (query: string, variables?: any) => {
    const res = await fetch(`https://${shop}/admin/api/${API}/graphql.json`, {
      method: "POST",
      headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const j = (await res.json()) as any;
    if (j.errors?.length) throw new Error(j.errors.map((e: any) => e.message).join("; "));
    return j.data;
  };
}

async function countType(gql: any, type: string) {
  let n = 0, c: string | null = null;
  do {
    const d = await gql(`query($t:String!,$c:String){ metaobjects(type:$t, first:250, after:$c){ pageInfo{ hasNextPage endCursor } nodes{ id } } }`, { t: type, c });
    n += d.metaobjects.nodes.length;
    c = d.metaobjects.pageInfo.hasNextPage ? d.metaobjects.pageInfo.endCursor : null;
  } while (c);
  return n;
}

const src = await client(SOURCE);
const dst = await client(DEST);
const types: string[] = (await src(`{ metaobjectDefinitions(first:100){ nodes{ type } } }`)).metaobjectDefinitions.nodes.map((n: any) => n.type);

console.log(`type`.padEnd(30), "src".padStart(5), "dst".padStart(5));
let ts = 0, td = 0, diffs = 0;
for (const t of types) {
  const s = await countType(src, t);
  const d = await countType(dst, t);
  ts += s; td += d;
  const flag = s === d ? "" : "  <-- diff";
  if (flag) diffs++;
  console.log(t.padEnd(30), String(s).padStart(5), String(d).padStart(5), flag);
}
console.log("TOTAL".padEnd(30), String(ts).padStart(5), String(td).padStart(5));
console.log(`\nDefinitions: src ${types.length} / dest ${(await dst(`{ metaobjectDefinitions(first:100){ nodes{ type } } }`)).metaobjectDefinitions.nodes.length}`);
console.log(`Types with count diff: ${diffs}  (entries copied: ${td}/${ts})`);
