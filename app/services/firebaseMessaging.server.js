let messaging;

export function firebasePushConfigured(env = process.env) {
  if (env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try { const account = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON); return Boolean(account.project_id === (env.FIREBASE_PROJECT_ID || "dawayo-f8170") && account.client_email && account.private_key); }
    catch { return false; }
  }
  return Boolean(env.GOOGLE_APPLICATION_CREDENTIALS);
}

export async function sendFirebaseNotification({ token, notificationId, customerId, category, guest = false, title = '', body = '' }, env = process.env) {
  if (guest && category !== "NOTICE") throw Object.assign(Error("Guest devices can receive public notices only."), { code: "NOT_CONFIGURED" });
  await firebaseMessaging(env);
  const notification = guest
    ? { title: title || "DAWAYO 공지", body: body || "" }
    : { title: title || "DAWAYO", body: body || "새 알림이 도착했습니다. 앱에서 확인해주세요." };
  return withTimeout(messaging.send({ token, ...messageContent(notification, notificationId, category),
    data: guest ? { notificationId, category: "NOTICE", audience: "guest" } : { notificationId, customerId, category } }));
}

/** One message for every device in a topic. */
async function sendTopic({ topic, guest, notificationId, category, title, body }, env = process.env) {
  await firebaseMessaging(env);
  return withTimeout(messaging.send({ topic, ...messageContent({ title, body }, notificationId, category),
    data: { notificationId, category, audience: guest ? "guest" : "customers" } }));
}

/** Adds tokens to a topic or removes them. Returns [{ index, code }] for tokens that failed. */
async function changeTopic(action, tokens, topic, env = process.env) {
  await firebaseMessaging(env);
  const result = await withTimeout(action === "subscribe" ? messaging.subscribeToTopic(tokens, topic) : messaging.unsubscribeFromTopic(tokens, topic));
  return result.errors.map(({ index, error }) => ({ index, code: error?.code || "UNKNOWN" }));
}

export const firebaseTopicApi = { send: sendTopic, change: changeTopic };

async function firebaseMessaging(env) {
  if (!firebasePushConfigured(env)) throw Object.assign(Error("Firebase sender is not configured."), { code: "NOT_CONFIGURED" });
  if (!messaging) {
    const [{ initializeApp, cert, applicationDefault, getApps }, { getMessaging }] = await Promise.all([import("firebase-admin/app"), import("firebase-admin/messaging")]);
    const projectId = env.FIREBASE_PROJECT_ID || "dawayo-f8170";
    const serviceAccount = env.FIREBASE_SERVICE_ACCOUNT_JSON ? JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON) : null;
    if (serviceAccount && serviceAccount.project_id !== projectId) throw Object.assign(Error("Firebase project does not match."), { code: "NOT_CONFIGURED" });
    const app = getApps().find(app => app.name === "dawayo-mobile-push") || initializeApp({ projectId, credential: serviceAccount ? cert(serviceAccount) : applicationDefault() }, "dawayo-mobile-push");
    messaging = getMessaging(app);
  }
  return messaging;
}

function messageContent(notification, notificationId, category) {
  return { notification,
    android: { priority: "high", ttl: 86400000, collapseKey: notificationId, notification: { tag: notificationId, channelId: ({ ORDER: "dawayo_orders", SUPPORT: "dawayo_support", RESTOCK: "dawayo_restock", EVENT: "dawayo_events", MARKETING: "dawayo_marketing" })[category] || "dawayo_events" } },
    apns: { headers: { "apns-priority": "10", "apns-collapse-id": notificationId }, payload: { aps: { sound: "default", "mutable-content": 1 } } } };
}

async function withTimeout(work) {
  let timer;
  try {
    return await Promise.race([work, new Promise((resolve, reject) => { timer = setTimeout(() => reject(Object.assign(Error("Push result is unknown."), { code: "PUSH_TIMEOUT" })), 15000); })]);
  } finally { clearTimeout(timer); }
}
