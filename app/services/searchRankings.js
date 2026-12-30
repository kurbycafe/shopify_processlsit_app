// Popular searches of the last 30 days, counted per day (UTC) for each word.
const DAY_MS = 24 * 60 * 60 * 1000;
export const SEARCH_WINDOW_DAYS = 30;
export const SEARCH_WINDOW_MINUTES = SEARCH_WINDOW_DAYS * 24 * 60;
export const SEARCH_MIN_COUNT = 3;
// The app drops hidden words (e.g. alcohol) from the list, so it gets a few more than ten.
const RANKING_LIMIT = 20;
// The counts are one JSON value that every search rewrites: keep it small.
const MAX_KEYWORDS = 400;

const dayOf = (time) => Math.floor(time / DAY_MS);

// The same thing written differently is one entry.
const ALIASES = {
  "김치": ["kimchi", "gimchi"],
  "고추장": ["gochujang", "kochujang"],
  "쌀": ["reis", "rice"],
  "참기름": ["sesamöl", "sesamoel", "sesame oil"],
  "떡볶이": ["떡볶기", "떡뽁이", "tteokbokki", "topokki", "tteokboki"],
  "불닭": ["buldak"],
  "두부": ["tofu"],
  "라면": ["ramen", "ramyun", "ramyeon"],
  "만두": ["mandu"],
  "김밥": ["gimbap", "kimbap"],
  "비비고": ["bibigo"],
  "낫토": ["natto", "낫또"],
  "단무지": ["danmuji"],
  "고구마": ["süßkartoffel", "süsskartoffel", "sweet potato"],
};
const CANONICAL = new Map(Object.entries(ALIASES).flatMap(([word, others]) => [word, ...others].map((other) => [other, word])));

export function searchKeyword(raw) {
  const clean = String(raw || "").normalize("NFC").replace(/\s+/g, " ").trim();
  return CANONICAL.get(clean.toLowerCase()) || clean;
}

// Real searches on dawayo.de in the 30 days before the count started (Shopify report of 30 Dec 2026).
// They fade out day by day, so the list is not empty at first and is only our own count after 30 days.
const WEBSITE_START_DAY = dayOf(Date.UTC(2026, 11, 30));
const WEBSITE_COUNTS = {
  "김치": 203, "새우젓": 186, "고추장": 176, "쌀": 147, "참기름": 142, "떡볶이": 133, "불닭": 109, "단무지": 104,
  "떡국떡": 86, "고구마": 85, "두부": 82, "오징어": 82, "내수용": 75, "컵라면": 74, "콩나물": 72, "다시다": 71,
  "비비고": 71, "칼국수": 69, "참치액": 69, "수라상": 69, "라면": 68, "밀키트": 62, "진간장": 61, "낫토": 59,
};
function websiteCount(keyword, today) {
  const left = SEARCH_WINDOW_DAYS - (today - WEBSITE_START_DAY);
  return today < WEBSITE_START_DAY || left <= 0 ? 0 : Math.round((WEBSITE_COUNTS[keyword] || 0) * left / SEARCH_WINDOW_DAYS);
}

// { "김치": { keyword, days: { "20817": 4 } } }; the hourly time stamps stored before are counted into their day.
export function recentSearchDays(stats, now = Date.now()) {
  const today = dayOf(now);
  const merged = new Map();
  if (!stats || typeof stats !== "object" || Array.isArray(stats)) return merged;
  for (const entry of Object.values(stats)) {
    if (typeof entry?.keyword !== "string") continue;
    const keyword = searchKeyword(entry.keyword);
    if (keyword.length < 1) continue;
    const pairs = [
      ...Object.entries(entry.days && typeof entry.days === "object" ? entry.days : {}).map(([day, count]) => [Number(day), Number(count)]),
      ...(Array.isArray(entry.events) ? entry.events : []).filter(Number.isFinite).map((time) => [dayOf(time), 1]),
    ];
    for (const [day, count] of pairs) {
      if (!Number.isInteger(day) || !(count > 0) || day > today || day <= today - SEARCH_WINDOW_DAYS) continue;
      const key = keyword.toLowerCase();
      if (!merged.has(key)) merged.set(key, { keyword, days: {} });
      const { days } = merged.get(key);
      days[day] = (days[day] || 0) + count;
    }
  }
  return merged;
}

const total = (days) => Object.values(days).reduce((sum, count) => sum + count, 0);
const latest = (days) => Math.max(0, ...Object.keys(days).map(Number));

/** Adds one search and returns what to store. */
export function countSearch(stats, rawKeyword, now = Date.now()) {
  const keyword = searchKeyword(rawKeyword);
  const key = keyword.toLowerCase();
  const merged = recentSearchDays(stats, now);
  if (!merged.has(key)) merged.set(key, { keyword, days: {} });
  const { days } = merged.get(key);
  days[dayOf(now)] = (days[dayOf(now)] || 0) + 1;
  const kept = [...merged].sort(([a, x], [b, y]) => (b === key) - (a === key) || total(y.days) - total(x.days) || latest(y.days) - latest(x.days)).slice(0, MAX_KEYWORDS);
  return { keyword, count: total(days), stats: Object.fromEntries(kept) };
}

export function buildSearchRankings(stats, now = Date.now()) {
  const today = dayOf(now);
  const merged = recentSearchDays(stats, now);
  const words = new Map([...merged].map(([key, entry]) => [key, { ...entry, count: total(entry.days) }]));
  for (const keyword of Object.keys(WEBSITE_COUNTS)) {
    const extra = websiteCount(keyword, today);
    if (!extra) continue;
    const entry = words.get(keyword) || { keyword, days: {}, count: 0 };
    words.set(keyword, { ...entry, count: entry.count + extra });
  }
  return [...words.values()]
    .filter((entry) => entry.count >= SEARCH_MIN_COUNT)
    .sort((a, b) => b.count - a.count || latest(b.days) - latest(a.days) || a.keyword.localeCompare(b.keyword, "ko"))
    .slice(0, RANKING_LIMIT)
    .map((entry, index) => ({ rank: index + 1, keyword: entry.keyword, count: entry.count, updatedAt: new Date((latest(entry.days) || today) * DAY_MS).toISOString() }));
}
