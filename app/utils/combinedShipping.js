// Combined shipping (합출고) classification for Lieferschein order lists.
// Only active, unshipped orders from the same customer within 72 hours (3 days) are grouped:
// - SAME_DAY ("합출고"): another eligible order exists on the same Europe/Berlin calendar day.
// - POSSIBLE ("합출고 가능성 있음"): another eligible order exists within 72h, on a different day.

export const COMBINED_SHIPPING_WINDOW_MS = 72 * 60 * 60 * 1000;
export const COMBINED_SHIPPING_TIMEZONE = "Europe/Berlin";

export const COMBINED_SHIPPING_TYPE = {
  SAME_DAY: "SAME_DAY",
  POSSIBLE: "POSSIBLE",
};

const BERLIN_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: COMBINED_SHIPPING_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function normalizeEmail(email) {
  if (typeof email !== "string") return "";
  const trimmed = email.trim().toLowerCase();
  if (!trimmed || trimmed === "-") return "";
  return trimmed;
}

function parseTimestampMs(raw) {
  if (!raw) return null;
  const ms = raw instanceof Date ? raw.getTime() : Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : null;
}

export function getBerlinDateKey(timestampMs) {
  return BERLIN_DATE_FORMATTER.format(new Date(timestampMs));
}

function isEligibleForCombinedShipping(order) {
  if (!order) return false;
  if (order.isCancelled || order.cancelledAt) return false;
  if (!order.isDraft && order.fulfillmentStatus === "FULFILLED") return false;
  return Boolean(normalizeEmail(order.email)) && parseTimestampMs(order.createdAtRaw) !== null;
}

/**
 * Annotates orders with combined-shipping metadata scoped to a 72-hour window.
 */
export function annotateCombinedShipping(orders) {
  if (!Array.isArray(orders) || orders.length === 0) return [];

  const byEmail = new Map();
  const metaByIndex = orders.map((order) => {
    if (!isEligibleForCombinedShipping(order)) return null;
    const emailKey = normalizeEmail(order.email);
    const createdAtMs = parseTimestampMs(order.createdAtRaw);
    const berlinDate = getBerlinDateKey(createdAtMs);
    const entry = { id: order.id, name: order.name, emailKey, createdAtMs, berlinDate };
    const bucket = byEmail.get(emailKey);
    if (bucket) bucket.push(entry);
    else byEmail.set(emailKey, [entry]);
    return entry;
  });

  return orders.map((order, index) => {
    const entry = metaByIndex[index];
    if (!entry) {
      return {
        ...order,
        hasCombinedShipping: false,
        combinedShippingType: null,
        combinedCount: 0,
        combinedOrderNames: [],
      };
    }

    const bucket = byEmail.get(entry.emailKey) || [];
    const withinWindow = bucket.filter(
      (candidate) => Math.abs(entry.createdAtMs - candidate.createdAtMs) <= COMBINED_SHIPPING_WINDOW_MS,
    );

    if (withinWindow.length <= 1) {
      return {
        ...order,
        hasCombinedShipping: false,
        combinedShippingType: null,
        combinedCount: 0,
        combinedOrderNames: [],
      };
    }

    const sameDayMatches = withinWindow.filter((candidate) => candidate.berlinDate === entry.berlinDate);
    const combinedShippingType =
      sameDayMatches.length > 1
        ? COMBINED_SHIPPING_TYPE.SAME_DAY
        : COMBINED_SHIPPING_TYPE.POSSIBLE;

    return {
      ...order,
      hasCombinedShipping: true,
      combinedShippingType,
      combinedCount: withinWindow.length,
      combinedOrderNames: withinWindow.map((candidate) => candidate.name),
    };
  });
}
