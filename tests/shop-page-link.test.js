import test from "node:test";
import assert from "node:assert/strict";
import { campaignTarget } from "../app/utils/shopPageLink.js";
import { notificationTarget } from "../app/services/mobileNotificationQueue.server.js";

const link = path => ({ type: "link", path });

test("a campaign takes shop addresses, product numbers and product ids", () => {
  const page = link("/collections/all/hanga-shingo");
  for (const value of ["https://dawayo.de/collections/all/hanga-shingo", "/collections/all/hanga-shingo", "dawayo.de/collections/all/hanga-shingo/", " https://www.dawayo.de/de/collections/all/hanga-shingo?page=2#top "]) assert.deepEqual(campaignTarget(value), page, value);
  assert.deepEqual(campaignTarget("https://dawayo.de/collections/ramen-nudeln"), link("/collections/ramen-nudeln"));
  assert.deepEqual(campaignTarget("https://dawayo.de/collections/all/products/%ED%95%9C%EA%B0%80-%EC%8B%A0%EA%B3%A0%EB%B0%B0-5kg"), link("/products/한가-신고배-5kg"));
  const product = { type: "product", id: "gid://shopify/Product/123" };
  assert.deepEqual(campaignTarget("123"), product);
  assert.deepEqual(campaignTarget("gid://shopify/Product/123"), product);
  assert.deepEqual(campaignTarget("  "), { type: "home" });
});

test("other addresses are refused", () => {
  for (const value of ["https://example.com/collections/all", "https://dawayo.de.example.com/collections/all", "javascript:alert(1)", "/admin", "/collections/a/b/c", "/collections/../admin", "/blogs/news/x", "hanga-shingo", "gid://shopify/Collection/5"]) assert.equal(campaignTarget(value), null, value);
});

test("only a checked shop page can be stored as a link", () => {
  assert.deepEqual(notificationTarget(link("/collections/all/hanga-shingo")), link("/collections/all/hanga-shingo"));
  for (const path of ["https://example.com", "//example.com/x", "/account", undefined]) assert.throws(() => notificationTarget(link(path)), { code: "INVALID_TARGET" });
});
