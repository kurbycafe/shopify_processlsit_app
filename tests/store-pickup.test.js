import test from "node:test";
import assert from "node:assert/strict";
import { customerPickup, keepStoreAddress, releaseCancelledPickup, releaseExpiredPickups } from "../app/services/storePickup.server.js";

const shop = "store.myshopify.com";
const variantId = "gid://shopify/ProductVariant/10";
const reference = "11111111-2222-4333-8444-555555555555";
const now = new Date("2027-01-12T09:00:00+01:00"); // Tuesday
const order = { date: "2027-01-12", time: "13:00", lines: [{ variantId, quantity: 2 }], reference };

function setup({ pickup = { enabled: true, capacity: 2 }, variant = {}, draft = {}, userErrors = [], orders = {}, noMinimum = { data: { draftOrderPrepareForBuyerCheckout: { userErrors: [] } } } } = {}) {
  const rows = [], drafts = new Map(), inputs = [], noMinimumCalls = [];
  let clock = now, id = 0;
  const matches = (row, where) => Object.entries(where).every(([key, value]) =>
    value?.in ? value.in.includes(row[key]) : value?.gte ? row[key] >= value.gte : value?.lt ? row[key] < value.lt : row[key] === value);
  const db = {
    mobileStorefrontConfig: { findFirst: async () => ({ tickersJson: { pickup } }) },
    customerRequest: {
      findMany: async ({ where }) => rows.filter((row) => matches(row, where)),
      findFirst: async ({ where }) => rows.find((row) => matches(row, where)) || null,
      create: async ({ data }) => {
        if (rows.some((row) => row.requestKey === data.requestKey)) throw Object.assign(new Error(), { code: "P2002" });
        const row = { ...data, id: `row${++id}`, createdAt: clock };
        rows.push(row);
        return row;
      },
      updateMany: async ({ where, data }) => {
        const hit = rows.filter((row) => matches(row, where));
        if (data.requestKey && rows.some((row) => !hit.includes(row) && row.requestKey === data.requestKey)) throw Object.assign(new Error(), { code: "P2002" });
        hit.forEach((row) => Object.assign(row, data));
        return { count: hit.length };
      },
      deleteMany: async ({ where }) => { for (const row of rows.filter((entry) => matches(entry, where))) rows.splice(rows.indexOf(row), 1); },
    },
  };
  const graphql = async (_shop, query, variables, ...options) => {
    if (query.includes("bypassCartValidations: true")) {
      noMinimumCalls.push([variables.id, ...options]);
      if (noMinimum instanceof Error) throw noMinimum;
      return noMinimum;
    }
    if (query.includes("MobilePickupItems")) return { data: { customer: { firstName: "Mina", lastName: "Test" }, nodes: [{ id: variantId, inventoryPolicy: "DENY", inventoryQuantity: 5, inventoryItem: { tracked: true }, product: { status: "ACTIVE", onlineStoreUrl: "https://store.example/p" }, ...variant }] } };
    if (query.includes("draftOrderCreate")) {
      inputs.push(variables.input);
      const created = { id: `gid://shopify/DraftOrder/${inputs.length}`, status: "OPEN", order: null };
      if (!userErrors.length) drafts.set(created.id, created);
      return { data: { draftOrderCreate: { draftOrder: userErrors.length ? null : { id: created.id, invoiceUrl: "https://store.example/invoices/1", platformDiscounts: [], ...draft }, userErrors } } };
    }
    if (query.includes("draftOrderDelete")) { drafts.delete(variables.input.id); return { data: { draftOrderDelete: { userErrors: [] } } }; }
    if (query.includes("MobilePickupChange")) return { data: { order: { id: variables.id, cancelledAt: null, displayFulfillmentStatus: "UNFULFILLED", note: "Bitte klingeln\nAbholung im Geschäft: 12.01.2027, 13:00–14:00 Uhr", customAttributes: [{ key: "DeliveryMethod", value: "Store Pickup" }, { key: "Abholung", value: "12.01.2027, 13:00–14:00 Uhr" }], ...orders[variables.id] } } };
    if (query.includes("orderUpdate")) { inputs.push(variables.input); return orders.updateFails ? { data: { orderUpdate: { userErrors: [{ message: "locked" }] } } } : { data: { orderUpdate: { order: { id: variables.input.id }, userErrors: [] } } }; }
    if (query.includes("MobilePickupOrders")) return { data: { nodes: variables.ids.map((orderId) => ({ id: orderId, name: `#${orderId.split("/").pop()}`, cancelledAt: null, displayFulfillmentStatus: "UNFULFILLED", ...orders[orderId] })) } };
    return { data: { draftOrder: drafts.get(variables.id) || null } };
  };
  const call = (input, customer = 1, at = now) => {
    clock = at;
    return customerPickup({ db, shop, graphql, input, now: at, request: new Request("https://example.com"), verify: async () => (customer ? `gid://shopify/Customer/${customer}` : null) });
  };
  const mine = (customer = 1) => customerPickup({ db, shop, graphql, now, request: new Request("https://example.com?mine=1"), verify: async () => (customer ? `gid://shopify/Customer/${customer}` : null) });
  const pay = (index, orderId) => Object.assign([...drafts.values()][index], { status: "COMPLETED", order: orderId ? { id: orderId, cancelledAt: null } : null });
  return { rows, drafts, inputs, noMinimumCalls, db, graphql, call, mine, pay };
}

test("pickup hours are public and stay hidden until the store switches pickup on", async () => {
  assert.deepEqual(await setup({ pickup: null }).call(undefined, null), { enabled: false, days: [] });
  const open = await setup().call(undefined, null);
  assert.equal(open.enabled, true);
  assert.equal(open.days[0].times[0].time, "13:00");
  await assert.rejects(setup({ pickup: { enabled: false } }).call(order), { status: 409, code: "PICKUP_CLOSED" });
  await assert.rejects(setup().call(order, null), { status: 401 });
});

test("a booked hour becomes a payment link without shipping costs", async () => {
  const { call, inputs, rows } = setup({ draft: { platformDiscounts: [{ code: "SAVE5" }] } });
  assert.deepEqual(await call({ ...order, discountCode: "save5" }), { checkoutUrl: "https://store.example/invoices/1", discountApplied: true });
  const [input] = inputs;
  assert.equal(input.shippingLine.priceWithCurrency.amount, "0.00");
  assert.match(input.shippingLine.title, /12\.01\.2027, 13:00–14:00/);
  assert.deepEqual(input.purchasingEntity, { customerId: "gid://shopify/Customer/1" });
  assert.deepEqual(input.lineItems, [{ variantId, quantity: 2, customAttributes: [{ key: "_dawayo_checkout", value: reference }] }]);
  assert.equal(input.shippingAddress.countryCode, "DE");
  assert.equal(rows[0].status, "HELD");
  assert.equal(rows[0].payload.draftOrderId, "gid://shopify/DraftOrder/1");
});

test("the store's minimum order value is skipped, and the link survives when that fails", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const working = setup();
  await working.call(order);
  assert.deepEqual(working.noMinimumCalls, [["gid://shopify/DraftOrder/1", 1, "unstable"]]);
  assert.equal(logged.mock.callCount(), 0);
  const refused = { data: { draftOrderPrepareForBuyerCheckout: { userErrors: [{ message: "no" }] } } };
  for (const noMinimum of [new Error("down"), { errors: [{ message: "unknown field" }] }, refused]) {
    const failing = setup({ noMinimum });
    assert.equal((await failing.call(order)).checkoutUrl, "https://store.example/invoices/1");
    assert.equal(failing.rows[0].payload.draftOrderId, "gid://shopify/DraftOrder/1");
    assert.equal(failing.drafts.size, 1);
  }
  assert.equal(logged.mock.callCount(), 3);
});

test("an hour cannot be overbooked, even by customers at the same moment", async () => {
  const { call, rows } = setup();
  const results = await Promise.allSettled([1, 2, 3, 4].map((customer) => call(order, customer)));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 2);
  assert.ok(results.filter((result) => result.status === "rejected").every((result) => result.reason.code === "SLOT_UNAVAILABLE"));
  assert.equal(rows.length, 2);
  assert.equal((await call(undefined)).days[0].times[0].full, true);
});

test("times outside the offered hours and unsafe input are refused", async () => {
  const { call, rows } = setup();
  for (const change of [{ time: "10:00" }, { time: "19:00" }, { date: "2027-01-17" }, { date: "2027-02-01" }, { date: undefined }]) await assert.rejects(call({ ...order, ...change }), { status: 409 });
  for (const change of [{ lines: [] }, { lines: [{ variantId, quantity: 0 }] }, { reference: "x" }, { discountCode: "x".repeat(101) }]) await assert.rejects(call({ ...order, ...change }), { status: 400 });
  assert.equal(rows.length, 0);
});

test("sold-out, hidden and draft products are refused", async () => {
  for (const variant of [{ inventoryQuantity: 1 }, { product: { status: "DRAFT", onlineStoreUrl: "x" } }, { product: { status: "ACTIVE", onlineStoreUrl: null } }]) {
    await assert.rejects(setup({ variant }).call(order), { status: 409, code: "ITEM_UNAVAILABLE" });
  }
  assert.ok(await setup({ variant: { inventoryQuantity: 0, inventoryPolicy: "CONTINUE" } }).call(order));
});

test("a rejected payment link frees the hour", async () => {
  const { call, rows } = setup({ userErrors: [{ message: "no" }] });
  await assert.rejects(call(order), { code: "CHECKOUT_REJECTED" });
  assert.equal(rows.length, 0);
});

test("trying again replaces the customer's unpaid link but keeps a paid one", async () => {
  const { call, rows, drafts } = setup();
  await call(order);
  await call({ ...order, time: "15:00" });
  assert.deepEqual(rows.map((row) => row.payload.slot), ["2027-01-12T15:00"]);
  assert.deepEqual([...drafts.keys()], ["gid://shopify/DraftOrder/2"], "the first link can no longer be paid");
  Object.assign([...drafts.values()][0], { status: "COMPLETED", order: { id: "gid://shopify/Order/7", cancelledAt: null } });
  await call({ ...order, time: "16:00" });
  assert.deepEqual(rows.map((row) => [row.payload.slot, row.status, row.orderId]), [["2027-01-12T15:00", "CONFIRMED", "gid://shopify/Order/7"], ["2027-01-12T16:00", "HELD", undefined]]);
});

test("the hour can be changed although the old link still reserves the last items", async () => {
  const { call, rows, drafts } = setup({ variant: { get inventoryQuantity() { return 2 - 2 * drafts.size; } } });
  await call(order);
  await call({ ...order, time: "14:00" });
  assert.deepEqual(rows.map((row) => row.payload.slot), ["2027-01-12T14:00"]);
});

test("unpaid hours are freed after 30 minutes, paid ones stay until the order is cancelled", async () => {
  const { call, rows, drafts, db, graphql } = setup();
  await call(order, 1);
  await call(order, 2);
  const [unpaid, paid] = [...drafts.values()];
  Object.assign(paid, { status: "COMPLETED", order: { id: "gid://shopify/Order/9", cancelledAt: null } });
  await releaseExpiredPickups({ db, shop, graphql, now: new Date(now.getTime() + 29 * 60000) });
  assert.equal(rows.length, 2);
  await releaseExpiredPickups({ db, shop, graphql, now: new Date(now.getTime() + 31 * 60000) });
  assert.equal(drafts.has(unpaid.id), false, "the old link can no longer be paid");
  assert.deepEqual(rows.map((row) => row.status), ["CONFIRMED"]);
  rows[0].status = "COLLECTED";
  await releaseCancelledPickup({ db, shop, orderId: "gid://shopify/Order/9" });
  assert.equal(rows.length, 1, "the record of the handover stays");
  rows[0].status = "CONFIRMED";
  await releaseCancelledPickup({ db, shop, orderId: "gid://shopify/Order/9" });
  assert.equal(rows.length, 0);
});

test("a pickup order paid with the customer's own address gets the store's address back, once", async () => {
  const { call, pay, rows, db, graphql } = setup();
  await call(order, 5);
  pay(0, "gid://shopify/Order/9");
  const updates = [];
  let answer = { data: { orderUpdate: { order: { id: "gid://shopify/Order/9" }, userErrors: [] } } };
  const withUpdate = async (...args) => (args[1].includes("orderUpdate") ? (updates.push(args[2].input), answer) : graphql(...args));
  const home = { address1: "Musterweg 1", zip: "50667", city: "Köln", country_code: "DE" };
  const paid = { id: 9, customer: { id: 5, first_name: "Mina", last_name: "Test" }, note_attributes: [{ name: "DeliveryMethod", value: "Store Pickup" }], shipping_address: home };
  const run = (payload) => keepStoreAddress({ db, shop, graphql: withUpdate, payload });

  // Not ours: a shipped order, a web cart that only claims to be a pickup, and a pickup that already has the store's address.
  await run({ ...paid, note_attributes: [] });
  await run({ ...paid, id: 10 });
  await run({ ...paid, shipping_address: { address1: " erkrather str. 343", zip: "40231" } });
  assert.deepEqual(updates, []);

  answer = { data: { orderUpdate: { order: null, userErrors: [{ message: "locked" }] } } };
  await assert.rejects(run(paid), { status: 502 });
  answer = { data: { orderUpdate: { order: { id: "gid://shopify/Order/9" }, userErrors: [] } } };
  await run(paid);
  assert.equal(updates.length, 2);
  assert.deepEqual(updates[1], { id: "gid://shopify/Order/9", shippingAddress: { address1: "Erkrather Str. 343", zip: "40231", city: "Düsseldorf", countryCode: "DE", company: "DAWAYO Abholung im Geschäft", firstName: "Mina", lastName: "Test" } });
  assert.equal(rows[0].status, "CONFIRMED", "the booking learned its order from the webhook");
  // Staff changed the address on purpose afterwards: it stays.
  await run({ ...paid, shipping_address: null });
  assert.equal(updates.length, 2);
});

test("the webhook of a paid pickup confirms the booking and rings the staff phones once", async () => {
  const { call, pay, rows, db, graphql } = setup();
  await call(order, 5);
  const rings = [];
  const webhook = () => keepStoreAddress({ db, shop, graphql, notify: async (message) => { rings.push(message); }, payload: { id: 9, customer: { id: 5 }, note_attributes: [{ name: "DeliveryMethod", value: "Store Pickup" }], shipping_address: { address1: "Erkrather Str. 343", zip: "40231" } } });
  await webhook();
  assert.equal(rows[0].status, "HELD", "not paid yet");
  Object.assign(pay(0, "gid://shopify/Order/9").order, { name: "#1009" });
  // orders/create, orders/paid and orders/updated all arrive for the same order.
  await webhook();
  await webhook();
  assert.equal(rows[0].status, "CONFIRMED");
  assert.deepEqual(rings.map(({ db: _db, ...message }) => message), [{ shop, id: rows[0].id, category: "ORDER", title: "새 픽업 주문", body: "#1009 · 1월 12일 13:00–14:00" }]);
});

test("an hour stays taken when Shopify cannot close the payment link", async () => {
  const { call, rows, db } = setup();
  await call(order);
  await releaseExpiredPickups({ db, shop, graphql: async () => ({ errors: [{ message: "down" }] }), now: new Date(now.getTime() + 31 * 60000) });
  assert.equal(rows.length, 1);
});

test("customers get the pickup slip of their own paid orders right after paying", async () => {
  const orders = {}, first = "gid://shopify/Order/21", second = "gid://shopify/Order/22";
  const { call, mine, pay, rows, drafts } = setup({ orders, pickup: { enabled: true, capacity: 5 } });
  await assert.rejects(mine(null), { status: 401 });
  await call({ ...order, time: "15:00" }, 1);
  await call(order, 2);
  assert.deepEqual(await mine(1), { pickups: [] }, "nothing before the payment");
  assert.equal(drafts.size, 2, "looking does not close an open payment link");
  pay(0, first);
  await call(order, 1);
  pay(2, second);
  const { pickups } = await mine(1);
  assert.deepEqual(pickups.map((pickup) => ({ ...pickup, code: undefined })), [
    { orderId: second, orderName: "#22", date: "2027-01-12", time: "13:00", endTime: "14:00", awaitingPayment: false, ready: false, collected: false, code: undefined },
    { orderId: first, orderName: "#21", date: "2027-01-12", time: "15:00", endTime: "16:00", awaitingPayment: false, ready: false, collected: false, code: undefined },
  ]);
  assert.ok(pickups.every(({ code }) => /^\d{12}$/.test(code)));
  assert.notEqual(pickups[0].code, pickups[1].code);
  assert.equal(rows.filter((row) => row.status === "CONFIRMED").length, 2);
  // Bank transfer: the order exists, but there is no slip before the money arrives.
  for (const displayFinancialStatus of ["PENDING", "PARTIALLY_PAID", "EXPIRED", "VOIDED"]) {
    orders[first] = { displayFinancialStatus };
    assert.deepEqual((await mine(1)).pickups.map(({ code, awaitingPayment }) => [Boolean(code), awaitingPayment]), [[true, false], [false, true]], displayFinancialStatus);
  }
  orders[first] = { displayFulfillmentStatus: "FULFILLED" };
  orders[second] = { cancelledAt: "2027-01-12T10:00:00Z" };
  assert.deepEqual((await mine(1)).pickups.map((pickup) => [pickup.orderId, pickup.collected]), [[first, true]]);
  assert.deepEqual(await mine(2), { pickups: [] }, "other customers see nothing");
  delete orders[first];
  assert.equal((await mine(1)).pickups[0].collected, false);
  rows.find((row) => row.orderId === first).status = "COLLECTED";
  assert.equal((await mine(1)).pickups[0].collected, true, "handed over at the counter");
});

test("a customer moves a booked order to another free hour and keeps the slip", async () => {
  const orders = {}, mineOrder = "gid://shopify/Order/31", other = "gid://shopify/Order/32";
  const { call, mine, pay, rows, inputs } = setup({ orders, pickup: { enabled: true, capacity: 1 } });
  await call(order, 1); pay(0, mineOrder);
  await call({ ...order, time: "15:00" }, 2); pay(1, other);
  const move = (time, customer = 1, orderId = mineOrder) => call({ orderId, date: "2027-01-12", time }, customer);
  await mine(1); await mine(2); // the app lists the bookings first, which confirms the payment
  const booking = rows.find((row) => row.orderId === mineOrder), { code } = booking.payload;
  await assert.rejects(move("15:00"), { code: "SLOT_UNAVAILABLE" }, "taken by the other customer");
  await assert.rejects(move("11:00"), { code: "SLOT_UNAVAILABLE" }, "not offered");
  await assert.rejects(move("16:00", 2), { status: 404 }, "someone else's order");
  assert.equal(booking.payload.slot, "2027-01-12T13:00");

  orders.updateFails = true;
  await assert.rejects(move("16:00"), { status: 502 });
  orders.updateFails = false;
  inputs.length = 0;
  const { pickups } = await move("16:00");
  assert.deepEqual(pickups.map(({ time, endTime, code: shown }) => [time, endTime, shown]), [["16:00", "17:00", code]]);
  assert.deepEqual([booking.requestKey, booking.status, booking.createdAt], [`pickup:${shop}:2027-01-12T16:00:0`, "CONFIRMED", now]);
  assert.deepEqual(inputs, [{ id: mineOrder, note: "Bitte klingeln\nAbholung im Geschäft: 12.01.2027, 16:00–17:00 Uhr", customAttributes: [{ key: "DeliveryMethod", value: "Store Pickup" }, { key: "Abholung", value: "12.01.2027, 16:00–17:00 Uhr" }] }]);
  assert.equal((await call(undefined, null)).days[0].times.find(({ time }) => time === "13:00").full, false, "the old hour is free again");

  for (const closed of [{ cancelledAt: "2027-01-12T10:00:00Z" }, { displayFulfillmentStatus: "FULFILLED" }]) {
    orders[mineOrder] = closed;
    await assert.rejects(move("17:00"), { code: "NOT_CHANGEABLE" });
  }
  delete orders[mineOrder];
  booking.status = "COLLECTED";
  await assert.rejects(move("17:00"), { status: 404 }, "already handed over");
});

test("a paid booking whose order is not there yet keeps its hour", async () => {
  const { call, mine, pay, rows, db, graphql } = setup();
  await call(order);
  pay(0, null);
  assert.deepEqual(await mine(), { pickups: [] });
  await releaseExpiredPickups({ db, shop, graphql, now: new Date(now.getTime() + 31 * 60000) });
  assert.deepEqual(rows.map((row) => row.status), ["HELD"]);
});
