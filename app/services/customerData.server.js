import { createJoyLoyalty } from "./joyLoyalty.server.js";
import prisma from "../db.server.js";
import { offlineAdmin, forgetOfflineAdmin } from "./offlineAdmin.server.js";
import { executeGraphQLWithRetry } from "../utils/shopifyApi.js";
import { verifyCustomer, queryCustomerAccount } from "./customerApi.server.js";
import { getRestockDetailsBySku, getOdooRpc, isOdooConfigured } from "./odooClient.server.js";
import { MobileApiError } from "./mobileApi.server.js";
import { createCustomerResolver } from "./customerResources.server.js";
import { createSubscription } from "./subscriptionService.server.js";
import { issueCustomerOrderInvoice } from "./invoiceService.server.js";
import { syncOdooArrivals } from "./arrivalsSync.server.js";

export async function graphql(shop, query, variables, maxRetries, apiVersion) {
  let phase = "offline-session";
  try {
    const admin = await offlineAdmin(shop);
    phase = "admin-query";
    return await executeGraphQLWithRetry(admin, query, variables, maxRetries, apiVersion);
  } catch (error) {
    forgetOfflineAdmin(shop);
    // Log only a bounded classification; upstream messages can contain secrets.
    const detail = String(error?.message || "");
    console.error("[Customer API] Shopify failure", {
      phase,
      type: ["SessionNotFoundError", "GraphqlQueryError", "HttpResponseError", "InvalidJwtError"].includes(error?.constructor?.name) ? error.constructor.name : "OtherError",
      reason: /access denied/i.test(detail) ? "access-denied" : /invalid.*token|unauthorized/i.test(detail) ? "invalid-token" : /doesn't exist|not defined/i.test(detail) ? "invalid-field" : "unknown",
    });
    throw error;
  }
}

async function restock({ shop, variant }) {
  if (shop !== process.env.MOBILE_API_ODOO_SHOP) throw new MobileApiError(503, "NOT_CONFIGURED", "Restock service is not configured.");
  try {
    const data = await getRestockDetailsBySku(variant.sku);
    return { variantId: variant.id, ...data, isEstimate: true, source: "ODOO" };
  } catch {
    throw new MobileApiError(502, "ODOO_UNAVAILABLE", "The arrival schedule is temporarily unavailable.");
  }
}

async function issueInvoice({ shop, orderGid }) {
  return issueCustomerOrderInvoice({ shop, orderGid, adminClient: await offlineAdmin(shop) });
}

const baseResolveCustomerResource = createCustomerResolver({
  db: prisma,
  verify: verifyCustomer,
  graphql,
  customerQuery: queryCustomerAccount,
  restock,
  subscribe: createSubscription,
  loyalty: createJoyLoyalty(),
  issueInvoice,
});

const ARRIVALS_AUTO_SYNC_TTL_MS = 5 * 60 * 1000;
let lastArrivalsAutoSyncAt = 0;

export async function resolveCustomerResource(context) {
  if (context?.resource === "arrivals" && isOdooConfigured()) {
    const nowMs = Date.now();
    if (nowMs - lastArrivalsAutoSyncAt > ARRIVALS_AUTO_SYNC_TTL_MS) {
      lastArrivalsAutoSyncAt = nowMs;
      try {
        const recentCutoff = new Date(nowMs - 7 * 86400000).toISOString().slice(0, 10);
        const recent = await prisma.container.findFirst({
          where: {
            shop: context.shop,
            status: { in: ["SCHEDULED", "IN_TRANSIT"] },
            scheduledDate: { gte: recentCutoff },
          },
          select: { id: true, syncedAt: true },
          orderBy: { syncedAt: "desc" },
        });
        const isStale = !recent?.syncedAt || nowMs - new Date(recent.syncedAt).getTime() > ARRIVALS_AUTO_SYNC_TTL_MS;
        if (!recent || isStale) {
          await syncOdooArrivals({ db: prisma, shop: context.shop, rpc: await getOdooRpc() });
        }
      } catch {
        // Serve cached database arrivals if Odoo is temporarily unreachable
      }
    }
  }
  return baseResolveCustomerResource(context);
}
