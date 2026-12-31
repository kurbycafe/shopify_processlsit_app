import test from "node:test";
import assert from "node:assert/strict";
import { DISABLED_NOTIFICATIONS } from "../app/utils/notificationSwitches.js";
import { queueFulfillmentPush, queueInspectionPush, queueOrderPush, queueRestockPush } from "../app/services/mobileNotificationEvents.server.js";

// Any use of the database would mean that a notification is being prepared.
const noDb = new Proxy({}, { get(_, key) { throw new Error(`database used: ${String(key)}`); } });
const shop = "x.myshopify.com";
const admin = { graphql: async () => { throw new Error("Shopify asked"); } };

test("shipped, warehouse check and restock are switched off", () => {
  assert.deepEqual([...DISABLED_NOTIFICATIONS].sort(), ["inspection", "restock", "shipped"]);
});

test("a shipped order sends nothing", async () => {
  const payload = { id: 9, name: "#9", customer: { id: 55 }, fulfillments: [{ id: 3, status: "success" }] };
  await queueOrderPush({ db: noDb, shop, topic: "orders/updated", payload });
  await queueFulfillmentPush({ db: noDb, shop, admin, payload: { id: 3, order_id: 9, status: "success" } });
});

test("a delivered order is still announced", async () => {
  await assert.rejects(queueFulfillmentPush({ db: noDb, shop, admin, payload: { id: 3, order_id: 9, status: "success", shipment_status: "delivered" } }), /Shopify asked/);
});

test("a finished warehouse check and a restocked product send nothing", async () => {
  const result = await queueInspectionPush({ db: noDb, shop, order: { id: 9, customer: { id: "gid://shopify/Customer/55" } }, status: "SUCCESS", items: [{ orderedQuantity: 1, inspectedQuantity: 1 }] });
  assert.equal(result.queued, false);
  assert.deepEqual(await queueRestockPush({ db: noDb, shop, variantId: "gid://shopify/ProductVariant/1" }), { more: false });
});
