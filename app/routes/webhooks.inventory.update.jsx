import db from "../db.server.js";
import { queueRestockPush } from "../services/mobileNotificationEvents.server.js";
import { dispatchMobileNotifications } from "../services/mobileNotificationQueue.server.js";
import { authenticate, unauthenticated } from "../shopify.server";
import { notifyPendingSubscribersForVariant } from "../services/subscriptionService.server.js";

export const action = async ({ request }) => {
  const { shop, topic, payload } = await authenticate.webhook(request);

  const cleanShop = String(shop || "").toLowerCase().trim();
  const available = payload?.available;
  const inventoryItemId = payload?.inventory_item_id;

  // Only proceed if inventory became positive (instock)
  if (typeof available === "number" && available > 0 && inventoryItemId) {
    try {
      const { admin } = await unauthenticated.admin(cleanShop);
      if (!admin) {
        console.warn(`[Webhook ${topic}] Cannot get offline admin client for shop: ${cleanShop}`);
        return new Response(null, { status: 503 });
      }

      // 1. Resolve variant and product information from inventoryItemId
      const gId = `gid://shopify/InventoryItem/${inventoryItemId}`;
      const response = await admin.graphql(
        `#graphql
        query getVariantByInventoryItem($id: ID!) {
          inventoryItem(id: $id) {
            id
            variant {
              id
              title
              sku
              product {
                id
                title
                handle
              }
            }
          }
        }`,
        { variables: { id: gId } }
      );

      const json = await response.json();
      if (json.errors?.length) throw new Error(json.errors.map(error => error.message).join(", "));
      const variant = json.data?.inventoryItem?.variant;

      if (!variant) {
        return new Response(null, { status: 200 });
      }

      const variantGid = variant.id;
      const productTitle = variant.product?.title || "상품";
      const variantTitle = variant.title !== "Default Title" ? variant.title : "";
      const productHandle = variant.product?.handle || "";
      const productUrl = productHandle
        ? `https://${cleanShop}/products/${productHandle}`
        : `https://${cleanShop}`;
      const sku = variant.sku || null;

      // 1. Atomically notify subscribers according to the shop's restock wave policy
      const result = await notifyPendingSubscribersForVariant({
        shop: cleanShop,
        variantId: variantGid,
        productTitle,
        variantTitle,
        productUrl,
        sku,
        availableQuantity: available,
        dispatchDate: new Date(),
      });

      let mobileFailed = false;
      if (!result?.skippedByThreshold) {
        try {
          const rawVariantId = String(variantGid).replace(/^gid:\/\/shopify\/ProductVariant\//, "");
          const variantIds = [...new Set([variantGid, rawVariantId])];
          for (const variantId of variantIds) {
            const mobile = await queueRestockPush({ db, shop: cleanShop, variantId, productId: variant.product?.id || null, productTitle });
            mobileFailed = mobileFailed || Boolean(mobile?.more);
          }
          if (typeof dispatchMobileNotifications === "function") {
            await dispatchMobileNotifications({ db, shop: cleanShop, limit: 20 }).catch(() => {});
          }
        } catch { mobileFailed = true; }
      }
      if (!result.success || mobileFailed) return new Response(null, { status: 503 });

      if (result.total > 0 || result.skippedByThreshold) {
        console.log(
          `[Webhook ${topic}] Stock=${available}, Notified=${result.sent}/${result.total}, Remaining=${result.remainingPending ?? 0}, Skipped=${Boolean(result.skippedByThreshold)} for ${productTitle} (${cleanShop})`
        );
      }
    } catch (err) {
      console.error(`[Webhook ${topic}] Error processing inventory update:`, err.message);
      return new Response(null, { status: 503 });
    }
  }

  return new Response(null, { status: 200 });
};
