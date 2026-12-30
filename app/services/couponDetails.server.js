import { requireCustomer } from "./customerCommunity.server.js";
import { MobileApiError } from "./mobileApi.server.js";

const MAX_CODES = 50;
const BATCH = 10;
const CODE = /^[\w.%-]{1,100}$/;

const COMMON = "title status endsAt usageLimit asyncUsageCount";
const MINIMUM = `minimumRequirement {
  ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount currencyCode } }
  ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity }
}`;
const DISCOUNT_FIELDS = `fragment CouponDetails on DiscountCodeNode {
  codeDiscount {
    __typename
    ... on DiscountCodeBasic {
      ${COMMON} ${MINIMUM}
      customerGets {
        items { __typename }
        value {
          ... on DiscountPercentage { percentage }
          ... on DiscountAmount { amount { amount currencyCode } }
        }
      }
    }
    ... on DiscountCodeFreeShipping { ${COMMON} ${MINIMUM} }
    ... on DiscountCodeBxgy { ${COMMON} }
    ... on DiscountCodeApp { ${COMMON} }
  }
}`;

const number = (value) => (value != null && Number.isFinite(Number(value)) ? Number(value) : null);

function describe(code, discount) {
  if (!discount) return { code, found: false };
  const value = discount.customerGets?.value;
  const minimum = discount.minimumRequirement;
  const percent = number(value?.percentage);
  const type = discount.__typename === "DiscountCodeFreeShipping" ? "shipping"
    : percent != null ? "percent" : value?.amount ? "amount" : "other";
  return {
    code, found: true, type,
    value: type === "percent" ? Math.round(percent * 10000) / 100 : type === "amount" ? number(value.amount.amount) : null,
    currency: type === "amount" ? value.amount.currencyCode : null,
    minSpend: number(minimum?.greaterThanOrEqualToSubtotal?.amount),
    minQuantity: number(minimum?.greaterThanOrEqualToQuantity),
    allItems: discount.customerGets ? discount.customerGets.items?.__typename === "AllDiscountItems" : null,
    endsAt: discount.endsAt || null,
    expired: discount.status === "EXPIRED",
    // Only a code for a single use counts as "used"; shared codes are not one customer's.
    used: discount.usageLimit === 1 && discount.asyncUsageCount >= 1,
  };
}

/** What the codes in a signed-in customer's coupon list are worth, straight from Shopify. Read-only. */
export async function couponDetails({ shop, request, verify, graphql, input }) {
  await requireCustomer(verify, request, shop);
  const codes = Array.isArray(input?.codes) ? [...new Set(input.codes)] : [];
  if (!codes.length || codes.length > MAX_CODES || !codes.every((code) => typeof code === "string" && CODE.test(code))) {
    throw new MobileApiError(400, "INVALID_INPUT", "Invalid coupon codes.");
  }
  const batches = [];
  for (let index = 0; index < codes.length; index += BATCH) batches.push(codes.slice(index, index + BATCH));
  const parts = await Promise.all(batches.map(async (batch) => {
    const query = `query CustomerCouponDetails(${batch.map((_, i) => `$c${i}: String!`).join(", ")}) {
      ${batch.map((_, i) => `c${i}: codeDiscountNodeByCode(code: $c${i}) { ...CouponDetails }`).join("\n")}
    }
    ${DISCOUNT_FIELDS}`;
    let payload;
    try { payload = await graphql(shop, query, Object.fromEntries(batch.map((code, i) => [`c${i}`, code]))); } catch { /* handled below */ }
    if (!payload?.data || payload.errors?.length) throw new MobileApiError(502, "SHOPIFY_UNAVAILABLE", "Coupon lookup is unavailable.");
    return batch.map((code, i) => describe(code, payload.data[`c${i}`]?.codeDiscount));
  }));
  return { coupons: parts.flat() };
}
