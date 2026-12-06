import { authorizePushWorker } from "../services/mobilePushWorkerAuth.server.js";
import { customerShop } from "../services/customerApi.server.js";
import { unauthenticated } from "../shopify.server.js";
import { executeGraphQLWithRetry } from "../utils/shopifyApi.js";
import { syncPriceHistory } from "../services/priceHistory.server.js";

// Daily cron: records variant price changes for the "lowest price in 30 days" notice.
export const loader = async ({ request }) => {
  const headers = { "Cache-Control": "private, no-store" };
  if (!authorizePushWorker(request)) return Response.json({ success: false }, { status: 401, headers });
  try {
    const { admin } = await unauthenticated.admin(customerShop());
    const result = await syncPriceHistory({ query: (q, variables) => executeGraphQLWithRetry(admin, q, variables) });
    return Response.json({ success: true, ...result }, { headers });
  } catch (error) {
    console.warn("[Price history] Sync failed", error?.message);
    return Response.json({ success: false }, { status: 503, headers });
  }
};
export const action = loader;
