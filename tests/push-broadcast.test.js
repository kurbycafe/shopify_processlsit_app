import test from "node:test";
import assert from "node:assert/strict";
import { registerMobileDevice } from "../app/services/mobilePushDevices.server.js";
import { savePushPreferences } from "../app/services/mobilePushPolicy.server.js";
import { customerNotificationInbox, dispatchMobileNotifications } from "../app/services/mobileNotificationQueue.server.js";
import { createPushCampaign, expandPushCampaigns } from "../app/services/mobilePushAdmin.server.js";
import { guestNoticeDevice } from "../app/services/mobileGuestPush.server.js";
import { broadcastTopic } from "../app/services/mobilePushTopics.server.js";
import { memory } from "./helpers/push-memory.js";

const shop = "dawayo.myshopify.com", day = new Date("2030-10-26T12:00:00Z"), night = new Date("2030-10-26T23:00:00Z"), morning = new Date("2030-10-27T09:00:00Z");
const customer = id => `gid://shopify/Customer/${id}`;
const request = new Request("https://localhost/api", { method: "POST" });
const identity = id => ({ installationId: `installation-12345678901234-${id}`, deviceSecret: `secret-123456789012345678901-${id}`, bindingId: `binding-12345678901234567-${id}` });
const register = (db, id, extra = {}) => registerMobileDevice({ db, shop, request, verify: async () => customer(id), input: { ...identity(id), token: `provider-token-000000-${id}`, platform: "android", ...extra } });
const allow = (db, id, patch = {}) => savePushPreferences(db, shop, customer(id), { pushEnabled: true, events: true, marketing: true, ...patch });

// Behaves like Firebase: remembers who is in a topic and delivers to exactly those.
function firebase() {
  const topics = new Map(), received = [], calls = { send: 0, change: 0 };
  const api = {
    failing: null,
    change: async (action, tokens, topic) => {
      calls.change++;
      if (api.failing === action || api.failing === "all") throw Object.assign(Error("down"), { code: "messaging/internal-error" });
      const members = topics.get(topic) || new Set(); topics.set(topic, members);
      tokens.forEach(token => action === "subscribe" ? members.add(token) : members.delete(token));
      return [];
    },
    send: async message => {
      calls.send++;
      if (api.sendError) throw Object.assign(Error("x"), { code: api.sendError });
      for (const token of topics.get(message.topic) || []) received.push(token);
    },
  };
  return { api, topics, received, calls };
}
let number = 0;
const campaign = (db, extra = {}) => createPushCampaign({ db, shop, now: day, input: { requestId: `campaign-request-12345678-${++number}`, category: "MARKETING", title: "Offer", body: "Text", target: { type: "home" }, ...extra } });
const singles = async (db, now = day) => { const sent = []; await dispatchMobileNotifications({ db, shop, now, configured: true, limit: 100, send: async ({ token }) => { sent.push(token); return "id"; } }); return sent; };
const token = id => `provider-token-000000-${id}`;

test("an offer is sent once and reaches every device whose owner allowed it", async () => {
  const { db, rows } = memory(), google = firebase();
  for (const id of [1, 2, 3, 4]) { await allow(db, id, { marketing: id !== 4 }); await register(db, id); }
  await campaign(db);
  assert.equal((await expandPushCampaigns({ db, shop, now: day, topicApi: google.api })).broadcasts, 1);
  await expandPushCampaigns({ db, shop, now: day, topicApi: google.api });
  assert.equal(google.calls.send, 1);
  assert.deepEqual(google.received.sort(), [token(1), token(2), token(3)]);
  assert.deepEqual(await singles(db), []);
  const inbox = rows.filter(row => row.type === "MOBILE_NOTIFICATION");
  assert.deepEqual(inbox.map(row => row.customerId).sort(), [customer(1), customer(2), customer(3)]);
});

test("turning offers off, turning push off and logging out leave the topic before the next offer", async () => {
  const { db } = memory(), google = firebase();
  for (const id of [1, 2, 3, 4]) { await allow(db, id); await register(db, id); }
  await expandPushCampaigns({ db, shop, now: day, topicApi: google.api });
  assert.equal(google.topics.get(broadcastTopic(shop, "marketing")).size, 4);
  await allow(db, 1, { marketing: false }); await allow(db, 2, { pushEnabled: false });
  await registerMobileDevice({ db, shop, request, input: { ...identity(3), action: "unregister" } });
  await campaign(db); await expandPushCampaigns({ db, shop, now: day, topicApi: google.api });
  assert.deepEqual(google.received, [token(4)]);
  assert.deepEqual(await singles(db), []);
});

test("nothing goes to the topic while an opt-out cannot be passed on", async () => {
  const { db } = memory(), google = firebase();
  for (const id of [1, 2]) { await allow(db, id); await register(db, id); }
  await expandPushCampaigns({ db, shop, now: day, topicApi: google.api });
  await allow(db, 1, { marketing: false }); google.api.failing = "unsubscribe";
  await campaign(db); await expandPushCampaigns({ db, shop, now: day, topicApi: google.api });
  assert.equal(google.calls.send, 0);
  assert.deepEqual(await singles(db), [token(2)]);
});

test("devices outside the topic get the message one by one, and nobody twice", async () => {
  const { db } = memory(), google = firebase();
  await allow(db, 1); await register(db, 1);
  // Own quiet hours that reach into the day cannot be kept by one message to everybody.
  await allow(db, 2, { quietStart: 20, quietEnd: 11 }); await register(db, 2);
  await campaign(db); await expandPushCampaigns({ db, shop, now: day, topicApi: google.api });
  assert.deepEqual(google.received, [token(1)]);
  assert.deepEqual(await singles(db), [token(2)]);
});

test("without topics everybody still gets the message one by one", async () => {
  for (const setup of [api => { api.failing = "all"; }, api => { api.sendError = "messaging/mismatched-credential"; }]) {
    const { db } = memory(), google = firebase(); setup(google.api);
    for (const id of [1, 2]) { await allow(db, id); await register(db, id); }
    await campaign(db); await expandPushCampaigns({ db, shop, now: day, topicApi: google.api });
    assert.deepEqual((await singles(db)).sort(), [token(1), token(2)]);
  }
});

test("an unknown result is not sent again", async () => {
  const { db } = memory(), google = firebase(); google.api.sendError = "PUSH_TIMEOUT";
  await allow(db, 1); await register(db, 1); await campaign(db);
  for (let run = 0; run < 3; run++) await expandPushCampaigns({ db, shop, now: day, topicApi: google.api });
  assert.equal(google.calls.send, 1);
  assert.deepEqual(await singles(db), []);
});

test("a message to everybody waits until the morning", async () => {
  const { db } = memory(), google = firebase();
  await allow(db, 1); await register(db, 1); await campaign(db);
  assert.equal((await expandPushCampaigns({ db, shop, now: night, topicApi: google.api })).waiting, 1);
  assert.equal(google.calls.send, 0);
  await expandPushCampaigns({ db, shop, now: morning, topicApi: google.api });
  assert.deepEqual(google.received, [token(1)]);
});

test("a test message to one customer never uses a topic", async () => {
  const { db } = memory(), google = firebase();
  for (const id of [1, 2]) { await allow(db, id); await register(db, id); }
  await campaign(db, { customerIds: [customer(2)] });
  await expandPushCampaigns({ db, shop, now: day, topicApi: google.api });
  assert.equal(google.calls.send, 0);
  assert.deepEqual(await singles(db), [token(2)]);
});

test("a notice reaches guests and customers once, and a guest who logs in is not in both", async () => {
  const { db } = memory(), google = firebase();
  const guest = id => guestNoticeDevice({ db, shop, input: { ...identity(id), action: "register", token: token(id), platform: "android", category: "NOTICE", noticeConsent: true } });
  await guest(8); await guest(9); await expandPushCampaigns({ db, shop, now: day, topicApi: google.api });
  await guestNoticeDevice({ db, shop, input: { ...identity(9), action: "unregister" } });
  await allow(db, 9); await register(db, 9, { bindingId: "binding-after-login-1234567" });
  await campaign(db, { category: "NOTICE" }); await expandPushCampaigns({ db, shop, now: day, topicApi: google.api });
  assert.deepEqual(google.received.sort(), [token(8), token(9)]);
  assert.deepEqual(await singles(db), []);
});

test("a new login with the same token stays in the topic when the old one is cleaned up", async () => {
  const { db } = memory(), google = firebase();
  await allow(db, 1); await register(db, 1);
  await registerMobileDevice({ db, shop, request, input: { ...identity(1), action: "unregister" } });
  await allow(db, 2); await register(db, 2, { token: token(1) });
  await campaign(db); await expandPushCampaigns({ db, shop, now: day, topicApi: google.api });
  assert.deepEqual(google.received, [token(1)]);
});

test("the campaign id opens the customer's own inbox copy", async () => {
  const { db, rows } = memory(), google = firebase();
  await allow(db, 1); await register(db, 1);
  await campaign(db, { target: { type: "product", id: "gid://shopify/Product/7" } });
  await expandPushCampaigns({ db, shop, now: day, topicApi: google.api });
  const id = rows.find(row => row.type === "PUSH_CAMPAIGN").id;
  const read = customerId => customerNotificationInbox({ db, shop, customerId, request: new Request(`https://localhost/api?id=${id}`) });
  const [message] = (await read(customer(1))).notifications;
  assert.equal(message.target.id, "gid://shopify/Product/7");
  assert.equal(message.id, rows.find(row => row.type === "MOBILE_NOTIFICATION").id);
  // Someone who did not allow offers has no copy.
  assert.equal((await read(customer(5))).notifications.length, 0);
});

test("a large audience is prepared in one run", async () => {
  const { db, rows } = memory(), google = firebase();
  for (let id = 100; id < 350; id++) { await allow(db, id); await register(db, id); }
  await campaign(db); await expandPushCampaigns({ db, shop, now: day, topicApi: google.api });
  assert.equal(google.calls.send, 1); assert.equal(google.received.length, 250);
  assert.equal(rows.filter(row => row.type === "MOBILE_NOTIFICATION").length, 250);
  assert.equal(rows.find(row => row.type === "PUSH_CAMPAIGN").status, "EXPANDED");
});
