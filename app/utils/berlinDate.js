// The shop's calendar day (YYYY-MM-DD); UTC dates lag Germany by 1-2 hours after midnight.
export const berlinToday = (now = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
