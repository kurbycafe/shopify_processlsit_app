import { createHash, randomBytes } from "node:crypto";
import { getShopAliases } from "../utils/shopDomain.js";
import { firebasePushConfigured, sendFirebaseNotification } from "./firebaseMessaging.server.js";

// Phones of the staff app (dawayo-staff-app). Each phone is one STAFF_DEVICE row in CustomerRequest.
// Only the hash of a phone's secret is stored, so the table alone never lets anyone in.
// INVITED = connection QR open, ACTIVE = connected. A removed phone is a deleted row.
const TYPE = "STAFF_DEVICE";
const INVITE_MS = 15 * 60 * 1000;

const newSecret = () => randomBytes(32).toString("base64url");
const keyOf = (secret) => `staff-device:${createHash("sha256").update(String(secret)).digest("hex")}`;

/** Returns the secret of a connection QR for one phone. A new QR replaces an unused one. */
export async function inviteDevice({ db, shop, name }) {
  const secret = newSecret();
  await db.customerRequest.deleteMany({ where: { shop, type: TYPE, status: "INVITED" } });
  await db.customerRequest.create({ data: { shop, type: TYPE, status: "INVITED", requestKey: keyOf(secret), payload: { name: String(name || "").trim().slice(0, 40) || "직원 휴대폰" } } });
  return secret;
}

/** Trades a connection QR for the phone's own secret. Works once; returns that secret or null. */
export async function connectDevice({ db, secret, now = new Date() }) {
  const own = newSecret();
  const { count } = await db.customerRequest.updateMany({
    where: { type: TYPE, status: "INVITED", requestKey: keyOf(secret), createdAt: { gte: new Date(now.getTime() - INVITE_MS) } },
    data: { status: "ACTIVE", requestKey: keyOf(own) },
  });
  return count === 1 ? own : null;
}

/** The connected phone behind a request, or null. */
export async function findDevice({ db, request }) {
  const secret = /^Bearer ([\w-]{43})$/.exec(request.headers.get("authorization") || "")?.[1];
  if (!secret) return null;
  const row = await db.customerRequest.findFirst({ where: { type: TYPE, status: "ACTIVE", requestKey: keyOf(secret) } });
  return row && { id: row.id, shop: row.shop, name: row.payload.name };
}

export async function listDevices({ db, shop }) {
  const rows = await db.customerRequest.findMany({ where: { shop, type: TYPE, status: "ACTIVE" }, orderBy: { createdAt: "asc" } });
  return rows.map(({ id, payload, createdAt }) => ({ id, name: payload.name, connectedAt: createdAt }));
}

export async function removeDevice({ db, shop, id }) {
  await db.customerRequest.deleteMany({ where: { id, shop, type: TYPE } });
}

/** Remembers where Firebase reaches a connected phone. The app sends it on every start. */
export async function savePushToken({ db, device, token }) {
  if (typeof token !== "string" || !/^\S{8,512}$/.test(token)) return false;
  await db.customerRequest.updateMany({ where: { id: device.id, type: TYPE, status: "ACTIVE" }, data: { payload: { name: device.name, pushToken: token } } });
  return true;
}

/**
 * Rings every connected phone: a new pickup order (category ORDER) or a customer inquiry (SUPPORT).
 * `id` is what the app opens on a tap. Never throws: the order or inquiry behind it must go through.
 */
export async function notifyStaff({ db, shop, id, category, title, body, send = sendFirebaseNotification, configured = firebasePushConfigured() }) {
  try {
    if (!configured) return 0;
    const rows = await db.customerRequest.findMany({ where: { shop: { in: getShopAliases(shop) }, type: TYPE, status: "ACTIVE" } });
    // A phone connected twice rings once.
    const tokens = [...new Set(rows.map((row) => row.payload?.pushToken).filter(Boolean))];
    const results = await Promise.allSettled(tokens.map((token) => send({ token, notificationId: id, customerId: "staff", category, title, body })));
    const failed = results.filter((result) => result.status === "rejected");
    // shortcut: a token Firebase no longer knows stays stored and fails each time, clear it here when phones get replaced often.
    if (failed.length) console.warn(`[Staff push] ${failed.length} of ${tokens.length} phones not reached:`, failed[0].reason?.code || failed[0].reason?.message);
    return tokens.length - failed.length;
  } catch (error) {
    console.warn("[Staff push]", error?.message);
    return 0;
  }
}
