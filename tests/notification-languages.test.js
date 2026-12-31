import test from "node:test";
import assert from "node:assert/strict";
import { NOTIFICATION_LANGUAGES, localizedNotification, notificationText } from "../app/utils/notificationTexts.js";
import { queueFulfillmentPush, queueOrderPush, queueRestockPush, queueSupportReplyPush } from "../app/services/mobileNotificationEvents.server.js";
import { DISABLED_NOTIFICATIONS } from "../app/utils/notificationSwitches.js";

// These tests cover the notifications that are switched off at the moment, too.
DISABLED_NOTIFICATIONS.clear();

const shop = "test.myshopify.com", customerId = "gid://shopify/Customer/55";
const hangul = /[가-힣]/;

function fakeDb(records = {}) {
  const rows = [];
  return { rows,
    customerNotificationPreference: { findUnique: async () => ({ pushEnabled: true, orderUpdates: true }) },
    customerRequest: {
      findUnique: async () => ({ payload: { supportReplies: true, restockUpdates: true } }),
      findFirst: async () => records.support || null,
      findMany: async () => records.restock || [],
      updateMany: async () => ({ count: 1 }),
      upsert: async ({ create }) => { rows.push({ id: `n${rows.length}`, ...create }); return rows.at(-1); },
    } };
}

test("every automatic notification has a text in all five app languages", () => {
  const cases = [["created", "#1"], ["paid", "#1"], ["cancelled", "#1"], ["shipped", "#1"], ["delivered", "#1"], ["restock", "Kimchi"], ["priceDrop", "Kimchi"], ["cartReminder"], ["supportReply", ""], ["inspectionDone", "#1"], ["inspectionIssue", "#1", 2], ["created", ""], ["restock", ""], ["priceDrop", ""], ["inspectionDone", ""]];
  for (const [kind, ...values] of cases) {
    const text = notificationText(kind, ...values);
    assert.match(text.title, hangul);
    assert.deepEqual(Object.keys(text.translations).sort(), NOTIFICATION_LANGUAGES.filter(language => language !== "ko").sort());
    for (const [language, { title, body }] of Object.entries(text.translations)) {
      assert.ok(title && title.length <= 120 && body && body.length <= 1000, `${kind} ${language}`);
      assert.doesNotMatch(title + body, hangul, `${kind} ${language}`);
      assert.doesNotMatch(body, /undefined| {2}/, `${kind} ${language}`);
      if (values[0]) assert.ok(body.includes(values[0]), `${kind} ${language}`);
    }
  }
});

test("a notification falls back to English and then to the stored text", () => {
  const shipped = notificationText("shipped", "#7");
  assert.equal(localizedNotification(shipped, "de").title, "Bestellung versandt");
  assert.equal(localizedNotification(shipped, "ko").title, "상품 출고 안내");
  assert.equal(localizedNotification(shipped, null).title, "상품 출고 안내");
  const old = { title: "검수", body: "b", translations: { en: { title: "Inspection", body: "b" } } };
  assert.equal(localizedNotification(old, "ja").title, "Inspection");
  assert.equal(localizedNotification({ title: "행사", body: "b" }, "de").title, "행사");
});

test("order, delivery, restock and support events store the translations", async () => {
  const admin = { graphql: async () => ({ json: async () => ({ data: { order: { id: "gid://shopify/Order/9", name: "#9", customer: { id: customerId } } } }) }) };
  const db = fakeDb({ support: { customerId }, restock: [{ id: "r1", customerId, payload: { cycle: "c" }, updatedAt: new Date() }] });
  await queueOrderPush({ db, shop, topic: "orders/create", payload: { id: 9, name: "#9", customer: { id: 55 }, financial_status: "pending" } });
  await queueFulfillmentPush({ db, shop, admin, payload: { id: 3, order_id: 9, status: "success", shipment_status: "delivered" } });
  await queueRestockPush({ db, shop, variantId: "v", productTitle: "Kimchi" });
  await queueSupportReplyPush({ db, shop, id: "s1", reply: "Hallo, alles klar!" });
  assert.deepEqual(db.rows.map(row => row.payload.translations.de.title), ["Bestellung eingegangen", "Bestellung zugestellt", "Wieder auf Lager", "Antwort vom Kundenservice"]);
  assert.equal(db.rows[3].payload.translations.ja.body, "Hallo, alles klar!");
  assert.equal(db.rows[1].payload.title, "배송 완료 안내");
});
