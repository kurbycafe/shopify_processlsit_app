import prisma from "../app/db.server.js";
import { findIssuedInvoice, buildCustomerInvoiceView } from "../app/services/customerInvoice.server.js";
import { consumeInvoiceDownloadTicket } from "../app/services/customerInvoiceTickets.server.js";
import { renderInvoicePdf } from "../app/services/invoicePdf.server.js";
import { enforceRateLimit } from "../app/services/rateLimit.server.js";
import { MobileApiError } from "../app/services/mobileApi.server.js";
import { normalizeShopDomain, numericOrderId, verifyCustomerInvoiceToken } from "../app/utils/customerInvoiceTokens.js";

// Renders the issued Rechnung directly as a PDF using pdf-lib + Pretendard font subsetting
// (~150-350ms, no 70MB headless Chromium launch or loopback HTTP round-trip).
// Supports both opaque single-use 2-minute tickets (?k=...) and legacy HMAC links for the mobile app.
const SECURITY_HEADERS = {
  "Cache-Control": "private, no-store, no-cache, must-revalidate, max-age=0",
  Pragma: "no-cache",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "Cross-Origin-Resource-Policy": "same-origin",
};

function send(res, status, body, headers = {}) {
  res.statusCode = status;
  for (const [name, value] of Object.entries({ ...SECURITY_HEADERS, ...headers })) res.setHeader(name, value);
  res.end(body);
}

function makeRequestShim(req) {
  return {
    headers: {
      get(name) {
        const value = req.headers?.[String(name).toLowerCase()];
        return Array.isArray(value) ? value[0] : value ?? null;
      },
    },
  };
}

export default async function handler(req, res) {
  const text = { "Content-Type": "text/plain; charset=utf-8" };

  if (req.method !== "GET") {
    return send(res, 405, "Method Not Allowed.", { ...text, Allow: "GET" });
  }

  try {
    await enforceRateLimit({
      db: prisma,
      request: makeRequestShim(req),
      bucket: "invoice-pdf-download",
      limit: 30,
    });
  } catch (error) {
    if (error instanceof MobileApiError && error.status === 429) {
      return send(res, 429, "Zu viele Anfragen. Bitte versuchen Sie es später erneut.", {
        ...text,
        "Retry-After": String(error.retryAfter || 60),
      });
    }
  }

  const url = new URL(req.url, `https://${req.headers.host || "localhost"}`);
  const opaqueTicket = url.searchParams.get("k");

  let orderNumeric = null;
  let shop = null;

  if (opaqueTicket) {
    const claim = await consumeInvoiceDownloadTicket({ db: prisma, ticket: opaqueTicket });
    if (!claim) {
      return send(
        res,
        403,
        "Dieser Download-Link ist abgelaufen oder wurde bereits verwendet. Bitte laden Sie die Rechnung erneut über Ihr Kundenkonto herunter.",
        text,
      );
    }
    orderNumeric = claim.orderId;
    shop = claim.shop;
  } else {
    orderNumeric = numericOrderId(url.searchParams.get("orderId"));
    shop = normalizeShopDomain(url.searchParams.get("shop"));
    const token = url.searchParams.get("t");
    if (!orderNumeric || !shop || !token) return send(res, 400, "Invalid link.", text);
    if (!verifyCustomerInvoiceToken({ orderId: orderNumeric, shop, token })) {
      return send(res, 403, "Dieser Link ist abgelaufen oder ungültig.", text);
    }
  }

  const invoice = await findIssuedInvoice({ shop, orderGid: `gid://shopify/Order/${orderNumeric}` }, prisma);
  const view = buildCustomerInvoiceView(invoice);
  if (!view) return send(res, 404, "Not found.", text);

  try {
    const bytes = await renderInvoicePdf(view);
    const fileName = `Rechnung-${String(view.invoice.invoiceNumber || orderNumeric).replace(/[^A-Za-z0-9_-]/g, "_")}.pdf`;
    return send(res, 200, Buffer.from(bytes), {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${fileName}"`,
    });
  } catch {
    console.error("[Customer invoice] PDF rendering failed");
    return send(res, 500, "Die Rechnung konnte nicht erstellt werden.", text);
  }
}
