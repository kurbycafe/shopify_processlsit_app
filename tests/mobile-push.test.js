import { createCustomerResolver } from "../app/services/customerResources.server.js";
import { guestNoticeDevice, queueGuestNotices, dispatchGuestNotices } from "../app/services/mobileGuestPush.server.js";
import test from "node:test";
import assert from "node:assert/strict";
import { registerMobileDevice } from "../app/services/mobilePushDevices.server.js";
import { readPushPreferences, savePushPreferences, inQuietHours } from "../app/services/mobilePushPolicy.server.js";
import { queueCustomerNotification, customerNotificationInbox, dispatchMobileNotifications } from "../app/services/mobileNotificationQueue.server.js";
import { queueOrderPush, queueSupportReplyPush, queueInspectionPush, saveMobileRestockInterest, queueRestockPush, drainRestockPushForVariant } from "../app/services/mobileNotificationEvents.server.js";
import { createPushCampaign, expandPushCampaigns, retryPushDelivery, batchRetryPushDelivery, listPushAdmin } from "../app/services/mobilePushAdmin.server.js";
import { authorizePushWorker } from "../app/services/mobilePushWorkerAuth.server.js";
import { customerCartReminder, checkCartReminders } from '../app/services/cartReminders.server.js';
import { markReady } from "../app/services/pickupDesk.server.js";
import { queueFulfillmentPush } from "../app/services/mobileNotificationEvents.server.js";

const shop = "dawayo.myshopify.com", owner = "gid://shopify/Customer/1", other = "gid://shopify/Customer/2";
const now = new Date("2026-10-26T12:00:00Z");
const identity = { installationId: "installation-123456789012345", deviceSecret: "secret-1234567890123456789012345", bindingId: "binding-12345678901234567890", token: "real-fcm-provider-token-123456789", platform: "android" };
const request = new Request("https://localhost/api/customer/v1/push-token", { method: "POST" });
const equal = (a, b) => a instanceof Date || b instanceof Date ? +new Date(a) === +new Date(b) : a === b;
function field(value, condition) {
  if (condition === undefined) return true;
  if (condition === null || typeof condition !== "object" || condition instanceof Date) return equal(value, condition);
  if (condition.path) return field(condition.path.reduce((row, key) => row?.[key], value), Object.fromEntries(Object.entries(condition).filter(([key]) => key !== "path")));
  return Object.entries(condition).every(([operator, expected]) => {
    if (operator === "equals") return equal(value, expected);
    if (operator === "in") return expected.some(item => equal(value, item));
    if (operator === "not") return !field(value, expected);
    if (operator === "lt") return value < expected;
    if (operator === "lte") return value <= expected;
    if (operator === "gt") return value > expected;
    if (operator === "gte") return value >= expected;
    return field(value?.[operator], expected);
  });
}
function matches(row, where = {}) {
  return Object.entries(where).every(([key, condition]) => key === "NOT" ? !matches(row, condition) : key === "AND" ? condition.every(item => matches(row, item)) : key === "OR" ? condition.some(item => matches(row, item)) : key === "shop_customerId" ? matches(row, condition) : field(row[key], condition));
}
function memory() {
  const rows = [], preferences = []; let sequence = 0, tick = 0;
  const model = records => ({
    findUnique: async ({ where }) => structuredClone(records.find(row => matches(row, where)) || null),
    findFirst: async options => (await model(records).findMany({ ...options, take: 1 }))[0] || null,
    findMany: async ({ where, orderBy, take, select } = {}) => {
      let result = records.filter(row => matches(row, where));
      if (orderBy) { const [key, direction] = Object.entries(orderBy)[0]; result = [...result].sort((a, b) => (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0) * (direction === "desc" ? -1 : 1)); }
      if (take) result = result.slice(0, take);
      return structuredClone(result.map(row => select ? Object.fromEntries(Object.keys(select).map(key => [key, row[key]])) : row));
    },
    count: async ({ where }) => records.filter(row => matches(row, where)).length,
    upsert: async ({ where, create, update }) => {
      let row = records.find(row => matches(row, where));
      if (!row) { row = { id: `row${String(++sequence).padStart(8, "0")}`, status: "REQUESTED", createdAt: new Date(+now + ++tick), updatedAt: new Date(+now + tick), ...structuredClone(create) }; records.push(row); }
      else if (Object.keys(update).length) Object.assign(row, structuredClone(update), { updatedAt: new Date(+now + ++tick) });
      return structuredClone(row);
    },
    updateMany: async ({ where, data }) => { const found = records.filter(row => matches(row, where)); for (const row of found) Object.assign(row, structuredClone(data), { updatedAt: new Date(+now + ++tick) }); return { count: found.length }; },
  });
  const db = { customerRequest: model(rows), customerNotificationPreference: model(preferences), $executeRaw: async () => 1 };
  db.$transaction = callback => callback(db);
  return { db, rows, preferences };
}
async function consent(db, customerId = owner, patch = {}) {
  return savePushPreferences(db, shop, customerId, { pushEnabled: true, orderUpdates: true, supportReplies: true, restockUpdates: true, events: true, marketing: true, quietEnabled: false, ...patch });
}
const register = (db, input = identity, customerId = owner) => registerMobileDevice({ db, shop, request, verify: async () => customerId, input });
const queue = (db, extra = {}) => queueCustomerNotification({ db, shop, customerId: owner, eventKey: "event-1", category: "ORDER", title: "Order update", body: "Private order detail", target: { type: "order", id: "gid://shopify/Order/1" }, now, ...extra });
const dispatch = (db, send, extra = {}) => dispatchMobileNotifications({ db, shop, now: new Date(+now + 1000), configured: true, send, ...extra });

test('cart reminder needs consent, waits 24 hours, and checkout suspension cancels queued delivery',async()=>{
  const {db,rows}=memory(); const args={db,shop,request,verify:async()=>owner,now};
  await assert.rejects(customerCartReminder({...args,input:{action:'enable'}}),{status:409});
  await consent(db); await register(db); await customerCartReminder({...args,input:{action:'enable'}});
  const items=[{variantId:'gid://shopify/ProductVariant/11',quantity:1}];
  await customerCartReminder({...args,input:{action:'sync',items,suspended:false}});
  await checkCartReminders({db,shop,now:new Date(+now+23*3600000)});
  assert.equal(rows.filter(row=>row.type==='MOBILE_NOTIFICATION').length,0);
  await checkCartReminders({db,shop,now:new Date(+now+25*3600000)});
  assert.equal(rows.filter(row=>row.type==='MOBILE_NOTIFICATION').length,1);
  await customerCartReminder({...args,input:{action:'sync',items:[],suspended:true}});
  let sent=0;await dispatch(db,async()=>{sent++;return 'provider';},{now:new Date(+now+25*3600000)});
  assert.equal(sent,0);assert.equal(rows.find(row=>row.type==='PUSH_DELIVERY').status,'SKIPPED');
});
test('an order only suppresses a reminder for an older cart snapshot',async()=>{
  const {db,rows}=memory();await consent(db);
  const args={db,shop,request,verify:async()=>owner,now};
  await customerCartReminder({...args,input:{action:'enable'}});
  await customerCartReminder({...args,input:{action:'sync',items:[{variantId:'gid://shopify/ProductVariant/11',quantity:1}],suspended:false}});
  const payload={id:5,customer:{id:1},name:'#5',created_at:new Date(+now-3600000).toISOString()};
  await queueOrderPush({db,shop,payload,topic:'orders/updated',now});
  assert.equal(rows.find(r=>r.type==='CART_REMINDER').status,'ACTIVE');
  payload.created_at=new Date(+now+3600000).toISOString();
  await queueOrderPush({db,shop,payload,topic:'orders/updated',now});
  assert.equal(rows.find(r=>r.type==='CART_REMINDER').status,'SUSPENDED');
});

test('price alert cancelled after enqueue never reaches the push provider', async () => {
  const {db,rows}=memory();await consent(db);await register(db);
  const alert=await db.customerRequest.upsert({where:{requestKey:'price-test'},create:{shop,customerId:owner,type:'PRICE_ALERT',requestKey:'price-test',status:'NOTIFIED',payload:{cycle:'cycle-one'}},update:{}});
  await queue(db,{category:'MARKETING',eventKey:`price:${alert.id}:cycle-one`,target:{type:'product',id:'gid://shopify/Product/9'}});
  await db.customerRequest.updateMany({where:{id:alert.id,shop,status:'NOTIFIED'},data:{status:'DISABLED'}});
  let count=0;await dispatch(db,async()=>{count++;return 'provider-id';});
  assert.equal(count,0);assert.equal(rows.find(row=>row.type==='PUSH_DELIVERY').status,'SKIPPED');
});

test("device registration requires an authenticated customer and saved consent", async () => {
  const { db, rows } = memory();
  await assert.rejects(register(db, identity, null), { status: 401 });
  await assert.rejects(register(db), { code: "CONSENT_REQUIRED" });
  assert.equal(rows.length, 0);
  await consent(db); assert.equal((await register(db)).registered, true);
  assert.ok(!JSON.stringify(rows).includes(identity.deviceSecret));
});

test("logout revocation survives late registration and cannot revoke a newer account binding", async () => {
  const { db, rows } = memory(); await consent(db); await consent(db, other);
  await register(db, { ...identity, action: "unregister" });
  await assert.rejects(register(db), { code: "BINDING_REVOKED" });
  const next = { ...identity, bindingId: "binding-new-account-1234567890" };
  await register(db, next, other);
  await register(db, { ...identity, action: "unregister" });
  const device = rows.find(row => row.type === "PUSH_DEVICE");
  assert.equal(device.status, "ACTIVE"); assert.equal(device.customerId, other);
  await assert.rejects(register(db, { ...next, action: "unregister", deviceSecret: "wrong-secret-123456789012345" }), { status: 403 });
});

test("account switching and token rotation never deliver to the prior owner", async () => {
  const { db, rows } = memory(); await consent(db); await consent(db, other); await register(db); await queue(db);
  await register(db, { ...identity, bindingId: "binding-other-owner-1234567890" }, other);
  let sent = 0; await dispatch(db, async () => { sent++; });
  assert.equal(sent, 0); assert.ok(rows.filter(row => row.type === "PUSH_DELIVERY").every(row => row.status === "SKIPPED"));
});

test("latest consent is checked before sending and category opt-outs are respected", async () => {
  const { db, rows } = memory(); await consent(db, owner, { marketing: false }); await register(db);
  assert.equal((await queue(db, { category: "MARKETING" })).queued, false);
  await queue(db); await savePushPreferences(db, shop, owner, { pushEnabled: false });
  let sent = 0; await dispatch(db, async () => { sent++; }); assert.equal(sent, 0);
  assert.equal(rows.find(row => row.type === "PUSH_DELIVERY").status, "SKIPPED");
});

test("duplicate events preserve read state and concurrent workers send only one claimed job", async () => {
  const { db, rows } = memory(); await consent(db); await register(db);
  const first = await queue(db); await queue(db);
  await customerNotificationInbox({ db, shop, customerId: owner, request, input: { action: "read", id: first.notificationId } });
  await queue(db);
  let sent = 0; const send = async () => { sent++; return "provider-message-id"; };
  await Promise.all([dispatch(db, send), dispatch(db, send)]);
  assert.equal(sent, 1); assert.equal(rows.filter(row => row.type === "MOBILE_NOTIFICATION").length, 1);
  assert.equal(rows.find(row => row.type === "MOBILE_NOTIFICATION").status, "READ");
});

test("customers can mark all read and delete notifications without them coming back or being pushed", async () => {
  const { db, rows } = memory(); await consent(db); await register(db);
  const inbox = () => customerNotificationInbox({ db, shop, customerId: owner, request });
  const act = input => customerNotificationInbox({ db, shop, customerId: owner, request, input });
  const first = await queue(db); await queue(db, { eventKey: "event-2" });
  assert.equal((await inbox()).unreadCount, 2);
  assert.equal((await act({ action: "read_all" })).count, 2);
  assert.equal((await inbox()).unreadCount, 0); assert.ok((await inbox()).notifications.every(row => row.read));
  await act({ action: "delete", id: first.notificationId });
  await queue(db); assert.deepEqual((await inbox()).notifications.map(row => row.id).includes(first.notificationId), false);
  await assert.rejects(act({ action: "delete", id: first.notificationId }), { status: 404 });
  await assert.rejects(act({ action: "remove", id: first.notificationId }), { status: 400 });
  assert.equal((await act({ action: "delete_all" })).count, 1);
  assert.equal((await inbox()).notifications.length, 0);
  let sent = 0; await dispatch(db, async () => { sent++; return "id"; }); assert.equal(sent, 0);
  assert.ok(rows.filter(row => row.type === "PUSH_DELIVERY").every(row => row.status === "SKIPPED"));
});

test("quiet marketing jobs are deferred without starving order notifications", async () => {
  const { db, rows } = memory(); await consent(db, owner, { quietEnabled: true }); await register(db);
  await queue(db, { category: "MARKETING", eventKey: "offer" }); await queue(db, { eventKey: "order" });
  let sent = 0; await dispatch(db, async () => { sent++; return "sent"; }, { now: new Date("2026-10-26T22:00:00Z") });
  assert.equal(sent, 1); assert.ok(rows.some(row => row.type === "PUSH_DELIVERY" && row.status === "RETRY"));
  assert.equal(inQuietHours({ quietEnabled: true, quietStart: 22, quietEnd: 8, timeZone: "Europe/Berlin" }, "ORDER", now), false);
});

test("unknown results and crashed leases never automatically resend", async () => {
  const { db, rows } = memory(); await consent(db); await register(db); await queue(db);
  let calls = 0; const send = async () => { calls++; throw Object.assign(Error(), { code: "PUSH_TIMEOUT" }); };
  await dispatch(db, send); await dispatch(db, send);
  const job = rows.find(row => row.type === "PUSH_DELIVERY"); assert.equal(job.status, "UNKNOWN"); assert.equal(calls, 1);
  await assert.rejects(retryPushDelivery({ db, shop, id: job.id }), { status: 409 });
  await retryPushDelivery({ db, shop, id: job.id, acknowledgeUnknown: true }); assert.equal(job.status, "RETRY");
  job.status = "SENDING"; job.updatedAt = new Date(+now - 180000);
  await dispatch(db, send); assert.equal(job.status, "UNKNOWN"); assert.equal(calls, 1);
});

test("expired provider tokens disable the device and explicit temporary errors back off", async () => {
  for (const [code, status] of [["messaging/registration-token-not-registered", "FAILED"], ["messaging/server-unavailable", "RETRY"]]) {
    const { db, rows } = memory(); await consent(db); await register(db); await queue(db);
    await dispatch(db, async () => { throw Object.assign(Error(), { code }); });
    assert.equal(rows.find(row => row.type === "PUSH_DELIVERY").status, status);
    if (status === "FAILED") assert.equal(rows.find(row => row.type === "PUSH_DEVICE").status, "DISABLED");
  }
});

test("inbox and read operations isolate customers and shops and omit private device data", async () => {
  const { db } = memory(); await consent(db); await register(db); const message = await queue(db);
  const inbox = await customerNotificationInbox({ db, shop, customerId: owner, request });
  assert.equal(inbox.unreadCount, 1); assert.equal(inbox.notifications.length, 1);
  assert.ok(!JSON.stringify(inbox).includes(identity.token));
  for (const [customerId, tenant] of [[other, shop], [owner, "other.myshopify.com"]]) {
    assert.equal((await customerNotificationInbox({ db, shop: tenant, customerId, request })).notifications.length, 0);
    await assert.rejects(customerNotificationInbox({ db, shop: tenant, customerId, request, input: { action: "read", id: message.notificationId } }), { status: 404 });
  }
});

test("order and support events use verified customer IDs with durable idempotency", async () => {
  const { db, rows } = memory(); await consent(db);
  const payload = { id: 1, customer: { id: 1 }, name: "#1001", financial_status: "paid", processed_at: now.toISOString(), fulfillments: [{ id: 2, status: "success" }] };
  await queueOrderPush({ db, shop, payload, topic: "ORDERS_UPDATED", now }); await queueOrderPush({ db, shop, payload, topic: "ORDERS_UPDATED", now });
  assert.equal(rows.filter(row => row.type === "MOBILE_NOTIFICATION").length, 2);
  await queueOrderPush({ db, shop, payload: { ...payload, customer: null }, topic: "ORDERS_PAID", now });
  assert.equal(rows.filter(row => row.type === "MOBILE_NOTIFICATION").length, 2);
  const support = await db.customerRequest.upsert({ where: { requestKey: "support" }, create: { shop, customerId: owner, type: "SUPPORT", requestKey: "support", payload: {} }, update: {} });
  await queueSupportReplyPush({ db, shop, id: support.id, reply: "Answer" }); await queueSupportReplyPush({ db, shop, id: support.id, reply: "Answer" });
  assert.equal(rows.filter(row => row.payload?.category === "SUPPORT").length, 1);
});

test("restock notifications target only the authenticated subscribers of that variant", async () => {
  const { db, rows } = memory(); await consent(db); await consent(db, other);
  const variant = { id: "gid://shopify/ProductVariant/1", product: { id: "gid://shopify/Product/1" } };
  await saveMobileRestockInterest({ db, shop, customerId: owner, variant });
  await saveMobileRestockInterest({ db, shop, customerId: other, variant: { ...variant, id: "gid://shopify/ProductVariant/2" } });
  await queueRestockPush({ db, shop, variantId: variant.id, productId: variant.product.id, productTitle: "Kimchi" });
  await queueRestockPush({ db, shop, variantId: variant.id, productId: variant.product.id, productTitle: "Kimchi" });
  const messages = rows.filter(row => row.type === "MOBILE_NOTIFICATION"); assert.equal(messages.length, 1); assert.equal(messages[0].customerId, owner);
});

test("scheduled campaigns respect consent, recipient targeting and idempotent requests", async () => {
  const { db, rows } = memory(); await consent(db); await consent(db, other, { events: false });
  const input = { requestId: "campaign-request-123456789012", category: "EVENT", title: "Offer", body: "Event", target: { type: "home" }, scheduledAt: new Date(+now + 3600000).toISOString() };
  await createPushCampaign({ db, shop, input, now }); await createPushCampaign({ db, shop, input, now });
  await expandPushCampaigns({ db, shop, now }); assert.equal(rows.filter(row => row.type === "MOBILE_NOTIFICATION").length, 0);
  await expandPushCampaigns({ db, shop, now: new Date(+now + 3600001) });
  assert.equal(rows.filter(row => row.type === "MOBILE_NOTIFICATION").length, 1);
  assert.equal(rows.find(row => row.type === "MOBILE_NOTIFICATION").customerId, owner);
});

test("worker auth fails closed and policy input rejects unknown fields and invalid time zones", async () => {
  const secret = "x".repeat(40);
  assert.equal(authorizePushWorker(new Request("https://example.com"), secret), false);
  assert.equal(authorizePushWorker(new Request("https://example.com", { headers: { authorization: `Bearer ${secret}` } }), secret), true);
  assert.equal(authorizePushWorker(new Request("https://example.com", { headers: { authorization: `Bearer ${"é".repeat(40)}` } }), secret), false);
  const cron = "c".repeat(40);
  assert.equal(authorizePushWorker(new Request("https://example.com", { headers: { authorization: `Bearer ${cron}` } }), secret, cron), true);
  assert.equal(authorizePushWorker(new Request("https://example.com", { headers: { authorization: "Bearer short" } }), undefined, "short"), false);
  const { db } = memory();
  for (const patch of [{ quietStart: 24 }, { timeZone: "not-a-zone" }, { marketing: "yes" }, JSON.parse('{"__proto__":true}')]) await assert.rejects(savePushPreferences(db, shop, owner, patch), { status: 400 });
  assert.equal((await readPushPreferences(db, shop, owner)).pushEnabled, false);
});


test("provider token rotation retains the current login binding and uses the latest token", async () => {
  const { db } = memory(); await consent(db); await register(db); await queue(db);
  const nextToken = "rotated-real-provider-token-987654321";
  await register(db, { ...identity, token: nextToken });
  let received;
  await dispatch(db, async payload => { received = payload.token; return "provider-id"; });
  assert.equal(received, nextToken);
});


test("three compressed claim photos pass the actual API body limit and keep an exact attachment count", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ messageId: "test-only" }));
  const { db, rows } = memory();
  const resolve = createCustomerResolver({ db, verify: async () => owner });
  const photo = "data:image/jpeg;base64," + "A".repeat(90000);
  const body = { category: "claim", orderId: "#1001", claimType: "damage", message: "Broken jar", photos: [photo, photo, photo], photoCount: 999 };
  const request = new Request("https://localhost/api/customer/v1/support-request", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer fixture" }, body: JSON.stringify(body) });
  assert.equal((await resolve({ request, resource: "support-request", shop })).accepted, true);
  const record = rows.find(row => row.type === "CLAIM");
  assert.equal(record.payload.photos.length, 3); assert.equal(record.payload.photoCount, 3);
});

test('guest registration accepts explicit public-notice consent only', async () => {
  for (const patch of [{noticeConsent:false},{category:'MARKETING'},{category:'ORDER'}]) {
    const {db,rows}=memory();
    await assert.rejects(guestNoticeDevice({db,shop,input:{...identity,action:'register',noticeConsent:true,category:'NOTICE',...patch}}));
    assert.equal(rows.length,0);
  }
  const {db,rows}=memory();
  const result=await guestNoticeDevice({db,shop,input:{...identity,action:'register',noticeConsent:true,category:'NOTICE'}});
  assert.equal(result.registered,true);assert.equal(rows[0].customerId,null);assert.equal(rows[0].payload.guest,true);
  assert.notEqual(rows[0].payload.secretHash,identity.deviceSecret);
});
test('guest requests cannot replace an account device and stale guest revocation cannot disable it', async () => {
  const {db,rows}=memory();await consent(db);await register(db);
  await assert.rejects(guestNoticeDevice({db,shop,input:{...identity,action:'register',noticeConsent:true,category:'NOTICE'}}),{code:'ACCOUNT_DEVICE'});
  await guestNoticeDevice({db,shop,input:{...identity,bindingId:'old-guest-binding-123456789012',action:'unregister'}});
  assert.equal(rows.find(row=>row.type==='PUSH_DEVICE').status,'ACTIVE');
  assert.equal(rows.find(row=>row.type==='PUSH_DEVICE').customerId,owner);
});
test('guest device secret mismatch and revoked registration are rejected', async () => {
  const {db}=memory();const input={...identity,action:'register',noticeConsent:true,category:'NOTICE'};
  await guestNoticeDevice({db,shop,input});
  await assert.rejects(guestNoticeDevice({db,shop,input:{...input,deviceSecret:'wrong-secret-123456789012345678'}}),{code:'DEVICE_MISMATCH'});
  await guestNoticeDevice({db,shop,input:{...input,action:'unregister'}});
  await assert.rejects(guestNoticeDevice({db,shop,input}),{code:'BINDING_REVOKED'});
});
async function guestQueue(category='NOTICE') {
  const context=memory();const {db,rows}=context;
  await guestNoticeDevice({db,shop,input:{...identity,action:'register',noticeConsent:true,category:'NOTICE'}});
  const device=rows.find(row=>row.type==='PUSH_DEVICE');
  const campaign={id:'notice-campaign',payload:{category,title:'Public notice',body:'Public content',recipients:[],target:{type:'home'},scheduledAt:now.toISOString()}};
  rows.push({shop,type:'PUSH_CAMPAIGN',status:'EXPANDED',createdAt:now,updatedAt:now,...campaign});
  await queueGuestNotices({db,shop,campaign,devices:[device]});
  return {...context,device,campaign};
}
test('guest notices are idempotent and deliver public content without a customer identifier', async () => {
  const {db,rows,device,campaign}=await guestQueue();const sends=[];
  await queueGuestNotices({db,shop,campaign,devices:[device]});
  assert.equal(rows.filter(row=>row.type==='PUSH_GUEST_DELIVERY').length,1);
  await dispatchGuestNotices({db,shop,now,send:async payload=>{sends.push(payload);return 'provider-id';}});
  assert.equal(sends.length,1);assert.equal(sends[0].guest,true);assert.equal(sends[0].category,'NOTICE');assert.equal(sends[0].customerId,undefined);
  assert.equal(rows.find(row=>row.type==='PUSH_GUEST_DELIVERY').status,'SENT');
});
test('events and marketing never create guest deliveries', async () => {
  for(const category of ['EVENT','MARKETING','ORDER']) {
    const {rows}=await guestQueue(category);assert.equal(rows.filter(row=>row.type==='PUSH_GUEST_DELIVERY').length,0);
  }
});
test('revoking consent or binding the device to an account skips a pending guest notice', async () => {
  for(const account of [false,true]) {
    const {db,rows,device}=await guestQueue();
    if(account){device.customerId=owner;device.payload.guest=false;}else device.status='DISABLED';
    let sent=0;await dispatchGuestNotices({db,shop,now,send:async()=>{sent++;}});
    assert.equal(sent,0);assert.equal(rows.find(row=>row.type==='PUSH_GUEST_DELIVERY').status,'SKIPPED');
  }
});
test('a guest send with an unknown result is not retried automatically', async () => {
  const {db,rows}=await guestQueue();let sent=0;
  const send=async()=>{sent++;throw Object.assign(Error('unknown'),{code:'PUSH_TIMEOUT'});};
  await dispatchGuestNotices({db,shop,now,send});await dispatchGuestNotices({db,shop,now,send});
  assert.equal(sent,1);assert.equal(rows.find(row=>row.type==='PUSH_GUEST_DELIVERY').status,'UNKNOWN');
});
test('public notices reject private targets and expand to guests only for a public audience', async () => {
  const {db,rows}=await guestQueue();
  await assert.rejects(createPushCampaign({db,shop,input:{category:'NOTICE',title:'Public',body:'Text',requestId:'notice-request-1234567890',target:{type:'product',id:'gid://shopify/Product/1'}}}),{code:'INVALID_TARGET'});
  await createPushCampaign({db,shop,now,input:{category:'NOTICE',title:'Public',body:'Text',requestId:'notice-request-1234567891',target:{type:'home'}}});
  await expandPushCampaigns({db,shop,now});
  assert.equal(rows.filter(row=>row.type==='PUSH_GUEST_DELIVERY').length,2);
});

test('listPushAdmin filters by status, computes stats, and batchRetryPushDelivery requeues failed pushes', async () => {
  const { db, rows } = memory();
  rows.push(
    { id: "deliv-1", shop, type: "PUSH_DELIVERY", status: "SENT", createdAt: now, updatedAt: now, customerId: owner, payload: { title: "Sent 1", attempts: 1 } },
    { id: "deliv-2", shop, type: "PUSH_DELIVERY", status: "FAILED", createdAt: now, updatedAt: now, customerId: owner, payload: { title: "Failed 1", attempts: 3, errorCode: "TOKEN_INVALID" } },
    { id: "deliv-3", shop, type: "PUSH_GUEST_DELIVERY", status: "UNKNOWN", createdAt: now, updatedAt: now, customerId: null, payload: { title: "Unknown 1", attempts: 1 } },
    { id: "deliv-4", shop, type: "PUSH_DELIVERY", status: "QUEUED", createdAt: now, updatedAt: now, customerId: owner, payload: { title: "Queued 1", attempts: 0 } },
  );

  const allResult = await listPushAdmin({ db, shop, status: "ALL" });
  assert.equal(allResult.records.length, 4);
  assert.equal(allResult.stats.totalSent, 1);
  assert.equal(allResult.stats.totalFailed, 2);
  assert.equal(allResult.stats.totalQueued, 1);
  assert.equal(allResult.stats.totalAttempts, 4);

  const failedResult = await listPushAdmin({ db, shop, status: "FAILED" });
  assert.equal(failedResult.records.length, 2);
  assert.ok(failedResult.records.every(r => ["FAILED", "UNKNOWN"].includes(r.status)));

  const sentResult = await listPushAdmin({ db, shop, status: "SENT" });
  assert.equal(sentResult.records.length, 1);
  assert.equal(sentResult.records[0].status, "SENT");

  const queuedResult = await listPushAdmin({ db, shop, status: "QUEUED" });
  assert.equal(queuedResult.records.length, 1);
  assert.equal(queuedResult.records[0].status, "QUEUED");

  // Batch retry
  const retryResult = await batchRetryPushDelivery({ db, shop });
  assert.equal(retryResult.accepted, true);
  assert.equal(retryResult.count, 2);

  const retried1 = rows.find(r => r.id === "deliv-2");
  const retried2 = rows.find(r => r.id === "deliv-3");
  assert.equal(retried1.status, "RETRY");
  assert.equal(retried1.payload.attempts, 0);
  assert.equal(retried2.status, "RETRY");
  assert.equal(retried2.payload.attempts, 0);
});

test("queueRestockPush recovers productId or falls back to home target when productId is null", async () => {
  const { db, rows } = memory();
  await consent(db, owner);
  await consent(db, other);

  const variantWithProduct = { id: "gid://shopify/ProductVariant/10", product: { id: "gid://shopify/Product/777" } };
  await saveMobileRestockInterest({ db, shop, customerId: owner, variant: variantWithProduct });

  const variantWithoutProduct = { id: "gid://shopify/ProductVariant/20", product: null };
  await saveMobileRestockInterest({ db, shop, customerId: other, variant: variantWithoutProduct });

  await queueRestockPush({ db, shop, variantId: variantWithProduct.id, productId: null, productTitle: "Miso Soup" });
  await drainRestockPushForVariant({ db, shop, variantId: "20", productId: null, productTitle: "Soy Sauce" });

  const ownerMsg = rows.find((r) => r.type === "MOBILE_NOTIFICATION" && r.customerId === owner);
  const otherMsg = rows.find((r) => r.type === "MOBILE_NOTIFICATION" && r.customerId === other);
  assert.deepEqual(ownerMsg.payload.target, { type: "product", id: "gid://shopify/Product/777" });
  assert.deepEqual(otherMsg.payload.target, { type: "home" });
});

test("invalid legacy restock subscribers do not block later valid subscribers", async () => {
  const { db, rows } = memory();
  const variant = { id: "gid://shopify/ProductVariant/99", product: { id: "gid://shopify/Product/99" } };
  for (let i = 0; i < 100; i++) {
    await db.customerRequest.upsert({ where: { requestKey: `invalid-restock-${i}` }, create: {
      shop, customerId: null, type: "MOBILE_RESTOCK", requestKey: `invalid-restock-${i}`,
      status: "PENDING", payload: { variantId: variant.id, cycle: "legacy" },
    }, update: {} });
  }
  await consent(db);
  await saveMobileRestockInterest({ db, shop, customerId: owner, variant });
  await drainRestockPushForVariant({ db, shop, variantId: variant.id });
  assert.equal(rows.filter(row => row.type === "MOBILE_RESTOCK" && row.status === "INVALID").length, 100);
  assert.equal(rows.filter(row => row.type === "MOBILE_NOTIFICATION" && row.customerId === owner).length, 1);
  assert.equal(rows.find(row => row.type === "MOBILE_RESTOCK" && row.customerId === owner).status, "NOTIFIED");
});

test("concurrent duplicate restock requests preserve the pending cycle and a later subscription gets a fresh cycle", async () => {
  const { db, rows } = memory();
  const variant = { id: "gid://shopify/ProductVariant/98", product: { id: "gid://shopify/Product/98" } };
  await consent(db);
  await Promise.all(Array.from({ length: 5 }, () => saveMobileRestockInterest({ db, shop, customerId: owner, variant })));
  const subscription = rows.find(row => row.type === "MOBILE_RESTOCK");
  const firstCycle = subscription.payload.cycle;
  await saveMobileRestockInterest({ db, shop, customerId: owner, variant });
  assert.equal(subscription.payload.cycle, firstCycle);
  await queueRestockPush({ db, shop, variantId: variant.id });
  await saveMobileRestockInterest({ db, shop, customerId: owner, variant });
  assert.notEqual(subscription.payload.cycle, firstCycle);
  await queueRestockPush({ db, shop, variantId: variant.id });
  assert.equal(rows.filter(row => row.type === "MOBILE_NOTIFICATION" && row.customerId === owner).length, 2);
});

test("iOS FCM device registration succeeds for account and guest devices while unsupported platforms fail", async () => {
  const { db, rows } = memory();
  await consent(db, owner);

  const iosAccount = await register(
    db,
    { ...identity, platform: "ios", token: "real-ios-fcm-token-abcdef123456" },
    owner
  );
  assert.equal(iosAccount.accepted, true);
  assert.equal(iosAccount.platform, "ios");

  const iosGuest = await guestNoticeDevice({
    db,
    shop,
    input: {
      ...identity,
      installationId: "ios-guest-installation-12345",
      bindingId: "ios-guest-binding-1234567890",
      token: "real-ios-guest-fcm-token-123456",
      platform: "ios",
      action: "register",
      noticeConsent: true,
      category: "NOTICE",
    },
  });
  assert.equal(iosGuest.accepted, true);
  assert.equal(iosGuest.platform, "ios");
  assert.ok(rows.some((r) => r.type === "PUSH_DEVICE" && r.payload?.platform === "ios"));

  await assert.rejects(
    register(
      db,
      { ...identity, platform: "web", token: "real-web-token-1234567890" },
      owner
    ),
    { status: 400, code: "UNSUPPORTED_PLATFORM" }
  );
});

test('targeted inspection dispatch leaves other customers and public notices untouched', async () => {
  const { db, rows } = memory();
  await consent(db, owner); await consent(db, other);
  await register(db, identity, owner);
  const otherDevice = { ...identity, installationId: 'installation-other-12345678901', bindingId: 'binding-other-1234567890123456', token: 'other-fcm-provider-token-123456789' };
  await register(db, otherDevice, other);
  const otherMessage = await queue(db, { customerId: other, eventKey: 'other-pending' });
  const target = await queue(db, { customerId: owner, eventKey: 'inspection-target' });
  const sent=[];
  await dispatch(db, async payload => { sent.push(payload); return 'provider-id'; }, { notificationId: target.notificationId });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].customerId, owner);
  assert.equal(sent[0].notificationId, target.notificationId);
  assert.equal(rows.find(row => row.id === otherMessage.notificationId).payload.expanded, false);
  assert.equal(rows.filter(row => row.type === 'PUSH_DELIVERY' && row.customerId === other).length, 0);
});

 test('finished inspection reaches the consenting order owner and carries a private order destination', async () => {
  const {db,rows}=memory();
  await consent(db, owner); await consent(db, other);
  await register(db, identity, owner);
  await register(db, {...identity, installationId:'installation-other-12345678901', bindingId:'binding-other-1234567890123456', token:'other-fcm-provider-token-123456789'}, other);
  const order={id:'gid://shopify/Order/19',name:'#19'};
  const admin={graphql:async()=>({json:async()=>({data:{order:{...order,customer:{id:owner}}}})})};
  const result=await queueInspectionPush({db,shop,order,admin,status:'SUCCESS',items:[{orderedQuantity:1,inspectedQuantity:1}]});
  const sent=[];await dispatch(db,async payload=>{sent.push(payload);return 'provider-id'},{notificationId:result.notificationId});
  assert.equal(sent.length,1);assert.equal(sent[0].customerId,owner);
  assert.equal(sent[0].token,identity.token);
  assert.deepEqual(rows.find(row=>row.id===result.notificationId).payload.target,{type:'order',id:order.id,section:'inspection'});
  assert.equal(rows.find(row=>row.type==='PUSH_DELIVERY'&&row.customerId===owner).status,'SENT');
 });


test('inspection push and inbox use the registered device and requested languages', async () => {
  const {db} = memory(); await consent(db); await register(db, {...identity,language:'de'});
  const order={id:'gid://shopify/Order/92',name:'#92',customer:{id:owner}};
  const message=await queueInspectionPush({db,shop,order,status:'SUCCESS',items:[{orderedQuantity:1,inspectedQuantity:1}]});
  const sent=[]; await dispatch(db,async payload=>{sent.push(payload);return 'provider';},{notificationId:message.notificationId});
  assert.match(sent[0].title,/Qualitätsprüfung/);
  const inbox=await customerNotificationInbox({db,shop,customerId:owner,request:new Request('https://localhost/api?lang=en')});
  assert.match(inbox.notifications[0].title,/inspection/i);
});

test('stale inspection jobs do not send after the inspection event changes', async () => {
  const {db,rows} = memory(); await consent(db); await register(db);
  const outbox=await db.customerRequest.upsert({where:{requestKey:'inspection-outbox-test'},create:{shop,type:'INSPECTION_PUSH_OUTBOX',requestKey:'inspection-outbox-test',status:'QUEUED',payload:{eventId:'first'}},update:{}});
  const message=await queue(db,{eventKey:`inspection:${outbox.id}:first`});
  await db.customerRequest.updateMany({where:{id:outbox.id},data:{status:'CANCELLED'}});
  let count=0; await dispatch(db,async()=>{count++;return 'provider';},{notificationId:message.notificationId});
  assert.equal(count,0); assert.equal(rows.find(r=>r.type==='PUSH_DELIVERY').status,'SKIPPED');
});

test("an over-limit notification does not block waiting push jobs", async () => {
  const shop = "fixture.myshopify.com";
  const issue = { id: "problem", shop, customerId: "gid://shopify/Customer/1", payload: { category: "ORDER", expanded: false } };
  const updates = [];
  let attemptedPending = 0;
  const db = { customerRequest: {
    findMany: async ({ where }) => {
      if (where.type === "MOBILE_NOTIFICATION") return [issue];
      if (where.type === "PUSH_DEVICE") return Array.from({ length: 101 }, (_, id) => ({ id }));
      if (where.type === "PUSH_DELIVERY") attemptedPending++;
      return [];
    },
    updateMany: async payload => { updates.push(payload); return { count: 1 }; },
  } };
  await dispatchMobileNotifications({ db, shop, configured: true, send: async () => assert.fail("No real push") });
  assert.ok(attemptedPending > 0);
  assert.equal(updates.find(update => update.where.id === issue.id).data.payload.expansionError, "DEVICE_LIMIT");
});

const pickupOrder = "gid://shopify/Order/41";
async function pickupDesk(push = {}) {
  const memoryDb = memory(), { db } = memoryDb;
  await db.customerRequest.upsert({ where: { requestKey: "seat" }, update: {}, create: { shop, customerId: owner, type: "PICKUP", requestKey: "seat", status: "CONFIRMED", orderId: pickupOrder, payload: { slot: "2026-10-27T13:00", endTime: "14:00", code: "012345678901" } } });
  const graphql = async () => ({ data: { order: { id: pickupOrder, name: "#1041", cancelledAt: null, displayFinancialStatus: "PAID", displayFulfillmentStatus: "UNFULFILLED", currentSubtotalLineItemsQuantity: 1, customer: null, lineItems: { nodes: [] } } } });
  return { ...memoryDb, ready: () => markReady({ db, shop, graphql, code: "012345678901", now, push: { configured: true, now: new Date(+now + 1000), ...push } }) };
}

test("a packed pickup order tells the customer once, in the language of the phone", async () => {
  const sent = [], { db, rows, ready } = await pickupDesk({ send: async message => { sent.push(message); return "provider"; } });
  await consent(db); await register(db, { ...identity, language: "de" });
  const first = await ready();
  assert.deepEqual([first.ready, first.notified], [true, "sent"]);
  assert.deepEqual([sent[0].title, sent[0].body], ["Bereit zur Abholung", "Ihre Bestellung #1041 liegt bereit. Abholzeit: Di., 27. Oktober, 13:00–14:00 Uhr"]);
  await ready();
  assert.equal(sent.length, 1);
  assert.equal(rows.find(row => row.type === "PICKUP").payload.readyAt, now.toISOString());
  const inbox = await customerNotificationInbox({ db, shop, customerId: owner, request: new Request("https://localhost/?lang=ja") });
  assert.deepEqual(inbox.notifications.map(({ title, target }) => [title, target]), [["受け取り準備完了", { type: "order", id: pickupOrder }]]);
});

test("staff learn when the ready notice did not reach the phone", async () => {
  const off = await pickupDesk({ send: async () => assert.fail("no consent") });
  assert.deepEqual([(await off.ready()).notified, off.rows.find(row => row.type === "PICKUP").payload.readyAt], ["off", now.toISOString()]);
  const failing = await pickupDesk({ send: async () => { throw Object.assign(new Error(), { code: "messaging/server-unavailable" }); } });
  await consent(failing.db); await register(failing.db);
  assert.equal((await failing.ready()).notified, "inbox");
});

test("a pickup marked fulfilled in Shopify is not announced as shipped", async () => {
  const { db, rows } = await pickupDesk(); await consent(db);
  const notices = () => rows.filter(row => row.type === "MOBILE_NOTIFICATION").length;
  const fulfill = async number => {
    const id = `gid://shopify/Order/${number}`, fulfillment = { id: number, order_id: number, status: "success" };
    await queueOrderPush({ db, shop, topic: "orders/updated", now, payload: { id: number, name: `#${number}`, customer: { id: 1 }, fulfillments: [fulfillment] } });
    await queueFulfillmentPush({ db, shop, payload: fulfillment, admin: { graphql: async () => ({ json: async () => ({ data: { order: { id, name: `#${number}`, customer: { id: owner } } } }) }) } });
  };
  await fulfill(41);
  assert.equal(notices(), 0);
  await fulfill(42);
  assert.ok(notices() > 0, "parcels are still announced");
});
