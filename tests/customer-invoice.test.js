import test from "node:test";
import assert from "node:assert/strict";
import {
  generateCustomerInvoiceToken,
  verifyCustomerInvoiceToken,
} from "../app/utils/customerInvoiceTokens.js";
import {
  assertOrderOwnership,
  createCustomerInvoiceLink,
  buildCustomerInvoiceView,
  CustomerInvoiceError,
} from "../app/services/customerInvoice.server.js";
import {
  createInvoiceDownloadTicket,
  consumeInvoiceDownloadTicket,
} from "../app/services/customerInvoiceTickets.server.js";

const TEST_SECRET = "test-secret-for-tokens";
const SHOP = "dawayo.myshopify.com";

test("customer invoice token: generates and verifies valid tokens", () => {
  const token = generateCustomerInvoiceToken(
    { orderId: "12345", shop: SHOP, customerId: "67890", ttlSeconds: 300 },
    { secret: TEST_SECRET, now: 1_000_000_000_000 },
  );
  assert.equal(typeof token, "string");
  const verified = verifyCustomerInvoiceToken(
    { orderId: "12345", shop: SHOP, token },
    { secret: TEST_SECRET, now: 1_000_000_000_000 },
  );
  assert.deepEqual(verified, { customerId: "67890" });
});

test("customer invoice token: rejects mismatched order, shop, or customer", () => {
  const token = generateCustomerInvoiceToken(
    { orderId: "12345", shop: SHOP, customerId: "67890" },
    { secret: TEST_SECRET, now: 1_000_000_000_000 },
  );
  // Different order
  assert.equal(
    verifyCustomerInvoiceToken(
      { orderId: "99999", shop: SHOP, token },
      { secret: TEST_SECRET, now: 1_000_000_000_000 },
    ),
    null,
  );
  // Different shop
  assert.equal(
    verifyCustomerInvoiceToken(
      { orderId: "12345", shop: "attacker.myshopify.com", token },
      { secret: TEST_SECRET, now: 1_000_000_000_000 },
    ),
    null,
  );
  // Tampered signature
  const tampered = token.slice(0, -4) + "0000";
  assert.equal(
    verifyCustomerInvoiceToken(
      { orderId: "12345", shop: SHOP, token: tampered },
      { secret: TEST_SECRET, now: 1_000_000_000_000 },
    ),
    null,
  );
});

test("customer invoice token: rejects expired tokens", () => {
  const token = generateCustomerInvoiceToken(
    { orderId: "12345", shop: SHOP, customerId: "67890", ttlSeconds: 60 },
    { secret: TEST_SECRET, now: 1_000_000_000_000 },
  );
  // 61 seconds later
  assert.equal(
    verifyCustomerInvoiceToken(
      { orderId: "12345", shop: SHOP, token },
      { secret: TEST_SECRET, now: 1_000_000_061_000 },
    ),
    null,
  );
});

test("ownership assertion: verifies customer owns the order via Admin API", async () => {
  const admin = {
    graphql: async () => ({
      json: async () => ({
        data: { order: { id: "gid://shopify/Order/123", customer: { id: "gid://shopify/Customer/456" } } },
      }),
    }),
  };

  await assertOrderOwnership(admin, "gid://shopify/Order/123", "gid://shopify/Customer/456");

  // Mismatched customer throws 404 NOT_FOUND (never reveal other customer's order)
  await assert.rejects(
    assertOrderOwnership(admin, "gid://shopify/Order/123", "gid://shopify/Customer/999"),
    (err) => err instanceof CustomerInvoiceError && err.status === 404,
  );
});

test("createCustomerInvoiceLink: returns pending when invoice not yet issued", async () => {
  const admin = {
    graphql: async () => ({
      json: async () => ({
        data: { order: { id: "gid://shopify/Order/123", customer: { id: "gid://shopify/Customer/456" } } },
      }),
    }),
  };
  const db = {
    inspectionRecord: {
      findFirst: async () => null,
    },
  };

  const result = await createCustomerInvoiceLink({
    sessionToken: { dest: `https://${SHOP}`, sub: "gid://shopify/Customer/456" },
    orderId: "gid://shopify/Order/123",
    appUrl: "https://process-list-beryl.vercel.app",
    getAdmin: async () => admin,
    db,
  });

  assert.deepEqual(result, { status: "pending" });
});

test("an explicit web download issues the invoice only for the verified owner", async () => {
  const options = {
    orderId: "gid://shopify/Order/123",
    appUrl: "https://process-list-beryl.vercel.app",
    db: { inspectionRecord: { findFirst: async () => null } },
    getAdmin: async () => ({
      graphql: async () => ({
        json: async () => ({ data: { order: { customer: { id: "gid://shopify/Customer/456" } } } }),
      }),
    }),
  };
  let calls = 0;
  const issueInvoice = async ({ orderGid }) => {
    calls++;
    assert.equal(orderGid, options.orderId);
    return { invoiceNumber: "RE-2026-0042", issuedAt: new Date("2026-11-30") };
  };
  const sessionToken = { dest: 'https://' + SHOP, sub: "gid://shopify/Customer/456" };
  assert.deepEqual(await createCustomerInvoiceLink({ ...options, sessionToken }), { status: "pending" });
  assert.equal((await createCustomerInvoiceLink({ ...options, sessionToken, issueInvoice })).status, "ready");
  await assert.rejects(createCustomerInvoiceLink({
    ...options, sessionToken: { ...sessionToken, sub: "gid://shopify/Customer/999" }, issueInvoice,
  }), error => error.status === 404);
  assert.equal(calls, 1);
});

test("createCustomerInvoiceLink: returns signed downloadUrl when invoice is issued", async () => {
  const issuedDate = new Date("2026-10-15T10:00:00Z");
  const admin = {
    graphql: async () => ({
      json: async () => ({
        data: { order: { id: "gid://shopify/Order/123", customer: { id: "gid://shopify/Customer/456" } } },
      }),
    }),
  };
  const db = {
    inspectionRecord: {
      findFirst: async () => ({
        invoiceNumber: "RE-2026-0042",
        invoiceIssuedAt: issuedDate,
        invoiceSnapshot: {
          order: { name: "#1042", items: [] },
          taxDisplayMode: "GROSS",
        },
      }),
    },
  };

  const result = await createCustomerInvoiceLink({
    sessionToken: { dest: `https://${SHOP}`, sub: "gid://shopify/Customer/456" },
    orderId: "gid://shopify/Order/123",
    appUrl: "https://process-list-beryl.vercel.app",
    getAdmin: async () => admin,
    db,
  });

  assert.equal(result.status, "ready");
  assert.equal(result.invoiceNumber, "RE-2026-0042");
  assert.ok(result.downloadUrl.includes("/customer-invoice/123"));
  assert.ok(result.pdfUrl.includes("/customer-invoice-pdf/123"));
  assert.ok(result.downloadUrl.includes(`shop=${SHOP}`));
  assert.ok(result.downloadUrl.includes("t="));
});

test("buildCustomerInvoiceView: strips staff-only hold/return flags and notes", () => {
  const invoice = {
    invoiceNumber: "RE-2026-0001",
    issuedAt: new Date("2026-10-10"),
    snapshot: {
      order: {
        name: "#1001",
        isCustomerHold: true,
        hasReturnRequest: true,
        note: "Internal staff note: packaging damaged",
        totalPrice: "50.00",
        items: [{ title: "Ramyun", quantity: 5 }],
      },
      taxDisplayMode: "GROSS",
      taxExemptionNote: "",
    },
  };

  const view = buildCustomerInvoiceView(invoice);
  assert.equal(view.invoice.invoiceNumber, "RE-2026-0001");
  assert.equal(view.order.totalPrice, "50.00");
  assert.equal(view.order.isCustomerHold, undefined);
  assert.equal(view.order.hasReturnRequest, undefined);
  assert.equal(view.order.note, undefined);
  assert.equal(view.order.items.length, 1);
});

test("customer-invoice extension bundles with preact/jsx-runtime (not react) and mounts s-button into DOM", async () => {
  const path = await import("node:path");
  const vm = await import("node:vm");
  const esbuild = await import("esbuild");

  const extDir = path.resolve("extensions/customer-invoice");
  const entries = [
    path.join(extDir, "src/MenuItem.jsx"),
    path.join(extDir, "src/InvoiceAction.jsx"),
    path.join(extDir, "src/OrderStatusBlock.jsx"),
  ];

  for (const entry of entries) {
    const built = await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: "cjs",
      absWorkingDir: extDir,
      external: ["@shopify/ui-extensions/preact"],
    });
    const code = built.outputFiles[0].text;
    assert.equal(
      code.includes('Symbol.for("react.element")'),
      false,
      `${path.basename(entry)} must not bundle React jsx-runtime (Preact render silently drops React elements)`,
    );
  }

  // Execute bundled MenuItem and verify Preact actually mounts <s-button> into document.body
  const menuBuilt = await esbuild.build({
    entryPoints: [path.join(extDir, "src/MenuItem.jsx")],
    bundle: true,
    write: false,
    format: "cjs",
    absWorkingDir: extDir,
    external: ["@shopify/ui-extensions/preact"],
  });

  function makeNode(tag, text = null) {
    return {
      nodeType: text !== null ? 3 : 1,
      localName: tag,
      data: text,
      style: {},
      attributes: [],
      childNodes: [],
      parentNode: null,
      get firstChild() {
        return this.childNodes[0] || null;
      },
      get nextSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? this.parentNode.childNodes[idx + 1] || null : null;
      },
      setAttribute(k, v) {
        const existing = this.attributes.find((a) => a.name === k);
        if (existing) existing.value = String(v);
        else this.attributes.push({ name: k, value: String(v) });
      },
      removeAttribute(k) {
        this.attributes = this.attributes.filter((a) => a.name !== k);
      },
      addEventListener() {},
      removeEventListener() {},
      insertBefore(node, ref) {
        node.parentNode = this;
        const idx = ref ? this.childNodes.indexOf(ref) : -1;
        if (idx >= 0) this.childNodes.splice(idx, 0, node);
        else this.childNodes.push(node);
        return node;
      },
      removeChild(node) {
        this.childNodes = this.childNodes.filter((n) => n !== node);
        node.parentNode = null;
      },
    };
  }

  const body = makeNode("body");
  const mod = { exports: {} };
  const ctx = vm.createContext({
    module: mod,
    exports: mod.exports,
    require: (id) => (id === "@shopify/ui-extensions/preact" ? {} : {}),
    shopify: { i18n: { translate: (k) => (k === "menuItem" ? "Rechnung" : k) } },
    document: {
      body,
      createElementNS: (_ns, tag) => makeNode(tag),
      createTextNode: (txt) => makeNode(null, String(txt)),
    },
    queueMicrotask,
    setTimeout,
    clearTimeout,
  });

  vm.runInContext(menuBuilt.outputFiles[0].text, ctx);
  await mod.exports.default();

  assert.equal(body.childNodes.length, 1, "MenuItem must mount one <s-button> node");
  assert.equal(body.childNodes[0].localName, "s-button");
  assert.equal(body.childNodes[0].childNodes[0].data, "Rechnung");
});

test("opaque invoice download ticket hides identifiers, expires in 2m, and prevents replay", async () => {
  const rows = new Map();
  let seq = 0;
  const db = {
    customerRequest: {
      create: async ({ data }) => {
        const rec = { id: `t_${++seq}`, updatedAt: new Date("2026-12-02T10:00:00Z"), ...structuredClone(data) };
        rows.set(rec.requestKey, rec);
        return rec;
      },
      findUnique: async ({ where }) => {
        const rec = rows.get(where.requestKey);
        return rec ? structuredClone(rec) : null;
      },
      updateMany: async ({ where, data }) => {
        for (const rec of rows.values()) {
          if (rec.id !== where.id || rec.status !== where.status) continue;
          if (where.updatedAt && +new Date(rec.updatedAt) !== +new Date(where.updatedAt)) continue;
          Object.assign(rec, structuredClone(data), { updatedAt: new Date(Date.now() + ++seq) });
          return { count: 1 };
        }
        return { count: 0 };
      },
    },
    inspectionRecord: {
      findFirst: async () => ({
        invoiceNumber: "RE-2026-10205",
        invoiceIssuedAt: new Date("2026-11-30T10:00:00Z"),
        invoiceSnapshot: { order: { name: "#36414", items: [] }, taxDisplayMode: "GROSS" },
      }),
    },
  };
  const admin = {
    graphql: async () => ({
      json: async () => ({
        data: { order: { id: "gid://shopify/Order/999001", name: "#36414", customer: { id: "gid://shopify/Customer/888002" } } },
      }),
    }),
  };

  const t0 = 1_796_200_000_000;
  const link = await createCustomerInvoiceLink({
    sessionToken: { dest: `https://${SHOP}`, sub: "gid://shopify/Customer/888002" },
    orderId: "gid://shopify/Order/999001",
    appUrl: "https://process-list-beryl.vercel.app",
    getAdmin: async () => admin,
    db,
    now: t0,
  });

  assert.equal(link.status, "ready");
  assert.equal(link.orderName, "#36414");
  assert.equal(link.expiresInSeconds, 120);
  assert.ok(link.pdfUrl.startsWith("https://process-list-beryl.vercel.app/customer-invoice-pdf/t?k="));
  assert.equal(link.pdfUrl.includes("999001"), false, "orderId must not appear in opaque URL");
  assert.equal(link.pdfUrl.includes("888002"), false, "customerId must not appear in opaque URL");
  assert.equal(link.pdfUrl.includes(SHOP), false, "shop domain must not appear in opaque URL");

  const ticket = new URL(link.pdfUrl).searchParams.get("k");
  // Raw ticket must never be stored directly in DB
  for (const [key, rec] of rows.entries()) {
    assert.equal(key.includes(ticket), false);
    assert.equal(JSON.stringify(rec).includes(ticket), false);
  }

  // First download succeeds
  const first = await consumeInvoiceDownloadTicket({ db, ticket, now: t0 + 1000 });
  assert.deepEqual(first, {
    shop: SHOP,
    orderId: "999001",
    customerId: "888002",
    invoiceNumber: "RE-2026-10205",
  });

  // Immediate browser download-manager retry within 15s succeeds once
  const retry = await consumeInvoiceDownloadTicket({ db, ticket, now: t0 + 5000 });
  assert.equal(retry.orderId, "999001");

  // Third download is permanently rejected
  assert.equal(await consumeInvoiceDownloadTicket({ db, ticket, now: t0 + 6000 }), null);

  // Separate ticket rejected after 15s grace window following first use
  const secondIssued = await createInvoiceDownloadTicket({
    db,
    shop: SHOP,
    orderId: "999001",
    customerId: "888002",
    invoiceNumber: "RE-2026-10205",
    now: t0,
  });
  assert.ok(await consumeInvoiceDownloadTicket({ db, ticket: secondIssued.ticket, now: t0 + 1000 }));
  assert.equal(await consumeInvoiceDownloadTicket({ db, ticket: secondIssued.ticket, now: t0 + 20_000 }), null);

  // Separate ticket rejected after 120s TTL
  const thirdIssued = await createInvoiceDownloadTicket({
    db,
    shop: SHOP,
    orderId: "999001",
    customerId: "888002",
    now: t0,
  });
  assert.equal(await consumeInvoiceDownloadTicket({ db, ticket: thirdIssued.ticket, now: t0 + 121_000 }), null);
});
