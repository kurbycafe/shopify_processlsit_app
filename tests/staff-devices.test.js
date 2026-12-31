import test from "node:test";
import assert from "node:assert/strict";
import { connectDevice, findDevice, inviteDevice, listDevices, removeDevice } from "../app/services/staffDevices.server.js";
import { createStaffHandler } from "../app/services/staffApi.server.js";

const shop = "store.myshopify.com";

function setup() {
  const rows = [];
  const matches = (row, where) => Object.entries(where).every(([key, value]) => value?.gte ? row[key] >= value.gte : row[key] === value);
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
  assert.deepEqual(await findDevice({ db, request: requestWith(token) }), { shop, name: "Kasse 1" });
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
