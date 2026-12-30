import { hotDealPriceChange } from "../utils/hotDealPrice.js";
import { ALLOWED_CATEGORY_ICONS } from "../components/appManagement/shared.jsx";
import {
  DEFAULT_BRANDS,
  bumpStorefrontVersion,
  normalizeCategoryRules,
  normalizeGroupBuyingInput,
  parseExtendedSettings,
  resetStorefrontToDefaults,
  resolveCanonicalShop,
} from "./mobileStorefront.server.js";
import { authenticate } from "../shopify.server.js";
import prisma, { ensureDatabaseSchema } from "../db.server.js";
import { saveStorefrontConfig } from "./productTemperatures.server.js";
import { createAppFeatureRequest } from "./appFeatureRequests.server.js";
import { parsePickupForm } from "../utils/pickupSlots.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import { executeGraphQLWithRetry } from "../utils/shopifyApi.js";

// Server action of the app management screen (moved out of app.app-management.jsx).
/* ============================================================================
 * SERVER LOADER & ACTION
 * ============================================================================ */

// Current Shopify prices of linked group-buy variants. The stored regularPrice
// is only a snapshot from when the product was linked and can be stale.
export async function loadLiveVariantPrices(admin, campaigns) {
  const ids = [
    ...new Set(
      (campaigns || [])
        .map((g) => g?.variantId)
        .filter((id) =>
          String(id || "").startsWith("gid://shopify/ProductVariant/"),
        ),
    ),
  ];
  if (!ids.length) return {};
  try {
    const batches = [];
    for (let i = 0; i < ids.length; i += 250) {
      batches.push(ids.slice(i, i + 250));
    }
    const query = `#graphql
      query GroupBuyVariantPrices($ids: [ID!]!) {
        nodes(ids: $ids) { ... on ProductVariant { id price compareAtPrice } }
      }`;
    const pages = await mapWithConcurrency(batches, 3, (batch) =>
      executeGraphQLWithRetry(admin, query, { ids: batch })
    );
    const entries = [];
    for (const json of pages) {
      for (const n of json?.data?.nodes || []) {
        if (!n?.id) continue;
        entries.push([
          n.id,
          {
            price: Number(n.price),
            compareAtPrice:
              n.compareAtPrice == null ? null : Number(n.compareAtPrice),
          },
        ]);
      }
    }
    return Object.fromEntries(entries);
  } catch (error) {
    console.error(
      "[app.app-management] Live variant price lookup failed",
      error?.message,
    );
    return {};
  }
}

// Applies a hot deal start/stop to the Shopify variant price (see hotDealPriceChange).
async function syncHotDealPrice(admin, { productId, variantId, active, basePrice, salePrice }) {
  if (!admin?.graphql || !productId || !variantId || String(variantId).endsWith("/0")) {
    return { ok: false, note: " (Shopify 상품 옵션이 연결되지 않아 판매가를 바꾸지 못했습니다.)" };
  }
  const live = (await loadLiveVariantPrices(admin, [{ variantId }]))[variantId];
  const change = hotDealPriceChange({ active, basePrice, salePrice, live });
  if (change === null) return { ok: true };
  if (change.error) return { ok: false, note: ` (${change.error})` };
  try {
    const res = await admin.graphql(
      `#graphql
      mutation SyncHotDealPrice($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
        productVariantsBulkUpdate(productId: $productId, variants: $variants) {
          userErrors { field message }
        }
      }`,
      { variables: { productId, variants: [{ id: variantId, price: change.price, compareAtPrice: change.compareAtPrice }] } },
    );
    const json = await res.json();
    const userErrors = json?.data?.productVariantsBulkUpdate?.userErrors || [];
    if (userErrors.length) return { ok: false, note: ` (Shopify 가격 반영 오류: ${userErrors[0].message})` };
    return { ok: true };
  } catch (err) {
    return { ok: false, note: ` (Shopify API 통신 오류: ${err.message})` };
  }
}

async function syncGroupBuyingDiscountCodes(admin, campaigns) {
  if (!admin?.graphql || !Array.isArray(campaigns)) return;
  const eligible = campaigns.filter(
    (campaign) =>
      campaign && campaign.isActive !== false && campaign.productId && Number(campaign.discountAmount) > 0
  );
  if (!eligible.length) return;

  await mapWithConcurrency(eligible, 3, async (campaign) => {
    if (!campaign.discountCode) {
      campaign.discountCode = `GB-${String(campaign.id || "DEAL").toUpperCase().replace(/[^A-Z0-9]/g, "")}`;
    }
    try {
      const lookupJson = await executeGraphQLWithRetry(
        admin,
        `#graphql
        query FindGroupBuyCode($code: String!) {
          codeDiscountNodeByCode(code: $code) {
            id
          }
        }`,
        { code: campaign.discountCode },
      );
      const existingId = lookupJson?.data?.codeDiscountNodeByCode?.id || null;
      const basicCodeDiscount = {
        title: campaign.discountCode,
        code: campaign.discountCode,
        startsAt: new Date(Date.now() - 60000).toISOString(),
        endsAt: campaign.endsAt || null,
        customerSelection: { all: true },
        customerGets: {
          value: {
            discountAmount: {
              amount: Number(campaign.discountAmount).toFixed(2),
              appliesOnEachItem: false,
            },
          },
          items: {
            products: { productsToAdd: [campaign.productId] },
          },
        },
        minimumRequirement: {
          quantity: {
            greaterThanOrEqualToQuantity: String(campaign.bundleQuantity || 1),
          },
        },
        appliesOncePerCustomer: false,
        combinesWith: {
          orderDiscounts: true,
          productDiscounts: true,
          shippingDiscounts: true,
        },
      };
      if (existingId) {
        await executeGraphQLWithRetry(
          admin,
          `#graphql
          mutation UpdateGroupBuyDiscount($id: ID!, $basicCodeDiscount: DiscountCodeBasicInput!) {
            discountCodeBasicUpdate(id: $id, basicCodeDiscount: $basicCodeDiscount) {
              userErrors { field message }
            }
          }`,
          { id: existingId, basicCodeDiscount },
        );
      } else {
        await executeGraphQLWithRetry(
          admin,
          `#graphql
          mutation CreateGroupBuyDiscount($basicCodeDiscount: DiscountCodeBasicInput!) {
            discountCodeBasicCreate(basicCodeDiscount: $basicCodeDiscount) {
              userErrors { field message }
            }
          }`,
          { basicCodeDiscount },
        );
      }
    } catch (err) {
      console.warn("[GroupBuy] Failed to sync Shopify discount code:", campaign.discountCode, err?.message);
    }
  });
}

export async function appManagementAction({ request }) {
  const { session, admin } = await authenticate.admin(request);
  const shop = resolveCanonicalShop(session.shop);
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");

  try {
    if (intent === "create_app_feature_request") {
      await ensureDatabaseSchema();
      return await createAppFeatureRequest({
        db: prisma,
        shop: session.shop,
        session,
        admin,
        kind: formData.get("kind"),
        content: formData.get("content"),
      });
    }

    if (intent === "publish_now") {
      await bumpStorefrontVersion(shop);
      return {
        success: true,
        message: "저장된 설정을 앱에 반영했습니다.",
      };
    }

    if (intent === "reset_defaults") {
      await resetStorefrontToDefaults(shop);
      return {
        success: true,
        message:
          "배송 안내와 표시 옵션을 기본값으로 되돌렸습니다. 운영 데이터는 유지됩니다.",
        intent: "reset_defaults",
      };
    }

    if (intent === "search_shopify_products") {
      const query = String(formData.get("query") || "").trim();
      const response = await admin.graphql(
        `#graphql
        query SearchProductsForMobileDeals($query: String!) {
          products(first: 25, query: $query) {
            edges {
              node {
                id
                title
                vendor
                featuredImage {
                  url
                }
                deTrans: translations(locale: "de") {
                  key
                  value
                }
                enTrans: translations(locale: "en") {
                  key
                  value
                }
                variants(first: 5) {
                  edges {
                    node {
                      id
                      title
                      price
                      compareAtPrice
                      sku
                    }
                  }
                }
              }
            }
          }
        }`,
        { variables: { query: query || "status:active" } },
      );
      const result = await response.json();
      const products = (result?.data?.products?.edges || []).map(({ node }) => {
        const firstVariant = node.variants?.edges?.[0]?.node;
        const deTitle =
          (node.deTrans || []).find((t) => t.key === "title")?.value || "";
        const enTitle =
          (node.enTrans || []).find((t) => t.key === "title")?.value || "";
        return {
          productId: node.id,
          variantId: firstVariant?.id || node.id,
          title: node.title,
          titleDe: deTitle || node.title,
          titleEn: enTitle || node.title,
          vendor: node.vendor || "",
          imageUrl: node.featuredImage?.url || "",
          price: Number(firstVariant?.price || 0),
          compareAtPrice: Number(
            firstVariant?.compareAtPrice || firstVariant?.price || 0,
          ),
          sku: firstVariant?.sku || "",
        };
      });
      return { success: true, searchedProducts: products };
    }

    if (intent === "preview_auto_filter") {
      const targetType = String(formData.get("targetType") || "").trim();
      let query = "status:active";

      if (targetType === "brand") {
        const filter = String(formData.get("filter") || "").trim();
        const nameKo = String(formData.get("nameKo") || "").trim();
        const nameEn = String(formData.get("nameEn") || "").trim();
        const terms = [
          ...new Set(
            [filter, nameKo, nameEn]
              .filter(Boolean)
              .map((s) => s.replace(/['"*]/g, "")),
          ),
        ];
        if (terms.length > 0) {
          const clauses = terms
            .map((t) => `(vendor:*${t}* OR title:*${t}*)`)
            .join(" OR ");
          query = `status:active AND (${clauses})`;
        }
      } else if (targetType === "category") {
        const categoryKey = String(formData.get("categoryKey") || "")
          .toLowerCase()
          .trim();
        const nameKo = String(formData.get("nameKo") || "").trim();
        const categoryTermsMap = {
          ramyun: ["라면", "ramyun", "ramen"],
          ramen: ["라면", "ramyun", "ramen"],
          kimchi: ["김치", "kimchi", "반찬"],
          frozen: ["냉동", "만두", "frozen"],
          snack: ["과자", "스낵", "snack"],
          snacks: ["과자", "스낵", "snack"],
          sauce: ["장류", "소스", "양념", "간장", "고추장", "된장", "쌈장"],
          mealkit: ["밀키트", "mealkit"],
          drink: ["음료", "주류", "drink"],
          drinks: ["음료", "주류", "drink"],
          coffee: ["커피", "차", "coffee", "tea"],
        };
        const terms =
          categoryTermsMap[categoryKey] ||
          (nameKo ? [nameKo.replace(/['"*]/g, "")] : []);
        if (terms.length > 0) {
          const clauses = terms.map((t) => `title:*${t}*`).join(" OR ");
          query = `status:active AND (${clauses})`;
        }
      }

      const response = await admin.graphql(
        `#graphql
        query PreviewAutoFilterProducts($query: String!) {
          products(first: 50, query: $query) {
            edges {
              node {
                id
                title
                vendor
                featuredImage {
                  url
                }
                variants(first: 1) {
                  edges {
                    node {
                      id
                      title
                      price
                      compareAtPrice
                      sku
                    }
                  }
                }
              }
            }
          }
        }`,
        { variables: { query } },
      );
      const result = await response.json();
      const products = (result?.data?.products?.edges || []).map(({ node }) => {
        const firstVariant = node.variants?.edges?.[0]?.node;
        return {
          productId: node.id,
          variantId: firstVariant?.id || node.id,
          title: node.title,
          vendor: node.vendor || "",
          imageUrl: node.featuredImage?.url || "",
          price: Number(firstVariant?.price || 0),
          compareAtPrice: Number(
            firstVariant?.compareAtPrice || firstVariant?.price || 0,
          ),
          sku: firstVariant?.sku || "",
        };
      });
      return {
        success: true,
        autoFilteredProducts: products,
        queryUsed: query,
      };
    }

    if (intent === "save_banner") {
      const bannerId = String(formData.get("bannerId") || "").trim();
      const data = {
        shop,
        sortOrder: Number(formData.get("sortOrder") || 1),
        isActive: formData.get("isActive") === "true",
        tagKo: String(formData.get("tagKo") || "주간 특가").trim(),
        tagDe: String(formData.get("tagDe") || "").trim() || null,
        tagEn: String(formData.get("tagEn") || "").trim() || null,
        titleKo: String(formData.get("titleKo") || "").trim(),
        titleDe: String(formData.get("titleDe") || "").trim() || null,
        titleEn: String(formData.get("titleEn") || "").trim() || null,
        subKo: String(formData.get("subKo") || "").trim() || null,
        subDe: String(formData.get("subDe") || "").trim() || null,
        subEn: String(formData.get("subEn") || "").trim() || null,
        badgeKo: String(formData.get("badgeKo") || "").trim() || null,
        badgeDe: String(formData.get("badgeDe") || "").trim() || null,
        badgeEn: String(formData.get("badgeEn") || "").trim() || null,
        ctaKo: String(formData.get("ctaKo") || "자세히 보기").trim(),
        ctaDe: String(formData.get("ctaDe") || "").trim() || null,
        ctaEn: String(formData.get("ctaEn") || "").trim() || null,
        linkType: String(formData.get("linkType") || "TAB").trim(),
        linkValue: String(formData.get("linkValue") || "deals").trim(),
        imageUrl: String(formData.get("imageUrl") || "").trim(),
        bgGradient: String(
          formData.get("bgGradient") ||
          "linear-gradient(135deg, #E30613 0%, #B8000B 100%)",
        ).trim(),
      };

      if (!data.titleKo || !data.imageUrl) {
        return {
          success: false,
          message: "배너 한국어 제목과 이미지 URL은 필수 입력 사항입니다.",
        };
      }

      if (bannerId) {
        const updated = await prisma.mobileBanner.updateMany({
          where: { id: bannerId, shop },
          data,
        });
        if (updated.count === 0) {
          return {
            success: false,
            message: "수정할 배너를 찾을 수 없거나 변경 권한이 없습니다.",
          };
        }
      } else {
        await prisma.mobileBanner.create({ data });
      }

      await bumpStorefrontVersion(shop);
      return {
        success: true,
        message: "홈 배너가 저장되었습니다.",
      };
    }

    if (intent === "delete_banner") {
      const bannerId = String(formData.get("bannerId") || "").trim();
      const totalCount = await prisma.mobileBanner.count({ where: { shop } });
      if (totalCount <= 1) {
        return {
          success: false,
          message:
            "안전 가드: 모바일 앱 메인 화면 보호를 위해 최소 1개 이상의 배너는 유지되어야 합니다.",
        };
      }
      const deleted = await prisma.mobileBanner.deleteMany({
        where: { id: bannerId, shop },
      });
      if (deleted.count === 0) {
        return {
          success: false,
          message: "삭제할 배너를 찾을 수 없거나 권한이 없습니다.",
        };
      }
      await bumpStorefrontVersion(shop);
      return {
        success: true,
        message: "배너가 삭제되었습니다.",
      };
    }

    if (intent === "toggle_banner") {
      const bannerId = String(formData.get("bannerId") || "").trim();
      const nextActive = formData.get("isActive") === "true";
      if (!nextActive) {
        const activeCount = await prisma.mobileBanner.count({
          where: { shop, isActive: true },
        });
        if (activeCount <= 1) {
          return {
            success: false,
            message: "안전 가드: 최소 1개 이상의 활성 배너가 필요합니다.",
          };
        }
      }
      const toggled = await prisma.mobileBanner.updateMany({
        where: { id: bannerId, shop },
        data: { isActive: nextActive },
      });
      if (toggled.count === 0) {
        return {
          success: false,
          message: "배너를 찾을 수 없거나 권한이 없습니다.",
        };
      }
      await bumpStorefrontVersion(shop);
      return {
        success: true,
        message: "배너 노출 상태가 변경되었습니다.",
      };
    }

    if (intent === "save_hot_deal") {
      const dealId = String(formData.get("dealId") || "").trim();
      const basePrice = Math.max(0.01, Number(formData.get("basePrice") || 0));
      const salePrice = Math.max(0.01, Number(formData.get("salePrice") || 0));
      const manualDiscount = Number(formData.get("discountRate") || 0);
      const computedDiscount =
        basePrice > salePrice && basePrice > 0
          ? Math.round(((basePrice - salePrice) / basePrice) * 100)
          : manualDiscount > 0
            ? manualDiscount
            : 0;

      const productId = String(formData.get("productId") || "").trim();
      const variantId = String(formData.get("variantId") || "").trim();
      if (!productId || productId.endsWith("/0")) {
        return {
          success: false,
          message: "유효한 Shopify 상품을 검색하여 선택해주세요.",
        };
      }

      const isActive = formData.get("isActive") === "true";

      const sync = await syncHotDealPrice(admin, { productId, variantId, active: isActive, basePrice, salePrice });
      const shopifyPriceSynced = sync.ok;
      let shopifySyncNote = sync.note || "";

      // A deal only counts as running once Shopify really sells at the sale price.
      const keepActive = isActive && shopifyPriceSynced;
      if (isActive && !shopifyPriceSynced && !shopifySyncNote) {
        shopifySyncNote = " (Shopify 상품 옵션이 연결되지 않아 판매가를 바꾸지 못했습니다.)";
      }
      const data = {
        shop,
        productId,
        variantId: variantId && !variantId.endsWith("/0") ? variantId : null,
        productNameKo: String(formData.get("productNameKo") || "").trim(),
        productNameDe:
          String(formData.get("productNameDe") || "").trim() || null,
        productNameEn:
          String(formData.get("productNameEn") || "").trim() || null,
        imageUrl: String(formData.get("imageUrl") || "").trim(),
        basePrice,
        salePrice,
        discountRate: computedDiscount,
        badgeKo: String(formData.get("badgeKo") || "오늘만 특가").trim(),
        badgeDe: String(formData.get("badgeDe") || "").trim() || null,
        badgeEn: String(formData.get("badgeEn") || "").trim() || null,
        sortOrder: Number(formData.get("sortOrder") || 1),
        isActive: keepActive,
      };

      if (!data.productNameKo || !data.imageUrl) {
        return {
          success: false,
          message: "특가 상품명과 상품 이미지 URL은 필수입니다.",
        };
      }

      if (dealId) {
        const updated = await prisma.mobileHotDeal.updateMany({
          where: { id: dealId, shop },
          data,
        });
        if (updated.count === 0) {
          return {
            success: false,
            message: "수정할 특가 상품을 찾을 수 없거나 권한이 없습니다.",
          };
        }
      } else {
        await prisma.mobileHotDeal.create({ data });
      }

      // MHD changes preserve temperature; the dedicated board owns temperature edits.
      if (data.productId) {
        const existingConfig = await prisma.mobileStorefrontConfig.findUnique({
          where: { shop },
        });
        const ext = parseExtendedSettings(existingConfig?.tickersJson);
        const overrides = Array.isArray(ext.productOverrides)
          ? [...ext.productOverrides]
          : [];
        const matchIdx = overrides.findIndex(
          (o) => o.productId && o.productId === data.productId,
        );
        const mhdDate = String(formData.get("mhdDate") || "").trim();
        const isMhdDeal =
          formData.get("isMhdDeal") === "true" || Boolean(mhdDate);
        const overrideEntry = {
          ...(matchIdx >= 0 ? overrides[matchIdx] : { id: `po-${Date.now()}` }),
          productId: data.productId,
          keyword:
            matchIdx >= 0 && overrides[matchIdx].keyword
              ? overrides[matchIdx].keyword
              : data.productNameKo.split(" ")[0],
          productNameKo: data.productNameKo,
          productNameDe: data.productNameDe || data.productNameKo,
          productNameEn: data.productNameEn || data.productNameKo,
          imageUrl: data.imageUrl,
          isMhdDeal,
          mhdDate,
          mhdPrice: isMhdDeal ? salePrice : null,
        };
        if (matchIdx >= 0) {
          overrides[matchIdx] = overrideEntry;
        } else {
          overrides.unshift(overrideEntry);
        }
        await saveStorefrontConfig(prisma, {
          where: { shop },
          update: {
            tickersJson: { ...ext, productOverrides: overrides },
            configVersion: String(Date.now()),
          },
          create: {
            shop,
            freeShippingThreshold: 60.0,
            shippingNoticeKo: "독일 전역 60€ 이상 무료배송 · 신선 안심 출고",
            shippingNoticeDe: "Kostenloser Versand ab 60€ in ganz Deutschland",
            shippingNoticeEn: "Free shipping over 60€ across Germany",
            tickersJson: { ...ext, productOverrides: overrides },
            configVersion: String(Date.now()),
          },
        });
      } else {
        await bumpStorefrontVersion(shop);
      }

      if (!shopifyPriceSynced) {
        return {
          success: false,
          message: isActive
            ? `Shopify 판매가를 바꾸지 못해 특가를 '중지' 상태로 저장했습니다.${shopifySyncNote}`
            : `특가를 저장했지만 Shopify 판매가를 정상가로 되돌리지 못했습니다. Shopify에서 가격을 확인해 주세요.${shopifySyncNote}`,
        };
      }
      return {
        success: true,
        message: isActive
          ? `특가를 저장했습니다. Shopify 판매가 €${salePrice.toFixed(2)} (정상가 €${basePrice.toFixed(2)})`
          : "특가를 중지 상태로 저장했습니다. 진행 중이던 할인은 Shopify 정상가로 되돌렸습니다.",
      };
    }

    if (intent === "delete_hot_deal") {
      const dealId = String(formData.get("dealId") || "").trim();
      const deal = await prisma.mobileHotDeal.findFirst({
        where: { id: dealId, shop },
      });

      // Restore Shopify price on delete
      if (
        admin?.graphql &&
        deal?.productId &&
        deal?.variantId &&
        deal?.basePrice
      ) {
        try {
          const restoreMutation = `#graphql
            mutation RestoreHotDealPriceToShopify($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
              productVariantsBulkUpdate(productId: $productId, variants: $variants) {
                productVariants {
                  id
                  price
                  compareAtPrice
                }
                userErrors {
                  field
                  message
                }
              }
            }
          `;
          await admin.graphql(restoreMutation, {
            variables: {
              productId: deal.productId,
              variants: [
                {
                  id: deal.variantId,
                  price: Number(deal.basePrice).toFixed(2),
                  compareAtPrice: null,
                },
              ],
            },
          });
        } catch (err) {
          console.warn(
            "[HotDeal] Failed to restore Shopify price on deletion:",
            err.message,
          );
        }
      }

      const deleted = await prisma.mobileHotDeal.deleteMany({
        where: { id: dealId, shop },
      });
      if (deleted.count === 0) {
        return {
          success: false,
          message: "삭제할 특가 상품을 찾을 수 없거나 권한이 없습니다.",
        };
      }
      await bumpStorefrontVersion(shop);
      return {
        success: true,
        message:
          "특가 상품이 삭제되었으며 쇼피파이 판매가가 기존 정상가로 원복되었습니다.",
      };
    }

    if (intent === "toggle_hot_deal") {
      const dealId = String(formData.get("dealId") || "").trim();
      const deal = await prisma.mobileHotDeal.findFirst({
        where: { id: dealId, shop },
      });
      if (!deal) {
        return {
          success: false,
          message: "특가 상품을 찾을 수 없습니다.",
        };
      }
      const nextIsActive = !deal.isActive;

      const sync = await syncHotDealPrice(admin, {
        productId: deal.productId,
        variantId: deal.variantId,
        active: nextIsActive,
        basePrice: Number(deal.basePrice),
        salePrice: Number(deal.salePrice),
      });
      const shopifyPriceSynced = sync.ok;
      const shopifySyncNote = sync.note || "";

      if (!shopifyPriceSynced) {
        return {
          success: false,
          message: `Shopify 판매가를 바꾸지 못해 특가 상태를 그대로 두었습니다.${shopifySyncNote || " (상품 옵션 또는 가격 정보가 없습니다.)"}`,
        };
      }
      await prisma.mobileHotDeal.update({
        where: { id: dealId },
        data: { isActive: nextIsActive },
      });
      await bumpStorefrontVersion(shop);
      return {
        success: true,
        message: nextIsActive
          ? shopifyPriceSynced
            ? `특가가 활성화되었으며 상점 판매가가 €${Number(deal.salePrice).toFixed(2)}로 실시간 반영되었습니다.`
            : `특가가 활성화되었습니다.${shopifySyncNote}`
          : shopifyPriceSynced
            ? "특가를 중지했습니다. 진행 중이던 할인은 Shopify 정상가로 되돌렸습니다."
            : `특가가 일시 비활성화되었습니다.${shopifySyncNote}`,
      };
    }

    if (intent === "save_product_override") {
      const existing = await prisma.mobileStorefrontConfig.findUnique({
        where: { shop },
      });
      const ext = parseExtendedSettings(existing?.tickersJson);
      const overrides = Array.isArray(ext.productOverrides)
        ? [...ext.productOverrides]
        : [];

      const overrideId =
        String(formData.get("overrideId") || "").trim() || `po-${Date.now()}`;
      const productId = String(formData.get("productId") || "").trim();
      const productNameKo = String(formData.get("productNameKo") || "").trim();
      if (!productNameKo) {
        return {
          success: false,
          message: "상품명(한국어)은 필수 입력 항목입니다.",
        };
      }

      const mhdDate = String(formData.get("mhdDate") || "").trim();
      const isMhdDeal =
        formData.get("isMhdDeal") === "true" || Boolean(mhdDate);
      const mhdPriceRaw = Number(formData.get("mhdPrice") || 0);

      const entry = {
        id: overrideId,
        productId: productId || `gid://shopify/Product/${overrideId}`,
        sku: String(formData.get("sku") || "").trim(),
        keyword:
          String(formData.get("keyword") || "").trim() ||
          productNameKo.split(" ")[0],
        productNameKo,
        productNameDe:
          String(formData.get("productNameDe") || "").trim() || productNameKo,
        productNameEn:
          String(formData.get("productNameEn") || "").trim() || productNameKo,
        imageUrl: String(formData.get("imageUrl") || "").trim(),
        isMhdDeal,
        mhdDate,
        mhdPrice: mhdPriceRaw > 0 ? mhdPriceRaw : null,
        isCartFiller: formData.get("isCartFiller") === "true",
        ageRestriction: String(formData.get("ageRestriction") || "").trim(),
        pfand: Number(formData.get("pfand") || 0),
        bundleBadgeKo: String(formData.get("bundleBadgeKo") || "").trim(),
        bundleBadgeDe: String(formData.get("bundleBadgeDe") || "").trim(),
        bundleBadgeEn: String(formData.get("bundleBadgeEn") || "").trim(),
        isUpcomingDeal: formData.get("isUpcomingDeal") === "true",
        upcomingDateKo: String(formData.get("upcomingDateKo") || "").trim(),
        upcomingDateDe: String(formData.get("upcomingDateDe") || "").trim(),
        upcomingDateEn: String(formData.get("upcomingDateEn") || "").trim(),
      };

      const existingIdx = overrides.findIndex(
        (o) => o.id === overrideId || (productId && o.productId === productId),
      );
      if (existingIdx >= 0) {
        overrides[existingIdx] = entry;
      } else {
        overrides.unshift(entry);
      }

      const nextExtended = {
        ...ext,
        productOverrides: overrides,
      };
      const newVersion = String(Date.now());
      await saveStorefrontConfig(prisma, {
        where: { shop },
        update: {
          tickersJson: nextExtended,
          configVersion: newVersion,
        },
        create: {
          shop,
          freeShippingThreshold: 60.0,
          shippingNoticeKo: "독일 전역 60€ 이상 무료배송 · 신선 안심 출고",
          shippingNoticeDe: "Kostenloser Versand ab 60€ in ganz Deutschland",
          shippingNoticeEn: "Free shipping over 60€ across Germany",
          tickersJson: nextExtended,
          configVersion: newVersion,
        },
      });

      return {
        success: true,
        message: `상품 속성([${productNameKo}])이 저장되었습니다. 보관 온도는 별도 설정을 유지합니다.`,
      };
    }

    if (intent === "delete_product_override") {
      const overrideId = String(formData.get("overrideId") || "").trim();
      const existing = await prisma.mobileStorefrontConfig.findUnique({
        where: { shop },
      });
      const ext = parseExtendedSettings(existing?.tickersJson);
      const nextOverrides = (ext.productOverrides || []).filter(
        (o) => o.id !== overrideId,
      );
      await saveStorefrontConfig(prisma, {
        where: { shop },
        update: {
          tickersJson: { ...ext, productOverrides: nextOverrides },
          configVersion: String(Date.now()),
        },
        create: {
          shop,
          freeShippingThreshold: 60.0,
          shippingNoticeKo: "독일 전역 60€ 이상 무료배송 · 신선 안심 출고",
          shippingNoticeDe: "Kostenloser Versand ab 60€ in ganz Deutschland",
          shippingNoticeEn: "Free shipping over 60€ across Germany",
          tickersJson: { ...ext, productOverrides: nextOverrides },
          configVersion: String(Date.now()),
        },
      });
      return {
        success: true,
        message: "상품별 개별 속성 설정이 삭제되었습니다.",
      };
    }

    if (intent === "save_category") {
      const categoryId = String(formData.get("categoryId") || "").trim();
      const categoryKey = String(formData.get("categoryKey") || "")
        .toLowerCase()
        .trim();
      const data = {
        shop,
        categoryKey,
        nameKo: String(formData.get("nameKo") || "").trim(),
        nameDe: String(formData.get("nameDe") || "").trim() || null,
        nameEn: String(formData.get("nameEn") || "").trim() || null,
        iconName: ALLOWED_CATEGORY_ICONS.includes(
          String(formData.get("iconName")),
        )
          ? String(formData.get("iconName"))
          : "Sparkles",
        isGnbTab: formData.get("isGnbTab") === "true",
        isCarousel: formData.get("isCarousel") === "true",
        sortOrder: Number(formData.get("sortOrder") || 1),
        isActive: formData.get("isActive") === "true",
        badgeTag: String(formData.get("badgeTag") || "").trim() || null,
      };

      if (!categoryKey || !data.nameKo) {
        return {
          success: false,
          message: "카테고리 식별키와 한국어 명칭은 필수입니다.",
        };
      }

      if (categoryId) {
        const updated = await prisma.mobileCategoryConfig.updateMany({
          where: { id: categoryId, shop },
          data,
        });
        if (updated.count === 0) {
          return {
            success: false,
            message: "수정할 카테고리를 찾을 수 없거나 권한이 없습니다.",
          };
        }
      } else {
        await prisma.mobileCategoryConfig.upsert({
          where: { shop_categoryKey: { shop, categoryKey } },
          update: data,
          create: data,
        });
      }

      const productTypesJson = formData.get("productTypesJson");
      const subcategoriesJson = formData.get("subcategoriesJson");
      if (productTypesJson !== null || subcategoriesJson !== null) {
        let types = [];
        let subcategories = [];
        try {
          const parsedTypes = JSON.parse(String(productTypesJson ?? "[]"));
          const parsedSubs = JSON.parse(String(subcategoriesJson ?? "[]"));
          if (Array.isArray(parsedTypes)) types = parsedTypes;
          if (Array.isArray(parsedSubs)) subcategories = parsedSubs;
        } catch {
          return {
            success: false,
            message: "상품 유형 또는 2차 분류 값이 올바르지 않습니다.",
          };
        }
        const existingStoreConfig =
          await prisma.mobileStorefrontConfig.findUnique({ where: { shop } });
        const extended = parseExtendedSettings(
          existingStoreConfig?.tickersJson,
        );
        const rules = normalizeCategoryRules({
          ...extended.categoryRules,
          [categoryKey]: { productTypes: types, subcategories },
        });
        if (!rules[categoryKey]) delete rules[categoryKey];
        await saveStorefrontConfig(prisma, {
          where: { shop },
          update: { tickersJson: { ...extended, categoryRules: rules } },
          create: {
            shop,
            freeShippingThreshold: 60.0,
            shippingNoticeKo: "독일 전역 60€ 이상 무료배송 · 신선 안심 출고",
            tickersJson: { ...extended, categoryRules: rules },
          },
        });
      }

      const categoryProductsJson = formData.get("categoryProductsJson");
      if (categoryProductsJson !== null) {
        try {
          const parsedCatProducts = JSON.parse(String(categoryProductsJson));
          if (Array.isArray(parsedCatProducts)) {
            const existingStoreConfig =
              await prisma.mobileStorefrontConfig.findUnique({
                where: { shop },
              });
            const extended = parseExtendedSettings(
              existingStoreConfig?.tickersJson,
            );
            const currentCatProducts = { ...(extended.categoryProducts || {}) };
            currentCatProducts[categoryKey] = parsedCatProducts;
            const updatedExtended = {
              ...extended,
              categoryProducts: currentCatProducts,
            };
            await saveStorefrontConfig(prisma, {
              where: { shop },
              update: { tickersJson: updatedExtended },
              create: {
                shop,
                freeShippingThreshold: 60.0,
                shippingNoticeKo:
                  "독일 전역 60€ 이상 무료배송 · 신선 안심 출고",
                tickersJson: updatedExtended,
              },
            });
          }
        } catch (e) {
          console.error("Failed to parse categoryProductsJson:", e);
        }
      }

      await bumpStorefrontVersion(shop);
      return {
        success: true,
        message: "카테고리 설정이 저장되었습니다.",
      };
    }

    if (intent === "delete_category") {
      const categoryId = String(formData.get("categoryId") || "").trim();
      const categoryKey = String(formData.get("categoryKey") || "")
        .trim()
        .toLowerCase();
      if (!categoryId) {
        return { success: false, message: "삭제할 카테고리 ID가 없습니다." };
      }
      await prisma.mobileCategoryConfig.deleteMany({
        where: { id: categoryId, shop },
      });
      if (categoryKey) {
        const existingStoreConfig =
          await prisma.mobileStorefrontConfig.findUnique({
            where: { shop },
          });
        const extended = parseExtendedSettings(
          existingStoreConfig?.tickersJson,
        );
        if (
          extended.categoryProducts?.[categoryKey] ||
          extended.categoryRules?.[categoryKey]
        ) {
          const currentCatProducts = { ...extended.categoryProducts };
          delete currentCatProducts[categoryKey];
          const currentRules = { ...extended.categoryRules };
          delete currentRules[categoryKey];
          await saveStorefrontConfig(prisma, {
            where: { shop },
            update: {
              tickersJson: {
                ...extended,
                categoryProducts: currentCatProducts,
                categoryRules: currentRules,
              },
            },
          });
        }
      }
      await bumpStorefrontVersion(shop);
      return { success: true, message: "카테고리가 삭제되었습니다." };
    }

    if (intent === "save_brand") {
      let brandId = String(formData.get("brandId") || "").trim();
      const nameKo = String(formData.get("nameKo") || "").trim();
      if (!nameKo) {
        return { success: false, message: "브랜드 명칭(한국어)은 필수입니다." };
      }
      if (!brandId) {
        brandId = "b_" + Date.now();
      }

      const existingStoreConfig =
        await prisma.mobileStorefrontConfig.findUnique({
          where: { shop },
        });
      const extended = parseExtendedSettings(existingStoreConfig?.tickersJson);
      const currentBrands = Array.isArray(extended.brands)
        ? [...extended.brands]
        : [...DEFAULT_BRANDS];

      let assignedProducts = [];
      const brandProductsJson = formData.get("brandProductsJson");
      if (brandProductsJson) {
        try {
          const parsed = JSON.parse(String(brandProductsJson));
          if (Array.isArray(parsed)) assignedProducts = parsed;
        } catch (e) {
          console.error("Failed to parse brandProductsJson:", e);
        }
      }

      const brandData = {
        id: brandId,
        brandKey: String(formData.get("brandKey") || "").trim() || brandId,
        nameKo,
        nameDe: String(formData.get("nameDe") || "").trim() || nameKo,
        nameEn: String(formData.get("nameEn") || "").trim() || nameKo,
        tag: String(formData.get("tag") || "").trim() || nameKo,
        filter: String(formData.get("filter") || "").trim() || nameKo,
        descKo: String(formData.get("descKo") || "").trim(),
        descDe: String(formData.get("descDe") || "").trim(),
        descEn: String(formData.get("descEn") || "").trim(),
        sortOrder: Number(formData.get("sortOrder") || 1),
        isActive: formData.get("isActive") === "true",
        assignedProducts,
        productIds: assignedProducts
          .map((p) => (typeof p === "string" ? p : p.productId || p.id))
          .filter(Boolean),
      };

      const existingIndex = currentBrands.findIndex((b) => b.id === brandId);
      if (existingIndex >= 0) {
        currentBrands[existingIndex] = brandData;
      } else {
        currentBrands.push(brandData);
      }

      currentBrands.sort(
        (a, b) => (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0),
      );

      const updatedExtended = {
        ...extended,
        brands: currentBrands,
      };

      await saveStorefrontConfig(prisma, {
        where: { shop },
        update: { tickersJson: updatedExtended },
        create: {
          shop,
          freeShippingThreshold: 60.0,
          shippingNoticeKo: "독일 전역 60€ 이상 무료배송 · 신선 안심 출고",
          tickersJson: updatedExtended,
        },
      });

      await bumpStorefrontVersion(shop);
      return { success: true, message: "브랜드 설정이 저장되었습니다." };
    }

    if (intent === "delete_brand") {
      const brandId = String(formData.get("brandId") || "").trim();
      if (!brandId)
        return { success: false, message: "삭제할 브랜드 ID가 없습니다." };

      const existingStoreConfig =
        await prisma.mobileStorefrontConfig.findUnique({
          where: { shop },
        });
      const extended = parseExtendedSettings(existingStoreConfig?.tickersJson);
      const currentBrands = (
        Array.isArray(extended.brands) ? extended.brands : DEFAULT_BRANDS
      ).filter((b) => b.id !== brandId);

      const updatedExtended = {
        ...extended,
        brands: currentBrands,
      };

      await saveStorefrontConfig(prisma, {
        where: { shop },
        update: { tickersJson: updatedExtended },
      });

      await bumpStorefrontVersion(shop);
      return { success: true, message: "브랜드가 삭제되었습니다." };
    }

    if (intent === "reorder_brand") {
      const brandId = String(formData.get("brandId") || "").trim();
      const direction = String(formData.get("direction") || "").trim();

      const existingStoreConfig =
        await prisma.mobileStorefrontConfig.findUnique({
          where: { shop },
        });
      const extended = parseExtendedSettings(existingStoreConfig?.tickersJson);
      const currentBrands = Array.isArray(extended.brands)
        ? [...extended.brands]
        : [...DEFAULT_BRANDS];

      const idx = currentBrands.findIndex((b) => b.id === brandId);
      if (idx !== -1) {
        const targetIdx = direction === "up" ? idx - 1 : idx + 1;
        if (targetIdx >= 0 && targetIdx < currentBrands.length) {
          const temp = currentBrands[idx];
          currentBrands[idx] = currentBrands[targetIdx];
          currentBrands[targetIdx] = temp;

          currentBrands.forEach((b, i) => {
            b.sortOrder = i + 1;
          });

          const updatedExtended = {
            ...extended,
            brands: currentBrands,
          };

          await saveStorefrontConfig(prisma, {
            where: { shop },
            update: { tickersJson: updatedExtended },
          });

          await bumpStorefrontVersion(shop);
        }
      }
      return { success: true };
    }

    if (intent === "save_pickup_settings") {
      const { settings, error } = parsePickupForm({
        enabled: formData.get("enabled") === "true",
        capacity: formData.get("capacity"),
        closedDates: formData.get("closedDates"),
        salePeriods: formData.get("salePeriods"),
      });
      if (error) return { success: false, error };
      const existing = await prisma.mobileStorefrontConfig.findUnique({ where: { shop } });
      const tickersJson = { ...parseExtendedSettings(existing?.tickersJson), pickup: settings };
      await saveStorefrontConfig(prisma, {
        where: { shop },
        update: { tickersJson, configVersion: String(Date.now()) },
        create: { shop, tickersJson, configVersion: String(Date.now()) },
      });
      return { success: true, message: settings.enabled ? "매장 픽업 설정을 저장했습니다. 앱에서 픽업 예약을 받습니다." : "매장 픽업 설정을 저장했습니다. 픽업 예약은 꺼져 있습니다." };
    }

    if (intent === "save_store_config") {
      const existing = await prisma.mobileStorefrontConfig.findUnique({
        where: { shop },
      });
      const currentExtended = parseExtendedSettings(existing?.tickersJson);

      const freeShippingThreshold = Number(
        formData.get("freeShippingThreshold") ??
        existing?.freeShippingThreshold ??
        60.0,
      );
      const shippingNoticeKo = String(
        formData.get("shippingNoticeKo") ??
        existing?.shippingNoticeKo ??
        "독일 전역 60€ 이상 무료배송 · 신선 안심 출고",
      ).trim();
      const shippingNoticeDe = String(
        formData.get("shippingNoticeDe") ?? existing?.shippingNoticeDe ?? "",
      ).trim();
      const shippingNoticeEn = String(
        formData.get("shippingNoticeEn") ?? existing?.shippingNoticeEn ?? "",
      ).trim();

      const tickersRaw = formData.get("tickersJson");
      let nextTickers = currentExtended.tickers;
      if (tickersRaw) {
        try {
          nextTickers = JSON.parse(String(tickersRaw));
        } catch {
          nextTickers = currentExtended.tickers;
        }
      }

      const hotDealSettingsRaw = formData.get("hotDealSettingsJson");
      let nextHotDealSettings = currentExtended.hotDealSettings;
      if (hotDealSettingsRaw) {
        try {
          nextHotDealSettings = {
            ...currentExtended.hotDealSettings,
            ...JSON.parse(String(hotDealSettingsRaw)),
          };
        } catch {
          // keep current
        }
      }

      const coldChainRaw = formData.get("coldChainJson");
      let nextColdChain = currentExtended.coldChain;
      if (coldChainRaw) {
        try {
          nextColdChain = {
            ...currentExtended.coldChain,
            ...JSON.parse(String(coldChainRaw)),
          };
        } catch {
          // keep current
        }
      }

      const searchKeywordsRaw = formData.get("searchKeywordsJson");
      let nextSearchKeywords = currentExtended.searchKeywords;
      if (searchKeywordsRaw) {
        try {
          const parsedKw = JSON.parse(String(searchKeywordsRaw));
          if (Array.isArray(parsedKw)) {
            nextSearchKeywords = parsedKw;
          }
        } catch {
          // keep current
        }
      }

      const groupBuyingRaw = formData.get("groupBuyingJson");
      let nextGroupBuying = currentExtended.groupBuying;
      if (groupBuyingRaw) {
        try {
          const parsedGb = JSON.parse(String(groupBuyingRaw));
          if (Array.isArray(parsedGb)) {
            nextGroupBuying = parsedGb;
          }
        } catch {
          // keep current
        }
        const checkedGb = normalizeGroupBuyingInput(nextGroupBuying);
        if (checkedGb.error) {
          return {
            success: false,
            error: checkedGb.error,
            message: checkedGb.error,
          };
        }
        nextGroupBuying = checkedGb.campaigns;
        await syncGroupBuyingDiscountCodes(admin, nextGroupBuying);
      }

      const subscriptionPlansRaw = formData.get("subscriptionPlansJson");
      let nextSubscriptionPlans = currentExtended.subscriptionPlans;
      if (subscriptionPlansRaw) {
        try {
          const parsedSubs = JSON.parse(String(subscriptionPlansRaw));
          if (Array.isArray(parsedSubs)) {
            nextSubscriptionPlans = parsedSubs;
          }
        } catch {
          // keep current
        }
      }

      const pageSettingsRaw = formData.get("pageSettingsJson");
      let nextProductPage = currentExtended.productPage;
      let nextCartPage = currentExtended.cartPage;
      let nextMyPage = currentExtended.myPage;
      if (pageSettingsRaw) {
        try {
          const parsedPages = JSON.parse(String(pageSettingsRaw));
          if (parsedPages.productPage) {
            nextProductPage = {
              ...nextProductPage,
              ...parsedPages.productPage,
            };
          }
          if (parsedPages.cartPage) {
            nextCartPage = { ...nextCartPage, ...parsedPages.cartPage };
          }
          if (parsedPages.myPage) {
            nextMyPage = { ...nextMyPage, ...parsedPages.myPage };
          }
        } catch {
          // keep current
        }
      }

      const nextExtended = {
        ...currentExtended,
        shippingPolicyConfigured: true,
        tickers: nextTickers,
        hotDealSettings: nextHotDealSettings,
        coldChain: nextColdChain,
        searchKeywords: nextSearchKeywords,
        groupBuying: nextGroupBuying,
        subscriptionPlans: nextSubscriptionPlans,
        productPage: nextProductPage,
        cartPage: nextCartPage,
        myPage: nextMyPage,
      };

      const parsePositiveField = (key, label) => {
        const raw = formData.get(key);
        if (raw === null) return { provided: false };
        const val = String(raw).trim();
        if (!val) return { provided: true, value: undefined };
        if (!/^\d+$/.test(val) || !Number.isSafeInteger(Number(val)) || Number(val) < 1) {
          return { provided: true, error: `${label}은(는) 양의 정수로 입력해 주세요.` };
        }
        return { provided: true, value: Number(val) };
      };
      const parseHttpsField = (key, label) => {
        const raw = formData.get(key);
        if (raw === null) return { provided: false };
        const val = String(raw).trim();
        if (!val) return { provided: true, value: undefined };
        try {
          const parsed = new URL(val);
          if (parsed.protocol !== "https:" || parsed.toString().length > 500) {
            return { provided: true, error: `${label}은(는) 올바른 https:// URL로 입력해 주세요.` };
          }
          return { provided: true, value: parsed.toString() };
        } catch {
          return { provided: true, error: `${label}은(는) 올바른 https:// URL로 입력해 주세요.` };
        }
      };

      const appUpdateFields = [
        ["androidVersionCode", () => parsePositiveField("androidVersionCode", "Android 최신 버전 코드")],
        ["minAndroidVersionCode", () => parsePositiveField("minAndroidVersionCode", "Android 최소 필수 버전 코드")],
        ["androidUpdateUrl", () => parseHttpsField("androidUpdateUrl", "Android 업데이트 링크")],
        ["iosBuildNumber", () => parsePositiveField("iosBuildNumber", "iOS 최신 빌드 번호")],
        ["minIosBuildNumber", () => parsePositiveField("minIosBuildNumber", "iOS 최소 필수 빌드 번호")],
        ["iosUpdateUrl", () => parseHttpsField("iosUpdateUrl", "iOS 업데이트 링크")],
      ];
      const existingUpdate =
        nextExtended.appUpdate && typeof nextExtended.appUpdate === "object"
          ? { ...nextExtended.appUpdate }
          : {};
      let anyUpdateFieldProvided = false;
      for (const [key, parser] of appUpdateFields) {
        const parsed = parser();
        if (!parsed.provided) continue;
        anyUpdateFieldProvided = true;
        if (parsed.error) return { success: false, error: parsed.error };
        if (parsed.value !== undefined) existingUpdate[key] = parsed.value;
        else delete existingUpdate[key];
      }
      const updateMessageRaw = formData.get("updateMessage");
      if (updateMessageRaw !== null) {
        anyUpdateFieldProvided = true;
        const msg = String(updateMessageRaw).trim().slice(0, 300);
        if (msg) existingUpdate.updateMessage = msg;
        else delete existingUpdate.updateMessage;
      }
      if (anyUpdateFieldProvided) {
        if (
          existingUpdate.androidVersionCode &&
          existingUpdate.minAndroidVersionCode &&
          existingUpdate.minAndroidVersionCode > existingUpdate.androidVersionCode
        ) {
          return {
            success: false,
            error: "Android 최소 필수 버전 코드는 최신 Android 버전 코드보다 클 수 없습니다.",
          };
        }
        if (
          existingUpdate.iosBuildNumber &&
          existingUpdate.minIosBuildNumber &&
          existingUpdate.minIosBuildNumber > existingUpdate.iosBuildNumber
        ) {
          return {
            success: false,
            error: "iOS 최소 필수 빌드 번호는 최신 iOS 빌드 번호보다 클 수 없습니다.",
          };
        }
        nextExtended.appUpdate =
          Object.keys(existingUpdate).length > 0 ? existingUpdate : null;
      }
      const storeAddress = formData.get("storeAddress"),
        storeHours = formData.get("storeHours");
      if (storeAddress !== null && storeHours !== null) {
        const address = String(storeAddress).trim(),
          hours = String(storeHours).trim();
        if (address.length > 300 || hours.length > 500)
          return { success: false, message: "매장 정보가 너무 깁니다." };
        nextExtended.storeInfo = { address, hours };
      }

      const newVersion = String(Date.now());
      await saveStorefrontConfig(prisma, {
        where: { shop },
        update: {
          freeShippingThreshold,
          shippingNoticeKo,
          shippingNoticeDe,
          shippingNoticeEn,
          tickersJson: nextExtended,
          configVersion: newVersion,
        },
        create: {
          shop,
          freeShippingThreshold,
          shippingNoticeKo,
          shippingNoticeDe,
          shippingNoticeEn,
          tickersJson: nextExtended,
          configVersion: newVersion,
        },
      });

      return {
        success: true,
        message: "스토어 설정이 저장되었습니다.",
      };
    }

    if (intent === "reorder_banner") {
      const bannerId = String(formData.get("bannerId") || "").trim();
      const direction = String(formData.get("direction") || "").trim();
      const banners = await prisma.mobileBanner.findMany({
        where: { shop },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      });
      const currentIndex = banners.findIndex((b) => b.id === bannerId);
      if (currentIndex !== -1) {
        const targetIndex =
          direction === "up" ? currentIndex - 1 : currentIndex + 1;
        if (targetIndex >= 0 && targetIndex < banners.length) {
          const currentBanner = banners[currentIndex];
          const targetBanner = banners[targetIndex];
          await prisma.$transaction([
            prisma.mobileBanner.update({
              where: { id: currentBanner.id },
              data: { sortOrder: targetBanner.sortOrder },
            }),
            prisma.mobileBanner.update({
              where: { id: targetBanner.id },
              data: { sortOrder: currentBanner.sortOrder },
            }),
          ]);
          await bumpStorefrontVersion(shop);
        }
      }
      return { success: true };
    }

    if (intent === "reorder_deal") {
      const dealId = String(formData.get("dealId") || "").trim();
      const direction = String(formData.get("direction") || "").trim();
      const deals = await prisma.mobileHotDeal.findMany({
        where: { shop },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      });
      const currentIndex = deals.findIndex((d) => d.id === dealId);
      if (currentIndex !== -1) {
        const targetIndex =
          direction === "up" ? currentIndex - 1 : currentIndex + 1;
        if (targetIndex >= 0 && targetIndex < deals.length) {
          const currentDeal = deals[currentIndex];
          const targetDeal = deals[targetIndex];
          await prisma.$transaction([
            prisma.mobileHotDeal.update({
              where: { id: currentDeal.id },
              data: { sortOrder: targetDeal.sortOrder },
            }),
            prisma.mobileHotDeal.update({
              where: { id: targetDeal.id },
              data: { sortOrder: currentDeal.sortOrder },
            }),
          ]);
          await bumpStorefrontVersion(shop);
        }
      }
      return { success: true };
    }

    if (intent === "reorder_category") {
      const categoryId = String(formData.get("categoryId") || "").trim();
      const direction = String(formData.get("direction") || "").trim();
      const categories = await prisma.mobileCategoryConfig.findMany({
        where: { shop },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      });
      const currentIndex = categories.findIndex((c) => c.id === categoryId);
      if (currentIndex !== -1) {
        const targetIndex =
          direction === "up" ? currentIndex - 1 : currentIndex + 1;
        if (targetIndex >= 0 && targetIndex < categories.length) {
          const currentCat = categories[currentIndex];
          const targetCat = categories[targetIndex];
          await prisma.$transaction([
            prisma.mobileCategoryConfig.update({
              where: { id: currentCat.id },
              data: { sortOrder: targetCat.sortOrder },
            }),
            prisma.mobileCategoryConfig.update({
              where: { id: targetCat.id },
              data: { sortOrder: currentCat.sortOrder },
            }),
          ]);
          await bumpStorefrontVersion(shop);
        }
      }
      return { success: true };
    }

    if (intent === "sync_expired_deals") {
      const now = new Date();
      const expiredDeals = await prisma.mobileHotDeal.findMany({
        where: {
          shop,
          isActive: true,
          dealEndsAt: { not: null, lte: now },
        },
      });

      let restoredCount = 0;
      for (const deal of expiredDeals) {
        if (
          admin?.graphql &&
          deal.productId &&
          deal.variantId &&
          deal.basePrice
        ) {
          try {
            await admin.graphql(
              `#graphql
              mutation RestoreExpiredDealPrice($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
                productVariantsBulkUpdate(productId: $productId, variants: $variants) {
                  productVariants { id price compareAtPrice }
                  userErrors { field message }
                }
              }`,
              {
                variables: {
                  productId: deal.productId,
                  variants: [
                    {
                      id: deal.variantId,
                      price: Number(deal.basePrice).toFixed(2),
                      compareAtPrice: null,
                    },
                  ],
                },
              },
            );
          } catch (syncErr) {
            console.warn(
              `[SyncExpiredDeals] Price restore skipped for ${deal.id}:`,
              syncErr.message,
            );
          }
        }
        await prisma.mobileHotDeal.update({
          where: { id: deal.id },
          data: { isActive: false },
        });
        restoredCount++;
      }

      if (restoredCount > 0) {
        await bumpStorefrontVersion(shop);
      }

      return {
        success: true,
        message:
          restoredCount > 0
            ? `기한이 만료된 특가 상품 ${restoredCount}건이 비활성화되고 쇼피파이 정상가로 안전하게 복구되었습니다.`
            : "기한이 만료된 특가 상품이 없습니다.",
      };
    }

    return { success: false, message: "알 수 없는 요청입니다." };
  } catch (error) {
    console.error("[app.app-management] Action failed:", error);
    return {
      success: false,
      message: `저장 중 오류가 발생했습니다: ${error?.message || "서버 오류"}`,
    };
  }
}
