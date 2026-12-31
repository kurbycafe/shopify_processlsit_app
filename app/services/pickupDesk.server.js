import { getShopAliases } from "../utils/shopDomain.js";
import { berlinClock } from "../utils/pickupSlots.js";
import { MobileApiError } from "./mobileApi.server.js";
import { dispatchMobileNotifications, queueCustomerNotification } from "./mobileNotificationQueue.server.js";
import { checkPayment, NOT_PAID, PICKUP_TYPE, queryShopify } from "./storePickup.server.js";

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
// Both need Shopify's write_merchant_managed_fulfillment_orders permission (shopify.app.toml).
export const PICKUP_FULFIL_QUERY = `query PickupDeskFulfilmentOrders($id: ID!) {
  order(id: $id) { fulfillmentOrders(first: 20) { nodes { id status } } }
}`;
export const PICKUP_FULFIL_MUTATION = `mutation PickupDeskFulfil($fulfillment: FulfillmentInput!) {
  fulfillmentCreate(fulfillment: $fulfillment) { fulfillment { id } userErrors { field message } }
}`;
export const PICKUP_UNFULFIL_MUTATION = `mutation PickupDeskUnfulfil($id: ID!) {
  fulfillmentCancel(id: $id) { fulfillment { id } userErrors { field message } }
}`;
const RETRY_MS = 24 * 60 * 60 * 1000;
const AWAITING_PAYMENT = "결제가 완료되지 않은 주문입니다. Shopify에서 결제를 확인하세요.";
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
  if (NOT_PAID.includes(order.displayFinancialStatus)) return AWAITING_PAYMENT;
  return null;
}

function present(row, order) {
  const { slot, endTime, readyAt, collectedAt = null, collectedBy = null } = row.payload;
  const [date, time] = slot.split("T");
  const blocked = blockReason(row, order);
  return {
    id: row.id, orderId: order.id, orderName: order.name, customer: order.customer?.displayName || "",
    date, time, endTime, itemCount: order.currentSubtotalLineItemsQuantity,
    shopifyFulfilled: Boolean(row.payload.fulfillmentIds?.length) && !row.payload.fulfilPending, shopifyPending: Boolean(row.payload.fulfilPending),
    ready: Boolean(readyAt), collected: row.status === "COLLECTED", collectedAt, collectedBy, idChecked: Boolean(row.payload.idChecked), blocked, awaitingPayment: blocked === AWAITING_PAYMENT,
  };
}

/** Bookings waiting at the counter plus those handed over in the last 24 hours (the admin table asks for 30 days). */
export async function listPickups({ db, shop, graphql, collectedDays = 1, now = new Date() }) {
  // shortcut: the newest 250 waiting bookings (Shopify's limit per query), add paging when more are open at once.
  const [waiting, collected] = await Promise.all([
    db.customerRequest.findMany({ where: { ...deskRows(shop), status: { in: ["HELD", "CONFIRMED"] } }, orderBy: { createdAt: "desc" }, take: 250 }),
    db.customerRequest.findMany({ where: { ...deskRows(shop), status: "COLLECTED", updatedAt: { gte: new Date(now.getTime() - collectedDays * 86400000) } }, orderBy: { updatedAt: "desc" }, take: 100 }),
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

const SOON_NOTICE = [
  ["ko", "ko-KR", "곧 픽업 시간입니다", (name, when) => `${name} 주문 픽업: ${when}. 앱의 픽업 확인증을 준비해 주세요.`],
  ["de", "de-DE", "Bald ist Abholzeit", (name, when) => `Ihre Bestellung ${name}: ${when} Uhr. Bitte halten Sie den Abholschein in der App bereit.`],
  ["en", "en-GB", "Your pickup time is coming up", (name, when) => `Order ${name}: ${when}. Please have the pickup slip in the app ready.`],
  ["zh", "zh-CN", "取货时间快到了", (name, when) => `订单 ${name}：${when}。请准备好应用内的取货凭证。`],
  ["ja", "ja-JP", "まもなく受取時間です", (name, when) => `ご注文 ${name}：${when}。アプリの受取確認証をご用意ください。`],
];
const MISSED_NOTICE = [
  ["ko", "ko-KR", "주문이 매장에서 기다리고 있어요", (name) => `${name} 주문의 픽업 시간이 지났습니다. 영업시간 안에 매장으로 찾으러 와 주세요.`],
  ["de", "de-DE", "Ihre Bestellung wartet im Geschäft", (name) => `Die Abholzeit für ${name} ist vorbei. Bitte holen Sie Ihre Bestellung während der Öffnungszeiten ab.`],
  ["en", "en-GB", "Your order is waiting in the shop", (name) => `The pickup time for ${name} has passed. Please collect your order during opening hours.`],
  ["zh", "zh-CN", "您的订单正在店内等候", (name) => `订单 ${name} 的取货时间已过。请在营业时间内到店取货。`],
  ["ja", "ja-JP", "ご注文が店舗でお待ちしています", (name) => `ご注文 ${name} の受取時間が過ぎました。営業時間内に店舗でお受け取りください。`],
];

function notice(texts, name, { slot, endTime }) {
  const [date, time] = slot.split("T");
  const { ko, ...translations } = Object.fromEntries(texts.map(([language, locale, title, text]) => {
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
    db, shop, customerId, category: "ORDER", eventKey: `pickup-ready:${row.id}`, target: { type: "order", id: order.id }, ...notice(READY_NOTICE, order.name, row.payload), now,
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

/**
 * Runs with the 5-minute job: one reminder in the hour before today's pickup and one when its time has passed.
 * Only for orders that can be handed over. Asking twice never sends twice: each notice has its own event key, and a booking moved to another hour gets new ones.
 */
export async function remindPickups({ db, shop, graphql, now = new Date() }) {
  const { date: today, minutes } = berlinClock(now);
  const clock = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const due = (await db.customerRequest.findMany({ where: { ...deskRows(shop), status: "CONFIRMED" }, take: 250 })).flatMap((row) => {
    const { slot, endTime } = row.payload, [date, time] = slot.split("T"), wait = clock(time) - minutes;
    if (date !== today || !row.orderId) return [];
    return clock(endTime) <= minutes ? [[row, "missed", MISSED_NOTICE]] : wait > 0 && wait <= 60 ? [[row, "soon", SOON_NOTICE]] : [];
  });
  if (!due.length) return;
  const { nodes } = await queryShopify(graphql, shop, PICKUP_LIST_QUERY, { ids: due.map(([row]) => row.orderId) });
  const orders = new Map(nodes.filter(Boolean).map((order) => [order.id, order]));
  for (const [row, kind, texts] of due) {
    const order = orders.get(row.orderId);
    if (!order || blockReason(row, order)) continue;
    await queueCustomerNotification({ db, shop: row.shop, customerId: row.customerId, category: "ORDER", eventKey: `pickup-${kind}:${row.id}:${row.payload.slot}`, target: { type: "order", id: order.id }, ...notice(texts, order.name, row.payload), now });
  }
}

/**
 * Marks a handed-over order as fulfilled in Shopify, without a shipping mail to the customer.
 * `fulfilPending` asks the 5-minute job to try again. Without the permission nothing is pending: staff then do it by hand.
 */
async function fulfilInShopify({ shop, graphql, orderId }) {
  const fulfillmentIds = [];
  try {
    // Few retries: a member of staff is waiting at the counter, and the 5-minute job tries again anyway.
    const listed = await graphql(shop, PICKUP_FULFIL_QUERY, { id: orderId }, 1);
    if (listed?.errors?.some((error) => error?.extensions?.code === "ACCESS_DENIED")) return { fulfillmentIds, fulfilPending: false };
    if (listed?.errors?.length || !listed?.data?.order) throw new Error("fulfilment orders");
    // One fulfilment each: Shopify only joins those of the same location.
    for (const { id, status } of listed.data.order.fulfillmentOrders.nodes) {
      if (!["OPEN", "IN_PROGRESS"].includes(status)) continue;
      const { fulfillmentCreate } = await queryShopify(graphql, shop, PICKUP_FULFIL_MUTATION, { fulfillment: { notifyCustomer: false, lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: id }] } }, 0);
      if (fulfillmentCreate?.userErrors?.length || !fulfillmentCreate?.fulfillment?.id) throw new Error("fulfilment");
      fulfillmentIds.push(fulfillmentCreate.fulfillment.id);
    }
    return { fulfillmentIds, fulfilPending: false };
  } catch {
    console.warn("[Pickup desk] Fulfilling the order in Shopify will be retried");
    return { fulfillmentIds, fulfilPending: true };
  }
}

const saveFulfilment = (db, row, payload) => db.customerRequest.updateMany({ where: { id: row.id, type: PICKUP_TYPE, status: "COLLECTED" }, data: { payload } })
  .catch(() => console.error("[Pickup desk] The Shopify fulfilment of a handed-over order was not recorded"));

/** Runs with the 5-minute job: orders that were handed over while Shopify did not answer. */
export async function retryPickupFulfilments({ db, shop, graphql, now = new Date(), limit = 10 }) {
  const rows = await db.customerRequest.findMany({ where: { ...deskRows(shop), status: "COLLECTED", payload: { path: ["fulfilPending"], equals: true } }, take: limit });
  for (const row of rows) {
    const { fulfillmentIds = [], collectedAt } = row.payload;
    // After a day someone has dealt with the order by hand.
    const result = now.getTime() - Date.parse(collectedAt) > RETRY_MS ? { fulfillmentIds: [], fulfilPending: false } : await fulfilInShopify({ shop, graphql, orderId: row.orderId });
    await saveFulfilment(db, row, { ...row.payload, fulfilPending: result.fulfilPending, fulfillmentIds: [...fulfillmentIds, ...result.fulfillmentIds] });
  }
}

/** Hands the order over. Two counters can press at the same moment; only one gets through. */
export async function collectPickup({ staff, idChecked = false, now = new Date(), ...options }) {
  const { row, order } = await loadPickup(options);
  const blocked = blockReason(row, order);
  if (blocked) throw refuse(409, blocked);
  // Alcohol is only handed over with the age check on record (Jugendschutzgesetz).
  const { hasAlcohol } = presentDetail(row, order);
  if (hasAlcohol && !idChecked) throw refuse(409, "주류가 들어 있는 주문입니다. 신분증으로 나이를 확인하고 '신분증 확인함'에 체크하세요.");
  const payload = { ...row.payload, idChecked: hasAlcohol, collectedAt: now.toISOString(), collectedBy: String(staff || "").trim().slice(0, 60) || null };
  const { count } = await options.db.customerRequest.updateMany({ where: { id: row.id, type: PICKUP_TYPE, status: "CONFIRMED" }, data: { status: "COLLECTED", payload } });
  if (count !== 1) throw refuse(409, ALREADY_COLLECTED);
  // The handover is saved; Shopify follows and never undoes it.
  const done = { ...payload, ...await fulfilInShopify({ shop: options.shop, graphql: options.graphql, orderId: order.id }) };
  await saveFulfilment(options.db, row, done);
  return presentDetail({ ...row, status: "COLLECTED", payload: done }, order);
}

/** For a wrong tap: the order waits at the counter again. */
export async function undoCollect(options) {
  const { row, order } = await loadPickup(options);
  if (row.status !== "COLLECTED") throw refuse(409, "수령 완료 상태가 아닌 주문입니다.");
  // Only what the handover itself fulfilled is taken back; if Shopify refuses, the order stays handed over.
  const fulfilments = row.payload.fulfillmentIds || [];
  for (const id of fulfilments) {
    const { fulfillmentCancel } = await queryShopify(options.graphql, options.shop, PICKUP_UNFULFIL_MUTATION, { id });
    if (!fulfillmentCancel || fulfillmentCancel.userErrors?.length) throw refuse(409, "Shopify의 처리 완료를 취소하지 못했습니다. Shopify에서 주문을 확인하세요.");
  }
  const payload = { ...row.payload, idChecked: false, collectedAt: null, collectedBy: null, fulfillmentIds: [], fulfilPending: false };
  const { count } = await options.db.customerRequest.updateMany({ where: { id: row.id, type: PICKUP_TYPE, status: "COLLECTED" }, data: { status: "CONFIRMED", payload } });
  if (count !== 1) throw refuse(409, "수령 완료 상태가 아닌 주문입니다.");
  // What we read before the cancellation still says "fulfilled".
  return presentDetail({ ...row, status: "CONFIRMED", payload }, fulfilments.length ? { ...order, displayFulfillmentStatus: "UNFULFILLED" } : order);
}

/** What the counter screen shows; used by the Shopify admin and by the staff app. */
export async function loadPickupDesk(context) {
  try {
    return { ...await listPickups(context), error: null };
  } catch (error) {
    console.error("[Pickup desk] list", error);
    return { today: "", waiting: [], collected: [], error: "픽업 목록을 불러오지 못했습니다." };
  }
}

/** One press on the counter screen. */
export async function runPickupDesk({ form, getStaff, ...context }) {
  const intent = form.get("intent");
  const options = { ...context, id: String(form.get("id") || ""), code: readPickupCode(form.get("code")) };
  try {
    if (intent === "collect") return { pickup: { ...await collectPickup({ ...options, idChecked: form.get("idChecked") === "1", staff: await getStaff() }), justCollected: true } };
    const run = { ready: markReady, undo: undoCollect }[intent] || findPickup;
    return { pickup: await run(options) };
  } catch (error) {
    if (error instanceof MobileApiError && error.code === "PICKUP_REFUSED") return { error: error.message };
    console.error("[Pickup desk]", intent, error);
    return { error: "Shopify에 연결하지 못했습니다. 다시 시도해주세요." };
  }
}
