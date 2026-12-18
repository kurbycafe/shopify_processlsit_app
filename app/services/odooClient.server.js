import dayjs from "dayjs";
import { readOdooRestock } from "./odooRestock.js";

// ============================================================================
// Odoo ERP Central Client (Environment Variables with Dawayo Defaults)
// ============================================================================
const DEFAULT_ODOO_URL = "https://popeye.odoo.com/jsonrpc";
const DEFAULT_ODOO_DB = "dawayoerp-popeye-odoo1-live-28006356";
const DEFAULT_ODOO_USER = "dawayo.odoo@gmail.com";

function getOdooConfig() {
  const url = process.env.ODOO_URL || DEFAULT_ODOO_URL;
  const db = process.env.ODOO_DB || DEFAULT_ODOO_DB;
  const user = process.env.ODOO_USER || DEFAULT_ODOO_USER;
  const apiKey = process.env.ODOO_API_KEY;

  const isConfigured = Boolean(url && db && user && apiKey);
  return { url, db, user, apiKey, isConfigured };
}

export function isOdooConfigured() {
  return getOdooConfig().isConfigured;
}

// In-memory Authentication and Data Caches with bounded size
let cachedSession = {
  uid: null,
  expiresAt: 0,
};
let uidInFlight = null;

const MAX_CACHE_ENTRIES = 2000;
const skuEtaCache = new Map(); // SKU -> { etaDate: string, cachedAt: number }
const binLocationCache = new Map(); // SKU -> { bin: string, cachedAt: number }
const poItemsCache = new Map(); // PO ref -> { items: Array, cachedAt: number }
const poItemsInFlight = new Map();
const ETA_CACHE_TTL_MS = 15 * 60 * 1000; // 15 Minutes
const BIN_CACHE_TTL_MS = 30 * 60 * 1000; // 30 Minutes
const PO_ITEMS_CACHE_TTL_MS = 3 * 60 * 1000; // 3 Minutes
const AUTH_CACHE_TTL_MS = 30 * 60 * 1000; // 30 Minutes
const REQUEST_TIMEOUT_MS = 7000; // 7 Seconds default

function safeSetCache(cacheMap, key, value) {
  if (cacheMap.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cacheMap.keys().next().value;
    if (oldestKey) cacheMap.delete(oldestKey);
  }
  cacheMap.set(key, value);
}

/**
 * Wraps a fetch call with an AbortController timeout
 */
async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    return response;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Creates standardized Odoo JSON-RPC 2.0 payload with optional kwargs
 */
function createJsonRpcPayload(service, method, args, kwargs = null) {
  const params = { service, method, args };
  if (kwargs && typeof kwargs === "object") {
    params.kwargs = kwargs;
  }
  return {
    jsonrpc: "2.0",
    method: "call",
    params,
    id: Math.floor(Math.random() * 1000000),
  };
}

/**
 * Authenticates with Odoo JSON-RPC, utilizing cached session UID when valid
 */
export async function getOdooUid() {
  const config = getOdooConfig();
  if (!config.isConfigured) {
    return null;
  }

  const now = Date.now();
  if (cachedSession.uid && cachedSession.expiresAt > now) {
    return cachedSession.uid;
  }
  if (uidInFlight) {
    return uidInFlight;
  }

  uidInFlight = (async () => {
    try {
      const res = await fetchWithTimeout(
        config.url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            createJsonRpcPayload("common", "login", [
              config.db,
              config.user,
              config.apiKey,
            ])
          ),
        },
        5000
      );

      const json = await res.json();
      if (json.error) {
        console.warn("Odoo JSON-RPC Auth Warning:", json.error.message || json.error.data);
        return null;
      }

      const uid = json.result;
      if (uid && typeof uid === "number") {
        cachedSession = {
          uid,
          expiresAt: Date.now() + AUTH_CACHE_TTL_MS,
        };
        return uid;
      }

      return null;
    } catch (err) {
      console.warn("Odoo login network/timeout warning:", err.message);
      return null;
    } finally {
      uidInFlight = null;
    }
  })();

  return uidInFlight;
}

/**
 * Authenticated execute_kw caller that throws on any Odoo failure, so callers
 * never mistake an outage for an empty result.
 */
export async function getOdooRpc(timeoutMs = REQUEST_TIMEOUT_MS) {
  const config = getOdooConfig();
  if (!config.isConfigured) throw new Error("ODOO_NOT_CONFIGURED");
  const uid = await getOdooUid();
  if (!uid) throw new Error("ODOO_AUTH_UNAVAILABLE");
  return async (model, method, args, kwargs = {}) => {
    const response = await fetchWithTimeout(config.url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(createJsonRpcPayload("object", "execute_kw", [config.db, uid, config.apiKey, model, method, args, kwargs])),
    }, timeoutMs);
    if (!response.ok) throw new Error("ODOO_UNAVAILABLE");
    const payload = await response.json();
    if (payload.error || payload.result === undefined) throw new Error("ODOO_QUERY_FAILED");
    return payload.result;
  };
}

/**
 * Queries incoming container moves for a specific SKU from Odoo ERP
 */
const etaRequests = new Map();
export async function getRestockDetailsBySku(sku) {
  const key = typeof sku === "string" ? sku.trim() : "";
  if (!key) return { estimatedDate: null, updatedAt: null, scheduleStatus: "NOT_PLANNED" };
  const cached = skuEtaCache.get(key);
  if (cached && Date.now() - cached.cachedAt < ETA_CACHE_TTL_MS) return cached.data;
  if (etaRequests.has(key)) return etaRequests.get(key);
  const pending = (async () => {
    const rpc = await getOdooRpc(5000);
    const data = await readOdooRestock({ rpc, sku: key, today: dayjs().format("YYYY-MM-DD") });
    safeSetCache(skuEtaCache, key, { data, cachedAt: Date.now() });
    return data;
  })().finally(() => etaRequests.delete(key));
  etaRequests.set(key, pending);
  return pending;
}

export async function getEtaBySku(sku, { strict = false } = {}) {
  try { return (await getRestockDetailsBySku(sku)).estimatedDate; }
  catch (error) {
    if (strict) throw error;
    console.warn("Odoo ETA query unavailable");
    return null;
  }
}

/**
 * Retrieves upcoming incoming container pickings for operations dashboard
 */
// The dashboard calls this on every load; Odoo's receipt list changes slowly.
const UPCOMING_TTL_MS = 5 * 60 * 1000;
let upcomingCache = null;
let upcomingInFlight = null;
export async function getUpcomingContainers() {
  if (upcomingCache && Date.now() - upcomingCache.at < UPCOMING_TTL_MS) return upcomingCache.value;
  if (upcomingInFlight) return upcomingInFlight;
  upcomingInFlight = readUpcomingContainers()
    .then((value) => {
      // Failures come back as []; do not keep them.
      if (value.length) upcomingCache = { at: Date.now(), value };
      return value;
    })
    .finally(() => {
      upcomingInFlight = null;
    });
  return upcomingInFlight;
}

async function readUpcomingContainers() {
  const config = getOdooConfig();
  if (!config.isConfigured) return [];

  const uid = await getOdooUid();
  if (!uid) return [];

  try {
    const pickingsResponse = await fetchWithTimeout(
      config.url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          createJsonRpcPayload("object", "execute_kw", [
            config.db,
            uid,
            config.apiKey,
            "stock.picking",
            "search_read",
            [[
              ["state", "in", ["assigned", "confirmed", "waiting", "done"]],
              "|",
              ["picking_type_id.code", "=", "incoming"],
              ["name", "like", "/IN/"],
              ["origin", "!=", false],
            ]],
            {
              fields: ["id", "name", "origin", "scheduled_date", "date_done", "state", "partner_id", "backorder_id"],
              order: "id desc",
              limit: 60,
            },
          ])
        ),
      },
      6000
    );

    const pickingsJson = await pickingsResponse.json();
    const records = pickingsJson?.result || [];
    const staleBackorderCutoff = dayjs().subtract(14, "day").format("YYYY-MM-DD");
    const recentDoneCutoff = dayjs().subtract(45, "day").format("YYYY-MM-DD");
    const maxDoneFutureDate = dayjs().add(14, "day").format("YYYY-MM-DD");

    const byOrigin = new Map();
    for (const r of records) {
      const origin = String(r.origin || "").trim();
      if (!origin) continue;
      let rawDate = r.scheduled_date || r.date_done;
      // Guard against year typos on completed receipts (e.g. scheduled_date in 2027 when date_done was months ago)
      if (r.state === "done" && r.date_done && r.scheduled_date) {
        const schedStr = dayjs(r.scheduled_date).format("YYYY-MM-DD");
        if (schedStr > maxDoneFutureDate) {
          rawDate = r.date_done;
        }
      }
      const eta = rawDate ? dayjs(rawDate).format("YYYY-MM-DD") : "미정";
      const isBackorder = Array.isArray(r.backorder_id) && r.backorder_id.length > 0;

      // Skip ancient residual backorders (e.g. 1-2 unreceived items from months ago)
      if (isBackorder && r.state !== "done" && eta !== "미정" && eta < staleBackorderCutoff) {
        continue;
      }
      // Skip very old completed receipts outside the 45-day dashboard window
      if (r.state === "done" && eta !== "미정" && eta < recentDoneCutoff) {
        continue;
      }

      const existing = byOrigin.get(origin);
      // Prefer the primary receipt (!isBackorder) over a residual backorder for the same PO
      if (!existing || (existing.isBackorder && !isBackorder)) {
        byOrigin.set(origin, {
          id: r.id,
          name: r.name,
          containerRef: origin,
          eta,
          state: r.state,
          supplier: r.partner_id ? r.partner_id[1] : "알 수 없음",
          isBackorder,
        });
      }
    }

    return [...byOrigin.values()]
      .map(({ isBackorder: _ignored, ...item }) => item)
      .sort(
        (a, b) =>
          String(b.eta).localeCompare(String(a.eta)) ||
          (Number(b.id) || 0) - (Number(a.id) || 0)
      )
      .slice(0, 5);
  } catch (error) {
    console.warn("Odoo container fetch warning:", error.message);
    return [];
  }
}

/**
 * Queries container PO lines by purchase order number
 */
export async function getContainerItemsByPo(containerRef) {
  if (!containerRef) return [];
  const cleanRef = String(containerRef).trim();
  if (!cleanRef) return [];

  const cached = poItemsCache.get(cleanRef);
  if (cached && Date.now() - cached.cachedAt < PO_ITEMS_CACHE_TTL_MS) {
    return cached.items;
  }
  if (poItemsInFlight.has(cleanRef)) {
    return poItemsInFlight.get(cleanRef);
  }

  const config = getOdooConfig();
  if (!config.isConfigured) return [];

  const task = (async () => {
    const uid = await getOdooUid();
    if (!uid) return [];

    try {
      const poRes = await fetchWithTimeout(
        config.url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            createJsonRpcPayload("object", "execute_kw", [
              config.db,
              uid,
              config.apiKey,
              "purchase.order",
              "search_read",
              [[["name", "ilike", cleanRef]]],
              { fields: ["id", "order_line"], limit: 1 },
            ])
          ),
        },
        5000
      );

      const poJson = await poRes.json();
      const po = poJson?.result?.[0];
      if (!po || !po.order_line || po.order_line.length === 0) return [];

      const linesRes = await fetchWithTimeout(
        config.url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            createJsonRpcPayload("object", "execute_kw", [
              config.db,
              uid,
              config.apiKey,
              "purchase.order.line",
              "read",
              [po.order_line],
              { fields: ["name", "product_qty", "price_unit", "product_id"] },
            ])
          ),
        },
        5000
      );

      const linesJson = await linesRes.json();
      const lines = linesJson?.result || [];

      const items = lines.map((l) => ({
        productName: l.name ? l.name.split("\n")[0] : "알 수 없음",
        qty: l.product_qty || 0,
        price: l.price_unit || 0,
      }));
      if (items.length > 0) {
        safeSetCache(poItemsCache, cleanRef, { items, cachedAt: Date.now() });
      }
      return items;
    } catch (err) {
      console.warn(`Failed to fetch PO lines for [${cleanRef}]:`, err.message);
      return [];
    }
  })().finally(() => {
    poItemsInFlight.delete(cleanRef);
  });

  poItemsInFlight.set(cleanRef, task);
  return task;
}

/**
 * Full container & product detail fetch from Odoo ERP for catalog / receiving
 */
export async function fetchOdooContainerProducts(containerRef, { exact = false } = {}) {
  if (!containerRef || typeof containerRef !== "string" || !containerRef.trim()) {
    throw new Error("컨테이너(PO) 번호가 제공되지 않았습니다.");
  }

  const config = getOdooConfig();
  if (!config.isConfigured) {
    throw new Error("Odoo ERP 연동 설정이 유효하지 않습니다.");
  }

  const uid = await getOdooUid();
  if (!uid) {
    throw new Error("Odoo ERP 로그인 인증에 실패했습니다.");
  }

  const cleanRef = containerRef.trim();

  try {
    // 1. Purchase Order 검색
    const posRes = await fetchWithTimeout(
      config.url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          createJsonRpcPayload("object", "execute_kw", [
            config.db,
            uid,
            config.apiKey,
            "purchase.order",
            "search_read",
            [[["name", exact ? "=" : "ilike", cleanRef]]],
            { fields: ["id", "name", "order_line", "partner_id", "date_planned", "state"], limit: 1 },
          ])
        ),
      },
      6000
    );

    const posJson = await posRes.json();
    if (posJson.error) throw new Error("Odoo purchase order query failed.");
    const pos = posJson?.result || [];
    if (pos.length === 0) {
      throw new Error(`컨테이너(주문) '${cleanRef}'에 해당하는 Odoo PO를 찾을 수 없습니다.`);
    }

    const po = pos[0];
    const partnerId = po.partner_id ? po.partner_id[1] : "알 수 없음";
    const scheduledDate = po.date_planned ? dayjs(po.date_planned).format("YYYY-MM-DD") : null;
    const poState = po.state || "draft";

    if (!po.order_line || po.order_line.length === 0) {
      return { poName: po.name, partnerId, scheduledDate, poState, items: [] };
    }

    // 2. PO Lines 조회
    const linesRes = await fetchWithTimeout(
      config.url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          createJsonRpcPayload("object", "execute_kw", [
            config.db,
            uid,
            config.apiKey,
            "purchase.order.line",
            "read",
            [po.order_line],
            { fields: ["id", "product_id", "product_qty", "price_unit", "name", "unit_per_box", "box_qty"] },
          ])
        ),
      },
      7000
    );

    const linesJson = await linesRes.json();
    if (linesJson.error) throw new Error("Odoo purchase order lines query failed.");
    const lines = linesJson?.result || [];

    // 3. 제품 상세 (SKU, 바코드) 조회
    const productIds = lines
      .map((l) => (Array.isArray(l.product_id) ? l.product_id[0] : l.product_id))
      .filter(Boolean);
    const productMap = {};

    if (productIds.length > 0) {
      const prodRes = await fetchWithTimeout(
        config.url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            createJsonRpcPayload("object", "execute_kw", [
              config.db,
              uid,
              config.apiKey,
              "product.product",
              "read",
              [productIds],
              { fields: ["id", "default_code", "barcode", "name"] },
            ])
          ),
        },
        7000
      );

      const prodJson = await prodRes.json();
      if (prodJson.error) throw new Error("Odoo product query failed.");
      const products = prodJson?.result || [];
      products.forEach((p) => {
        productMap[p.id] = p;
      });
    }

    // 4. 아이템 매핑 (동일 SKU/바코드 중복 발주 라인 합산)
    const itemsMap = new Map();
    lines.forEach((l) => {
      const prodId = Array.isArray(l.product_id) ? l.product_id[0] : l.product_id;
      const prod = productMap[prodId];
      const sku = prod?.default_code ? String(prod.default_code).trim() : "";
      const barcode = prod?.barcode ? String(prod.barcode).trim() : "";
      const odooName = l.name ? String(l.name).split("\n")[0].trim() : prod?.name || "품목";
      const key = sku || barcode || (prodId ? `odoo-${prodId}` : `line-${l.id}`);
      const existing = itemsMap.get(key);
      if (existing) {
        existing.qty += Math.max(0, Math.round(Number(l.product_qty) || 0));
        existing.boxQty += Math.max(0, Math.round(Number(l.box_qty) || 0));
      } else {
        itemsMap.set(key, {
          odooProductId: prodId || null,
          sku,
          barcode,
          odooName,
          qty: Math.max(0, Math.round(Number(l.product_qty) || 0)),
          wholesalePrice: Number(l.price_unit) || 0,
          unitPerBox: Math.max(0, Math.round(Number(l.unit_per_box) || 0)),
          boxQty: Math.max(0, Math.round(Number(l.box_qty) || 0)),
        });
      }
    });
    const items = [...itemsMap.values()];

    return {
      poName: po.name,
      partnerId,
      scheduledDate,
      poState,
      items,
    };
  } catch (error) {
    console.warn("fetchOdooContainerProducts error:", error.message);
    throw error;
  }
}

/**
 * Fetches multiple SKU warehouse bin locations in a single batch query
 */
export async function fetchOdooBinLocations(skus = [], { strict = false } = {}) {
  if (!Array.isArray(skus) || skus.length === 0) return {};

  const cleanSkus = [...new Set(skus.map((s) => String(s || "").trim()).filter(Boolean))];
  if (cleanSkus.length === 0) return {};

  const config = getOdooConfig();
  if (!config.isConfigured) {
    if (strict) throw new Error("Odoo 위치 조회 설정이 필요합니다.");
    const fallback = {};
    cleanSkus.forEach((s) => { fallback[s] = "위치 미지정"; });
    return fallback;
  }

  const resultMap = {};
  const missingSkus = [];
  const now = Date.now();

  cleanSkus.forEach((sku) => {
    const cached = binLocationCache.get(sku);
    if (cached && now - cached.cachedAt < BIN_CACHE_TTL_MS) {
      resultMap[sku] = cached.bin;
    } else {
      missingSkus.push(sku);
    }
  });

  if (missingSkus.length === 0) {
    return resultMap;
  }

  const uid = await getOdooUid();
  if (!uid) {
    if (strict) throw new Error("Odoo 위치 인증에 실패했습니다. 다시 시도해 주세요.");
    missingSkus.forEach((sku) => {
      resultMap[sku] = "위치 미지정";
    });
    return resultMap;
  }

  try {
    const searchResponse = await fetchWithTimeout(
      config.url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          createJsonRpcPayload(
            "object",
            "execute_kw",
            [
              config.db,
              uid,
              config.apiKey,
              "stock.quant",
              "search_read",
              [[["product_id.default_code", "in", missingSkus]]],
            ],
            {
              fields: [
                "product_reference_code",
                "location_id",
                "shelf_location",
                "warehouse_id",
                "product_id",
                "quantity",
              ],
            }
          )
        ),
      },
      7000
    );

    const searchData = await searchResponse.json();
    if (!searchResponse.ok || searchData.error || !Array.isArray(searchData.result)) throw new Error("Odoo 위치 조회에 실패했습니다.");
    const quants = searchData.result;

    const rawDataMap = {};
    missingSkus.forEach((sku) => {
      rawDataMap[sku] = [];
    });

    quants.forEach((quant) => {
      // 1. SKU 매칭 (product_reference_code 또는 product_id 문자열 추출)
      let sku = quant.product_reference_code;
      if (!sku && Array.isArray(quant.product_id) && quant.product_id[1]) {
        const match = quant.product_id[1].match(/\[(.*?)\]/);
        if (match && match[1]) {
          sku = match[1].trim();
        }
      }

      if (!sku || !rawDataMap[sku]) return;

      // 2. 레갈 번호(shelf_location) 추출
      const shelf = quant.shelf_location;
      if (!shelf) return;

      const locationName = Array.isArray(quant.location_id) ? quant.location_id[1] : (quant.location_id || "");
      const warehouseName = Array.isArray(quant.warehouse_id) ? quant.warehouse_id[1] : (quant.warehouse_id || "");

      rawDataMap[sku].push({
        shelf: String(shelf).trim(),
        locationName,
        warehouseName,
        isStore:
          locationName.includes("STORE") ||
          locationName.includes("Shop") ||
          locationName.includes("매장") ||
          warehouseName.includes("매장"),
      });
    });

    missingSkus.forEach((sku) => {
      const records = rawDataMap[sku] || [];
      if (records.length === 0) {
        resultMap[sku] = "위치 미지정";
        safeSetCache(binLocationCache, sku, { bin: "위치 미지정", cachedAt: now });
        return;
      }

      const storeRecords = records.filter((r) => r.isStore);
      const normalRecords = records.filter((r) => !r.isStore);
      const storeShelf = storeRecords.length > 0 ? storeRecords[0].shelf : null;
      const normalShelf = normalRecords.length > 0 ? normalRecords[0].shelf : null;

      let binLocation = "위치 미지정";
      if (storeShelf && normalShelf && storeShelf !== normalShelf) {
        binLocation = `${storeShelf} (신창고: ${normalShelf})`;
      } else if (storeShelf) {
        binLocation = storeShelf;
      } else if (normalShelf) {
        binLocation = `*${normalShelf} (신창고)`;
      } else if (records[0]?.shelf) {
        binLocation = records[0].shelf;
      }

      resultMap[sku] = binLocation;
      safeSetCache(binLocationCache, sku, { bin: binLocation, cachedAt: now });
    });

    return resultMap;
  } catch (err) {
    if (strict) throw new Error("창고 위치를 확인하지 못했습니다. 다시 시도해 주세요.");
    console.warn("Odoo bin location batch fetch warning:", err.message);
    missingSkus.forEach((sku) => {
      resultMap[sku] = "위치 미지정";
    });
    return resultMap;
  }
}

/**
 * Invalidates cache for a specific SKU or all SKUs
 */
export function invalidateOdooCache(sku = null) {
  if (sku) {
    const clean = String(sku).trim();
    skuEtaCache.delete(clean);
    binLocationCache.delete(clean);
  } else {
    skuEtaCache.clear();
    binLocationCache.clear();
    poItemsCache.clear();
    upcomingCache = null;
    cachedSession = { uid: null, expiresAt: 0 };
  }
}
