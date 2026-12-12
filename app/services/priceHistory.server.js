import { berlinToday } from "../utils/berlinDate.js";
export { berlinToday };

// EU Omnibus / PAngV §11: a price reduction must show the lowest price of the 30 days
// before it. Shopify keeps no price history, so a daily cron stores price changes in a
// variant metafield that the app and the theme read: {"history":[{"d","c"}],"lowestPrior":cents|null}.
const NAMESPACE = "dawayo";
const KEY = "price_history";
const DAY_MS = 86400000;
const WRITE_BATCH_SIZE = 25;
const WRITE_CONCURRENCY = 2;

const cents = (value) => /^\d{1,9}(?:\.\d{1,2})?$/.test(String(value ?? "")) ? Math.round(Number(value) * 100) : null;
const dayNumber = (isoDate) => Date.parse(`${isoDate}T00:00:00Z`) / DAY_MS;

function readHistory(raw) {
  try {
    const history = JSON.parse(raw || "{}").history;
    return Array.isArray(history) ? history.filter((e) => /^\d{4}-\d{2}-\d{2}$/.test(e?.d) && Number.isInteger(e?.c) && e.c >= 0) : [];
  } catch {
    return [];
  }
}

// Lowest price in effect during the 30 days before the current price started.
export function lowestPrior(history) {
  if (history.length < 2) return null;
  const windowStart = dayNumber(history.at(-1).d) - 30;
  const prior = history.slice(0, -1).filter((entry, i) => dayNumber(history[i + 1].d) > windowStart);
  return prior.length ? Math.min(...prior.map((e) => e.c)) : null;
}

// Returns the new metafield value, or null when nothing changed.
export function nextPriceHistory(raw, price, today) {
  const current = cents(price);
  if (current === null) return null;
  const history = readHistory(raw);
  if (history.at(-1)?.c === current) return null;
  // Same-day changes replace the day's entry; the last entry is always the live price.
  const kept = history.at(-1)?.d === today ? history.slice(0, -1) : history;
  const next = [...kept, { d: today, c: current }];
  const windowStart = dayNumber(today) - 30;
  const pruned = next.filter((_, i) => i === next.length - 1 || dayNumber(next[i + 1].d) > windowStart);
  return JSON.stringify({ history: pruned, lowestPrior: lowestPrior(pruned) });
}

const DEFINITION_MUTATION = `#graphql
  mutation PriceHistoryDefinition($definition: MetafieldDefinitionInput!) {
    metafieldDefinitionCreate(definition: $definition) { userErrors { code message } }
  }`;
const VARIANTS_QUERY = `#graphql
  query PriceHistoryVariants($after: String) {
    productVariants(first: 250, after: $after) {
      nodes { id price history: metafield(namespace: "${NAMESPACE}", key: "${KEY}") { value } }
      pageInfo { hasNextPage endCursor }
    }
  }`;
const SET_MUTATION = `#graphql
  mutation SetPriceHistory($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) { userErrors { field message } }
  }`;

export async function syncPriceHistory({ query, now = new Date(), budgetMs = 50000, skipDefinition = false }) {
  const started = Date.now();
  if (!skipDefinition) {
    const definition = await query(DEFINITION_MUTATION, { definition: {
      name: "Price history (30 days)", namespace: NAMESPACE, key: KEY, ownerType: "PRODUCTVARIANT", type: "json",
      access: { storefront: "PUBLIC_READ" },
    } });
    const definitionErrors = definition?.data?.metafieldDefinitionCreate?.userErrors || [];
    if (definition?.errors?.length || definitionErrors.some((e) => e.code !== "TAKEN")) throw new Error("PRICE_HISTORY_DEFINITION_FAILED");
  }

  const today = berlinToday(now);
  let after = null, scanned = 0, updated = 0, complete = false;
  // Unchanged variants are skipped, so a run cut off by the time budget resumes next day.
  while (Date.now() - started < budgetMs) {
    const page = await query(VARIANTS_QUERY, { after });
    const connection = page?.data?.productVariants;
    if (page?.errors?.length || !Array.isArray(connection?.nodes)) throw new Error("PRICE_HISTORY_READ_FAILED");
    const changes = connection.nodes
      .map((v) => ({ ownerId: v.id, value: nextPriceHistory(v.history?.value, v.price, today) }))
      .filter((m) => m.value !== null);
    const batches = [];
    for (let i = 0; i < changes.length; i += WRITE_BATCH_SIZE) {
      batches.push(changes.slice(i, i + WRITE_BATCH_SIZE).map((m) => ({ ...m, namespace: NAMESPACE, key: KEY, type: "json" })));
    }
    let timedOut = false;
    for (let i = 0; i < batches.length; i += WRITE_CONCURRENCY) {
      if (i > 0 && Date.now() - started >= budgetMs) { timedOut = true; break; }
      const wave = batches.slice(i, i + WRITE_CONCURRENCY);
      const results = await Promise.all(wave.map((metafields) => query(SET_MUTATION, { metafields })));
      for (let j = 0; j < results.length; j++) {
        const result = results[j];
        if (result?.errors?.length || result?.data?.metafieldsSet?.userErrors?.length) throw new Error("PRICE_HISTORY_WRITE_FAILED");
        updated += wave[j].length;
      }
    }
    scanned += connection.nodes.length;
    if (timedOut) break;
    if (!connection.pageInfo?.hasNextPage) { complete = true; break; }
    after = connection.pageInfo.endCursor;
  }
  return { scanned, updated, complete };
}
