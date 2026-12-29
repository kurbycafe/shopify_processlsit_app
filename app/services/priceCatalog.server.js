import { asCents } from "./priceTimeline.server.js";

const CATALOG = `#graphql
query TimelineCatalog {
  products(query: "status:active") {
    edges { node {
      id onlineStoreUrl
      variants { edges { node {
        id
        contextualPricing(context: { country: DE }) { price { amount currencyCode } }
      } } }
    } }
  }
}`;
const START = `#graphql
mutation StartTimeline($query: String!) {
  bulkOperationRunQuery(query: $query) {
    bulkOperation { id }
    userErrors { message }
  }
}`;
const STATUS = `#graphql
query TimelineStatus($id: ID!) {
  bulkOperation(id: $id) { status url objectCount }
}`;

const WAIT_MS = 3000;
const TIMEOUT_MS = 125000;
const LIMIT_BYTES = 30 * 1024 * 1024;

// Only products published to the online store. Never record a crossed-out price.
export function parseCatalog(text, expected) {
  const lines = text.trim().split("\n");
  if (lines.length !== Number(expected)) throw new Error("PARTIAL_PRICE_EXPORT");
  const published = new Set();
  const variants = [];
  for (const line of lines) {
    const row = JSON.parse(line);
    if (row.id?.startsWith("gid://shopify/Product/")) {
      if (row.onlineStoreUrl) published.add(row.id);
    } else if (row.id?.startsWith("gid://shopify/ProductVariant/")) {
      variants.push(row);
    }
  }
  return variants.filter(row => published.has(row.__parentId)).map(row => ({
    variantId: row.id.split("/").pop(), cents: asCents(row.contextualPricing?.price),
  }));
}

export async function collectCatalog(query, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), download = fetch) {
  const result = await query(START, { query: CATALOG });
  const job = result?.data?.bulkOperationRunQuery;
  const id = job?.bulkOperation?.id;
  if (!id || job.userErrors?.length || result.errors?.length) throw new Error("PRICE_EXPORT_START_FAILED");
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    await wait(WAIT_MS);
    const response = await query(STATUS, { id });
    const op = response?.data?.bulkOperation;
    if (!op || response.errors?.length) throw new Error("PRICE_EXPORT_STATUS_FAILED");
    if (["CREATED", "RUNNING"].includes(op.status)) continue;
    if (op.status !== "COMPLETED" || !op.url?.startsWith("https://")) throw new Error("PRICE_EXPORT_FAILED");
    const file = await download(op.url, { signal: AbortSignal.timeout(20000), redirect: "error" });
    if (!file.ok || Number(file.headers.get("content-length")) > LIMIT_BYTES) throw new Error("PRICE_DOWNLOAD_FAILED");
    return parseCatalog(await file.text(), op.objectCount);
  }
  throw new Error("PRICE_EXPORT_TIMEOUT");
}
