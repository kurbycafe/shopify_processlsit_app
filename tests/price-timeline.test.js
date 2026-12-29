import test from "node:test";
import assert from "node:assert/strict";
import { asCents, cutoffDay, samplesToAdd, readPrices } from "../app/services/priceTimeline.server.js";
import { collectCatalog } from "../app/services/priceCatalog.server.js";

const current = new Date("2026-12-29T11:00:00Z");
const shop = "test.myshopify.com";
const make = (variantId, cents) => ({ variantId, cents });
const source = [make("1", 150), make("2", 150)];

test("rolling Berlin months clamp month-end and handle year boundary", () => {
  assert.equal(cutoffDay(new Date("2024-05-31T12:00Z")), "2024-02-29");
  assert.equal(cutoffDay(new Date("2026-05-31T12:00Z")), "2026-02-28");
  assert.equal(cutoffDay(new Date("2026-12-31T23:10Z")), "2026-10-01");
  assert.equal(cutoffDay(new Date("2026-06-30T22:10Z")), "2026-04-01");
});
test("daily sample plus every observed same-day move; ignore retries and stale results", () => {
  const first = samplesToAdd(source, new Map(), shop, current);
  const seen = new Map(first.map(x => [x.variantId, x]));
  assert.equal(first.length, 2);
  assert.equal(samplesToAdd(source, seen, shop, new Date("2026-12-29T15:00Z")).length,0);
  assert.equal(samplesToAdd([make("1",99)], seen, shop, current).length,0);
  const change = samplesToAdd([make("1",99)], seen, shop, new Date("2026-12-29T15:00Z"));
  seen.set("1", change[0]);
  assert.equal(samplesToAdd(source, seen, shop, new Date("2026-12-29T16:00Z")).length,1);
  assert.equal(samplesToAdd(source, seen, shop, new Date("2026-12-29T23:00Z")).length,2);
  assert.throws(() => samplesToAdd([source[0],source[0]],seen,shop,current));
});
const item = (id, status="ACTIVE", onlineStoreUrl="https://test.shop/") => ({
  id: "gid://shopify/ProductVariant/"+id, product: { onlineStoreUrl, status }, compareAtPrice: "12",
  contextualPricing: { price: { amount:"2.18", currencyCode:"EUR" } },
});
const page = (nodes, endCursor=null) => ({data:{productVariants:{nodes,pageInfo:{endCursor,hasNextPage:!!endCursor}}}});
const run = pages => collectCatalog(async()=>pages.shift(),async()=>{});

test("read DE online prices in pages, never compare at prices or unpublished items", async () => {
  assert.equal(asCents({amount:"5.20",currencyCode:"EUR"}),520);
  assert.throws(() => asCents({amount:"1.11",currencyCode:"USD"}));
  assert.throws(() => asCents({amount:"2.999",currencyCode:"EUR"}));
  const pages = [page([item(12), item(13,"ACTIVE",null)],"second"),page([item(14,"DRAFT"),item(15)])];
  const cursors = [];
  const rows = await collectCatalog(async(q,vars)=>{cursors.push(vars.cursor); return pages.shift();},async()=>{});
  assert.deepEqual(cursors,[null,"second"]);
  assert.deepEqual(rows,[make("12",218),make("15",218)]);
});
test("reject partial, duplicate or stalled pages",async () => {
  await assert.rejects(run([page([item(1)],"a"),{errors:[{}]}]), /PARTIAL/);
  await assert.rejects(run([page([item(1)],"a"),page([item(1)])]), /INVALID_PRICE_PAGE/);
  await assert.rejects(run([page([item(1)],"a"),page([item(2)],"a")]), /INVALID_PRICE_CURSOR/);
  await assert.rejects(run([page([])]), /EMPTY/);
});
test("public response is limited to the requested shop and variant",async () => {
  const db = {storePriceSample:{findMany:async x=>x}};
  const {where,select}=await readPrices(db,shop,"123",current);
  assert.equal(where.shop,shop);
  assert.equal(where.variantId,"123");
  assert.equal(where.day.gte,"2026-09-29");
  assert.deepEqual(Object.keys(select),["day","cents","observedAt"]);
});
