// Store pickup hours, booked only from the mobile app. All times are Düsseldorf wall-clock times.
const OPEN_MINUTES = 10 * 60;
const CLOSE_MINUTES = 19 * 60;
const SLOT_MINUTES = 60;
const PREPARATION_MINUTES = 3 * 60;
const DAYS_AHEAD = 7;
const DEFAULT_CAPACITY = 5;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (value) => typeof value === "string" && DATE.test(value) && addDays(value, 0) === value;

function addDays(date, days) {
  const day = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) return "";
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}
const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();
const clock = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

export function normalizePickupSettings(raw) {
  const capacity = Number(raw?.capacity);
  return {
    enabled: raw?.enabled === true,
    capacity: Number.isSafeInteger(capacity) && capacity >= 1 && capacity <= 100 ? capacity : DEFAULT_CAPACITY,
    closedDates: Array.isArray(raw?.closedDates) ? [...new Set(raw.closedDates.filter(isDate))].sort() : [],
    salePeriods: Array.isArray(raw?.salePeriods)
      ? raw.salePeriods.filter((p) => isDate(p?.from) && isDate(p?.to) && p.from <= p.to).map(({ from, to }) => ({ from, to }))
      : [],
  };
}

// Admin form: one date per line, and one "from ~ to" period per line.
export function parsePickupForm({ enabled, capacity, closedDates, salePeriods }) {
  const lines = (text) => String(text || "").split("\n").map((line) => line.trim()).filter(Boolean);
  const seats = Number(capacity);
  if (!Number.isSafeInteger(seats) || seats < 1 || seats > 100) return { error: "시간대별 최대 주문 수는 1~100 사이로 입력해 주세요." };
  const badDate = lines(closedDates).find((line) => !isDate(line));
  if (badDate) return { error: `쉬는 날을 확인해 주세요: ${badDate} (예: 2026-12-31)` };
  const periods = [];
  for (const line of lines(salePeriods)) {
    const [from, to = from, ...rest] = line.split("~").map((part) => part.trim());
    if (rest.length || !isDate(from) || !isDate(to) || from > to) return { error: `세일 기간을 확인해 주세요: ${line} (예: 2027-01-10 ~ 2027-01-20)` };
    periods.push({ from, to });
  }
  return { settings: normalizePickupSettings({ enabled, capacity: seats, closedDates: lines(closedDates), salePeriods: periods }) };
}

// Public holidays in North Rhine-Westphalia.
export function nrwHolidays(year) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  const easter = `${year}-${String(Math.floor(n / 31)).padStart(2, "0")}-${String((n % 31) + 1).padStart(2, "0")}`;
  return new Set([
    ...["01-01", "05-01", "10-03", "11-01", "12-25", "12-26"].map((day) => `${year}-${day}`),
    // Good Friday, Easter Monday, Ascension, Whit Monday, Corpus Christi
    ...[-2, 1, 39, 50, 60].map((days) => addDays(easter, days)),
  ]);
}

export function berlinClock(now) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(now).map(({ type, value }) => [type, value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

// When an order placed now is packed. Three opening hours are enough, except on
// Mondays and sale days: those need the whole day, so it is ready the next open day.
function readyAt(today, settings, isOpen) {
  let remaining = PREPARATION_MINUTES;
  let start = Math.max(today.minutes, OPEN_MINUTES);
  let wholeDay = false;
  for (let offset = 0; offset <= DAYS_AHEAD; offset++, start = OPEN_MINUTES) {
    const date = addDays(today.date, offset);
    if (!isOpen(date) || start >= CLOSE_MINUTES) continue;
    if (wholeDay) return { date, minutes: OPEN_MINUTES };
    if (weekday(date) === 1 || settings.salePeriods.some((p) => p.from <= date && date <= p.to)) { wholeDay = true; continue; }
    if (start + remaining <= CLOSE_MINUTES) return { date, minutes: start + remaining };
    remaining -= CLOSE_MINUTES - start;
  }
  return null;
}

/** The booked time as it is written on a pickup order ("07.01.2027, 18:00–19:00 Uhr"), or null for an order that is shipped. */
export const pickupLabel = ({ customAttributes = [], shippingMethod = "" } = {}) =>
  customAttributes.find(({ key }) => key === "Abholung")?.value || /^Abholung im Geschäft: (.+)$/.exec(shippingMethod)?.[1] || null;
/** Puts those labels in the order of their time. */
export const pickupSortKey = (label) => String(label).replace(/^(\d\d)\.(\d\d)\.(\d{4}), /, "$3-$2-$1T");

/** Bookable hours for the next 7 days. `booked` counts orders per "2026-12-31T14:00". */
export function pickupDays({ now, settings, booked = new Map() }) {
  const today = berlinClock(now);
  const year = Number(today.date.slice(0, 4));
  const holidays = new Set([...nrwHolidays(year), ...nrwHolidays(year + 1)]);
  const isOpen = (date) => weekday(date) !== 0 && !holidays.has(date) && !settings.closedDates.includes(date);
  const ready = readyAt(today, settings, isOpen);
  const days = [];
  for (let offset = 0; ready && offset <= DAYS_AHEAD; offset++) {
    const date = addDays(today.date, offset);
    if (date < ready.date || !isOpen(date)) continue;
    const times = [];
    for (let start = OPEN_MINUTES; start < CLOSE_MINUTES; start += SLOT_MINUTES) {
      if (date === ready.date && start < ready.minutes) continue;
      times.push({ time: clock(start), endTime: clock(start + SLOT_MINUTES), full: (booked.get(`${date}T${clock(start)}`) || 0) >= settings.capacity });
    }
    if (times.length) days.push({ date, times });
  }
  return days;
}
