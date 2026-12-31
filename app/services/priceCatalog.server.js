import { asCents } from "./priceTimeline.server.js";

const CATALOG = `#graphql
query TimelineCatalog($cursor: String, $size: Int!) {
  productVariants(first: $size, after: $cursor, query: "product_status:active") {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      product { status onlineStoreUrl }
      contextualPricing(context: { country: DE }) { price { amount currencyCode } }
    }
  }
}`;

// This installation allows paginated product reads, but no bulk export.
// Read the entire catalog before any write, even on a throttled retry.
export async function collectCatalog(query, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  const rows = [];
  const seen = new Set();
  let cursor = null;
  for (let page = 0; page < 100; page++) {
    const response = await query(CATALOG, { cursor, size: 250 });
    const data = response?.data?.productVariants;
    const info = data?.pageInfo;
    if (response?.errors?.length || !Array.isArray(data?.nodes) || typeof info?.hasNextPage !== "boolean") {
      throw new Error("PARTIAL_PRICE_EXPORT");
    }
    for (const item of data.nodes) {
      const id = /^gid:\/\/shopify\/ProductVariant\/([1-9]\d*)$/.exec(item?.id)?.[1];
      if (!id || seen.has(id) || !item.product?.status) throw new Error("INVALID_PRICE_PAGE");
      seen.add(id);
      if (item.product.status !== "ACTIVE" || !item.product.onlineStoreUrl) continue;
      rows.push({ variantId: id, cents: asCents(item.contextualPricing?.price) });
    }
    if (!info.hasNextPage) {
      if (!rows.length) throw new Error("EMPTY_PRICE_FEED");
      return rows;
    }
    if (!info.endCursor || cursor === info.endCursor || !data.nodes.length) throw new Error("INVALID_PRICE_CURSOR");
    cursor = info.endCursor;
    const cost = response.extensions?.cost;
    const limit = cost?.throttleStatus;
    const needed = 2 * (cost?.requestedQueryCost ?? 50) - (limit?.currentlyAvailable ?? 0);
    await wait(Math.max(200, Math.ceil(1000 * needed / (limit?.restoreRate || 100))));
  }
  throw new Error("INCOMPLETE_PRICE_FEED");
}
