import { authorizePushWorker } from "../services/mobilePushWorkerAuth.server.js";
import { customerShop } from "../services/customerApi.server.js";
import { unauthenticated } from "../shopify.server.js";
import db from "../db.server.js";
import { executeGraphQLWithRetry } from "../utils/shopifyApi.js";
import { collectCatalog } from "../services/priceCatalog.server.js";
import { savePrices } from "../services/priceTimeline.server.js";

export const loader = async ({ request }) => {
  const headers = { "Cache-Control": "private, no-store" };
  if (!authorizePushWorker(request)) return Response.json({ success: false }, { status: 401, headers });
  let stage = "session";
  try {
    const shop = customerShop();
    const { admin } = await unauthenticated.admin(shop);
    stage = "catalog";
    const start = new Date();
    const rows = await collectCatalog((query, variables) => executeGraphQLWithRetry(admin, query, variables));
    stage = "store";
    const counts = await savePrices(db, shop, rows, start);
    console.info("[Price timeline]", counts);
    return Response.json({ success: true, ...counts }, { headers });
  } catch (error) {
    const code = /^([A-Z_]{4,48})$/.test(error?.message) ? error.message : "FAILED";
    console.warn("[Price timeline]", stage, code);
    return Response.json({ success: false, stage }, { status: 503, headers });
  }
};
export const action = loader;
