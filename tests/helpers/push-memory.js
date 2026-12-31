// In-memory stand-in for the two tables the push services use.
const now = new Date("2026-10-26T12:00:00Z");
const equal = (a, b) => a instanceof Date || b instanceof Date ? +new Date(a) === +new Date(b) : a === b;
function field(value, condition) {
  if (condition === undefined) return true;
  if (condition === null || typeof condition !== "object" || condition instanceof Date) return equal(value, condition);
  if (condition.path) return field(condition.path.reduce((row, key) => row?.[key], value), Object.fromEntries(Object.entries(condition).filter(([key]) => key !== "path")));
  return Object.entries(condition).every(([operator, expected]) => {
    if (operator === "equals") return equal(value, expected);
    if (operator === "in") return expected.some(item => equal(value, item));
    if (operator === "not") return !field(value, expected);
    if (operator === "lt") return value < expected;
    if (operator === "lte") return value <= expected;
    if (operator === "gt") return value > expected;
    if (operator === "gte") return value >= expected;
    return field(value?.[operator], expected);
  });
}
function matches(row, where = {}) {
  return Object.entries(where).every(([key, condition]) => key === "NOT" ? !matches(row, condition) : key === "AND" ? condition.every(item => matches(row, item)) : key === "OR" ? condition.some(item => matches(row, item)) : key === "shop_customerId" ? matches(row, condition) : field(row[key], condition));
}
export function memory() {
  const rows = [], preferences = []; let sequence = 0, tick = 0;
  const model = records => ({
    findUnique: async ({ where }) => structuredClone(records.find(row => matches(row, where)) || null),
    findFirst: async options => (await model(records).findMany({ ...options, take: 1 }))[0] || null,
    findMany: async ({ where, orderBy, take, select } = {}) => {
      let result = records.filter(row => matches(row, where));
      if (orderBy) { const [key, direction] = Object.entries(orderBy)[0]; result = [...result].sort((a, b) => (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0) * (direction === "desc" ? -1 : 1)); }
      if (take) result = result.slice(0, take);
      return structuredClone(result.map(row => select ? Object.fromEntries(Object.keys(select).map(key => [key, row[key]])) : row));
    },
    count: async ({ where }) => records.filter(row => matches(row, where)).length,
    upsert: async ({ where, create, update }) => {
      let row = records.find(row => matches(row, where));
      if (!row) { row = { id: `row${String(++sequence).padStart(8, "0")}`, status: "REQUESTED", createdAt: new Date(+now + ++tick), updatedAt: new Date(+now + tick), ...structuredClone(create) }; records.push(row); }
      else if (Object.keys(update).length) Object.assign(row, structuredClone(update), { updatedAt: new Date(+now + ++tick) });
      return structuredClone(row);
    },
    updateMany: async ({ where, data }) => { const found = records.filter(row => matches(row, where)); for (const row of found) Object.assign(row, structuredClone(data), { updatedAt: new Date(+now + ++tick) }); return { count: found.length }; },
  });
  const db = { customerRequest: model(rows), customerNotificationPreference: model(preferences), $executeRaw: async () => 1 };
  db.$transaction = callback => callback(db);
  return { db, rows, preferences };
}
