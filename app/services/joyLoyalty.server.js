import { MobileApiError } from "./mobileApi.server.js";

// Merchant's existing app policy; amounts never come from a mobile request.
export const LOYALTY_POLICY = Object.freeze({ attendance: 50, textReview: 50, photoReview: 100 });
const BASE = "https://dev-api.joy.so/rest_api/v2";
const knownShopId = "hZqmVv0Uq3KmOgFTpV4v";
const unavailable = () => new MobileApiError(503, "LOYALTY_UNAVAILABLE", "포인트 서비스에 연결하지 못했습니다. 잠시 후 다시 확인해주세요.");
const num = value => (value === "" || value == null ? NaN : Number(value));
// Joy's own tier for this customer: tierPoint = € counted toward tiers, pointsRemain = € to the next tier.
export function joyCustomerTier(data) {
  if (typeof data?.tierId !== "string" || typeof data.tierName !== "string") return null;
  const spent = num(data.tierPoint), toNext = num(data.pointsRemain);
  return { id: data.tierId, name: data.tierName, spent: Number.isFinite(spent) && spent >= 0 ? spent : null,
    toNext: Number.isFinite(toNext) && toNext >= 0 ? toNext : null };
}
export function joyTierList(rows) {
  if (!Array.isArray(rows)) return null;
  const tiers = rows.map(row => ({
    id: row?.id, name: row?.name, minSpend: num(row?.targetPoint),
    perks: (Array.isArray(row?.tierRewards) ? row.tierRewards : []).filter(reward => reward?.status !== false && typeof reward?.title === "string")
      .map(reward => ({ en: reward.translateTitle?.en || reward.title, de: reward.translateTitle?.de || reward.title })),
  })).filter(tier => typeof tier.id === "string" && typeof tier.name === "string" && Number.isFinite(tier.minSpend) && tier.minSpend >= 0);
  return tiers.length ? tiers.sort((a, b) => a.minSpend - b.minSpend) : null;
}
const TIER_CACHE_MS = 10 * 60 * 1000;
// Joy counts every request against a daily quota, so the shop check is not repeated for each customer.
const SHOP_CHECK_MS = 10 * 60 * 1000;
export class JoyRequestError extends Error {
  constructor(definitive = false) { super("Joy request failed"); this.definitive = definitive; }
}
export function createJoyLoyalty({ env = process.env, fetcher = fetch } = {}) {
  const configured = () => Boolean(env.JOY_APP_KEY && env.JOY_SECRET_KEY);
  function assertShop(shop) {
    if (shop !== (env.CUSTOMER_API_SHOP || "dawayo.myshopify.com") || !configured()) throw unavailable();
  }
  async function call(path, body) {
    let response, result;
    try {
      response = await fetcher(BASE + path, {
        method: body === undefined ? "GET" : "POST", redirect: "error", signal: AbortSignal.timeout(8000),
        headers: { Accept: "application/json", "Content-Type": "application/json",
          "X-Joy-Loyalty-App-Key": env.JOY_APP_KEY, "X-Joy-Loyalty-Secret-Key": env.JOY_SECRET_KEY },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      result = await response.json();
    } catch { throw new JoyRequestError(); }
    // Today's Joy quota, for the server log: once per shop check and once per coupon.
    const left = response.headers.get("X-RateLimit-Remaining");
    if (left !== null && (path === "/whoami" || path === "/programs/redemption/redeem"))
      console.info(`[Joy quota] ${left} of ${response.headers.get("X-RateLimit-Limit") ?? "?"} requests left today`);
    if (!response.ok || result?.success !== true || result.data == null) {
      // Joy's own reason, without the query (it holds the customer id), keys or e-mail addresses.
      const reason = [result?.error?.code, result?.code, result?.error?.message, typeof result?.error === "string" ? result.error : null, result?.message]
        .filter(value => typeof value === "string" || typeof value === "number").join(" | ")
        .replace(/[^\s@]+@[^\s@]+/g, "[email]").replace(/\d{7,}/g, "[id]").slice(0, 300);
      console.warn("[Joy] Request refused", path.split("?")[0].replace(/\d{7,}/g, "[id]"), response.status, reason);
      // Only an explicit, structured 4xx rejection proves no award was accepted.
      throw new JoyRequestError(response.status >= 400 && response.status < 500 && response.status !== 408 && result?.success === false);
    }
    return result;
  }
  let shopCheckedAt = 0;
  async function checkShop() {
    if (Date.now() - shopCheckedAt < SHOP_CHECK_MS) return;
    const who = await call("/whoami");
    if (who.data.id !== (env.JOY_SHOP_ID || knownShopId) || who.data.isInstalled !== true) throw unavailable();
    shopCheckedAt = Date.now();
  }
  async function customer(shop, customerId, context) {
    assertShop(shop);
    if (!/^gid:\/\/shopify\/Customer\/\d+$/.test(customerId || "")) throw unavailable();
    const key = `${shop}:${customerId}`;
    if (context instanceof Map && context.has(key)) return context.get(key);
    const lookup = (async () => {
      await checkShop();
      const { data } = await call(`/customers/external/${customerId.split("/").pop()}`);
      if (String(data.shopifyCustomerId) !== customerId.split("/").pop() || !Number.isFinite(data.point) || data.point < 0) throw unavailable();
      return data;
    })();
    if (context instanceof Map) context.set(key, lookup);
    return lookup;
  }
  let tierCache = null;
  return {
    configured,
    /** Tier ladder exactly as set up in Joy (names, € thresholds, rewards). Cached 10 minutes. */
    async tiers({ shop }) {
      assertShop(shop);
      if (tierCache && Date.now() - tierCache.at < TIER_CACHE_MS) return tierCache.tiers;
      const tiers = joyTierList((await call("/tiers")).data);
      if (!tiers) throw unavailable();
      tierCache = { at: Date.now(), tiers };
      return tiers;
    },
    async checkConnection({ shop }) {
      assertShop(shop);
      try {
        const who = await call("/whoami");
        if (who.data.id !== (env.JOY_SHOP_ID || knownShopId) || who.data.isInstalled !== true) throw unavailable();
        return { provider: "JOY", configured: true, shopVerified: true };
      } catch { throw unavailable(); }
    },
    async balance({ shop, customerId, request, context }) {
      try {
        let points, joyQrCode, tier = null;
        const rawShopifyId = customerId.split("/").pop();
        if (configured()) {
          const cust = await customer(shop, customerId, context);
          points = cust.point;
          tier = joyCustomerTier(cust);
          if (cust.id) joyQrCode = `joy_${rawShopifyId}_${cust.id}_avada`;
        } else {
          // Official native grant: read the real balance without a headless secret.
          if (shop !== (env.CUSTOMER_API_SHOP || "dawayo.myshopify.com")) throw unavailable();
          const token = /^Bearer ([^\s]{1,8192})$/i.exec(request?.headers.get("authorization") || "")?.[1];
          if (!token) throw unavailable();
          const auth = await fetcher("https://api.joy.so/app/api/v1/headless/auth/token", {
            method: "POST", redirect: "error", signal: AbortSignal.timeout(8000), headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ grant_type: "shopify_customer_token", shopDomain: env.JOY_SHOP_DOMAIN || "41vgwz-cp.myshopify.com", shopifyToken: token }),
          });
          const minted = await auth.json();
          if (!auth.ok || minted.success !== true || typeof minted.data?.token !== "string") throw unavailable();
          const response = await fetcher("https://api.joy.so/app/api/v1/headless/customer", {
            redirect: "error", signal: AbortSignal.timeout(8000), headers: { Authorization: `Bearer ${minted.data.token}`, Accept: "application/json" },
          });
          const result = await response.json();
          if (!response.ok || result.success !== true) throw unavailable();
          points = result.data?.points;
          if (result.data?.id) joyQrCode = `joy_${rawShopifyId}_${result.data.id}_avada`;
        }
        if (typeof points !== "number" || !Number.isFinite(points) || points < 0) throw unavailable();
        return { points, verified: true, source: "JOY", checkedAt: new Date().toISOString(), joyQrCode, tier };
      } catch { throw unavailable(); }
    },
    // Points -> coupon through the REST API (app + secret key). The Joy Headless API
    // (customer token) needs Joy's Ultimate plan, so it is not used.
    // Errors marked redeemNotSent took no points, so the same operation may be tried again.
    // "program" is the one the caller has just read from Joy for this customer; without it, it is read here.
    async redeemHeadless({ shop, customerId, programId, points, program: known }) {
      const rejected = () => Object.assign(new MobileApiError(400, "REDEEM_REJECTED", "포인트 교환이 승인되지 않았습니다. 잔액과 보상 조건을 확인해주세요."), { redeemNotSent: true });
      const id = customerId.split("/").pop();
      let program = known?.id === programId ? known : null;
      try {
        assertShop(shop);
        if (!program) program = (await this.redemptionPrograms({ shop, customerId })).find(p => p.id === programId);
      } catch { throw Object.assign(unavailable(), { redeemNotSent: true }); }
      if (!program?.spendPoint || points % program.spendPoint !== 0) throw rejected();
      const startedAt = Date.now();
      let result;
      try {
        // "dynamic" programs need the points to spend. Without redeemPoint Joy answers invalid_redeem_point,
        // and quantity is left out so that it can never multiply the points.
        result = await call("/programs/redemption/redeem", { programId, shopifyCustomerId: id, redeemPoint: points });
      } catch (error) {
        if (error instanceof JoyRequestError && error.definitive)
          throw rejected();
        throw new MobileApiError(503, "REDEEM_UNKNOWN", "교환 결과를 확인하고 있습니다. 같은 요청으로 다시 확인해주세요.");
      }
      const data = result.data || {};
      let code = [data.couponCode, data.code, data.discountCode, data.discount?.code, data.reward?.couponCode]
        .find(value => typeof value === "string" && value.length > 0);
      let rewardId = typeof data.id === "string" ? data.id : typeof data.reward?.id === "string" ? data.reward.id : null;
      if (!code) {
        // Some responses carry no code: take the newest reward made for this customer since the request started.
        const latest = await call(`/rewards?${new URLSearchParams({ shopifyCustomerId: id, limit: "5" })}`).catch(() => null);
        const row = (Array.isArray(latest?.data) ? latest.data : []).find(item =>
          String(item.shopifyCustomerId) === id && typeof item.couponCode === "string" &&
          (!item.createdAt || Date.parse(item.createdAt) >= startedAt - 60000));
        code = row?.couponCode; rewardId = rewardId || row?.id || null;
      }
      if (!code) throw new MobileApiError(503, "REDEEM_UNKNOWN", "교환 결과를 확인하고 있습니다. 같은 요청으로 다시 확인해주세요.");
      return { id: rewardId || code, couponCode: code.slice(0, 200), pointsSpent: points };
    },
    // The coupon of an operation whose answer was lost. Read-only: never spends points.
    // Two or more candidates are not guessed between.
    async findRedemption({ shop, customerId, programId, points, since, usedCodes = [] }) {
      await customer(shop, customerId);
      const id = customerId.split("/").pop();
      const latest = await call(`/rewards?${new URLSearchParams({ shopifyCustomerId: id, limit: "50" })}`)
        .catch(() => { throw new MobileApiError(503, "REDEEM_UNKNOWN", "교환 결과를 확인하고 있습니다. 같은 요청으로 다시 확인해주세요."); });
      const from = new Date(since).getTime() - 5000;
      const rows = (Array.isArray(latest.data) ? latest.data : []).filter(item =>
        String(item.shopifyCustomerId) === id && typeof item.couponCode === "string" && item.couponCode &&
        Date.parse(item.createdAt) >= from && !usedCodes.includes(item.couponCode.slice(0, 200)) &&
        (item.programId == null || item.programId === programId));
      if (rows.length !== 1) return null;
      return { id: typeof rows[0].id === "string" ? rows[0].id : rows[0].couponCode, couponCode: rows[0].couponCode.slice(0, 200), pointsSpent: points };
    },
    async redemptionPrograms({ shop, customerId, context }) {
      await customer(shop, customerId, context);
      const params = new URLSearchParams({ shopifyCustomerId: customerId.split("/").pop() });
      const result = await call(`/programs/redemption?${params}`);
      if (!Array.isArray(result.data)) throw unavailable();
      return result.data.filter(p => p.status === true && p.isDraft !== true && p.expired !== true && p.showLoyaltyPage === true)
        .filter(p => typeof p.id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(p.id) && typeof p.title === "string")
        .map(p => ({ id: p.id, title: p.title.slice(0,200), event: p.event, redeemType: p.redeemType,
          spendPoint: Number.isFinite(p.spendPoint) && p.spendPoint > 0 ? p.spendPoint : null,
          earnAmount: Number.isFinite(p.earnAmount) && p.earnAmount > 0 ? p.earnAmount : null }));
    },
    async customerRewards({ shop, customerId, context, after }) {
      await customer(shop, customerId, context);
      if (after && !/^[a-zA-Z0-9_-]{1,128}$/.test(after)) throw unavailable();
      const params = new URLSearchParams({ shopifyCustomerId: customerId.split("/").pop(), limit: "50" });
      if (after) params.set("after", after);
      const result = await call(`/rewards?${params}`);
      if (!Array.isArray(result.data)) throw unavailable();
      const items = result.data.map(row => {
        if (String(row.shopifyCustomerId) !== customerId.split("/").pop() || typeof row.id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(row.id)) throw unavailable();
        return { id: row.id, code: typeof row.couponCode === "string" ? row.couponCode.slice(0,200) : null,
          title: typeof row.programTitle === "string" ? row.programTitle.slice(0,200) : "",
          description: typeof row.programDescription === "string" ? row.programDescription.slice(0,200) : "",
          status: typeof row.discountStatus === "string" ? row.discountStatus : null,
          expiresAt: row.expiredAt || null, createdAt: row.createdAt || null };
      });
      const hasMore = result.meta?.pagination?.hasNext === true;
      const nextCursor = hasMore ? items.at(-1)?.id : null;
      if (hasMore && (!nextCursor || nextCursor === after)) throw unavailable();
      return { items, hasMore, nextCursor };
    },
    async transactions({ shop, customerId, after, context }) {
      await customer(shop, customerId, context);
      if (after && !/^[a-zA-Z0-9_-]{1,128}$/.test(after)) throw unavailable();
      const params = new URLSearchParams({ shopifyCustomerId: customerId.split("/").pop(), limit: "50" });
      if (after) params.set("after", after);
      const result = await call(`/transactions?${params}`);
      if (!Array.isArray(result.data)) throw unavailable();
      const items = result.data.flatMap(row => {
        if (String(row.shopifyCustomerId) !== customerId.split("/").pop() || typeof row.id !== "string" ||
            !/^[a-zA-Z0-9_-]{1,128}$/.test(row.id) || !Number.isFinite(Date.parse(row.createdAt))) throw unavailable();
        // Joy also includes tier-change events, which have no point amounts.
        if (row.oldPoint == null && row.newPoint == null) return [];
        if (!Number.isFinite(row.oldPoint) || !Number.isFinite(row.newPoint)) throw unavailable();
        return [{ id: row.id, change: row.newPoint - row.oldPoint, createdAt: row.createdAt,
          event: typeof row.event === "string" ? row.event.slice(0, 100) : "",
          reason: typeof row.reason === "string" ? row.reason.slice(0, 100) : "" }];
      });
      const hasNext = result.meta?.pagination?.hasNext === true;
      const nextCursor = hasNext ? result.data.at(-1)?.id : null;
      if (hasNext && (!nextCursor || nextCursor === after)) throw unavailable();
      return { items, nextCursor };
    },
    async prepare({ shop, customerId }) {
      const data = await customer(shop, customerId);
      if (data.type !== "member" || data.hasJoinedProgram === false) throw new MobileApiError(409, "LOYALTY_NOT_ENROLLED", "포인트 프로그램 가입 상태를 확인해주세요.");
    },
    async award({ customerId, points, reference, reason, note }) {
      await call("/transactions/points/award", { shopifyCustomerId: customerId.split("/").pop(), point: points,
        adminNote: reference, reason, userNote: note });
    },
    async reconcile({ shop, customerId, reference, points, createdAt }) {
      await customer(shop, customerId);
      let after;
      const seen = new Set();
      for (let page = 0; page < 10; page++) {
        const params = new URLSearchParams({ shopifyCustomerId: customerId.split("/").pop(), limit: "100", source: "rest_api",
          created_at_min: new Date(new Date(createdAt).getTime() - 300000).toISOString() });
        if (after) params.set("after", after);
        const result = await call(`/transactions?${params}`);
        if (!Array.isArray(result.data)) throw unavailable();
        const transaction = result.data.find(row => {
          const delta = Number.isFinite(row.oldPoint) && Number.isFinite(row.newPoint)
            ? row.newPoint - row.oldPoint : row.earnPoint;
          return row.adminNote === reference && delta === points && typeof row.id === "string" &&
            String(row.shopifyCustomerId) === customerId.split("/").pop();
        });
        if (transaction) return { transactionId: transaction.id };
        if (!result.meta?.pagination?.hasNext) return null;
        after = result.data.at(-1)?.id;
        if (!after || seen.has(after)) throw unavailable();
        seen.add(after);
      }
      return null; // Absence never authorizes resending an uncertain award.
    },
  };
}
