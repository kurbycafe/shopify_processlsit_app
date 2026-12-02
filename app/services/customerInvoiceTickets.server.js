import { createHash, randomBytes } from "node:crypto";
import { normalizeShopDomain, numericCustomerId, numericOrderId } from "../utils/customerInvoiceTokens.js";

export const INVOICE_TICKET_TTL_SECONDS = 120;
export const INVOICE_TICKET_TTL_MS = INVOICE_TICKET_TTL_SECONDS * 1000;
const TICKET_RETRY_WINDOW_MS = 15 * 1000;
const TICKET_MAX_USES = 2;
const TICKET_TYPE = "INVOICE_DOWNLOAD_TICKET";
const TICKET_PATTERN = /^[A-Za-z0-9_-]{32,80}$/;

function hashTicket(ticket) {
  return createHash("sha256").update(String(ticket)).digest("hex");
}

function ticketKey(ticket) {
  return `invdl:${hashTicket(ticket)}`;
}

/**
 * Issues a cryptographically random 256-bit opaque download ticket stored only
 * as a SHA-256 hash in PostgreSQL. No orderId, customerId, or shop appears in the URL.
 */
export async function createInvoiceDownloadTicket({
  db,
  shop,
  orderId,
  customerId,
  invoiceNumber = null,
  now = Date.now(),
}) {
  const cleanShop = normalizeShopDomain(shop);
  const cleanOrder = numericOrderId(orderId);
  const cleanCustomer = numericCustomerId(customerId);
  if (!cleanShop || !cleanOrder || !cleanCustomer) {
    throw new Error("Valid shop, orderId, and customerId are required for invoice download ticket.");
  }

  const ticket = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now + INVOICE_TICKET_TTL_MS).toISOString();
  const requestKey = ticketKey(ticket);

  await db.customerRequest.create({
    data: {
      shop: cleanShop,
      customerId: `gid://shopify/Customer/${cleanCustomer}`,
      orderId: `gid://shopify/Order/${cleanOrder}`,
      type: TICKET_TYPE,
      requestKey,
      status: "ACTIVE",
      payload: {
        shop: cleanShop,
        orderId: cleanOrder,
        customerId: cleanCustomer,
        invoiceNumber: invoiceNumber || null,
        expiresAt,
        uses: 0,
        firstUsedAt: null,
      },
    },
  });

  // Opportunistic cleanup of old tickets so the table never grows unbounded.
  if (typeof db.customerRequest.deleteMany === "function" && Math.random() < 0.05) {
    void db.customerRequest
      .deleteMany({
        where: {
          type: TICKET_TYPE,
          createdAt: { lt: new Date(now - 30 * 60 * 1000) },
        },
      })
      .catch(() => {});
  }

  return { ticket, expiresAt, expiresInSeconds: INVOICE_TICKET_TTL_SECONDS };
}

/**
 * Atomically verifies and consumes an opaque download ticket.
 * Allows at most one immediate retry within 15s (for mobile browser download managers),
 * then permanently invalidates the ticket.
 */
export async function consumeInvoiceDownloadTicket({ db, ticket, now = Date.now() }) {
  if (typeof ticket !== "string" || !TICKET_PATTERN.test(ticket)) return null;
  const requestKey = ticketKey(ticket);
  const row = await db.customerRequest.findUnique({ where: { requestKey } });
  if (!row || row.type !== TICKET_TYPE || row.status !== "ACTIVE") return null;

  const payload = row.payload && typeof row.payload === "object" ? row.payload : null;
  const expiresAtMs = payload?.expiresAt ? Date.parse(payload.expiresAt) : 0;
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
    await db.customerRequest
      .updateMany({ where: { id: row.id, status: "ACTIVE" }, data: { status: "EXPIRED" } })
      .catch(() => {});
    return null;
  }

  const uses = Number(payload.uses || 0);
  const firstUsedMs = payload.firstUsedAt ? Date.parse(payload.firstUsedAt) : null;
  if (uses >= TICKET_MAX_USES) return null;
  if (uses >= 1 && (!Number.isFinite(firstUsedMs) || now - firstUsedMs > TICKET_RETRY_WINDOW_MS)) {
    await db.customerRequest
      .updateMany({ where: { id: row.id, status: "ACTIVE" }, data: { status: "USED" } })
      .catch(() => {});
    return null;
  }

  const nextUses = uses + 1;
  const nextPayload = {
    ...payload,
    uses: nextUses,
    firstUsedAt: payload.firstUsedAt || new Date(now).toISOString(),
  };
  const nextStatus = nextUses >= TICKET_MAX_USES ? "USED" : "ACTIVE";

  const updated = await db.customerRequest.updateMany({
    where: { id: row.id, status: "ACTIVE", updatedAt: row.updatedAt },
    data: { status: nextStatus, payload: nextPayload },
  });
  if (updated.count !== 1) return null;

  const shop = normalizeShopDomain(payload.shop || row.shop);
  const orderId = numericOrderId(payload.orderId || row.orderId);
  const customerId = numericCustomerId(payload.customerId || row.customerId);
  if (!shop || !orderId || !customerId) return null;

  return {
    shop,
    orderId,
    customerId,
    invoiceNumber: payload.invoiceNumber || null,
  };
}
