import prisma from "../db.server.js";
import { getShopAliases, resolveCanonicalShop } from "../utils/shopDomain.js";
import { LOYALTY_POLICY } from "./joyLoyalty.server.js";
import { normalizeArrivalCopy, normalizeArrivalSelection, normalizeArrivalOverrides } from "../utils/arrivalCopy.js";
import { normalizePickupSettings } from "../utils/pickupSlots.js";
import { BANNER_GRADIENT_PRESETS } from "../constants/bannerPresets.js";
import {
  getCachedStorefrontConfig,
  setCachedStorefrontConfig,
  invalidateStorefrontCache,
} from "./storefrontCache.server.js";
export { normalizeArrivalCopy, resolveCanonicalShop, BANNER_GRADIENT_PRESETS, invalidateStorefrontCache };

export const ALLOWED_CATEGORY_ICONS = [
  "Sparkles",
  "Soup",
  "Utensils",
  "Snowflake",
  "Cookie",
  "CupSoda",
  "Coffee",
  "LayoutGrid",
  "ShieldCheck",
  "Flame",
  "Package",
];

export const DEFAULT_BANNERS = [];
export const DEFAULT_HOT_DEALS = [];
export const DEFAULT_CATEGORIES = [];
export const DEFAULT_PRODUCT_OVERRIDES = [];
export const DEFAULT_GROUP_BUYING = [];
export const DEFAULT_SUBSCRIPTION_PLANS = [];
export const DEFAULT_BRANDS = [
  {
    id: "b_nongshim",
    brandKey: "nongshim",
    nameKo: "농심",
    nameDe: "Nongshim",
    nameEn: "Nongshim",
    tag: "NONGSHIM",
    filter: "농심",
    descKo: "한국 대표 라면과 스낵",
    descDe: "Ramyun & Koreanische Snacks",
    descEn: "Authentic Korean Ramyun & Snacks",
    sortOrder: 1,
    isActive: true,
    productIds: [],
    assignedProducts: []
  },
  {
    id: "b_cj",
    brandKey: "cj",
    nameKo: "CJ 비비고",
    nameDe: "CJ Bibigo",
    nameEn: "CJ Bibigo",
    tag: "BIBIGO",
    filter: "CJ",
    descKo: "만두, 장류 및 한식 간편식",
    descDe: "Koreanische Teigtaschen & Fertiggerichte",
    descEn: "Korean Mandu & Traditional Cuisine",
    sortOrder: 2,
    isActive: true,
    productIds: [],
    assignedProducts: []
  },
  {
    id: "b_samyang",
    brandKey: "samyang",
    nameKo: "삼양",
    nameDe: "Samyang",
    nameEn: "Samyang",
    tag: "BULDARK",
    filter: "삼양",
    descKo: "전 세계를 사로잡은 불닭 시리즈",
    descDe: "Feurige Buldak Ramyun & Nudeln",
    descEn: "World Famous Buldak Spicy Noodles",
    sortOrder: 3,
    isActive: true,
    productIds: [],
    assignedProducts: []
  },
  {
    id: "b_ottogi",
    brandKey: "ottogi",
    nameKo: "오뚜기",
    nameDe: "Ottogi",
    nameEn: "Ottogi",
    tag: "OTTOGI",
    filter: "오뚜기",
    descKo: "진라면, 카레, 참기름 및 조미식품",
    descDe: "Traditionelle Gewürze, Curry & Jin Ramyun",
    descEn: "Curry, Sesame Oil & Jin Ramyun",
    sortOrder: 4,
    isActive: true,
    productIds: [],
    assignedProducts: []
  },
  {
    id: "b_jongga",
    brandKey: "jongga",
    nameKo: "종가집",
    nameDe: "Jongga",
    nameEn: "Jongga",
    tag: "KIMCHI",
    filter: "종가집",
    descKo: "대한민국 No.1 정통 발효 김치",
    descDe: "Traditionell fermentiertes Kimchi",
    descEn: "Authentic Fermented Korean Kimchi",
    sortOrder: 5,
    isActive: true,
    productIds: [],
    assignedProducts: []
  },
  {
    id: "b_lotte",
    brandKey: "lotte",
    nameKo: "롯데",
    nameDe: "Lotte",
    nameEn: "Lotte",
    tag: "SWEETS",
    filter: "롯데",
    descKo: "초코파이, 빼빼로 등 국민 과자",
    descDe: "Koreanische Süßigkeiten & Choco Pie",
    descEn: "Iconic Korean Snacks & Confectionery",
    sortOrder: 6,
    isActive: true,
    productIds: [],
    assignedProducts: []
  }
];
export const DEFAULT_EXTENDED_SETTINGS = {
  "tickers": [],
  "hotDealSettings": {
    "timerMode": "NONE",
    "hideSoldOut": false
  },
  "coldChain": {
    "enableTempGrouping": false,
    "enableCartFiller": false
  },
  "productPage": {
    "showFreshnessBanner": false,
    "enableRestockAlert": true,
    "showRelatedRecipes": false
  },
  "cartPage": {
    "showFreeShippingBar": false
  },
  "myPage": {
    "showB2bBanner": false
  },
  "productOverrides": [],
  "groupBuying": [],
  "subscriptionPlans": [],
  "searchKeywords": [],
  "searchKeywordStats": {},
  "searchRankings": [],
  "faqs": [],
  "loyaltyPolicy": null,
  "giftCardVariants": {},
  "publishLogs": [],
  "categoryProducts": {},
  "categoryRules": {},
  "brands": DEFAULT_BRANDS
};


/**
 * Ensures non-empty multi-language object with automatic Korean fallback
 */
export function withLangFallback(ko, de, en) {
  const baseKo = String(ko || "").trim();
  const baseDe = String(de || "").trim() || baseKo;
  const baseEn = String(en || "").trim() || baseKo;
  return {
    ko: baseKo,
    de: baseDe,
    en: baseEn,
  };
}

// Facts: dawayo.de shipping and refund policy. The app shows these until its own list is saved in the settings.
export const DEFAULT_FAQS = [
  {
    q: withLangFallback("배송은 얼마나 걸리나요?", "Wie lange dauert die Lieferung?", "How long does shipping take?"),
    a: withLangFallback("독일 안에서 일반 배송(DHL·UPS Standard)은 2~3영업일, UPS Express는 1~2영업일 걸려요. 냉장·냉동 상품은 Express로만 보내요.", "Innerhalb Deutschlands: DHL/UPS Standard 2–3 Werktage, UPS Express 1–2 Werktage. Kühl- und Tiefkühlware versenden wir nur mit Expressversand.", "Within Germany: DHL/UPS Standard 2–3 business days, UPS Express 1–2 business days. Chilled and frozen goods ship only with Express.")
  },
  {
    q: withLangFallback("배송비는 얼마인가요? 무료배송도 되나요?", "Was kostet der Versand? Gibt es kostenlosen Versand?", "How much is shipping? Is there free shipping?"),
    a: withLangFallback("2027년 1월 2일부터 독일 내 일반 배송은 70€ 이상 주문하면 무료예요. 그 전까지는 60€ 이상이에요. 정확한 배송비는 결제할 때 주소를 넣으면 나와요.", "Ab 2. Januar 2027 ist der Standardversand innerhalb Deutschlands ab 70 € kostenlos, bis dahin ab 60 €. Die genauen Versandkosten siehst du an der Kasse nach Eingabe der Adresse.", "From 2 January 2027 standard shipping within Germany is free from €70, until then from €60. The exact cost is shown at checkout once you enter your address.")
  },
  {
    q: withLangFallback("최소 주문 금액이 있나요?", "Gibt es einen Mindestbestellwert?", "Is there a minimum order value?"),
    a: withLangFallback("네, 2027년 1월 2일부터 배송 주문은 20€ 이상이어야 해요. 매장 픽업에는 최소 금액이 없어요.", "Ja, ab 2. Januar 2027 beträgt der Mindestbestellwert für Lieferungen 20 €. Für die Abholung im Laden gilt er nicht.", "Yes, from 2 January 2027 the minimum is €20 for deliveries. It does not apply to store pickup.")
  },
  {
    q: withLangFallback("독일 밖으로도 배송되나요?", "Liefert ihr auch außerhalb Deutschlands?", "Do you ship outside Germany?"),
    a: withLangFallback("네, 여러 나라로 보내요. 결제할 때 나라와 주소를 넣으면 배송이 되는지와 배송비가 나와요.", "Ja, wir liefern in mehrere Länder. Gib an der Kasse Land und Adresse ein, dann siehst du, ob und zu welchen Kosten wir liefern.", "Yes, we ship to several countries. Enter your country and address at checkout to see whether we deliver there and what it costs.")
  },
  {
    q: withLangFallback("매장에서 직접 받을 수 있나요?", "Kann ich meine Bestellung im Laden abholen?", "Can I pick up my order in the store?"),
    a: withLangFallback("네, 뒤셀도르프 매장(Erkrather Str. 343, 40231 Düsseldorf)에서 받을 수 있어요. 장바구니에서 매장 픽업을 고르고 날짜와 시간을 정해주세요.", "Ja, in unserem Laden in Düsseldorf (Erkrather Str. 343, 40231 Düsseldorf). Wähle im Warenkorb Abholung, Tag und Uhrzeit.", "Yes, at our store in Düsseldorf (Erkrather Str. 343, 40231 Düsseldorf). Choose store pickup, a day and a time in the cart.")
  },
  {
    q: withLangFallback("내 주문이 어디쯤 왔는지 어떻게 보나요?", "Wo sehe ich, wo meine Bestellung ist?", "Where can I track my order?"),
    a: withLangFallback("마이페이지 > 주문내역에서 주문을 누르면 배송 상태를 볼 수 있어요.", "Unter Mein Konto > Bestellungen: Tippe auf eine Bestellung, um den Lieferstatus zu sehen.", "Go to My Page > Orders and tap an order to see its delivery status.")
  },
  {
    q: withLangFallback("주문을 취소하거나 주소를 바꿀 수 있나요?", "Kann ich stornieren oder die Adresse ändern?", "Can I cancel an order or change the address?"),
    a: withLangFallback("발송 전이면 돼요. 마이페이지 > 주문내역에서 주문을 열고 '주문 취소 요청'이나 '주소 변경 요청'을 눌러주세요. 이미 운송장이 나왔으면 주소 변경에 2€가 들 수 있어요. 발송한 뒤에는 주소를 바꿀 수 없어요.", "Ja, solange die Bestellung nicht versendet ist. Öffne sie unter Mein Konto > Bestellungen und tippe auf „Stornierung anfragen“ oder „Adressänderung anfragen“. Ist das Versandetikett schon erstellt, können für die Adressänderung 2 € anfallen. Nach dem Versand ist keine Änderung mehr möglich.", "Yes, as long as it has not been shipped. Open the order under My Page > Orders and tap “Request cancellation” or “Request address change”. If the shipping label already exists, an address change may cost €2. After dispatch the address cannot be changed.")
  },
  {
    q: withLangFallback("상품이 파손되거나 녹아서 왔어요.", "Meine Ware kam beschädigt oder aufgetaut an.", "My order arrived damaged or thawed."),
    a: withLangFallback("받은 날부터 1주일 안에 마이페이지 > 배송 파손 / 지연 접수에서 사진과 함께 알려주세요. 확인한 뒤 보상 방법을 안내해드려요.", "Melde es innerhalb einer Woche nach Erhalt mit Fotos unter Mein Konto > Transportschaden / Verzögerung. Wir prüfen es und melden uns wegen der Entschädigung.", "Report it with photos within one week of delivery under My Page > Damage / delay claim. We will check it and get back to you about compensation.")
  },
  {
    q: withLangFallback("반품은 어떻게 하나요? 비용이 드나요?", "Wie sende ich etwas zurück und was kostet das?", "How do I return something and what does it cost?"),
    a: withLangFallback("받은 날부터 14일 안에 service@dawayo.de로 알려주세요. 단순 변심이면 반품 배송비를 내셔야 해요. UPS Access Point에 맡기면 박스당 7€, 집으로 가지러 가면 10€예요. 냉장·냉동 상품처럼 빨리 상하는 식품은 단순 변심으로 반품할 수 없어요.", "Schreib uns innerhalb von 14 Tagen nach Erhalt an service@dawayo.de. Bei Widerruf trägst du die Rücksendekosten: 7 € pro Karton über einen UPS Access Point oder 10 € bei Abholung. Schnell verderbliche Waren wie Kühl- und Tiefkühlware sind vom Widerruf ausgeschlossen.", "Write to service@dawayo.de within 14 days of delivery. If you change your mind you pay for the return: €7 per box via a UPS Access Point or €10 for a pickup. Perishable goods such as chilled and frozen food cannot be returned for change of mind.")
  },
  {
    q: withLangFallback("환불은 언제 받나요?", "Wann bekomme ich mein Geld zurück?", "When will I get my refund?"),
    a: withLangFallback("결제한 방법 그대로 돌려드려요. 보통 1~2주 걸려요.", "Wir erstatten auf die ursprüngliche Zahlungsart. Das dauert in der Regel 1–2 Wochen.", "We refund to your original payment method. This usually takes 1–2 weeks.")
  },
  {
    q: withLangFallback("유통기한이 임박한 상품도 있나요?", "Haben Angebote ein kurzes Mindesthaltbarkeitsdatum?", "Do discounted items have short expiry dates?"),
    a: withLangFallback("할인 상품 중 일부는 유통기한이 가까울 수 있어요. 그런 상품은 상품 페이지에 표시해요.", "Einige Angebote können ein kürzeres Mindesthaltbarkeitsdatum haben. Das steht dann auf der Produktseite.", "Some deals may have a shorter best-before date. This is shown on the product page.")
  },
  {
    q: withLangFallback("포인트는 어떻게 쓰나요?", "Wie löse ich meine Punkte ein?", "How do I use my points?"),
    a: withLangFallback("마이페이지 맨 위 카드를 누르고 '쿠폰으로 바꾸기'를 눌러주세요. 100P가 1€ 쿠폰이 돼요. 바꾼 쿠폰은 다시 포인트로 돌릴 수 없어요.", "Tippe unter Mein Konto auf die oberste Karte und dann auf „In Gutschein umwandeln“. 100 Punkte ergeben einen Gutschein über 1 €. Eingelöste Punkte können nicht zurückgebucht werden.", "Tap the card at the top of My Page, then “Turn into coupon”. 100 points become a €1 coupon. Redeemed points cannot be returned.")
  },
  {
    q: withLangFallback("쿠폰은 어디서 쓰나요?", "Wo nutze ich meinen Gutschein?", "Where do I use my coupon?"),
    a: withLangFallback("마이페이지 > 쿠폰에서 '장바구니에서 사용'을 눌러주세요. 받은 코드가 있으면 같은 화면에서 등록할 수 있어요.", "Tippe unter Mein Konto > Gutscheine auf „Im Warenkorb nutzen“. Einen Code kannst du dort auch hinzufügen.", "Go to My Page > Coupons and tap “Use in cart”. You can also add a code there.")
  },
  {
    q: withLangFallback("품절된 상품은 다시 들어오나요?", "Kommen ausverkaufte Artikel wieder?", "Will sold-out items come back?"),
    a: withLangFallback("상품마다 달라요. 품절 상품에서 종 모양 버튼을 눌러 재입고 알림을 신청하면, 다시 들어왔을 때 알려드려요.", "Das hängt vom Artikel ab. Tippe beim ausverkauften Artikel auf die Glocke, dann benachrichtigen wir dich, sobald er wieder da ist.", "It depends on the item. Tap the bell on a sold-out item and we will let you know when it is back.")
  },
  {
    q: withLangFallback("고객센터에 어떻게 연락하나요?", "Wie erreiche ich den Kundenservice?", "How do I contact customer service?"),
    a: withLangFallback("service@dawayo.de로 메일을 보내주세요. 전화는 +49 211 5380 3150이고, 월요일~토요일 9:30~20:00에 받아요.", "Per E-Mail an service@dawayo.de oder telefonisch unter +49 211 5380 3150, Montag bis Samstag von 9:30 bis 20:00 Uhr.", "By e-mail at service@dawayo.de or by phone at +49 211 5380 3150, Monday to Saturday, 9:30 to 20:00.")
  }
];

/**
 * Optimizes Shopify CDN URLs with WebP & responsive width parameters
 */
import { optimizeShopifyImageUrl } from "../utils/shopifyImage.js";

import { buildSearchRankings, countSearch } from "./searchRankings.js";

export { optimizeShopifyImageUrl, buildSearchRankings };

/**
 * Seeds default storefront configuration if not yet initialized for the shop
 */
// Kept for admin call compatibility. Reading a storefront must never create samples.
export async function ensureStorefrontSeeded(rawShop, _db = prisma) {
  return resolveCanonicalShop(rawShop);
}

export function isLegacySeedSearchKeywords(arr) {
  return (
    Array.isArray(arr) &&
    arr.length === 7 &&
    arr[0] === "신라면" &&
    arr[1] === "종가집 총각김치" &&
    arr[2] === "비비고 왕교자"
  );
}

/**
 * Parses extended settings JSON safely with defaults
 */
/**
 * Per-category rules kept in the extended settings:
 *   { [categoryKey]: { productTypes: string[], subcategories: [{ handle, nameKo, nameDe, nameEn }] } }
 * productTypes are Shopify productType values; subcategories are Shopify
 * collections shown as the category's second level (mirrors the dawayo.de menu).
 */
const COLLECTION_HANDLE = /^[\p{L}\p{N}][\p{L}\p{N}-]{0,199}$/u;
export function normalizeCategoryRules(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, rule] of Object.entries(raw)) {
    const types = Array.isArray(rule?.productTypes)
      ? [...new Set(rule.productTypes.map((t) => String(t || "").trim()).filter(Boolean))].slice(0, 30)
      : [];
    const seen = new Set();
    const subcategories = (Array.isArray(rule?.subcategories) ? rule.subcategories : [])
      .map((sub) => ({
        handle: String(sub?.handle || "").trim(),
        nameKo: String(sub?.nameKo || "").trim().slice(0, 60),
        nameDe: String(sub?.nameDe || "").trim().slice(0, 60),
        nameEn: String(sub?.nameEn || "").trim().slice(0, 60),
        ...(sub?.isActive === false ? { isActive: false } : {}),
      }))
      .filter((sub) => COLLECTION_HANDLE.test(sub.handle) && sub.nameKo && !seen.has(sub.handle) && seen.add(sub.handle))
      .slice(0, 30);
    if (!key || (!types.length && !subcategories.length)) continue;
    out[String(key).toLowerCase()] = {
      ...(types.length ? { productTypes: types } : {}),
      ...(subcategories.length ? { subcategories } : {}),
    };
  }
  return out;
}

function parsePositiveInt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parseHttpsUrl(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 500) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function normalizeAppUpdate(raw) {
  if (!raw || typeof raw !== "object") return null;
  const next = {};
  const androidVersionCode = parsePositiveInt(raw.androidVersionCode);
  if (androidVersionCode) next.androidVersionCode = androidVersionCode;
  const minAndroidVersionCode = parsePositiveInt(raw.minAndroidVersionCode);
  if (minAndroidVersionCode) next.minAndroidVersionCode = minAndroidVersionCode;
  const androidUpdateUrl = parseHttpsUrl(raw.androidUpdateUrl);
  if (androidUpdateUrl) next.androidUpdateUrl = androidUpdateUrl;
  const iosBuildNumber = parsePositiveInt(raw.iosBuildNumber);
  if (iosBuildNumber) next.iosBuildNumber = iosBuildNumber;
  const minIosBuildNumber = parsePositiveInt(raw.minIosBuildNumber);
  if (minIosBuildNumber) next.minIosBuildNumber = minIosBuildNumber;
  const iosUpdateUrl = parseHttpsUrl(raw.iosUpdateUrl);
  if (iosUpdateUrl) next.iosUpdateUrl = iosUpdateUrl;
  const updateMessage =
    typeof raw.updateMessage === "string"
      ? raw.updateMessage.trim().slice(0, 300)
      : "";
  if (updateMessage) next.updateMessage = updateMessage;
  return Object.keys(next).length > 0 ? next : null;
}

export function evaluateClientUpdate({ platform, versionCode, appUpdate }) {
  const normalized = normalizeAppUpdate(appUpdate);
  if (!normalized) return null;
  const normalizedPlatform =
    typeof platform === "string" ? platform.trim().toLowerCase() : "";
  if (normalizedPlatform !== "android" && normalizedPlatform !== "ios") {
    return null;
  }
  let currentVersion = null;
  if (typeof versionCode === "number") {
    currentVersion = parsePositiveInt(versionCode);
  } else if (typeof versionCode === "string" && /^\d+$/.test(versionCode.trim())) {
    currentVersion = parsePositiveInt(Number(versionCode.trim()));
  }
  if (!currentVersion) return null;

  const isAndroid = normalizedPlatform === "android";
  const latestVersion = isAndroid
    ? normalized.androidVersionCode ?? null
    : normalized.iosBuildNumber ?? null;
  const minVersion = isAndroid
    ? normalized.minAndroidVersionCode ?? null
    : normalized.minIosBuildNumber ?? null;
  const updateUrl = isAndroid
    ? normalized.androidUpdateUrl ?? null
    : normalized.iosUpdateUrl ?? null;

  if (!latestVersion && !minVersion) return null;

  let status = "UP_TO_DATE";
  if (minVersion && currentVersion < minVersion) {
    status = "FORCE_UPDATE";
  } else if (latestVersion && currentVersion < latestVersion) {
    status = "OPTIONAL_UPDATE";
  }

  return {
    platform: normalizedPlatform,
    currentVersion,
    status,
    latestVersion,
    minVersion,
    updateUrl,
    message: normalized.updateMessage ?? null,
  };
}

export function parseExtendedSettings(rawJson) {
  let parsed = rawJson;
  if (typeof rawJson === "string") {
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      parsed = null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return structuredClone(DEFAULT_EXTENDED_SETTINGS);
  }

  const rawStats =
    parsed.searchKeywordStats &&
    typeof parsed.searchKeywordStats === "object" &&
    !Array.isArray(parsed.searchKeywordStats)
      ? parsed.searchKeywordStats
      : {};
  const searchRankings = buildSearchRankings(rawStats);

  return {
    tickers:
      Array.isArray(parsed.tickers) && parsed.tickers.length > 0
        ? parsed.tickers.map((t) =>
            typeof t === "string"
              ? withLangFallback(t, t, t)
              : withLangFallback(t?.ko, t?.de, t?.en)
          )
        : structuredClone(DEFAULT_EXTENDED_SETTINGS.tickers),
    hotDealSettings: {
      ...DEFAULT_EXTENDED_SETTINGS.hotDealSettings,
      ...(parsed.hotDealSettings || {}),
    },
    coldChain: {
      ...DEFAULT_EXTENDED_SETTINGS.coldChain,
      ...(parsed.coldChain || {}),
    },
    shippingPolicyConfigured: parsed.shippingPolicyConfigured !== false,
    productOverrides: Array.isArray(parsed.productOverrides)
      ? parsed.productOverrides
      : structuredClone(DEFAULT_EXTENDED_SETTINGS.productOverrides),
    groupBuying: Array.isArray(parsed.groupBuying)
      ? parsed.groupBuying
      : structuredClone(DEFAULT_EXTENDED_SETTINGS.groupBuying),
    subscriptionPlans: Array.isArray(parsed.subscriptionPlans)
      ? parsed.subscriptionPlans
      : structuredClone(DEFAULT_EXTENDED_SETTINGS.subscriptionPlans),
    searchKeywords: searchRankings.map((r) => r.keyword),
    searchKeywordStats: rawStats,
    searchRankings,
    appUpdate: normalizeAppUpdate(parsed.appUpdate),
    storeInfo: { address: typeof parsed.storeInfo?.address === 'string' ? parsed.storeInfo.address.slice(0,300) : '', hours: typeof parsed.storeInfo?.hours === 'string' ? parsed.storeInfo.hours.slice(0,500) : '' },
    productPage: {
      ...DEFAULT_EXTENDED_SETTINGS.productPage,
      ...(parsed.productPage || {}),
    },
    cartPage: {
      ...DEFAULT_EXTENDED_SETTINGS.cartPage,
      ...(parsed.cartPage || {}),
    },
    myPage: {
      ...DEFAULT_EXTENDED_SETTINGS.myPage,
      ...(parsed.myPage || {}),
    },
    faqs: Array.isArray(parsed.faqs) && parsed.faqs.length > 0 ? parsed.faqs : [],
    loyaltyPolicy: parsed.loyaltyPolicy || null,
    giftCardVariants: parsed.giftCardVariants && typeof parsed.giftCardVariants === "object" ? parsed.giftCardVariants : {},
    publishLogs: Array.isArray(parsed.publishLogs) ? parsed.publishLogs : [],
    categoryProducts: (parsed.categoryProducts && typeof parsed.categoryProducts === "object" && !Array.isArray(parsed.categoryProducts)) ? parsed.categoryProducts : {},
    categoryRules: normalizeCategoryRules(parsed.categoryRules),
    brands: Array.isArray(parsed.brands) ? parsed.brands : structuredClone(DEFAULT_BRANDS),
    arrivalCopy: normalizeArrivalCopy(parsed.arrivalCopy),
    arrivalSelection: normalizeArrivalSelection(parsed.arrivalSelection),
    arrivalOverrides: normalizeArrivalOverrides(parsed.arrivalOverrides),
    pickup: normalizePickupSettings(parsed.pickup),
  };
}

const toCount = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
};

/**
 * Validates admin group-buy input before it is saved. Admin-entered prices are
 * dropped because the app can only sell at the live Shopify price.
 */
export function normalizeGroupBuyingInput(campaigns) {
  if (!Array.isArray(campaigns)) return { campaigns: [], error: null };
  const out = [];
  for (const [idx, raw] of campaigns.entries()) {
    if (!raw || typeof raw !== "object") continue;
    const label = `공동구매 캠페인 #${idx + 1}`;
    const isActive = raw.isActive !== false;
    const hasProduct = Boolean(raw.productId) && !String(raw.productId).endsWith("/p1");
    if (isActive && !hasProduct) {
      return { campaigns: [], error: `${label}: Shopify 상품을 연결하거나 캠페인을 비활성화해 주세요.` };
    }
    let endsAt = null;
    if (raw.endsAt) {
      const end = Date.parse(raw.endsAt);
      if (!Number.isFinite(end)) return { campaigns: [], error: `${label}: 종료 일시 형식이 올바르지 않습니다.` };
      endsAt = new Date(end).toISOString();
    }
    const targetCount = toCount(raw.targetCount);
    const currentCount = toCount(raw.currentCount);
    if (raw.targetCount != null && raw.targetCount !== "" && targetCount == null) {
      return { campaigns: [], error: `${label}: 목표 인원은 0 이상의 숫자로 입력해 주세요.` };
    }
    if (raw.currentCount != null && raw.currentCount !== "" && currentCount == null) {
      return { campaigns: [], error: `${label}: 현재 참여 인원은 0 이상의 숫자로 입력해 주세요.` };
    }
    const rawBundleQty = raw.bundleQuantity;
    const bundleQuantity =
      rawBundleQty == null || rawBundleQty === ""
        ? 1
        : typeof rawBundleQty !== "boolean" && Number.isInteger(Number(rawBundleQty)) && Number(rawBundleQty) >= 1
          ? Number(rawBundleQty)
          : null;
    if (bundleQuantity == null) {
      return { campaigns: [], error: `${label}: 묶음 수량은 1 이상의 정수로 입력해 주세요.` };
    }
    const rawDiscountAmt = raw.discountAmount;
    const discountAmount =
      rawDiscountAmt == null || rawDiscountAmt === "" || Number(rawDiscountAmt) === 0
        ? null
        : typeof rawDiscountAmt !== "boolean" && Number.isFinite(Number(rawDiscountAmt)) && Number(rawDiscountAmt) > 0
          ? +Number(rawDiscountAmt).toFixed(2)
          : undefined;
    if (discountAmount === undefined) {
      return { campaigns: [], error: `${label}: 할인 금액은 0 이상의 숫자로 입력해 주세요.` };
    }
    const discountCode = typeof raw.discountCode === 'string' ? raw.discountCode.trim().toUpperCase() : '';
    const rest = { ...raw };
    delete rest.groupPrice;
    delete rest.endsInHours;
    out.push({ ...rest, isActive, endsAt, targetCount, currentCount, discountCode, bundleQuantity, discountAmount });
  }
  return { campaigns: out, error: null };
}

/**
 * Public group-buy campaign shape for the mobile app. Prices are deliberately
 * omitted: checkout always charges the live Shopify price, so the app must
 * never show an admin-entered price.
 */
export function toPublicGroupBuying(campaigns, now = new Date()) {
  return (Array.isArray(campaigns) ? campaigns : [])
    .filter((g) => g && typeof g === "object" && g.isActive !== false)
    .filter((g) => g.productId || g.variantId)
    .filter((g) => {
      if (!g.endsAt) return true;
      const end = Date.parse(g.endsAt);
      return Number.isFinite(end) && end > now.getTime();
    })
    .map((g) => {
      const targetCount = toCount(g.targetCount);
      const currentCount = toCount(g.currentCount);
      const rawBundleQty = Number(g.bundleQuantity);
      const bundleQuantity = Number.isFinite(rawBundleQty) && rawBundleQty >= 1 ? Math.floor(rawBundleQty) : 1;
      const discountCode = typeof g.discountCode === "string" ? g.discountCode.trim().toUpperCase() : "";
      const rawDiscountAmt = Number(g.discountAmount);
      const discountAmount = discountCode && Number.isFinite(rawDiscountAmt) && rawDiscountAmt > 0
        ? +rawDiscountAmt.toFixed(2)
        : null;
      return {
        id: String(g.id || g.variantId || g.productId),
        productId: g.productId || "",
        variantId: g.variantId || "",
        discountCode,
        discountAmount,
        bundleQuantity,
        title: withLangFallback(g.titleKo || "", g.titleDe, g.titleEn),
        desc: withLangFallback(g.descKo || "", g.descDe, g.descEn),
        targetCount: targetCount && targetCount > 0 ? targetCount : null,
        currentCount: targetCount && targetCount > 0 ? currentCount : null,
        endsAt: g.endsAt && Number.isFinite(Date.parse(g.endsAt)) ? new Date(g.endsAt).toISOString() : null,
        isActive: true,
      };
    });
}

const SEARCH_RANKINGS_TTL_MS = 15 * 1000;
const searchRankingsCaches = new WeakMap();

function searchRankingsCacheFor(db) {
  let cache = searchRankingsCaches.get(db);
  if (!cache) {
    cache = new Map();
    searchRankingsCaches.set(db, cache);
  }
  return cache;
}

export function clearSearchRankingsCache(db = prisma, rawShop = null) {
  if (!db || typeof db !== "object") return;
  const cache = searchRankingsCaches.get(db);
  if (!cache) return;
  if (!rawShop) {
    cache.clear();
    return;
  }
  cache.delete(resolveCanonicalShop(rawShop));
}

/**
 * Lightweight read of popular search rankings (reads only MobileStorefrontConfig.tickersJson,
 * avoiding full banner/hot-deal/category/recipe table scans).
 */
export async function getSearchRankings(
  rawShop,
  { db = prisma, useCache = db === prisma, now = () => Date.now() } = {}
) {
  const shop = resolveCanonicalShop(rawShop);
  const currentNow = now();
  if (useCache) {
    const cached = searchRankingsCacheFor(db).get(shop);
    if (cached && cached.expiresAt > currentNow) {
      return cached.value;
    }
  }

  const shopAliases = getShopAliases(shop);
  const row = await db.mobileStorefrontConfig.findFirst({
    where: { shop: { in: shopAliases } },
    orderBy: { updatedAt: "desc" },
    select: { tickersJson: true },
  });
  let rawJson = row?.tickersJson;
  if (typeof rawJson === "string") {
    try { rawJson = JSON.parse(rawJson); } catch { rawJson = null; }
  }
  const rawStats =
    rawJson?.searchKeywordStats &&
    typeof rawJson.searchKeywordStats === "object" &&
    !Array.isArray(rawJson.searchKeywordStats)
      ? rawJson.searchKeywordStats
      : {};
  const searchRankings = buildSearchRankings(rawStats, currentNow);
  const value = {
    searchRankings,
    searchKeywords: searchRankings.map((r) => r.keyword),
  };

  if (useCache) {
    searchRankingsCacheFor(db).set(shop, {
      value,
      expiresAt: currentNow + SEARCH_RANKINGS_TTL_MS,
    });
  }
  return value;
}

/**
 * Records a customer search keyword and increments its cumulative search count
 */
export async function recordSearchKeyword(rawShop, rawKeyword, { db = prisma, now = () => Date.now() } = {}) {
  const clean = String(rawKeyword || "").replace(/\s+/g, " ").trim();
  if (clean.length < 2 || clean.length > 40 || /^[ㄱ-ㅎㅏ-ㅣ]+$/.test(clean)) return { recorded: false, searchRankings: [], searchKeywords: [] };
  const shop = resolveCanonicalShop(rawShop);
  const shopAliases = getShopAliases(shop);
  for (let attempt = 0; attempt < 8; attempt++) {
    const existing = await db.mobileStorefrontConfig.findFirst({ where: { shop: { in: shopAliases } }, orderBy: { updatedAt: "desc" } });
    // A storefront configuration must already exist: never create or overwrite one as a side effect of search.
    if (!existing) throw new Error("Storefront configuration unavailable");
    const timestamp = now();
    const settings = parseExtendedSettings(existing.tickersJson);
    const { stats, keyword, count } = countSearch(settings.searchKeywordStats, clean, timestamp);
    const searchRankings = buildSearchRankings(stats, timestamp);
    const searchKeywords = searchRankings.map(r => r.keyword);
    const next = {...(existing.tickersJson && typeof existing.tickersJson === "object" && !Array.isArray(existing.tickersJson) ? existing.tickersJson : {}), searchKeywordStats: stats, searchKeywords};
    const newVersion = `${timestamp}-${crypto.randomUUID()}`;
    const updated = await db.mobileStorefrontConfig.updateMany({where: {id: existing.id, configVersion: existing.configVersion}, data: {tickersJson: next, configVersion: newVersion}});
    if (updated.count === 1) {
      invalidateStorefrontCache(shop);
      clearSearchRankingsCache(db, shop);
      return {recorded: true, keyword, count, searchRankings, searchKeywords, configVersion: newVersion};
    }
  }
  throw new Error("Search count update conflicted");
}

/**
 * Helper to find matching product override by productId, sku, or name keyword
 */
function findMatchingOverride(overrides, item) {
  if (!Array.isArray(overrides) || overrides.length === 0 || !item) return null;
  const pId = String(item.productId || item.id || "").trim();
  const sku = String(item.sku || "").trim();
  return (
    overrides.find(
      (o) =>
        (o.productId && pId && o.productId === pId) ||
        (o.sku && sku && o.sku === sku)
    ) || null
  );
}


/**
 * Fetches full storefront configuration formatted for mobile consumption & admin editor
 */
export async function getStorefrontConfig(
  rawShop,
  { db = prisma, includeInactive = false, bypassCache = false, includeRecipes = true, useCache = db === prisma } = {}
) {
  const shop = await ensureStorefrontSeeded(rawShop, db);
  const shopAliases = getShopAliases(shop);

  if (!includeInactive && !bypassCache && includeRecipes && useCache) {
    let latestVersion = null;
    try {
      const meta = await db.mobileStorefrontConfig.findFirst({
        where: { shop: { in: shopAliases } },
        orderBy: { updatedAt: "desc" },
        select: { configVersion: true },
      });
      latestVersion = meta?.configVersion || "1.0.0";
    } catch {
      latestVersion = null;
    }
    const cached = getCachedStorefrontConfig(shop, latestVersion);
    if (cached) {
      return cached;
    }
  }

  const [storeConfig, banners, hotDeals, categories, recipes] = await Promise.all([
    db.mobileStorefrontConfig.findFirst({
      where: { shop: { in: shopAliases } },
      orderBy: { updatedAt: "desc" },
    }),
    db.mobileBanner.findMany({
      where: {
        shop: { in: shopAliases },
        ...(includeInactive ? {} : { isActive: true }),
      },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    }),
    db.mobileHotDeal.findMany({
      where: {
        shop: { in: shopAliases },
        ...(includeInactive ? {} : { isActive: true }),
      },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    }),
    db.mobileCategoryConfig.findMany({
      where: {
        shop: { in: shopAliases },
        ...(includeInactive ? {} : { isActive: true }),
      },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    }),
    includeRecipes && db.recipe?.findMany
      ? db.recipe.findMany({
          where: {
            shop: { in: shopAliases },
            ...(includeInactive ? {} : { published: true }),
          },
          include: { products: true },
          orderBy: { updatedAt: "desc" },
        })
      : Promise.resolve([]),
  ]);

  const now = new Date();
  const visibleBanners = includeInactive
    ? banners
    : banners.filter((b) => {
        if (b.startsAt && new Date(b.startsAt) > now) return false;
        if (b.endsAt && new Date(b.endsAt) < now) return false;
        return true;
      });

  const extended = parseExtendedSettings(storeConfig?.tickersJson);
  const productOverrides = extended.productOverrides.map(item => { const copy = { ...item }; delete copy.storageTemp; return copy; });
  const threshold = storeConfig?.freeShippingThreshold == null ? null : Number(storeConfig.freeShippingThreshold);

  const result = {
    shop,
    configVersion: storeConfig?.configVersion || "1.0.0",
    updatedAt: storeConfig?.updatedAt || null,
    source: "database",
    store: {
      freeShippingThreshold: extended.shippingPolicyConfigured !== false && Number.isFinite(threshold) ? threshold : null,
      shippingNotice: withLangFallback(
        storeConfig?.shippingNoticeKo || "",
        storeConfig?.shippingNoticeDe,
        storeConfig?.shippingNoticeEn
      ),
      tickers: extended.tickers,
      hotDealSettings: extended.hotDealSettings,
      coldChain: extended.coldChain,
      productPage: extended.productPage,
      cartPage: extended.cartPage,
      myPage: extended.myPage,
    },
    productOverrides,
    ...(includeInactive ? { productRules: extended.productOverrides, pickup: normalizePickupSettings(extended.pickup) } : {}),
    groupBuying: includeInactive
      ? extended.groupBuying
      : toPublicGroupBuying(extended.groupBuying, now),
    subscriptionPlans: (includeInactive
      ? extended.subscriptionPlans
      : extended.subscriptionPlans.filter((s) => s.isActive !== false)
    ).map((s) => ({
      ...s,
      titleDe: s.titleDe || s.titleKo || s.productTitle || "",
      titleEn: s.titleEn || s.titleKo || s.productTitle || "",
    })),
    searchKeywords: extended.searchKeywords,
    searchRankings: extended.searchRankings || [],
    appUpdate: extended.appUpdate,
    storeInfo: extended.storeInfo || {address:'',hours:''},
    arrivalCopy: extended.arrivalCopy || normalizeArrivalCopy(null),
    banners: visibleBanners.map((b) => ({
      id: b.id,
      sortOrder: b.sortOrder,
      isActive: b.isActive,
      tag: withLangFallback(b.tagKo, b.tagDe, b.tagEn),
      title: withLangFallback(b.titleKo, b.titleDe, b.titleEn),
      sub: withLangFallback(b.subKo, b.subDe, b.subEn),
      badge: withLangFallback(b.badgeKo || b.tagKo, b.badgeDe, b.badgeEn),
      cta: withLangFallback(b.ctaKo, b.ctaDe, b.ctaEn),
      linkType: b.linkType || "TAB",
      linkValue: b.linkValue || "deals",
      image: optimizeShopifyImageUrl(b.imageUrl, 1000),
      imageUrl: b.imageUrl,
      bg:
        b.bgGradient ||
        "linear-gradient(135deg, #E30613 0%, #B8000B 100%)",
      bgGradient:
        b.bgGradient ||
        "linear-gradient(135deg, #E30613 0%, #B8000B 100%)",
      startsAt: b.startsAt,
      endsAt: b.endsAt,
    })),
    hotDeals: hotDeals.filter(deal=>includeInactive || !deal.dealEndsAt || new Date(deal.dealEndsAt)>now).map((d) => {
      const basePrice = Number(d.basePrice) || 0;
      const salePrice = Number(d.salePrice) || 0;
      const computedDiscount =
        basePrice > salePrice && basePrice > 0
          ? Math.round(((basePrice - salePrice) / basePrice) * 100)
          : Number(d.discountRate) || 0;
      const matchedOverride = findMatchingOverride(
        productOverrides,
        d
      );
      return {
        id: d.id,
        productId: d.productId,
        variantId: d.variantId,
        name: withLangFallback(
          d.productNameKo,
          d.productNameDe,
          d.productNameEn
        ),
        productNameKo: d.productNameKo,
        productNameDe: d.productNameDe || "",
        productNameEn: d.productNameEn || "",
        image: optimizeShopifyImageUrl(d.imageUrl, 600),
        imageUrl: d.imageUrl,
        basePrice,
        salePrice,
        price: salePrice,
        discountRate: computedDiscount,
        badge: withLangFallback(
          d.badgeKo || "오늘만 특가",
          d.badgeDe,
          d.badgeEn
        ),
        badgeKo: d.badgeKo || "오늘만 특가",
        badgeDe: d.badgeDe || "",
        badgeEn: d.badgeEn || "",
        storageTemp: "",
        isMhdDeal: Boolean(matchedOverride?.isMhdDeal),
        mhdDate: matchedOverride?.mhdDate || "",
        ageRestriction: matchedOverride?.ageRestriction || "",
        pfand: Number(matchedOverride?.pfand || 0),
        bundleBadge: matchedOverride?.bundleBadgeKo
          ? withLangFallback(
              matchedOverride.bundleBadgeKo,
              matchedOverride.bundleBadgeDe,
              matchedOverride.bundleBadgeEn
            )
          : null,
        sortOrder: d.sortOrder,
        isActive: d.isActive,
        dealEndsAt: d.dealEndsAt,
      };
    }),
    categories: categories.map((c) => {
      const assigned = extended.categoryProducts?.[c.categoryKey] || extended.categoryProducts?.[c.id] || [];
      const productIds = Array.isArray(assigned)
        ? assigned.map((p) => (typeof p === "string" ? p : p.productId || p.id)).filter(Boolean)
        : [];
      return {
        id: c.id,
        categoryKey: c.categoryKey,
        name: withLangFallback(c.nameKo, c.nameDe, c.nameEn),
        nameKo: c.nameKo,
        nameDe: c.nameDe || "",
        nameEn: c.nameEn || "",
        iconName: ALLOWED_CATEGORY_ICONS.includes(c.iconName)
          ? c.iconName
          : "Sparkles",
        isGnbTab: c.isGnbTab,
        isCarousel: c.isCarousel,
        sortOrder: c.sortOrder,
        isActive: c.isActive,
        badgeTag: c.badgeTag || null,
        productIds,
        productTypes: extended.categoryRules?.[String(c.categoryKey || "").toLowerCase()]?.productTypes || [],
        subcategories: (extended.categoryRules?.[String(c.categoryKey || "").toLowerCase()]?.subcategories || []).map((sub) => ({
          handle: sub.handle,
          name: withLangFallback(sub.nameKo, sub.nameDe, sub.nameEn),
          isActive: sub.isActive !== false,
        })),
        assignedProducts: Array.isArray(assigned) ? assigned : [],
      };
    }),
    brands: (extended.brands || DEFAULT_BRANDS).map((b) => {
      const assigned = Array.isArray(b.assignedProducts || b.products) ? (b.assignedProducts || b.products) : [];
      const productIds = Array.isArray(b.productIds) && b.productIds.length > 0
        ? b.productIds
        : assigned.map((p) => (typeof p === "string" ? p : p.productId || p.id)).filter(Boolean);
      return {
        id: b.id || b.brandKey || String(Date.now()),
        brandKey: b.brandKey || b.filter || "",
        nameKo: b.nameKo || b.name || "",
        nameDe: b.nameDe || b.nameKo || "",
        nameEn: b.nameEn || b.nameKo || "",
        tag: b.tag || b.nameKo || "",
        filter: b.filter || b.nameKo || "",
        descKo: b.descKo || "",
        descDe: b.descDe || "",
        descEn: b.descEn || "",
        sortOrder: Number(b.sortOrder || 1),
        isActive: b.isActive !== false,
        productIds,
        assignedProducts: assigned,
      };
    }),
    recipes: (Array.isArray(recipes) ? recipes : []).map((r) => ({
      id: r.id,
      title: r.title,
      introduction: r.introduction,
      steps: r.steps,
      imageUrl: r.imageUrl || (r.products?.[0]?.imageUrl || null),
      published: r.published,
      updatedAt: r.updatedAt,
      products: (r.products || []).map((p) => ({
        id: p.id,
        productId: p.productId,
        variantId: p.variantId,
        title: p.title,
        price: p.price,
        imageUrl: p.imageUrl,
      })),
    })),
    faqs: extended.faqs && extended.faqs.length > 0 ? extended.faqs : DEFAULT_FAQS,
    loyaltyPolicy: extended.loyaltyPolicy || LOYALTY_POLICY,
    giftCardVariants: extended.giftCardVariants || {},
    // Admin activity log: admin screen only, never in the public app API.
    ...(includeInactive ? { publishLogs: Array.isArray(extended.publishLogs) ? extended.publishLogs : [] } : {}),
  };

  if (!includeInactive && includeRecipes && useCache) {
    setCachedStorefrontConfig(shop, result);
  }

  return result;
}

/**
 * Updates global configVersion timestamp to guarantee immediate mobile app cache invalidation
 */
export async function bumpStorefrontVersion(rawShop, db = prisma, logDetails = null) {
  const shop = resolveCanonicalShop(rawShop);
  const newVersion = String(Date.now());
  try {
    const existing = await db.mobileStorefrontConfig.findUnique({ where: { shop } });
    if (existing) {
      const extended = parseExtendedSettings(existing.tickersJson);
      const logs = Array.isArray(extended.publishLogs) ? [...extended.publishLogs] : [];
      const now = new Date();
      const formatted = `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, '0')}.${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
      logs.unshift({
        timestamp: Date.now(),
        requestDate: formatted,
        version: newVersion,
        action: logDetails?.action || "저장된 설정 반영 요청",
        isActive: "Y",
      });
      const updatedExtended = {
        ...extended,
        publishLogs: logs.slice(0, 20),
      };
      await db.mobileStorefrontConfig.updateMany({
        where: { shop },
        data: { configVersion: newVersion, tickersJson: updatedExtended },
      });
    } else {
      await db.mobileStorefrontConfig.updateMany({ where: { shop }, data: { configVersion: newVersion } });
    }
  } catch {
    await db.mobileStorefrontConfig.updateMany({ where: { shop }, data: { configVersion: newVersion } });
  }
  invalidateStorefrontCache(shop);
  return newVersion;
}

// Display options the reset button restores. Everything else in the extended
// settings is operating content (campaigns, brands, product mappings, expiry
// rules, FAQs, app update, store info...) and survives a reset.
const RESETTABLE_DISPLAY_KEYS = ["tickers", "hotDealSettings", "coldChain", "productPage", "cartPage", "myPage"];

export function resetDisplaySettings(rawJson) {
  let current = rawJson;
  if (typeof current === "string") {
    try {
      current = JSON.parse(current);
    } catch {
      current = null;
    }
  }
  if (!current || typeof current !== "object" || Array.isArray(current)) current = {};
  const next = { ...current };
  for (const key of RESETTABLE_DISPLAY_KEYS) next[key] = structuredClone(DEFAULT_EXTENDED_SETTINGS[key]);
  return next;
}

/**
 * Resets shipping notice and display options to defaults. Banners, hot deals,
 * categories and operating content are kept.
 */
export async function resetStorefrontToDefaults(rawShop, db = prisma) {
  const shop = resolveCanonicalShop(rawShop);
  invalidateStorefrontCache(shop);
  const newVersion = String(Date.now());
  const existing = await db.mobileStorefrontConfig.findUnique({ where: { shop } });
  const tickersJson = resetDisplaySettings(existing?.tickersJson);

  await db.mobileStorefrontConfig.upsert({
    where: { shop },
    create: {
      shop,
      freeShippingThreshold: 60.0,
      shippingNoticeKo: "독일 전역 60€ 이상 주문 시 무료 신선 배송",
      shippingNoticeDe: "Kostenloser Versand ab 60€ in ganz Deutschland",
      shippingNoticeEn: "Free shipping over 60€ across Germany",
      tickersJson,
      configVersion: newVersion,
    },
    update: {
      freeShippingThreshold: 60.0,
      shippingNoticeKo: "독일 전역 60€ 이상 주문 시 무료 신선 배송",
      shippingNoticeDe: "Kostenloser Versand ab 60€ in ganz Deutschland",
      shippingNoticeEn: "Free shipping over 60€ across Germany",
      tickersJson,
      configVersion: newVersion,
    },
  });
  invalidateStorefrontCache(shop);

  return newVersion;
}
