import test from "node:test";
import assert from "node:assert/strict";
import { connectDevice, findDevice, inviteDevice, listDevices, notifyStaff, removeDevice, savePushToken } from "../app/services/staffDevices.server.js";
import { createStaffHandler } from "../app/services/staffApi.server.js";

const shop = "store.myshopify.com";

function setup() {
  const rows = [];
  const matches = (row, where) => Object.entries(where).every(([key, value]) => value?.in ? value.in.includes(row[key]) : value?.gte ? row[key] >= value.gte : row[key] === value);
  const db = { customerRequest: {
    create: async ({ data }) => { rows.push({ id: `row${rows.length + 1}`, createdAt: new Date(), ...data }); },
    findFirst: async ({ where }) => rows.find((row) => matches(row, where)) || null,
    findMany: async ({ where }) => rows.filter((row) => matches(row, where)),
    updateMany: async ({ where, data }) => { const hit = rows.filter((row) => matches(row, where)); hit.forEach((row) => Object.assign(row, data)); return { count: hit.length }; },
    deleteMany: async ({ where }) => { for (const row of rows.filter((entry) => matches(entry, where))) rows.splice(rows.indexOf(row), 1); },
  } };
  return { db, rows };
}
const url = "https://server.test/api/staff/v1";
const requestWith = (token) => new Request(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });

test("a connection QR connects one phone, once", async () => {
  const { db, rows } = setup();
  const secret = await inviteDevice({ db, shop, name: " Kasse 1 " });
  const token = await connectDevice({ db, secret });
  assert.match(token, /^[\w-]{43}$/);
  assert.deepEqual(await findDevice({ db, request: requestWith(token) }), { id: "row1", shop, name: "Kasse 1" });
  assert.equal(await connectDevice({ db, secret }), null);
  // Neither the QR nor the phone's secret can be read from the database.
  assert.ok(!JSON.stringify(rows).includes(secret) && !JSON.stringify(rows).includes(token));
});

test("an unused QR does not open the app, expires and is replaced by the next one", async () => {
  const { db } = setup();
  const first = await inviteDevice({ db, shop, name: "A" });
  assert.equal(await findDevice({ db, request: requestWith(first) }), null);
  assert.equal(await connectDevice({ db, secret: first, now: new Date(Date.now() + 16 * 60 * 1000) }), null);
  const second = await inviteDevice({ db, shop, name: "B" });
  assert.equal(await connectDevice({ db, secret: first }), null);
  assert.ok(await connectDevice({ db, secret: second }));
});

test("requests without a valid secret are refused", async () => {
  const { db } = setup();
  await connectDevice({ db, secret: await inviteDevice({ db, shop, name: "A" }) });
  for (const token of [null, "x", "x".repeat(43), "x".repeat(44)]) assert.equal(await findDevice({ db, request: requestWith(token) }), null);
  for (const secret of [null, "", undefined, "x"]) assert.equal(await connectDevice({ db, secret }), null);
});

test("a removed phone is locked out at once; other shops cannot see or remove it", async () => {
  const { db } = setup();
  const token = await connectDevice({ db, secret: await inviteDevice({ db, shop, name: "A" }) });
  const [{ id, name }] = await listDevices({ db, shop });
  assert.equal(name, "A");
  assert.deepEqual(await listDevices({ db, shop: "other.myshopify.com" }), []);
  await removeDevice({ db, shop: "other.myshopify.com", id });
  assert.ok(await findDevice({ db, request: requestWith(token) }));
  await removeDevice({ db, shop, id });
  assert.equal(await findDevice({ db, request: requestWith(token) }), null);
});

test("the staff API connects a phone and answers 401 to every other phone", async () => {
  const { db } = setup();
  const handler = createStaffHandler({ db, graphql: async () => assert.fail("no Shopify call without a connected phone") });
  const call = async (token, body, method = body ? "POST" : "GET") => {
    const response = await handler({ request: new Request(url, { method, body: body && new URLSearchParams(body), headers: token ? { authorization: `Bearer ${token}` } : {} }) });
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    return { status: response.status, ...await response.json() };
  };
  for (const intent of ["find", "ready", "collect", "undo"]) assert.equal((await call(null, { intent, id: "1" })).status, 401);
  assert.equal((await call("x".repeat(43))).status, 401);
  assert.equal((await call(null, { intent: "connect", secret: "x" })).status, 400);
  assert.equal((await call(null, null, "DELETE")).status, 405);
  const { status, token } = await call(null, { intent: "connect", secret: await inviteDevice({ db, shop, name: "Kasse 1" }) });
  assert.equal(status, 200);
  assert.ok(await findDevice({ db, request: requestWith(token) }));
  // Connected: an unreadable code is refused by the counter, not by the login.
  const answer = await call(token, { intent: "find", code: "abc" });
  assert.equal(answer.status, 200);
  assert.match(answer.error, /12자리 코드/);
});

const connect = async (db, name) => findDevice({ db, request: requestWith(await connectDevice({ db, secret: await inviteDevice({ db, shop, name }) })) });

test("a new order or inquiry rings every connected phone once", async () => {
  const { db } = setup();
  const [first, second, silent, gone] = [await connect(db, "A"), await connect(db, "B"), await connect(db, "C"), await connect(db, "D")];
  assert.equal(await savePushToken({ db, device: first, token: "token-of-phone-a" }), true);
  // The same phone connected again with a second QR.
  await savePushToken({ db, device: second, token: "token-of-phone-a" });
  await savePushToken({ db, device: gone, token: "token-of-phone-d" });
  await removeDevice({ db, shop, id: gone.id });
  for (const token of [null, "", "short", "has space in it", "x".repeat(513)]) assert.equal(await savePushToken({ db, device: silent, token }), false);
  assert.deepEqual((await listDevices({ db, shop })).map(({ name }) => name), ["A", "B", "C"], "the name survives the token");

  const sent = [];
  const message = { db, shop, id: "row9", category: "ORDER", title: "새 픽업 주문", body: "#1001" };
  assert.equal(await notifyStaff({ ...message, configured: true, send: async (push) => { sent.push(push); } }), 1);
  assert.deepEqual(sent, [{ token: "token-of-phone-a", notificationId: "row9", customerId: "staff", category: "ORDER", title: "새 픽업 주문", body: "#1001" }]);
  assert.equal(await notifyStaff({ ...message, shop: "other.myshopify.com", configured: true, send: async () => assert.fail("another shop's phone") }), 0);
  // Neither a missing Firebase setup nor a failing send may break the order behind it.
  assert.equal(await notifyStaff({ ...message, db: null, configured: false }), 0);
  assert.equal(await notifyStaff({ ...message, configured: true, send: async () => { throw new Error("down"); } }), 0);
  assert.equal(await notifyStaff({ ...message, db: null, configured: true }), 0);
});

test("the staff app reads and answers the support inbox; other phones get 401", async () => {
  const { db, rows } = setup();
  const handler = createStaffHandler({ db, graphql: async () => ({ data: { nodes: [] } }) });
  const call = async (token, body) => {
    const response = await handler({ request: new Request(url, { method: body ? "POST" : "GET", body: body && new URLSearchParams(body), headers: token ? { authorization: `Bearer ${token}` } : {} }) });
    return { status: response.status, ...await response.json() };
  };
  const inquiry = (id, data) => rows.push({ id, shop, type: "SUPPORT", status: "REQUESTED", customerId: "gid://shopify/Customer/1", payload: { message: "보관 방법?", email: "a@b.de" }, ...data });
  inquiry("open");
  inquiry("guest", { customerId: null });
  inquiry("answered", { status: "REVIEWING" });
  inquiry("foreign", { shop: "other.myshopify.com" });
  rows.push({ id: "b2b", shop, type: "B2B", status: "REQUESTED", payload: {} });

  for (const body of [{ intent: "inbox" }, { intent: "inquiry", id: "open" }, { intent: "reply", id: "open", text: "안녕하세요", messageId: "m1" }, { intent: "push_token", token: "token-of-phone-a" }]) {
    assert.equal((await call(null, body)).status, 401);
    assert.equal((await call("x".repeat(43), body)).status, 401);
  }
  const { token } = await call(null, { intent: "connect", secret: await inviteDevice({ db, shop, name: "Kasse 1" }) });

  const ids = (answer) => answer.inquiries.map(({ id }) => id).sort();
  assert.deepEqual(ids(await call(token)), ["guest", "open"], "the list screen carries what waits for an answer");
  assert.deepEqual(ids(await call(token, { intent: "inbox", status: "REVIEWING" })), ["answered"]);
  assert.equal((await call(token, { intent: "inquiry", id: "open" })).inquiry.payload.message, "보관 방법?");
  for (const id of ["foreign", "b2b", "nope", "", "a b"]) assert.match((await call(token, { intent: "inquiry", id })).error, /찾을 수 없습니다/);

  const answer = await call(token, { intent: "reply", id: "open", text: " 냉장 보관하세요 ", messageId: "m1" });
  assert.deepEqual(answer.inquiry.payload.conversation.map(({ sender, text }) => [sender, text]), [["admin", "냉장 보관하세요"]]);
  assert.equal(answer.inquiry.status, "REVIEWING");
  assert.equal((await call(token, { intent: "reply", id: "open", text: "냉장 보관하세요", messageId: "m1" })).inquiry.payload.conversation.length, 1, "a repeated press sends nothing twice");
  assert.match((await call(token, { intent: "reply", id: "open", text: "  ", messageId: "m2" })).error, /비었거나/);
  assert.match((await call(token, { intent: "reply", id: "guest", text: "안녕하세요", messageId: "m3" })).error, /이메일로/);
  assert.match((await call(token, { intent: "reply", id: "foreign", text: "안녕하세요", messageId: "m4" })).error, /찾을 수 없습니다/);
  assert.equal(rows.find(({ id }) => id === "foreign").payload.conversation, undefined);

  assert.deepEqual(await call(token, { intent: "push_token", token: "token-of-phone-a" }), { status: 200, saved: true });
  assert.equal(rows.find(({ type }) => type === "STAFF_DEVICE").payload.pushToken, "token-of-phone-a");
});
