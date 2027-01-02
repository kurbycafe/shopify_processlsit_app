import { berlinToday } from "../utils/berlinDate.js";
import { jsonCorsHeaders } from "../utils/cors.server.js";

const MONTHS = 3;
const CURRENCY = "EUR";
const MAX_CENTS = 2147483647;
const WRITE_TIMEOUT = 30000;

export function cutoffDay(now) {
  const [y, m, d] = berlinToday(now).split("-").map(Number);
  const end = new Date(Date.UTC(y, m - MONTHS, 0));
  end.setUTCDate(Math.min(d, end.getUTCDate()));
  return end.toISOString().slice(0, 10);
}

export function asCents(price) {
  if (price?.currencyCode !== CURRENCY || !/^\d{1,8}(?:\.\d{1,2})?$/.test(price.amount)) {
    throw new Error("INVALID_PRICE");
  }
  const value = Math.round(Number(price.amount) * 100);
  if (value > MAX_CENTS) throw new Error("INVALID_PRICE");
  return value;
}

// A fresh sample per Berlin day, plus all observed price changes within the day.
// Replayed or late responses cannot overwrite a newer observation.
export function samplesToAdd(rows, previous, shop, now) {
  const day = berlinToday(now);
  const seen = new Set();
  const data = [];
  for (const { variantId, cents } of rows) {
    if (!/^[1-9]\d{0,19}$/.test(variantId) || seen.has(variantId) ||
        !Number.isInteger(cents) || cents < 0 || cents > MAX_CENTS) throw new Error("INVALID_VARIANT_SAMPLE");
    seen.add(variantId);
    const last = previous.get(variantId);
    if (last && (last.observedAt >= now || (last.day === day && last.cents === cents))) continue;
    data.push({ shop, variantId, day, cents, observedAt: now });
  }
  return data;
}

export async function savePrices(db, shop, rows, now = new Date()) {
  if (!rows.length) throw new Error("EMPTY_PRICE_FEED");
  return db.$transaction(async tx => {
    // All writers serialize per shop, including concurrent cron retries.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${"prices:" + shop}))::text`;
    const day = berlinToday(now);
    const latest = await tx.$queryRaw`
      SELECT DISTINCT ON ("variantId") "variantId", "cents", "day", "observedAt"
      FROM "StorePriceSample" WHERE shop = ${shop} AND "day" >= ${day}
      ORDER BY "variantId", "observedAt" DESC`;
    const data = samplesToAdd(rows, new Map(latest.map(x => [x.variantId, x])), shop, now);
    const added = data.length ? await tx.storePriceSample.createMany({ data, skipDuplicates: true }) : { count: 0 };
    const expired = await tx.storePriceSample.deleteMany({ where: { shop, day: { lt: cutoffDay(now) } } });
    return { scanned: rows.length, written: added.count, expired: expired.count };
  }, { timeout: WRITE_TIMEOUT });
}

export async function readPrices(db, shop, variantId, now = new Date()) {
  return db.storePriceSample.findMany({
    where: { shop, variantId, day: { gte: cutoffDay(now) }, observedAt: { lte: now } },
    orderBy: { observedAt: "asc" }, select: { day: true, cents: true, observedAt: true },
  });
}

// The record behind the website's price chart, for the mobile app.
// Public like the prices themselves: only products listed in the online shop are recorded.
export async function mobilePriceHistory(request, db, shopOf) {
  const headers = jsonCorsHeaders(request, { extra: { "Cache-Control": "public, max-age=300, s-maxage=300" } });
  const fail = (status) => Response.json({ success: false }, { status, headers: { ...headers, "Cache-Control": "no-store" } });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  const variant = new URL(request.url).searchParams.get("variant");
  if (!/^[1-9]\d{0,19}$/.test(variant ?? "")) return fail(400);
  try {
    return Response.json({ variant, market: "DE", currency: "EUR", samples: await readPrices(db, shopOf(), variant) }, { headers });
  } catch (error) {
    console.warn("[Price history] Read failed", error?.message);
    return fail(503);
  }
}
