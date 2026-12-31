import test from "node:test";
import assert from "node:assert/strict";
import { berlinClock, normalizePickupSettings, nrwHolidays, parsePickupForm, pickupDays, pickupLabel, pickupSortKey } from "../app/utils/pickupSlots.js";

const settings = normalizePickupSettings({ enabled: true });
// Berlin wall-clock time in winter (UTC+1).
const at = (date, time) => new Date(`${date}T${time}:00+01:00`);
const first = (date, time, extra = {}) => {
  const [day] = pickupDays({ now: at(date, time), settings: { ...settings, ...extra } });
  return day ? `${day.date} ${day.times[0].time}` : null;
};

test("NRW holidays include the movable ones", () => {
  const days = nrwHolidays(2027);
  for (const day of ["2027-01-01", "2027-03-26", "2027-03-29", "2027-05-01", "2027-05-06", "2027-05-17", "2027-05-27", "2027-10-03", "2027-11-01", "2027-12-25", "2027-12-26"]) assert.ok(days.has(day), day);
  assert.equal(days.size, 11);
});

test("an order is ready after three opening hours", () => {
  // 2027-01-12 is a Tuesday.
  assert.equal(first("2027-01-12", "08:00"), "2027-01-12 13:00");
  assert.equal(first("2027-01-12", "10:01"), "2027-01-12 14:00");
  assert.equal(first("2027-01-12", "15:00"), "2027-01-12 18:00");
  assert.equal(first("2027-01-12", "15:30"), "2027-01-13 10:00", "no full hour is left today");
  assert.equal(first("2027-01-12", "18:00"), "2027-01-13 12:00", "one hour today, two tomorrow");
  assert.equal(first("2027-01-12", "19:00"), "2027-01-13 13:00");
});

test("Mondays and sale days take the whole day", () => {
  assert.equal(first("2027-01-11", "09:00"), "2027-01-12 10:00", "ordered on Monday");
  assert.equal(first("2027-01-10", "12:00"), "2027-01-12 10:00", "ordered on Sunday, would be packed on Monday");
  assert.equal(first("2027-01-09", "18:00"), "2027-01-12 10:00", "ordered late on Saturday");
  assert.equal(first("2027-01-09", "10:00"), "2027-01-09 13:00");
  const sale = { salePeriods: [{ from: "2027-01-12", to: "2027-01-14" }] };
  assert.equal(first("2027-01-12", "09:00", sale), "2027-01-13 10:00");
  assert.equal(first("2027-01-15", "09:00", sale), "2027-01-15 13:00");
});

test("Sundays, holidays and closed days are left out and booking ends after 7 days", () => {
  // Wednesday 2026-12-30: New Year is a holiday, 2026-12-31 is closed by the store.
  const days = pickupDays({ now: at("2026-12-30", "09:00"), settings: { ...settings, closedDates: ["2026-12-31"] } }).map((day) => day.date);
  assert.deepEqual(days, ["2026-12-30", "2027-01-02", "2027-01-04", "2027-01-05", "2027-01-06"]);
  const [, day] = pickupDays({ now: at("2027-01-12", "09:00"), settings });
  assert.equal(day.times[0].time, "10:00");
  assert.deepEqual(day.times.at(-1), { time: "18:00", endTime: "19:00", full: false });
  assert.equal(pickupDays({ now: at("2027-01-12", "09:00"), settings: { ...settings, closedDates: Array.from({ length: 9 }, (_, i) => `2027-01-${12 + i}`) } }).length, 0);
});

test("an hour is full once the limit is reached", () => {
  const booked = new Map([["2027-01-12T13:00", 5], ["2027-01-12T14:00", 4]]);
  const [{ times }] = pickupDays({ now: at("2027-01-12", "09:00"), settings, booked });
  assert.equal(times[0].full, true);
  assert.equal(times[1].full, false);
});

test("Berlin time follows summer time", () => {
  assert.deepEqual(berlinClock(new Date("2027-07-01T22:30:00Z")), { date: "2027-07-02", minutes: 30 });
  assert.deepEqual(berlinClock(new Date("2027-01-01T22:30:00Z")), { date: "2027-01-01", minutes: 1410 });
});

test("settings are off by default and the admin form rejects typing mistakes", () => {
  assert.deepEqual(normalizePickupSettings(null), { enabled: false, capacity: 5, closedDates: [], salePeriods: [] });
  const form = { enabled: true, capacity: "4", closedDates: "2026-12-31\n\n2026-12-24", salePeriods: "2027-01-10 ~ 2027-01-20\n2027-02-01" };
  assert.deepEqual(parsePickupForm(form).settings, { enabled: true, capacity: 4, closedDates: ["2026-12-24", "2026-12-31"],
    salePeriods: [{ from: "2027-01-10", to: "2027-01-20" }, { from: "2027-02-01", to: "2027-02-01" }] });
  assert.match(parsePickupForm({ ...form, closedDates: "2026-02-30" }).error, /2026-02-30/);
  assert.match(parsePickupForm({ ...form, salePeriods: "2027-01-20 ~ 2027-01-10" }).error, /세일/);
  assert.match(parsePickupForm({ ...form, capacity: "0" }).error, /1~100/);
});

test("a pickup order is recognised by what the booking wrote on it", () => {
  const label = "07.01.2027, 18:00–19:00 Uhr";
  assert.equal(pickupLabel({ customAttributes: [{ key: "DeliveryMethod", value: "Store Pickup" }, { key: "Abholung", value: label }] }), label);
  assert.equal(pickupLabel({ shippingMethod: `Abholung im Geschäft: ${label}` }), label);
  for (const shipped of [undefined, {}, { shippingMethod: "DHL Standard" }, { customAttributes: [{ key: "sold_out_action", value: "refund" }] }]) assert.equal(pickupLabel(shipped), null);
  const labels = ["07.01.2027, 18:00–19:00 Uhr", "31.12.2026, 10:00–11:00 Uhr", "07.01.2027, 09:00–10:00 Uhr"];
  assert.deepEqual(labels.sort((a, b) => pickupSortKey(a).localeCompare(pickupSortKey(b))).map((entry) => entry.slice(0, 17)), ["31.12.2026, 10:00", "07.01.2027, 09:00", "07.01.2027, 18:00"]);
});
