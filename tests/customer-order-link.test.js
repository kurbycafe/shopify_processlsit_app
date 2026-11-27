import { test } from "node:test";
import assert from "node:assert/strict";
import { customerOrderLink } from "../app/utils/customerOrderLink.js";

test("customer order names use search while verified Shopify order GIDs use details", () => {
  const shop = "example.myshopify.com";
  for (const orderId of ["#10778", "10778", "DWY-771204"]) {
    const link = customerOrderLink(shop, { orderId });
    assert.equal(link.url, `https://admin.shopify.com/store/example/orders?query=${encodeURIComponent(orderId)}`);
  }
  assert.equal(customerOrderLink(shop, { orderId: "gid://shopify/Order/123", payload: { orderId: "#10778" } }).url,
    "https://admin.shopify.com/store/example/orders/123");
  assert.equal(customerOrderLink("", { orderId: "#10778" }), null);
  assert.equal(customerOrderLink("example.myshopify.com.evil.test", { orderId: "#10778" }), null);
});
