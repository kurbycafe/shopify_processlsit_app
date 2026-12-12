import test from "node:test";
import assert from "node:assert/strict";
import { reviewSummary, clearReviewSummaryCache } from "../app/services/productReviews.server.js";
import { createCustomerHandler } from "../app/services/customerApi.server.js";

test("review summary rounds the average, queries shop aliases, caches, and invalidates cleanly", async () => {
  let sql = "";
  let passedAliases = null;
  let calls = 0;
  const db = {
    $queryRaw: async (strings, aliases) => {
      calls++;
      sql = strings.join("?");
      passedAliases = aliases;
      return [{ productId: "gid://shopify/Product/1", average: 4.3333, count: 3n }];
    },
  };
  const first = await reviewSummary({ db, shop: "dawayo.myshopify.com" });
  const second = await reviewSummary({ db, shop: "dawayo.myshopify.com" });
  assert.deepEqual(first, { "gid://shopify/Product/1": { average: 4.3, count: 3 } });
  assert.deepEqual(second, first);
  assert.equal(calls, 1, "second call within TTL should hit in-memory cache");
  assert.match(sql, /"status" <> 'CLOSED'/);
  assert.ok(Array.isArray(passedAliases) && passedAliases.includes("dawayo.myshopify.com") && passedAliases.includes("dawayo.de"));

  clearReviewSummaryCache(db, "dawayo.myshopify.com");
  await reviewSummary({ db, shop: "dawayo.myshopify.com" });
  assert.equal(calls, 2, "clearing cache forces a fresh SQL query");

  await assert.rejects(reviewSummary({ db: {}, shop: "s" }), /unavailable/);
});

test("public anonymous review summary sets cacheable Cache-Control while authenticated requests remain private", async () => {
  const env = { CUSTOMER_API_SHOP: "dawayo.myshopify.com", CUSTOMER_API_ALLOWED_ORIGINS: "https://dawayo.de" };
  const handler = createCustomerHandler(async () => ({ summary: {} }), env);

  const anonRes = await handler({
    request: new Request("https://example.com/api/customer/v1/photo-reviews?summary=1"),
    params: { resource: "photo-reviews" },
  });
  assert.equal(anonRes.headers.get("cache-control"), "public, max-age=30, stale-while-revalidate=60");

  const authRes = await handler({
    request: new Request("https://example.com/api/customer/v1/photo-reviews?summary=1", {
      headers: { Authorization: "Bearer token" },
    }),
    params: { resource: "photo-reviews" },
  });
  assert.equal(authRes.headers.get("cache-control"), "private, no-store");
});
