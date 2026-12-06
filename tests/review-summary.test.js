import test from "node:test";
import assert from "node:assert/strict";
import { reviewSummary } from "../app/services/productReviews.server.js";

test("review summary rounds the average and keys it by product", async () => {
  let sql = "";
  const db = { $queryRaw: async (strings) => { sql = strings.join("?"); return [{ productId: "gid://shopify/Product/1", average: 4.3333, count: 3n }]; } };
  assert.deepEqual(await reviewSummary({ db, shop: "s.myshopify.com" }), { "gid://shopify/Product/1": { average: 4.3, count: 3 } });
  assert.match(sql, /"status" <> 'CLOSED'/);
  await assert.rejects(reviewSummary({ db: {}, shop: "s" }), /unavailable/);
});
