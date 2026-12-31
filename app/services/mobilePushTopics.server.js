import { inQuietHours, permitsPush, pushKey, readPushPreferences, EXTRA_PREFERENCES } from "./mobilePushPolicy.server.js";
import { mapWithConcurrency } from "../utils/concurrency.js";

// Notices and offers go to a Firebase topic once and Google delivers them to every
// device in it. A device is in a topic only while its owner allows that kind of message.
// device.payload.topics = { [topic]: ISO time of joining }, topicsPending = must be checked.
const KINDS = ["marketing", "events", "guest"];
const CATEGORY_KIND = { MARKETING: "marketing", EVENT: "events", NOTICE: "events" };
const PAGE = 500;
const GONE = new Set(["registration-token-not-registered", "invalid-registration-token", "invalid-argument"]);
const errorCode = (error) => String(error?.code || "UNKNOWN").replace(/^messaging\//, "");
export const broadcastTopic = (shop, kind) => `dawayo_${pushKey(shop, "TOPIC").slice(0, 12)}_${kind}`;

/** Topics a campaign goes to: signed-in customers, and for notices also guests. */
export function campaignTopics(shop, category) {
  const customers = { topic: broadcastTopic(shop, CATEGORY_KIND[category]), guest: false };
  return category === "NOTICE" ? [customers, { topic: broadcastTopic(shop, "guest"), guest: true }] : [customers];
}

const NIGHT = { ...EXTRA_PREFERENCES, quietEnabled: true };
/** One message for everybody cannot follow personal hours, so nobody gets one at night. */
export const isBroadcastNight = (now) => inQuietHours(NIGHT, "MARKETING", now);

// Someone whose own quiet hours reach into the day keeps getting messages one by one.
function quietOnlyAtNight(preferences) {
  if (!preferences.quietEnabled) return true;
  for (const month of [0, 6]) for (let hour = 0; hour < 24; hour++) {
    const time = new Date(Date.UTC(2026, month, 15, hour));
    if (inQuietHours(preferences, "MARKETING", time) && !isBroadcastNight(time)) return false;
  }
  return true;
}

function wantedTopics(shop, device, preferences) {
  if (device.status !== "ACTIVE") return [];
  if (!device.customerId) return device.payload.guest === true && device.payload.noticeConsent === true ? [broadcastTopic(shop, "guest")] : [];
  if (!preferences || !quietOnlyAtNight(preferences)) return [];
  return [["marketing", "MARKETING"], ["events", "EVENT"]].filter(([, category]) => permitsPush(preferences, category)).map(([kind]) => broadcastTopic(shop, kind));
}

/** Keeps what Firebase knows about a token when a device is registered again. */
export function carriedTopics(token, ...payloads) {
  const topics = Object.assign({}, ...payloads.filter(payload => payload?.token === token).map(payload => payload.topics || {}));
  return { ...(Object.keys(topics).length ? { topics } : {}), topicsPending: true };
}

async function loadWanted(db, shop, devices) {
  return mapWithConcurrency(devices, 5, async device => wantedTopics(shop, device, device.customerId && device.status === "ACTIVE" ? await readPushPreferences(db, shop, device.customerId) : null));
}

async function syncPage(db, shop, devices, topicApi) {
  const wanted = await loadWanted(db, shop, devices);
  // A login on another installation may use the same token now; that entry decides.
  const takenOver = await mapWithConcurrency(devices, 5, async device => device.status !== "ACTIVE" && Boolean(device.payload.token)
    && Boolean(await db.customerRequest.findFirst({ where: { shop, type: "PUSH_DEVICE", status: "ACTIVE", payload: { path: ["token"], equals: device.payload.token } } })));
  const joinedAt = new Date().toISOString();
  const next = devices.map(device => ({ ...(device.payload.topics || {}) }));
  // Always tells Firebase the full state, because a crash can leave the saved one outdated.
  const failed = new Set(), gone = new Set();
  for (const kind of KINDS) {
    const topic = broadcastTopic(shop, kind);
    for (const action of ["unsubscribe", "subscribe"]) {
      const indexes = devices.map((_, index) => index).filter(index => devices[index].payload.token && !gone.has(index)
        && !takenOver[index] && wanted[index].includes(topic) === (action === "subscribe"));
      if (!indexes.length) continue;
      let errors = [];
      try { errors = await topicApi.change(action, indexes.map(index => devices[index].payload.token), topic); }
      catch { errors = indexes.map((_, index) => ({ index, code: "UNKNOWN" })); }
      const byPosition = new Map(errors.map(({ index, code }) => [index, code]));
      indexes.forEach((index, position) => {
        const code = byPosition.get(position);
        if (code && GONE.has(errorCode({ code }))) gone.add(index);
        else if (code && action === "unsubscribe") failed.add(index);
        else if (code) delete next[index][topic]; // sent to one by one, tried again when the app registers
        else if (action === "subscribe") next[index][topic] ||= joinedAt;
        else delete next[index][topic];
      });
    }
  }
  let finished = 0;
  await mapWithConcurrency(devices, 5, async (device, index) => {
    const { topics: _topics, topicsPending: _pending, ...rest } = device.payload;
    const topics = gone.has(index) || takenOver[index] ? {} : next[index];
    const updated = await db.customerRequest.updateMany({ where: { id: device.id, shop, updatedAt: device.updatedAt },
      data: { payload: { ...rest, ...(Object.keys(topics).length ? { topics } : {}), ...(failed.has(index) ? { topicsPending: true } : {}) } } });
    if (updated.count === 1 && !failed.has(index)) finished++;
  });
  return finished;
}

/**
 * Brings the topics in line with what customers allowed. `ready` is false while a device
 * may still be in a topic that its owner turned off; then nothing may be sent to the topic.
 */
export async function syncPushTopics({ db, shop, topicApi, deadline = Date.now() + 15000 }) {
  const where = { shop, type: "PUSH_DEVICE", payload: { path: ["topicsPending"], equals: true } };
  let rows = await db.customerRequest.findMany({ where, orderBy: { updatedAt: "asc" }, take: PAGE });
  while (rows.length && Date.now() < deadline) {
    const finished = await syncPage(db, shop, rows, topicApi);
    rows = await db.customerRequest.findMany({ where, orderBy: { updatedAt: "asc" }, take: PAGE });
    if (!finished) break;
  }
  return { ready: rows.length === 0 };
}

/** True when the device was in one of the topics when the campaign went out. */
export function reachedByBroadcast(device, broadcast) {
  return Boolean(broadcast?.sentAt) && broadcast.topics.some(topic => device.payload.topics?.[topic] && device.payload.topics[topic] <= broadcast.sentAt);
}

/**
 * Sends a campaign once per topic. Returns the campaign to go on with, or null when it has
 * to wait. A result that is unknown counts as sent, so that nobody gets a message twice.
 */
export async function broadcastCampaign({ db, shop, campaign, topicApi, ready, now }) {
  const p = campaign.payload;
  if (p.broadcast?.status === "SENDING") {
    if (now.getTime() - Date.parse(p.broadcast.sentAt) < 120000) return null;
    return save(db, campaign, { ...p.broadcast, status: "UNKNOWN" });
  }
  if (p.broadcast) return campaign;
  if (!ready) return campaign;
  if (isBroadcastNight(now)) return null;
  const targets = campaignTopics(shop, p.category);
  const claimed = await save(db, campaign, { status: "SENDING", sentAt: now.toISOString(), topics: targets.map(target => target.topic) });
  if (!claimed) return null;
  const reached = [];
  let unknown = false;
  for (const { topic, guest } of targets) {
    try { await topicApi.send({ topic, guest, notificationId: campaign.id, category: p.category, title: p.title, body: p.body, target: p.target }); reached.push(topic); }
    catch (error) {
      const rejected = ["invalid-argument", "mismatched-credential", "authentication-error", "third-party-auth-error", "NOT_CONFIGURED", "topics-message-rate-exceeded", "message-rate-exceeded", "quota-exceeded", "app/invalid-credential"].includes(errorCode(error));
      if (!rejected) { reached.push(topic); unknown = true; }
    }
  }
  return save(db, claimed, { status: unknown ? "UNKNOWN" : reached.length ? "SENT" : "REJECTED", sentAt: now.toISOString(), topics: reached });
}

async function save(db, campaign, broadcast) {
  const updated = await db.customerRequest.updateMany({ where: { id: campaign.id, shop: campaign.shop, status: "QUEUED", updatedAt: campaign.updatedAt }, data: { payload: { ...campaign.payload, broadcast } } });
  return updated.count === 1 ? db.customerRequest.findFirst({ where: { id: campaign.id, shop: campaign.shop } }) : null;
}
