import { randomInt } from "node:crypto";
import { normalizePickupSettings, pickupDays } from "../utils/pickupSlots.js";
import { getShopAliases } from "../utils/shopDomain.js";
import { CartSyncError, normalizeCartLines } from "./cartSync.server.js";
import { requireCustomer } from "./customerCommunity.server.js";
import { MobileApiError } from "./mobileApi.server.js";

// Store pickup for the mobile app. Each booked order is one PICKUP row in CustomerRequest;
// the unique requestKey is one seat of one hour, so an hour can never be overbooked.
// HELD = payment link open, CONFIRMED = paid, COLLECTED = handed over (pickupDesk.server.js). A freed seat is a deleted row.
export const PICKUP_TYPE = "PICKUP";
const HOLD_MS = 30 * 60 * 1000;
const STORE = { address1: "Erkrather Str. 343", zip: "40231", city: "Düsseldorf", countryCode: "DE" };

export const PICKUP_ITEMS_QUERY = `query MobilePickupItems($ids: [ID!]!, $customerId: ID!) {
  customer(id: $customerId) { firstName lastName }
  nodes(ids: $ids) { ... on ProductVariant {
    id inventoryPolicy inventoryQuantity inventoryItem { tracked } product { status onlineStoreUrl }
  } }
}`;
export const PICKUP_CREATE_MUTATION = `mutation MobilePickupCheckout($input: DraftOrderInput!) {
  draftOrderCreate(input: $input) { draftOrder { id invoiceUrl platformDiscounts { code } } userErrors { field message } }
}`;
// shortcut: bypassCartValidations exists only in Shopify's "unstable" API, move to ADMIN_API_VERSION once it is released there.
export const PICKUP_NO_MINIMUM_MUTATION = `mutation MobilePickupNoMinimum($id: ID!) {
  draftOrderPrepareForBuyerCheckout(id: $id, lockPricesForBuyer: NOCHANGE, allowDiscountCodesInCheckout: true, bypassCartValidations: true) { userErrors { field message } }
}`;
export const PICKUP_STATUS_QUERY = `query MobilePickupStatus($id: ID!) {
  draftOrder(id: $id) { id status order { id cancelledAt } }
}`;
export const PICKUP_ORDERS_QUERY = `query MobilePickupOrders($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Order { id name cancelledAt displayFulfillmentStatus } }
}`;
export const PICKUP_DELETE_MUTATION = `mutation MobilePickupRelease($input: DraftOrderDeleteInput!) {
  draftOrderDelete(input: $input) { deletedId userErrors { field message } }
}`;

export async function queryShopify(graphql, shop, document, variables, ...options) {
  const result = await graphql(shop, document, variables, ...options);
  if (result?.errors?.length || !result?.data) throw new MobileApiError(502, "SHOPIFY_UNAVAILABLE", "Pickup checkout is temporarily unavailable.");
  return result.data;
}

async function readSettings(db, shop) {
  const config = await db.mobileStorefrontConfig.findFirst({ where: { shop: { in: getShopAliases(shop) } }, select: { tickersJson: true } });
  let settings = config?.tickersJson;
  try { if (typeof settings === "string") settings = JSON.parse(settings); } catch { settings = null; }
  return normalizePickupSettings(settings?.pickup);
}

async function bookedCounts(db, shop, now) {
  // Hours can be booked 7 days ahead, so every upcoming booking was made within the last 8 days.
  const rows = await db.customerRequest.findMany({ where: { shop, type: PICKUP_TYPE, createdAt: { gte: new Date(now.getTime() - 8 * 86400000) } }, select: { payload: true } });
  const booked = new Map();
  for (const { payload } of rows) booked.set(payload?.slot, (booked.get(payload?.slot) || 0) + 1);
  return booked;
}

// The store's minimum order value is a checkout rule and does not apply to pickup.
// If this fails, the link still works for every order above the minimum, so the customer gets it anyway.
async function skipOrderMinimum({ shop, graphql, id }) {
  try {
    const { draftOrderPrepareForBuyerCheckout: result } = await queryShopify(graphql, shop, PICKUP_NO_MINIMUM_MUTATION, { id }, 1, "unstable");
    if (!result || result.userErrors?.length) throw new Error("refused");
  } catch {
    console.error("[Pickup] The order minimum could not be skipped; small pickup orders may be blocked at checkout.");
  }
}

// Looks up the payment link of a booking and records its order once it is paid.
export async function checkPayment({ db, shop, graphql, row }) {
  const id = row.payload?.draftOrderId;
  const { draftOrder } = id ? await queryShopify(graphql, shop, PICKUP_STATUS_QUERY, { id }) : {};
  const completed = draftOrder?.status === "COMPLETED";
  const paid = completed && !draftOrder.order?.cancelledAt;
  // Shopify can create the order a moment after the payment; until then the booking stays HELD.
  const orderId = paid ? draftOrder.order?.id || null : null;
  if (orderId) await db.customerRequest.updateMany({ where: { id: row.id, type: PICKUP_TYPE, status: "HELD" }, data: { status: "CONFIRMED", orderId } });
  return { paid, orderId, open: Boolean(draftOrder) && !completed };
}

// Closes an unpaid payment link and frees its seat. The link goes first: a freed hour must never still be payable.
async function settleHold({ db, shop, graphql, row }) {
  const { paid, open } = await checkPayment({ db, shop, graphql, row });
  if (paid) return;
  if (open) {
    const { draftOrderDelete } = await queryShopify(graphql, shop, PICKUP_DELETE_MUTATION, { input: { id: row.payload.draftOrderId } });
    if (draftOrderDelete?.userErrors?.length) throw new MobileApiError(502, "SHOPIFY_UNAVAILABLE", "Pickup checkout is temporarily unavailable.");
  }
  await db.customerRequest.deleteMany({ where: { id: row.id, type: PICKUP_TYPE, status: "HELD" } });
}

/** Runs with the 5-minute job: records paid pickups and frees hours nobody paid for. */
export async function releaseExpiredPickups({ db, shop, graphql, now = new Date(), limit = 20 }) {
  const rows = await db.customerRequest.findMany({
    where: { shop, type: PICKUP_TYPE, status: "HELD", createdAt: { lt: new Date(now.getTime() - HOLD_MS) } }, orderBy: { createdAt: "asc" }, take: limit,
  });
  for (const row of rows) {
    try { await settleHold({ db, shop, graphql, row }); }
    catch { console.warn("[Store pickup] Releasing an unpaid hour will be retried"); }
  }
}

/** For cancelled and fully refunded orders. The record of an order that was already handed over stays. */
export async function releaseCancelledPickup({ db, shop, orderId }) {
  await db.customerRequest.deleteMany({ where: { shop: { in: getShopAliases(shop) }, type: PICKUP_TYPE, status: "CONFIRMED", orderId } });
}

// The signed-in customer's paid pickups with the code for the pickup slip.
async function customerPickups({ db, shop, graphql, customerId }) {
  const rows = await db.customerRequest.findMany({ where: { shop, customerId, type: PICKUP_TYPE }, orderBy: { createdAt: "desc" }, take: 50 });
  const bookings = new Map();
  for (const row of rows) {
    // Someone who has just paid must not wait for the 5-minute job.
    const orderId = row.orderId || (await checkPayment({ db, shop, graphql, row })).orderId;
    if (orderId) bookings.set(orderId, row);
  }
  if (!bookings.size) return { pickups: [] };
  const { nodes } = await queryShopify(graphql, shop, PICKUP_ORDERS_QUERY, { ids: [...bookings.keys()] });
  return { pickups: (nodes || []).filter((order) => order?.id && !order.cancelledAt).map((order) => {
    const { status, payload: { slot, endTime, code, readyAt } } = bookings.get(order.id);
    const [date, time] = slot.split("T");
    return { orderId: order.id, orderName: order.name, date, time, endTime, code, ready: Boolean(readyAt), collected: status === "COLLECTED" || order.displayFulfillmentStatus === "FULFILLED" };
  }).sort((a, b) => `${a.date}T${a.time}`.localeCompare(`${b.date}T${b.time}`)) };
}

const unavailable = (code, message) => new MobileApiError(409, code, message);

export async function customerPickup({ db, shop, request, verify, graphql, input, now = new Date() }) {
  if (input === undefined && new URL(request.url).searchParams.has("mine")) {
    return customerPickups({ db, shop, graphql, customerId: await requireCustomer(verify, request, shop) });
  }
  const settings = await readSettings(db, shop);
  if (input === undefined) {
    if (!settings.enabled) return { enabled: false, days: [] };
    return { enabled: true, days: pickupDays({ now, settings, booked: await bookedCounts(db, shop, now) }) };
  }

  const customerId = await requireCustomer(verify, request, shop);
  if (!settings.enabled) throw unavailable("PICKUP_CLOSED", "Store pickup is not available.");
  let lines;
  try { lines = normalizeCartLines(input.lines); }
  catch (error) { if (error instanceof CartSyncError) throw new MobileApiError(400, "INVALID_INPUT", "Invalid cart."); throw error; }
  const discountCode = typeof input.discountCode === "string" ? input.discountCode.trim() : "";
  if (!lines.length || discountCode.length > 100 || !/^[0-9a-f-]{36}$/i.test(input.reference || "")) throw new MobileApiError(400, "INVALID_INPUT", "Invalid pickup order.");

  // One open payment link per customer: a new try replaces the last one.
  // This comes before the stock check, because the old link still reserves its items.
  for (const row of await db.customerRequest.findMany({ where: { shop, customerId, type: PICKUP_TYPE, status: "HELD" } })) {
    await settleHold({ db, shop, graphql, row });
  }

  const { customer, nodes } = await queryShopify(graphql, shop, PICKUP_ITEMS_QUERY, { ids: lines.map((line) => line.variantId), customerId });
  const variants = new Map((nodes || []).filter(Boolean).map((variant) => [variant.id, variant]));
  // A draft order would happily sell sold-out or hidden products, so check them here.
  for (const line of lines) {
    const variant = variants.get(line.variantId);
    const limited = variant?.inventoryItem?.tracked && variant.inventoryPolicy !== "CONTINUE";
    if (variant?.product?.status !== "ACTIVE" || !variant.product.onlineStoreUrl || (limited && variant.inventoryQuantity < line.quantity)) {
      throw unavailable("ITEM_UNAVAILABLE", "An item is not available in this quantity.");
    }
  }

  const day = pickupDays({ now, settings, booked: await bookedCounts(db, shop, now) }).find(({ date }) => date === input.date);
  const time = day?.times.find((entry) => entry.time === input.time);
  if (!time || time.full) throw unavailable("SLOT_UNAVAILABLE", "This pickup time is no longer available.");
  const slot = `${day.date}T${time.time}`;

  // Random, so nobody can make a slip for someone else's order. Digits only: hand scanners type them right on every keyboard layout.
  const code = String(randomInt(1e12)).padStart(12, "0");
  let row = null;
  for (let seat = 0; !row && seat < settings.capacity; seat++) {
    try {
      row = await db.customerRequest.create({ data: { shop, customerId, type: PICKUP_TYPE, status: "HELD", requestKey: `pickup:${shop}:${slot}:${seat}`, payload: { slot, endTime: time.endTime, seat, code } } });
    } catch (error) { if (error?.code !== "P2002") throw error; }
  }
  if (!row) throw unavailable("SLOT_UNAVAILABLE", "This pickup time is no longer available.");

  let draftOrderId = null;
  try {
    const [year, month, date] = day.date.split("-");
    const label = `${date}.${month}.${year}, ${time.time}–${time.endTime} Uhr`;
    const { draftOrderCreate } = await queryShopify(graphql, shop, PICKUP_CREATE_MUTATION, { input: {
      purchasingEntity: { customerId },
      lineItems: lines.map((line) => ({ ...line, customAttributes: [{ key: "_dawayo_checkout", value: input.reference }] })),
      // The store's own address: nothing is shipped, and German VAT applies.
      shippingAddress: { ...STORE, company: "DAWAYO Abholung im Geschäft", firstName: customer?.firstName || "", lastName: customer?.lastName || "Abholung" },
      shippingLine: { title: `Abholung im Geschäft: ${label}`, priceWithCurrency: { amount: "0.00", currencyCode: "EUR" } },
      customAttributes: [{ key: "DeliveryMethod", value: "Store Pickup" }, { key: "Abholung", value: label }],
      note: `Abholung im Geschäft: ${label}`,
      tags: ["Abholung"],
      acceptAutomaticDiscounts: true, allowDiscountCodesInCheckout: true,
      ...(discountCode ? { discountCodes: [discountCode] } : {}),
      reserveInventoryUntil: new Date(now.getTime() + HOLD_MS).toISOString(),
    } });
    const draft = draftOrderCreate?.draftOrder;
    draftOrderId = draft?.id || null;
    if (draftOrderCreate?.userErrors?.length || !draftOrderId || !/^https:\/\//.test(draft.invoiceUrl || "")) throw unavailable("CHECKOUT_REJECTED", "The pickup order could not be created.");
    await db.customerRequest.updateMany({ where: { id: row.id, type: PICKUP_TYPE }, data: { payload: { ...row.payload, draftOrderId } } });
    await skipOrderMinimum({ shop, graphql, id: draftOrderId });
    return {
      checkoutUrl: draft.invoiceUrl,
      discountApplied: discountCode ? (draft.platformDiscounts || []).some(({ code }) => code?.toUpperCase() === discountCode.toUpperCase()) : null,
    };
  } catch (error) {
    // The customer never got the link; if cleaning up fails too, the 5-minute job frees the hour.
    await settleHold({ db, shop, graphql, row: { ...row, payload: { ...row.payload, draftOrderId } } }).catch(() => {});
    throw error;
  }
}
