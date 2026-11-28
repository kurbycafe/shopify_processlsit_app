import test from "node:test";
import assert from "node:assert/strict";
import { berlinToday } from "../app/utils/berlinDate.js";

test("shop day follows Berlin time after midnight, not UTC", () => {
  assert.equal(berlinToday(new Date("2026-07-01T22:30:00Z")), "2026-07-02");
  assert.equal(berlinToday(new Date("2026-01-01T23:30:00Z")), "2026-01-02");
  assert.equal(berlinToday(new Date("2026-01-01T12:00:00Z")), "2026-01-01");
});
