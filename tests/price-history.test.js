import test from "node:test";
import assert from "node:assert/strict";
import { nextPriceHistory, lowestPrior, syncPriceHistory } from "../app/services/priceHistory.server.js";

const parse = (value) => JSON.parse(value);

test("first record has no prior lowest price", () => {
  assert.deepEqual(parse(nextPriceHistory(null, "3.49", "2026-12-01")), { history: [{ d: "2026-12-01", c: 349 }], lowestPrior: null });
  assert.equal(nextPriceHistory(null, "abc", "2026-12-01"), null);
});

test("unchanged price writes nothing", () => {
  const raw = nextPriceHistory(null, "3.49", "2026-12-01");
  assert.equal(nextPriceHistory(raw, "3.49", "2026-12-05"), null);
});

test("a reduction reports the lowest price of the 30 days before it", () => {
  let raw = nextPriceHistory(null, "2.99", "2026-10-01"); // older than 30 days before the sale, but still in effect then
  raw = nextPriceHistory(raw, "3.49", "2026-11-20");
  raw = nextPriceHistory(raw, "2.79", "2026-12-10");
  assert.equal(parse(raw).lowestPrior, 299);
  raw = nextPriceHistory(raw, "2.49", "2026-12-20");
  assert.equal(parse(raw).lowestPrior, 279);
});

test("prices that ended more than 30 days before are pruned and ignored", () => {
  let raw = nextPriceHistory(null, "1.99", "2026-09-01");
  raw = nextPriceHistory(raw, "3.49", "2026-10-01");
  raw = nextPriceHistory(raw, "2.99", "2026-12-10");
  assert.deepEqual(parse(raw).history.map((e) => e.c), [349, 299]);
  assert.equal(parse(raw).lowestPrior, 349);
});

test("same-day changes keep one entry for the day", () => {
  let raw = nextPriceHistory(null, "3.49", "2026-11-01");
  raw = nextPriceHistory(raw, "2.99", "2026-12-01");
  raw = nextPriceHistory(raw, "2.49", "2026-12-01");
  assert.deepEqual(parse(raw).history, [{ d: "2026-11-01", c: 349 }, { d: "2026-12-01", c: 249 }]);
  assert.equal(lowestPrior([]), null);
});

test("sync writes only changed variants and stops on Shopify errors", async () => {
  const calls = [];
  const query = async (q, variables) => {
    calls.push(variables);
    if (q.includes("metafieldDefinitionCreate")) return { data: { metafieldDefinitionCreate: { userErrors: [{ code: "TAKEN" }] } } };
    if (q.includes("productVariants")) return { data: { productVariants: { nodes: [
      { id: "gid://shopify/ProductVariant/1", price: "3.49", history: { value: nextPriceHistory(null, "3.49", "2026-11-01") } },
      { id: "gid://shopify/ProductVariant/2", price: "1.00", history: null },
    ], pageInfo: { hasNextPage: false } } } };
    return { data: { metafieldsSet: { userErrors: [] } } };
  };
  const result = await syncPriceHistory({ query, now: new Date("2026-12-06T12:00:00Z") });
  assert.deepEqual(result, { scanned: 2, updated: 1, complete: true });
  assert.equal(calls.at(-1).metafields[0].ownerId, "gid://shopify/ProductVariant/2");
  await assert.rejects(syncPriceHistory({ query: async () => ({ errors: [{ message: "x" }] }) }), /DEFINITION_FAILED/);
});

test("sync supports skipDefinition and enforces time budget during multi-batch writes", async () => {
  let definitionCalls = 0;
  let writeCalls = 0;
  const nodes = Array.from({ length: 75 }, (_, i) => ({
    id: `gid://shopify/ProductVariant/${i + 1}`,
    price: "2.50",
    history: null,
  }));
  const query = async (q) => {
    if (q.includes("metafieldDefinitionCreate")) {
      definitionCalls++;
      return { data: { metafieldDefinitionCreate: { userErrors: [] } } };
    }
    if (q.includes("productVariants")) {
      return { data: { productVariants: { nodes, pageInfo: { hasNextPage: false } } } };
    }
    writeCalls++;
    await new Promise((r) => setTimeout(r, 15));
    return { data: { metafieldsSet: { userErrors: [] } } };
  };
  const res = await syncPriceHistory({ query, now: new Date("2026-12-06T12:00:00Z"), budgetMs: 10, skipDefinition: true });
  assert.equal(definitionCalls, 0);
  assert.equal(writeCalls, 2, "first concurrent wave runs, then stops because budgetMs elapsed");
  assert.equal(res.updated, 50);
  assert.equal(res.complete, false);
});
