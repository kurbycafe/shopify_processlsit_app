import test from "node:test";
import assert from "node:assert/strict";
import {
  annotateCombinedShipping,
  COMBINED_SHIPPING_TYPE,
} from "../app/utils/combinedShipping.js";

test("same-day unfulfilled orders from the same customer are marked SAME_DAY (합출고)", () => {
  const orders = [
    {
      id: "1",
      name: "36414",
      email: "Kim@dawayo.de",
      createdAtRaw: "2026-11-29T09:15:00Z",
      fulfillmentStatus: "UNFULFILLED",
      isCancelled: false,
    },
    {
      id: "2",
      name: "36418",
      email: "kim@dawayo.de",
      createdAtRaw: "2026-11-29T18:40:00Z",
      fulfillmentStatus: "UNFULFILLED",
      isCancelled: false,
    },
  ];

  const result = annotateCombinedShipping(orders);
  assert.equal(result[0].hasCombinedShipping, true);
  assert.equal(result[0].combinedShippingType, COMBINED_SHIPPING_TYPE.SAME_DAY);
  assert.equal(result[0].combinedCount, 2);
  assert.deepEqual(result[0].combinedOrderNames, ["36414", "36418"]);
  assert.equal(result[1].combinedShippingType, COMBINED_SHIPPING_TYPE.SAME_DAY);
});

test("different-day orders within 72 hours are marked POSSIBLE (합출고 가능성 있음)", () => {
  const orders = [
    {
      id: "1",
      name: "36414",
      email: "user@dawayo.de",
      createdAtRaw: "2026-11-29T10:00:00Z",
      fulfillmentStatus: "UNFULFILLED",
      isCancelled: false,
    },
    {
      id: "2",
      name: "36500",
      email: "user@dawayo.de",
      createdAtRaw: "2026-12-01T15:00:00Z",
      fulfillmentStatus: "UNFULFILLED",
      isCancelled: false,
    },
  ];

  const result = annotateCombinedShipping(orders);
  assert.equal(result[0].hasCombinedShipping, true);
  assert.equal(result[0].combinedShippingType, COMBINED_SHIPPING_TYPE.POSSIBLE);
  assert.equal(result[0].combinedCount, 2);
  assert.equal(result[1].combinedShippingType, COMBINED_SHIPPING_TYPE.POSSIBLE);
});

test("orders more than 72 hours apart (e.g. July and November) are NOT marked combined", () => {
  const orders = [
    {
      id: "1",
      name: "36414",
      email: "gyeongtae_kim4071@naver.com",
      createdAtRaw: "2026-11-29T12:00:00Z",
      fulfillmentStatus: "UNFULFILLED",
      isCancelled: false,
    },
    {
      id: "2",
      name: "10778",
      email: "gyeongtae_kim4071@naver.com",
      createdAtRaw: "2026-07-18T12:00:00Z",
      fulfillmentStatus: "UNFULFILLED",
      isCancelled: false,
    },
  ];

  const result = annotateCombinedShipping(orders);
  assert.equal(result[0].hasCombinedShipping, false);
  assert.equal(result[0].combinedShippingType, null);
  assert.equal(result[0].combinedCount, 0);
  assert.equal(result[1].hasCombinedShipping, false);
});

test("fulfilled, cancelled, or missing-email orders are excluded from combined shipping", () => {
  const orders = [
    {
      id: "1",
      name: "36414",
      email: "user@dawayo.de",
      createdAtRaw: "2026-11-29T10:00:00Z",
      fulfillmentStatus: "UNFULFILLED",
      isCancelled: false,
    },
    {
      id: "2",
      name: "36415",
      email: "user@dawayo.de",
      createdAtRaw: "2026-11-29T11:00:00Z",
      fulfillmentStatus: "FULFILLED",
      isCancelled: false,
    },
    {
      id: "3",
      name: "36416",
      email: "user@dawayo.de",
      createdAtRaw: "2026-11-29T12:00:00Z",
      fulfillmentStatus: "UNFULFILLED",
      isCancelled: true,
    },
    {
      id: "4",
      name: "36417",
      email: "-",
      createdAtRaw: "2026-11-29T12:00:00Z",
      fulfillmentStatus: "UNFULFILLED",
      isCancelled: false,
    },
    {
      id: "5",
      name: "36418",
      email: "-",
      createdAtRaw: "2026-11-29T12:30:00Z",
      fulfillmentStatus: "UNFULFILLED",
      isCancelled: false,
    },
  ];

  const result = annotateCombinedShipping(orders);
  for (const row of result) {
    assert.equal(row.hasCombinedShipping, false, `order ${row.name} must not be combined`);
  }
});

test("uses Europe/Berlin calendar day boundary for SAME_DAY vs POSSIBLE", () => {
  // 2026-11-29T22:30:00Z is 2026-11-29 23:30 CET; 2026-11-29T23:30:00Z is 2026-11-30 00:30 CET
  const orders = [
    {
      id: "1",
      name: "A",
      email: "berlin@dawayo.de",
      createdAtRaw: "2026-11-29T22:30:00Z",
      fulfillmentStatus: "UNFULFILLED",
      isCancelled: false,
    },
    {
      id: "2",
      name: "B",
      email: "berlin@dawayo.de",
      createdAtRaw: "2026-11-29T23:30:00Z",
      fulfillmentStatus: "UNFULFILLED",
      isCancelled: false,
    },
  ];

  const result = annotateCombinedShipping(orders);
  assert.equal(result[0].combinedShippingType, COMBINED_SHIPPING_TYPE.POSSIBLE);
  assert.equal(result[1].combinedShippingType, COMBINED_SHIPPING_TYPE.POSSIBLE);
});
