import test from "node:test";
import assert from "node:assert/strict";
import { mobilePriceHistory } from "../app/services/priceTimeline.server.js";

const samples = [{ day: "2026-12-16", cents: 198, observedAt: "2026-12-16T05:00:00.000Z" }];
const store = (findMany) => { const asked = []; return { asked, storePriceSample: { findMany: async (query) => { asked.push(query); return findMany(); } } }; };
const call = (db, query, init) => mobilePriceHistory(new Request(`https://server.test/api/mobile/v1/price-history${query}`, init), db, () => "test.myshopify.com");

test("the app gets the recorded prices of one variant, readable from the app's own origin", async () => {
  const db = store(() => samples);
  const response = await call(db, "?variant=123", { headers: { origin: "https://localhost" } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "https://localhost");
  assert.deepEqual(await response.json(), { variant: "123", market: "DE", currency: "EUR", samples });
  assert.deepEqual([db.asked[0].where.shop, db.asked[0].where.variantId], ["test.myshopify.com", "123"]);
});

test("anything but a plain variant number is refused before the database is asked", async () => {
  const db = store(() => samples);
  for (const query of ["", "?variant=", "?variant=0", "?variant=1%20OR%201", "?variant=gid://shopify/ProductVariant/1"]) {
    assert.equal((await call(db, query)).status, 400, query);
  }
  assert.equal(db.asked.length, 0);
});

test("a database failure is a 503 that is not cached", async () => {
  const response = await call(store(() => { throw new Error("down"); }), "?variant=123");
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
});
