import prisma, { ensureDatabaseSchema } from "../db.server.js";
import { getShopAliases } from "./subscriptionService.server.js";
import {
  CUSTOMER_INVOICE_TOKEN_TTL_SECONDS,
  generateCustomerInvoiceToken,
  normalizeShopDomain,
  numericCustomerId,
  numericOrderId,
} from "../utils/customerInvoiceTokens.js";
import { createInvoiceDownloadTicket } from "./customerInvoiceTickets.server.js";

export class CustomerInvoiceError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const ORDER_OWNERSHIP_QUERY = `#graphql
  query CustomerInvoiceOwnership($id: ID!) {
    order(id: $id) {
      id
      name
      customer { id }
    }
  }
`;

/**
 * Confirms via the Admin API that the order exists in this shop and belongs to the
 * authenticated customer. Any mismatch is reported as NOT_FOUND so the endpoint
 * never reveals whether someone else's order ID exists.
 */
export async function assertOrderOwnership(admin, orderGid, customerGid) {
  const response = await admin.graphql(ORDER_OWNERSHIP_QUERY, { variables: { id: orderGid } });
  const json = await response.json();
  if (json.errors?.length) throw new CustomerInvoiceError(502, "SHOPIFY_UNAVAILABLE", "Order lookup failed.");
  const ownerId = json.data?.order?.customer?.id;
  if (!ownerId || ownerId !== customerGid) {
    throw new CustomerInvoiceError(404, "NOT_FOUND", "Order not found.");
  }
  return { orderName: typeof json.data?.order?.name === "string" ? json.data.order.name : "" };
}

/**
 * Reads the issued, immutable invoice before any explicit request to issue one.
 */
export async function findIssuedInvoice({ shop, orderGid }, db = prisma) {
  const query = () =>
    db.inspectionRecord.findFirst({
      // Same matching as the app's invoice lookup: shop aliases and either ID form.
      where: { orderId: { in: [orderGid, String(orderGid).split("/").pop()] }, shop: { in: getShopAliases(shop) }, invoiceNumber: { not: null } },
      select: { invoiceNumber: true, invoiceIssuedAt: true, invoiceSnapshot: true },
    });

  let record;
  try {
    record = await query();
  } catch (error) {
    if (db !== prisma) throw error;
    await ensureDatabaseSchema();
    record = await query();
  }
  if (!record?.invoiceNumber || !record.invoiceSnapshot?.order) return null;
  return { invoiceNumber: record.invoiceNumber, issuedAt: record.invoiceIssuedAt, snapshot: record.invoiceSnapshot };
}

/**
 * Resolves the invoice status for the extension and, when available, returns a
 * short-lived download URL (preferring opaque server-side single-use tickets).
 */
export async function createCustomerInvoiceLink({
  sessionToken,
  orderId,
  appUrl = process.env.SHOPIFY_APP_URL,
  getAdmin,
  db = prisma,
  issueInvoice,
  now = Date.now(),
}) {
  const shop = normalizeShopDomain(sessionToken?.dest);
  if (!shop) throw new CustomerInvoiceError(401, "UNAUTHORIZED", "Invalid session.");

  const customerNumeric = numericCustomerId(sessionToken?.sub);
  if (!customerNumeric) throw new CustomerInvoiceError(401, "LOGIN_REQUIRED", "Please sign in again.");
  const customerGid = `gid://shopify/Customer/${customerNumeric}`;

  const orderNumeric = numericOrderId(orderId);
  if (!orderNumeric) throw new CustomerInvoiceError(400, "INVALID_ORDER", "Invalid order.");
  const orderGid = `gid://shopify/Order/${orderNumeric}`;

  const admin = await getAdmin(shop);
  // Run ownership verification and invoice read concurrently; if ownership fails, Promise.all rejects before returning any invoice data.
  const [ownership, storedInvoice] = await Promise.all([
    assertOrderOwnership(admin, orderGid, customerGid),
    findIssuedInvoice({ shop, orderGid }, db),
  ]);

  const invoice = storedInvoice || await issueInvoice?.({ shop, orderGid, adminClient: admin }, db);
  if (!invoice) {
    return ownership?.orderName ? { status: "pending", orderName: ownership.orderName } : { status: "pending" };
  }

  let base;
  try {
    base = new URL(appUrl);
    if (base.protocol !== "https:" && base.hostname !== "localhost") throw new Error();
  } catch {
    throw new CustomerInvoiceError(503, "NOT_CONFIGURED", "Invoice downloads are not configured.");
  }

  const orderName = invoice.snapshot?.order?.name || ownership?.orderName || "";
  const token = generateCustomerInvoiceToken({ orderId: orderNumeric, shop, customerId: customerNumeric }, { now });
  const url = new URL(`/customer-invoice/${orderNumeric}`, base);
  url.searchParams.set("shop", shop);
  url.searchParams.set("t", token);

  let pdfHref;
  let expiresInSeconds = CUSTOMER_INVOICE_TOKEN_TTL_SECONDS;
  if (typeof db?.customerRequest?.create === "function") {
    try {
      const issuedTicket = await createInvoiceDownloadTicket({
        db,
        shop,
        orderId: orderNumeric,
        customerId: customerNumeric,
        invoiceNumber: invoice.invoiceNumber,
        now,
      });
      const opaqueUrl = new URL("/customer-invoice-pdf/t", base);
      opaqueUrl.searchParams.set("k", issuedTicket.ticket);
      pdfHref = opaqueUrl.href;
      expiresInSeconds = issuedTicket.expiresInSeconds;
    } catch {
      // Fallback safely to signed HMAC URL if ticket table write is temporarily unavailable.
    }
  }
  if (!pdfHref) {
    const legacyPdfUrl = new URL(`/customer-invoice-pdf/${orderNumeric}`, base);
    legacyPdfUrl.searchParams.set("shop", shop);
    legacyPdfUrl.searchParams.set("t", token);
    pdfHref = legacyPdfUrl.href;
  }

  return {
    status: "ready",
    orderName,
    invoiceNumber: invoice.invoiceNumber,
    issuedAt: invoice.issuedAt instanceof Date ? invoice.issuedAt.toISOString() : invoice.issuedAt,
    expiresInSeconds,
    downloadUrl: url.href,
    pdfUrl: pdfHref,
  };
}

/**
 * Builds the read-only customer view from the frozen snapshot only. No live order
 * data, staff notes or internal flags (hold/return banners) are ever merged in.
 */
export function buildCustomerInvoiceView(invoice) {
  const snapshot = invoice?.snapshot;
  if (!snapshot?.order) return null;
  const order = { ...snapshot.order };
  for (const internal of ["isCustomerHold", "hasReturnRequest", "note"]) delete order[internal];
  return {
    order: { ...order, items: Array.isArray(order.items) ? order.items : [] },
    invoice: { invoiceNumber: invoice.invoiceNumber, issuedAt: invoice.issuedAt },
    taxDisplayMode: snapshot.taxDisplayMode === "NET" ? "NET" : "GROSS",
    taxExemptionNote: typeof snapshot.taxExemptionNote === "string" ? snapshot.taxExemptionNote : "",
  };
}
