import test from "node:test";
import assert from "node:assert/strict";
import { collectPickup, findPickup, listPickups, readPickupCode, retryPickupFulfilments, undoCollect } from "../app/services/pickupDesk.server.js";

const shop = "store.myshopify.com";
const now = new Date("2027-01-12T12:00:00+01:00");
const code = "012345678901";
const gid = (id) => `gid://shopify/Order/${id}`;

function setup({ orders = {}, rows = [{}], draft = null } = {}) {
  const stored = rows.map((row, index) => ({
    id: `row${index}`, shop, type: "PICKUP", status: "CONFIRMED", orderId: gid(index + 1), createdAt: now, updatedAt: now,
    ...row, payload: { slot: "2027-01-12T13:00", endTime: "14:00", code: index ? `99999999999${index}` : code, draftOrderId: "gid://shopify/DraftOrder/1", ...row.payload },
  }));
  const matches = (row, where) => Object.entries(where).every(([key, value]) =>
    value?.path ? row.payload[value.path[0]] === value.equals : value?.in ? value.in.includes(row[key]) : value?.gte ? row[key] >= value.gte : row[key] === value);
  const db = { customerRequest: {
    findMany: async ({ where }) => stored.filter((row) => matches(row, where)).map((row) => ({ ...row })),
    findFirst: async ({ where }) => { const row = stored.find((entry) => matches(entry, where)); return row ? { ...row } : null; },
    updateMany: async ({ where, data }) => { const hit = stored.filter((row) => matches(row, where)); hit.forEach((row) => Object.assign(row, data)); return { count: hit.length }; },
  } };
  const order = (id) => ({
    id, name: `#${id.split("/").pop()}`, cancelledAt: null, displayFinancialStatus: "PAID", displayFulfillmentStatus: "UNFULFILLED", currentSubtotalLineItemsQuantity: 3, customer: { displayName: "Mina Test" },
    lineItems: { nodes: [{ id: "l1", title: "Reis", variantTitle: null, sku: "A10001", currentQuantity: 3 }, { id: "l2", title: "Removed", sku: "D30001", currentQuantity: 0 }] }, ...orders[id],
  });
  const graphql = async (_shop, query, variables) => ({ data: query.includes("PickupDeskList") ? { nodes: variables.ids.map(order) } : query.includes("PickupDeskOrder") ? { order: order(variables.id) } : { draftOrder: draft } });
  return { stored, options: { db, shop, graphql, now, orders } };
}

test("the code is read from every way a scanner or a person enters it", () => {
  for (const input of [`DAWAYO-PICKUP:${code}`, `DAWAzOßPICKUPÖ${code}`, `ㅇㅁㅈㅁㅛㅐ-ㅔㅑ차ㅕㅔ:${code}\r\n`, "012345 678901", code]) assert.equal(readPickupCode(input), code);
  // A product barcode (13 digits) or an order number is not a slip.
  for (const input of ["8801118897214", "#1007", "", null]) assert.equal(readPickupCode(input), null);
});

test("a slip shows what to hand over and warns about alcohol", async () => {
  const { options } = setup();
  const pickup = await findPickup({ ...options, code });
  assert.deepEqual([pickup.orderName, pickup.customer, pickup.date, pickup.time, pickup.ready, pickup.blocked, pickup.hasAlcohol], ["#1", "Mina Test", "2027-01-12", "13:00", false, null, false]);
  assert.deepEqual(pickup.items.map(({ title, quantity }) => [title, quantity]), [["Reis", 3]]);
  const withSoju = setup({ orders: { [gid(1)]: { lineItems: { nodes: [{ id: "l1", title: "Soju", sku: "D30104", currentQuantity: 1 }] } } } });
  assert.equal((await findPickup({ ...withSoju.options, code })).hasAlcohol, true);
  await assert.rejects(findPickup({ ...options, code: "000000000000" }), { status: 404 });
  await assert.rejects(findPickup({ ...options, code: null, id: "" }), { status: 400 });
  await assert.rejects(findPickup({ ...options, shop: "other.myshopify.com", code }), { status: 404 });
});

test("alcohol is only handed over with the age check on record", async () => {
  const { options, stored } = setup({ orders: { [gid(1)]: { lineItems: { nodes: [{ id: "l1", title: "Soju", sku: "D30104", currentQuantity: 1 }] } } } });
  await assert.rejects(collectPickup({ ...options, id: "row0" }), { status: 409, message: /신분증/ });
  assert.equal(stored[0].status, "CONFIRMED");
  assert.equal((await collectPickup({ ...options, id: "row0", idChecked: true })).idChecked, true);
  assert.equal(stored[0].payload.idChecked, true);
  assert.equal((await undoCollect({ ...options, id: "row0" })).idChecked, false);
  const rice = setup();
  assert.equal((await collectPickup({ ...rice.options, id: "row0", idChecked: true })).idChecked, false, "nothing to check without alcohol");
});

test("an order is handed over once, even at two counters at the same moment", async () => {
  const { options, stored } = setup();
  const results = await Promise.allSettled([1, 2, 3].map((counter) => collectPickup({ ...options, id: "row0", staff: `Counter ${counter}` })));
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
  assert.equal(stored[0].status, "COLLECTED");
  assert.equal(stored[0].payload.code, code);
  assert.equal(stored[0].payload.collectedBy, "Counter 1");
  assert.match((await findPickup({ ...options, code })).blocked, /이미 수령/);
  await assert.rejects(collectPickup({ ...options, id: "row0" }), { status: 409 });

  assert.equal((await undoCollect({ ...options, id: "row0" })).blocked, null);
  assert.equal(stored[0].status, "CONFIRMED");
  await assert.rejects(undoCollect({ ...options, id: "row0" }), { status: 409 });
});

test("a handover fulfils the order in Shopify without a shipping mail, and the undo takes exactly that back", async () => {
  const { options, stored } = setup();
  const sent = [];
  let answer = "ok";
  const graphql = async (_shop, query, variables) => {
    if (query.includes("PickupDeskFulfilmentOrders")) {
      if (answer === "denied") return { errors: [{ extensions: { code: "ACCESS_DENIED" } }], data: null };
      if (answer === "down") return { errors: [{ message: "timeout" }] };
      return { data: { order: { fulfillmentOrders: { nodes: [{ id: "fo1", status: "OPEN" }, { id: "fo2", status: "CLOSED" }, { id: "fo3", status: "ON_HOLD" }] } } } };
    }
    if (query.includes("fulfillmentCreate")) { sent.push(variables.fulfillment); return { data: { fulfillmentCreate: { fulfillment: { id: "f1" }, userErrors: [] } } }; }
    if (query.includes("fulfillmentCancel")) { sent.push(variables.id); return { data: { fulfillmentCancel: answer === "locked" ? { fulfillment: null, userErrors: [{ message: "locked" }] } : { fulfillment: { id: variables.id }, userErrors: [] } } }; }
    return options.graphql(_shop, query, variables);
  };
  const desk = { ...options, graphql, id: "row0" };

  // Shopify permission not granted yet: handed over, staff fulfil by hand, nothing is retried.
  answer = "denied";
  assert.equal((await collectPickup(desk)).shopifyFulfilled, false);
  assert.equal(stored[0].payload.fulfilPending, false);
  await undoCollect(desk);
  assert.deepEqual(sent, []);

  // Shopify does not answer: the handover counts anyway, and the 5-minute job finishes it.
  answer = "down";
  const offline = await collectPickup(desk);
  assert.deepEqual([offline.collected, offline.shopifyFulfilled, offline.shopifyPending], [true, false, true]);
  answer = "ok";
  await retryPickupFulfilments({ ...options, graphql });
  await retryPickupFulfilments({ ...options, graphql });
  assert.deepEqual(sent, [{ notifyCustomer: false, lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: "fo1" }] }], "only the open part, once");
  assert.deepEqual([stored[0].payload.fulfillmentIds, stored[0].payload.fulfilPending], [["f1"], false]);
  assert.equal((await findPickup(desk)).shopifyFulfilled, true);

  answer = "locked";
  await assert.rejects(undoCollect(desk), { status: 409 });
  assert.equal(stored[0].status, "COLLECTED", "still handed over when Shopify refuses");
  answer = "ok";
  options.orders[gid(1)] = { displayFulfillmentStatus: "FULFILLED" };
  assert.equal((await undoCollect(desk)).blocked, null, "can be handed over again");
  assert.deepEqual([stored[0].status, stored[0].payload.fulfillmentIds, sent.at(-1)], ["CONFIRMED", [], "f1"]);
  delete options.orders[gid(1)];

  // Nobody retries a handover from yesterday.
  Object.assign(stored[0], { status: "COLLECTED", payload: { ...stored[0].payload, collectedAt: "2027-01-10T12:00:00Z", fulfilPending: true } });
  sent.length = 0;
  await retryPickupFulfilments({ ...options, graphql });
  assert.deepEqual([sent, stored[0].payload.fulfilPending], [[], false]);
});

test("cancelled, refunded, unpaid or already fulfilled orders are not handed over", async () => {
  for (const order of [{ cancelledAt: "2027-01-11T10:00:00Z" }, { displayFinancialStatus: "REFUNDED" }, { displayFinancialStatus: "PENDING" }, { displayFulfillmentStatus: "FULFILLED" }]) {
    const { options, stored } = setup({ orders: { [gid(1)]: order } });
    const found = await findPickup({ ...options, code });
    assert.ok(found.blocked, JSON.stringify(order));
    assert.equal(found.awaitingPayment, order.displayFinancialStatus === "PENDING");
    await assert.rejects(collectPickup({ ...options, id: "row0" }), { status: 409 });
    assert.equal(stored[0].status, "CONFIRMED");
  }
});

test("a booking paid a moment ago can be handed over, an unpaid one cannot", async () => {
  const held = { rows: [{ status: "HELD", orderId: null }] };
  await assert.rejects(findPickup({ ...setup({ ...held, draft: { status: "OPEN" } }).options, code }), { status: 409 });
  const { options, stored } = setup({ ...held, draft: { status: "COMPLETED", order: { id: gid(1), cancelledAt: null } } });
  assert.equal((await listPickups(options)).waiting[0].orderName, "#1");
  await collectPickup({ ...options, code });
  assert.equal(stored[0].status, "COLLECTED");
});

test("checking the payment never reopens an order another counter has just handed over", async () => {
  const { options, stored } = setup({ rows: [{ status: "HELD", orderId: null }], draft: { status: "COMPLETED", order: { id: gid(1), cancelledAt: null } } });
  // Counter 1 finishes while counter 2 is still waiting for Shopify's first answer.
  let waiting = true;
  const graphql = async (...call) => {
    if (waiting) { waiting = false; await collectPickup({ ...options, code, staff: "Counter 1" }); }
    return options.graphql(...call);
  };
  await assert.rejects(collectPickup({ ...options, graphql, code, staff: "Counter 2" }), { status: 409 });
  assert.deepEqual([stored[0].status, stored[0].payload.collectedBy], ["COLLECTED", "Counter 1"]);
});

test("the list shows who is still to come and who was just here", async () => {
  const { options } = setup({
    rows: [{ payload: { slot: "2027-01-13T10:00" } }, {}, { payload: { slot: "2027-01-11T10:00" } }, {}, {}, { status: "COLLECTED" }, { status: "COLLECTED", updatedAt: new Date("2027-01-10T12:00:00Z") }],
    orders: { [gid(4)]: { cancelledAt: "2027-01-11T10:00:00Z" }, [gid(5)]: { displayFulfillmentStatus: "FULFILLED" } },
  });
  const { today, waiting, collected } = await listPickups(options);
  assert.equal(today, "2027-01-12");
  assert.deepEqual(waiting.map(({ orderName }) => orderName), ["#3", "#2", "#1"]);
  assert.deepEqual(collected.map(({ orderName }) => orderName), ["#6"]);
  assert.deepEqual((await listPickups({ ...options, collectedDays: 30 })).collected.map(({ orderName }) => orderName), ["#6", "#7"], "the admin table goes further back");
  assert.deepEqual(await listPickups(setup({ rows: [] }).options), { today, waiting: [], collected: [] });
});
