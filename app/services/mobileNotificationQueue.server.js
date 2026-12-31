import { randomUUID } from "node:crypto";
import { isShopPagePath } from "../utils/shopPageLink.js";
import { reachedByBroadcast } from "./mobilePushTopics.server.js";
import { localizedNotification } from "../utils/notificationTexts.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import { dispatchGuestNotices } from "./mobileGuestPush.server.js";
import { MobileApiError } from "./mobileApi.server.js";
import { CATEGORY_PREFERENCE, pushKey, validCustomerId, readPushPreferences, permitsPush, inQuietHours } from "./mobilePushPolicy.server.js";
import { firebasePushConfigured, sendFirebaseNotification } from "./firebaseMessaging.server.js";
import { notifyAdminOfPushFailures } from "./adminOperationAlerts.server.js";

const MESSAGE_TYPE = "MOBILE_NOTIFICATION";
const JOB_TYPE = "PUSH_DELIVERY";
const MAX_ATTEMPTS = 5;
export function notificationTarget(target = {}) {
  if (target.type === "order" && /^gid:\/\/shopify\/Order\/\d+$/.test(target.id || "")) return { type: "order", id: target.id, ...(target.section === "inspection" ? { section: "inspection" } : {}) };
  if (target.type === "product" && /^gid:\/\/shopify\/Product\/\d+$/.test(target.id || "")) return { type: "product", id: target.id };
  if (target.type === "support" && /^[a-zA-Z0-9_-]{1,100}$/.test(target.id || "")) return { type: "support", id: target.id };
  if (target.type === "link" && isShopPagePath(target.path)) return { type: "link", path: target.path };
  if (target.type === "cart") return {type:"cart"};
  if (target.type === "home" || !target.type) return { type: "home" };
  throw new MobileApiError(400, "INVALID_TARGET", "Invalid notification destination.");
}

export async function queueCustomerNotification({ db, shop, customerId, eventKey, category, title, body, target, translations, broadcast = null, expanded = false, now = new Date() }) {
  if (!validCustomerId(customerId) || !CATEGORY_PREFERENCE[category] || typeof eventKey !== "string" || !eventKey || eventKey.length > 400) throw new MobileApiError(400, "INVALID_NOTIFICATION", "Invalid notification recipient or event.");
  if (typeof title !== "string" || !title.trim() || title.length > 120 || typeof body !== "string" || body.length > 1000) throw new MobileApiError(400, "INVALID_NOTIFICATION", "Invalid notification content.");
  const preferences = await readPushPreferences(db, shop, customerId);
  if (!permitsPush(preferences, category)) return { queued: false, reason: "CONSENT_DISABLED" };
  const requestKey = pushKey(shop, MESSAGE_TYPE, customerId, eventKey);
  const record = await db.customerRequest.upsert({ where: { requestKey },
    create: { shop, customerId, type: MESSAGE_TYPE, requestKey, status: "UNREAD", payload: { title: title.trim(), body, ...(translations ? { translations } : {}), target: notificationTarget(target), category, eventKey, ...(broadcast ? { broadcast } : {}), expanded, expiresAt: new Date(now.getTime() + 7 * 86400000).toISOString() } }, update: {} });
  return { queued: true, notificationId: record.id };
}

function publicNotification(row, language) {
  const content = localizedNotification(row.payload, language);
  return { id: row.id, title: content.title, body: content.body, category: row.payload.category,
    target: row.payload.target, read: row.status === "READ", createdAt: row.createdAt };
}

export async function customerNotificationInbox({ db, shop, customerId, request, input }) {
  if (input) {
    const owned = { shop, customerId, type: MESSAGE_TYPE };
    // Deleted notifications are kept as DELETED so a re-queued event (same
    // requestKey) cannot bring them back and pending pushes are skipped.
    if (input.action === "read_all" || input.action === "delete_all") {
      const result = await db.customerRequest.updateMany({ where: { ...owned, status: input.action === "read_all" ? "UNREAD" : { in: ["READ", "UNREAD"] } }, data: { status: input.action === "read_all" ? "READ" : "DELETED" } });
      return { accepted: true, count: result.count };
    }
    if (!["read", "delete"].includes(input.action) || typeof input.id !== "string" || input.id.length > 100) throw new MobileApiError(400, "INVALID_INPUT", "Invalid inbox action.");
    const result = await db.customerRequest.updateMany({ where: { ...owned, id: input.id, status: { in: ["READ", "UNREAD"] } }, data: { status: input.action === "read" ? "READ" : "DELETED" } });
    if (result.count !== 1) throw new MobileApiError(404, "NOT_FOUND", "Notification not found.");
    return { accepted: true };
  }
  const search = new URL(request.url).searchParams;
  const id = search.get("id"), cursor = search.get("cursor");
  if ([id, cursor].some(value => value && !/^[a-zA-Z0-9_-]{1,100}$/.test(value))) throw new MobileApiError(400, "INVALID_INPUT", "Invalid notification cursor.");
  const messageId = id && await broadcastMessageId({ db, shop, customerId, campaignId: id }) || id;
  const [rows, unreadCount] = await Promise.all([
    db.customerRequest.findMany({ where: { shop, customerId, type: MESSAGE_TYPE, status: { in: ["READ", "UNREAD"] }, ...(messageId ? { id: messageId } : cursor ? { id: { lt: cursor } } : {}) }, orderBy: { id: "desc" }, take: 26 }),
    db.customerRequest.count({ where: { shop, customerId, type: MESSAGE_TYPE, status: "UNREAD" } }),
  ]);
  return { unreadCount, notifications: rows.slice(0, 25).map(row => publicNotification(row, search.get("lang"))), nextCursor: rows.length > 25 ? rows[24].id : null };
}

// A message to everybody carries the campaign id, the same for all. Finds this customer's
// own copy, and creates it when the message is opened before the copies are written.
async function broadcastMessageId({ db, shop, customerId, campaignId }) {
  const campaign = await db.customerRequest.findFirst({ where: { id: campaignId, shop, type: "PUSH_CAMPAIGN" } });
  if (!campaign?.payload.broadcast || campaign.payload.recipients.length) return null;
  return (await queueCampaignMessage({ db, shop, customerId, campaign, expanded: false })).notificationId || null;
}

export function queueCampaignMessage({ db, shop, customerId, campaign, expanded, now }) {
  const p = campaign.payload;
  return queueCustomerNotification({ db, shop, customerId, eventKey: `campaign:${campaign.id}`, category: p.category, title: p.title, body: p.body, target: p.target, broadcast: p.broadcast, expanded, now });
}

async function expandNotification(db, message) {
  const devices = await db.customerRequest.findMany({ where: { shop: message.shop, customerId: message.customerId, type: "PUSH_DEVICE", status: "ACTIVE" }, orderBy: { id: "asc" }, take: 101 });
  if (devices.length > 100) throw new MobileApiError(409, "DEVICE_LIMIT", "Too many active devices.");
  // A device that got the message through its topic must not get it again.
  await mapWithConcurrency(devices.filter(device => !reachedByBroadcast(device, message.payload.broadcast)), 5, async (device) => {
    const requestKey = pushKey(message.shop, JOB_TYPE, message.id, device.id, device.payload.bindingId);
    await db.customerRequest.upsert({ where: { requestKey }, create: { shop: message.shop, customerId: message.customerId, type: JOB_TYPE, requestKey, status: "QUEUED",
      payload: { notificationId: message.id, deviceId: device.id, binding: device.payload.bindingId, category: message.payload.category, attempts: 0, availableAt: new Date(0).toISOString() } }, update: {} });
  });
  await db.customerRequest.updateMany({ where: { id: message.id, shop: message.shop, updatedAt: message.updatedAt }, data: { payload: { ...message.payload, expanded: true } } });
}

export async function dispatchMobileNotifications({
  db,
  shop,
  limit = 20,
  now = new Date(),
  send = sendFirebaseNotification,
  configured = firebasePushConfigured(),
  notifyFailures = send === sendFirebaseNotification,
  notificationId = null,
}) {
  if (notificationId !== null && (typeof notificationId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(notificationId))) throw new MobileApiError(400, "INVALID_NOTIFICATION", "Invalid notification id.");
  if (!configured) return { configured: false, processed: 0 };
  const messagesWhere = { shop, type: MESSAGE_TYPE, ...(notificationId ? { id: notificationId } : {}), payload: { path: ["expanded"], equals: false } };
  const urgent = [{ payload: { path: ["category"], equals: "ORDER" } }, { payload: { path: ["category"], equals: "SUPPORT" } }];
  const [priorityMessages, generalMessages] = await Promise.all([
    db.customerRequest.findMany({ where: { ...messagesWhere, OR: urgent }, orderBy: { id: "asc" }, take: limit }),
    db.customerRequest.findMany({ where: messagesWhere, orderBy: { id: "asc" }, take: limit }),
  ]);
  const messages = [...new Map([...priorityMessages, ...generalMessages].map(row => [row.id, row])).values()].slice(0, limit);
  for (const message of messages) {
    try {
      await expandNotification(db, message);
    } catch (error) {
      if (error?.code === "DEVICE_LIMIT") {
        await db.customerRequest.updateMany({
          where: { id: message.id, shop, updatedAt: message.updatedAt },
          data: { payload: { ...message.payload, expanded: true, expansionError: "DEVICE_LIMIT" } },
        }).catch(() => {});
      }
      console.warn("[Mobile push] Notification expansion failed", { code: error?.code === "DEVICE_LIMIT" ? "DEVICE_LIMIT" : "RETRY" });
    }
  }
  // A worker killed after sending has an unknown result. Never automatically
  // re-send a stale lease, because the provider may already have accepted it.
  const staleBefore = new Date(now.getTime() - 120000);
  await db.customerRequest.updateMany({ where: { shop, type: JOB_TYPE, status: "SENDING", updatedAt: { lt: staleBefore }, ...(notificationId ? { payload: { path: ["notificationId"], equals: notificationId } } : {}) }, data: { status: "UNKNOWN" } });
  const jobsWhere = { shop, type: JOB_TYPE, status: { in: ["QUEUED", "RETRY"] }, payload: { path: ["availableAt"], lte: now.toISOString() }, ...(notificationId ? { AND: [{ payload: { path: ["notificationId"], equals: notificationId } }] } : {}) };
  const [priorityJobs, generalJobs] = await Promise.all([
    db.customerRequest.findMany({ where: { ...jobsWhere, OR: urgent }, orderBy: { id: "asc" }, take: limit }),
    db.customerRequest.findMany({ where: jobsWhere, orderBy: { id: "asc" }, take: limit }),
  ]);
  const jobs = [...new Map([...priorityJobs, ...generalJobs].map(row => [row.id, row])).values()].slice(0, limit);
  let processed = 0;
  const processJob = async job => {
    const [message, device, preferences] = await Promise.all([
      db.customerRequest.findFirst({ where: { id: job.payload.notificationId, shop, customerId: job.customerId, type: MESSAGE_TYPE } }),
      db.customerRequest.findFirst({ where: { id: job.payload.deviceId, shop, customerId: job.customerId, type: "PUSH_DEVICE", status: "ACTIVE" } }),
      readPushPreferences(db, shop, job.customerId),
    ]);
    const defer = (status, extra = {}) => db.customerRequest.updateMany({ where: { id: job.id, shop, status: job.status, updatedAt: job.updatedAt }, data: { status, payload: { ...job.payload, ...extra } } });
    if (!message || message.status === "DELETED" || !device || device.payload.bindingId !== job.payload.binding || !permitsPush(preferences, message.payload.category) || Date.parse(message.payload.expiresAt) <= now.getTime()) { await defer("SKIPPED"); return; }
    if (inQuietHours(preferences, message.payload.category, now)) {
      let next = new Date(now.getTime() + 15 * 60000);
      for (let i = 0; i < 100 && inQuietHours(preferences, message.payload.category, next); i++) next = new Date(next.getTime() + 15 * 60000);
      await defer("RETRY", { availableAt: next.toISOString() }); return;
    }
    const leaseId = randomUUID();
    const claim = await db.customerRequest.updateMany({ where: { id: job.id, shop, status: job.status, updatedAt: job.updatedAt }, data: { status: "SENDING", payload: { ...job.payload, leaseId } } });
    if (claim.count !== 1) return;
    const finish = (status, extra = {}) => db.customerRequest.updateMany({ where: { id: job.id, shop, status: "SENDING", payload: { path: ["leaseId"], equals: leaseId } }, data: { status, payload: { ...job.payload, leaseId, ...extra } } });
    const attempts = (job.payload.attempts || 0) + 1;
    try {
      // Re-check revocation immediately before provider handoff.
      const [live, livePreferences] = await Promise.all([
        db.customerRequest.findFirst({ where: { id: device.id, shop, customerId: job.customerId, status: "ACTIVE", payload: { path: ["bindingId"], equals: job.payload.binding } } }),
        readPushPreferences(db, shop, job.customerId),
      ]);
      if (!live || !permitsPush(livePreferences, message.payload.category)) { await finish("SKIPPED", { attempts }); return; }
      if (message.payload.eventKey?.startsWith('inspection:')) {
        const parts = message.payload.eventKey.split(':');
        const active = parts.length === 3 && await db.customerRequest.findFirst({ where: { id: parts[1], shop, type: 'INSPECTION_PUSH_OUTBOX', status: 'QUEUED', payload: { path: ['eventId'], equals: parts[2] } } });
        if (!active) { await finish('SKIPPED', { attempts }); return; }
      }
      if (message.payload.eventKey?.startsWith('price:')) {
        const parts=message.payload.eventKey.split(':');
        const active=parts.length===3 && await db.customerRequest.findFirst({where:{id:parts[1],shop,customerId:job.customerId,type:'PRICE_ALERT',status:'NOTIFIED',payload:{path:['cycle'],equals:parts[2]}}});
        if (!active) { await finish('SKIPPED',{attempts}); return; }
      }
      if (message.payload.eventKey?.startsWith('cart:')) {
        const parts=message.payload.eventKey.split(':');
        const active=parts.length===3 && await db.customerRequest.findFirst({where:{id:parts[1],shop,customerId:job.customerId,type:'CART_REMINDER',status:'NOTIFIED',payload:{path:['cycle'],equals:parts[2]}}});
        if (!active) { await finish('SKIPPED',{attempts}); return; }
      }
      const content = localizedNotification(message.payload, live.payload.language);
      const providerId = await send({ token: live.payload.token, notificationId: message.id, customerId: job.customerId, category: message.payload.category, title: content.title, body: content.body });
      await finish("SENT", { attempts, providerId, sentAt: now.toISOString() });
    } catch (error) {
      const code = String(error?.code || "UNKNOWN").replace(/^messaging\//, "");
      if (["registration-token-not-registered", "invalid-registration-token"].includes(code)) {
        await db.customerRequest.updateMany({ where: { id: device.id, shop, updatedAt: device.updatedAt }, data: { status: "DISABLED" } });
        await finish("FAILED", { attempts, errorCode: "TOKEN_EXPIRED" });
      } else if (["server-unavailable", "quota-exceeded", "message-rate-exceeded", "device-message-rate-exceeded", "internal-error"].includes(code) && attempts < MAX_ATTEMPTS) {
        await finish("RETRY", { attempts, errorCode: "PROVIDER_RETRY", availableAt: new Date(now.getTime() + Math.min(3600000, 60000 * 2 ** attempts)).toISOString() });
      } else {
        const knownFailure = ["invalid-argument", "invalid-registration-token", "mismatched-credential", "authentication-error", "third-party-auth-error", "app/invalid-credential", "NOT_CONFIGURED"].includes(code);
        await finish(knownFailure ? "FAILED" : "UNKNOWN", { attempts, errorCode: knownFailure ? "PROVIDER_REJECTED" : "RESULT_UNKNOWN" });
      }
    }
    processed++;
  };
  let cursor = 0;
  const deadline = Date.now() + 20000;
  await Promise.all(Array.from({ length: Math.min(5, jobs.length) }, async () => {
    while (cursor < jobs.length && Date.now() < deadline) await processJob(jobs[cursor++]);
  }));

  const guestProcessed = notificationId ? 0 : await dispatchGuestNotices({ db, shop, send, limit, now });
  if (notifyFailures && !notificationId) {
    await notifyAdminOfPushFailures({ db, shop, now: () => now }).catch(() => {});
  }
  return { configured: true, processed: processed + guestProcessed };
}
