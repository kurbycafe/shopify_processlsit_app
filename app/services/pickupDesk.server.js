import { getShopAliases } from "../utils/shopDomain.js";
import { berlinClock } from "../utils/pickupSlots.js";
import { MobileApiError } from "./mobileApi.server.js";
import { dispatchMobileNotifications, queueCustomerNotification } from "./mobileNotificationQueue.server.js";
import { checkPayment, PICKUP_TYPE, queryShopify } from "./storePickup.server.js";

// The counter side of store pickup: staff scan the slip of the app and hand the order over once.
// CustomerRequest status: CONFIRMED = paid and waiting, COLLECTED = handed over.
export const PICKUP_LIST_QUERY = `query PickupDeskList($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Order {
    id name cancelledAt displayFinancialStatus displayFulfillmentStatus currentSubtotalLineItemsQuantity customer { displayName }
  } }
}`;
export const PICKUP_ORDER_QUERY = `query PickupDeskOrder($id: ID!) {
  order(id: $id) {
    id name cancelledAt displayFinancialStatus displayFulfillmentStatus currentSubtotalLineItemsQuantity customer { displayName }
    lineItems(first: 100) { nodes { id title variantTitle sku currentQuantity } }
  }
}`;
const NOT_PAID = ["PENDING", "PARTIALLY_PAID", "EXPIRED", "VOIDED"];
const ALREADY_COLLECTED = "이미 수령한 주문입니다. 다시 내주지 마세요.";

const deskRows = (shop) => ({ shop: { in: getShopAliases(shop) }, type: PICKUP_TYPE });
const refuse = (status, message) => new MobileApiError(status, "PICKUP_REFUSED", message);

// A scanner types the whole QR text, and other keyboard layouts garble its letters. The code is always the 12 digits at the end.
export const readPickupCode = (input) => /(?<!\d)\d{12}$/.exec(String(input || "").replace(/\s/g, ""))?.[0] || null;

function blockReason(row, order) {
  if (order.cancelledAt) return "취소된 주문입니다. 상품을 내주지 마세요.";
  if (row.status === "COLLECTED") return ALREADY_COLLECTED;
  if (order.displayFulfillmentStatus === "FULFILLED") return "Shopify에서 이미 처리 완료된 주문입니다. 수령 여부를 확인하세요.";
  if (order.displayFinancialStatus === "REFUNDED") return "환불된 주문입니다. 상품을 내주지 마세요.";
  if (NOT_PAID.includes(order.displayFinancialStatus)) return "결제가 완료되지 않은 주문입니다. Shopify에서 결제를 확인하세요.";
  return null;
}

function present(row, order) {
  const { slot, endTime, readyAt, collectedAt = null, collectedBy = null } = row.payload;
  const [date, time] = slot.split("T");
  return {
    id: row.id, orderId: order.id, orderName: order.name, customer: order.customer?.displayName || "",
    date, time, endTime, itemCount: order.currentSubtotalLineItemsQuantity,
    ready: Boolean(readyAt), collected: row.status === "COLLECTED", collectedAt, collectedBy, blocked: blockReason(row, order),
  };
}

/** Bookings waiting at the counter plus those handed over in the last 24 hours. */
export async function listPickups({ db, shop, graphql, now = new Date() }) {
  // shortcut: the newest 250 waiting bookings (Shopify's limit per query), add paging when more are open at once.
  const [waiting, collected] = await Promise.all([
    db.customerRequest.findMany({ where: { ...deskRows(shop), status: { in: ["HELD", "CONFIRMED"] } }, orderBy: { createdAt: "desc" }, take: 250 }),
    db.customerRequest.findMany({ where: { ...deskRows(shop), status: "COLLECTED", updatedAt: { gte: new Date(now.getTime() - 86400000) } }, orderBy: { updatedAt: "desc" }, take: 50 }),
  ]);
  // Someone who has just paid is listed right away, not only after the 5-minute job.
  const paid = await Promise.all(waiting.map(async (row) => row.orderId ? row
    : { ...row, orderId: (await checkPayment({ db, shop, graphql, row }).catch(() => ({}))).orderId }));
  const load = async (rows) => {
    const listed = rows.filter((row) => row.orderId);
    if (!listed.length) return [];
    const { nodes } = await queryShopify(graphql, shop, PICKUP_LIST_QUERY, { ids: listed.map((row) => row.orderId) });
    const orders = new Map((nodes || []).filter((order) => order?.id).map((order) => [order.id, order]));
    return listed.filter((row) => orders.has(row.orderId)).map((row) => [row, orders.get(row.orderId)]);
  };
  const [open, done] = await Promise.all([load(paid), load(collected)]);
  // An order fulfilled or cancelled in Shopify is no longer waiting here.
  const stillWaiting = open.filter(([, order]) => !order.cancelledAt && order.displayFulfillmentStatus !== "FULFILLED");
  return {
    today: berlinClock(now).date,
    waiting: stillWaiting.map((entry) => present(...entry)).sort((a, b) => `${a.date}T${a.time}`.localeCompare(`${b.date}T${b.time}`)),
    collected: done.map((entry) => present(...entry)),
  };
}

async function loadPickup({ db, shop, graphql, code, id }) {
  if (!code && !id) throw refuse(400, "QR을 다시 스캔하거나 12자리 코드를 입력하세요.");
  let row = await db.customerRequest.findFirst({ where: { ...deskRows(shop), ...(code ? { payload: { path: ["code"], equals: code } } : { id }) } });
  if (!row) throw refuse(404, "확인증을 찾을 수 없습니다. 취소된 주문이거나 잘못된 코드입니다.");
  if (!row.orderId) {
    const { orderId } = await checkPayment({ db, shop, graphql, row });
    if (!orderId) throw refuse(409, "아직 결제되지 않은 예약입니다. 상품을 내주지 마세요.");
    row = { ...row, orderId, status: "CONFIRMED" };
  }
  const { order } = await queryShopify(graphql, shop, PICKUP_ORDER_QUERY, { id: row.orderId });
  if (!order) throw refuse(404, "Shopify에서 주문을 찾을 수 없습니다.");
  return { row, order };
}

function presentDetail(row, order) {
  const items = order.lineItems.nodes.filter((item) => item.currentQuantity > 0)
    .map(({ id, title, variantTitle, sku, currentQuantity }) => ({ id, title, variantTitle, sku, quantity: currentQuantity }));
  // D30 is the SKU group for beer, wine, makgeolli and soju.
  return { ...present(row, order), items, hasAlcohol: items.some(({ sku }) => /^D30/i.test(sku || "")) };
}

export async function findPickup(options) {
  const { row, order } = await loadPickup(options);
  return presentDetail(row, order);
}

const READY_NOTICE = [
  ["ko", "ko-KR", "픽업 준비 완료", (name, when) => `${name} 주문이 준비되었습니다. 픽업 시간: ${when}`],
  ["de", "de-DE", "Bereit zur Abholung", (name, when) => `Ihre Bestellung ${name} liegt bereit. Abholzeit: ${when} Uhr`],
  ["en", "en-GB", "Ready for pickup", (name, when) => `Your order ${name} is ready. Pickup time: ${when}`],
  ["zh", "zh-CN", "可以取货了", (name, when) => `订单 ${name} 已备好。取货时间：${when}`],
  ["ja", "ja-JP", "受け取り準備完了", (name, when) => `ご注文 ${name} の準備ができました。受取日時：${when}`],
];

function readyNotice(name, { slot, endTime }) {
  const [date, time] = slot.split("T");
  const { ko, ...translations } = Object.fromEntries(READY_NOTICE.map(([language, locale, title, text]) => {
    const day = new Intl.DateTimeFormat(locale, { timeZone: "UTC", weekday: "short", month: "long", day: "numeric" }).format(new Date(`${date}T12:00:00Z`));
    return [language, { title, body: text(name, `${day}, ${time}–${endTime}`) }];
  }));
  return { ...ko, translations };
}

/** The order is packed: shows it in the app and tells the customer once. `notified` says what reached the phone. */
export async function markReady({ now = new Date(), push = {}, ...options }) {
  const { row, order } = await loadPickup(options);
  const blocked = blockReason(row, order);
  if (blocked) throw refuse(409, blocked);
  const { db } = options, { shop, customerId } = row;
  // The event key is used once per booking, so pressing again after an error never sends twice.
  const { queued, notificationId } = await queueCustomerNotification({
    db, shop, customerId, category: "ORDER", eventKey: `pickup-ready:${row.id}`, target: { type: "order", id: order.id }, ...readyNotice(order.name, row.payload), now,
  });
  const payload = { ...row.payload, readyAt: row.payload.readyAt || now.toISOString() };
  const { count } = await db.customerRequest.updateMany({ where: { id: row.id, type: PICKUP_TYPE, status: "CONFIRMED" }, data: { payload } });
  if (count !== 1) throw refuse(409, ALREADY_COLLECTED);
  let notified = "off";
  if (queued) {
    await dispatchMobileNotifications({ db, shop, notificationId, ...push }).catch(() => console.warn("[Pickup desk] Sending the ready notice will be retried"));
    const sent = await db.customerRequest.count({ where: { shop, type: "PUSH_DELIVERY", status: "SENT", payload: { path: ["notificationId"], equals: notificationId } } });
    notified = sent ? "sent" : "inbox";
  }
  return { ...presentDetail({ ...row, payload }, order), notified };
}

/** Hands the order over. Two counters can press at the same moment; only one gets through. */
export async function collectPickup({ staff, now = new Date(), ...options }) {
  const { row, order } = await loadPickup(options);
  const blocked = blockReason(row, order);
  if (blocked) throw refuse(409, blocked);
  const payload = { ...row.payload, collectedAt: now.toISOString(), collectedBy: String(staff || "").trim().slice(0, 60) || null };
  const { count } = await options.db.customerRequest.updateMany({ where: { id: row.id, type: PICKUP_TYPE, status: "CONFIRMED" }, data: { status: "COLLECTED", payload } });
  if (count !== 1) throw refuse(409, ALREADY_COLLECTED);
  return presentDetail({ ...row, status: "COLLECTED", payload }, order);
}

/** For a wrong tap: the order waits at the counter again. */
export async function undoCollect(options) {
  const { row, order } = await loadPickup(options);
  const payload = { ...row.payload, collectedAt: null, collectedBy: null };
  const { count } = await options.db.customerRequest.updateMany({ where: { id: row.id, type: PICKUP_TYPE, status: "COLLECTED" }, data: { status: "CONFIRMED", payload } });
  if (count !== 1) throw refuse(409, "수령 완료 상태가 아닌 주문입니다.");
  return presentDetail({ ...row, status: "CONFIRMED", payload }, order);
}
