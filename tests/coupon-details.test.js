import test from 'node:test';
import assert from 'node:assert/strict';
import { createCustomerResolver } from '../app/services/customerResources.server.js';
import { createCustomerHandler } from '../app/services/customerApi.server.js';

const shop = 'tenant.myshopify.com';
const env = { CUSTOMER_API_SHOP: shop };
const basic = (extra) => ({ codeDiscount: { __typename: 'DiscountCodeBasic', title: 'x', status: 'ACTIVE', endsAt: null, usageLimit: 1, asyncUsageCount: 0, ...extra } });
const nodes = {
  'DWY-1': basic({ customerGets: { items: { __typename: 'AllDiscountItems' }, value: { amount: { amount: '1.0', currencyCode: 'EUR' } } } }),
  'DWY-USED': basic({ asyncUsageCount: 1, customerGets: { items: { __typename: 'AllDiscountItems' }, value: { amount: { amount: '5.0', currencyCode: 'EUR' } } } }),
  TEN: basic({ usageLimit: null, asyncUsageCount: 90, endsAt: '2027-01-31T22:59:59Z', minimumRequirement: { greaterThanOrEqualToSubtotal: { amount: '30.0', currencyCode: 'EUR' } }, customerGets: { items: { __typename: 'DiscountCollections' }, value: { percentage: 0.1 } } }),
  SHIP: { codeDiscount: { __typename: 'DiscountCodeFreeShipping', status: 'EXPIRED', endsAt: '2026-01-01T00:00:00Z', usageLimit: null, asyncUsageCount: 3 } },
};

function handler({ graphql, verify = async () => 'gid://shopify/Customer/42' } = {}) {
  const calls = [];
  const resolve = createCustomerResolver({ db: {}, verify, graphql: graphql || (async (_shop, query, variables) => {
    calls.push({ query, variables });
    return { data: Object.fromEntries(Object.entries(variables).map(([key, code]) => [key, nodes[code] || null])) };
  }) });
  const handle = createCustomerHandler(resolve, env);
  return { calls, send: (body) => handle({ params: { resource: 'coupon-details' }, request: new Request('https://example.com/api/customer/v1/coupon-details', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' }, body: JSON.stringify(body) }) }) };
}

test('coupon details tell the discount, its conditions and whether a single-use code is spent', async () => {
  const { send, calls } = handler();
  const { data } = await (await send({ codes: ['DWY-1', 'DWY-USED', 'TEN', 'SHIP', 'NOPE'] })).json();
  const by = Object.fromEntries(data.coupons.map((coupon) => [coupon.code, coupon]));
  assert.deepEqual([by['DWY-1'].type, by['DWY-1'].value, by['DWY-1'].currency, by['DWY-1'].allItems, by['DWY-1'].used], ['amount', 1, 'EUR', true, false]);
  assert.equal(by['DWY-USED'].used, true);
  assert.deepEqual([by.TEN.type, by.TEN.value, by.TEN.minSpend, by.TEN.allItems, by.TEN.used, by.TEN.endsAt], ['percent', 10, 30, false, false, '2027-01-31T22:59:59Z']);
  assert.deepEqual([by.SHIP.type, by.SHIP.expired], ['shipping', true]);
  assert.deepEqual(by.NOPE, { code: 'NOPE', found: false });
  assert.doesNotMatch(calls[0].query, /mutation/);
  assert.doesNotMatch(calls[0].query, /DWY-1/, 'codes are sent as variables');
});

test('coupon details need a signed-in customer, valid codes and a working Shopify answer', async () => {
  const guest = handler({ verify: async () => { throw Object.assign(new Error('no'), { status: 401 }); } });
  assert.ok((await guest.send({ codes: ['TEN'] })).status >= 400);
  assert.equal(guest.calls.length, 0);
  const { send } = handler();
  for (const codes of [[], ['a" b'], Array.from({ length: 51 }, (_, i) => `C${i}`), 'TEN']) assert.equal((await send({ codes })).status, 400);
  const down = handler({ graphql: async () => ({ errors: [{ message: 'Access denied' }] }) });
  assert.equal((await down.send({ codes: ['TEN'] })).status, 502);
});
