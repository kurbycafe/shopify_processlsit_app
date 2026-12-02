import { createHash } from 'node:crypto';

const GID = /^gid:\/\/shopify\/ProductVariant\/(\d{1,20})$/;
const CUSTOMER = /^gid:\/\/shopify\/Customer\/\d{1,20}$/;
const SHOP = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

export class CartSyncError extends Error {
  constructor(code, status) { super(code); this.code = code; this.status = status; }
}

export function normalizeCartLines(lines) {
  if (!Array.isArray(lines) || lines.length > 100) throw new CartSyncError('INVALID_CART', 400);
  const seen = new Set();
  return lines.map(line => {
    const match = GID.exec(String(line?.variantId || ''));
    const quantity = line?.quantity;
    if (!match || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 999 || seen.has(match[1])) throw new CartSyncError('INVALID_CART', 400);
    seen.add(match[1]);
    return { variantId: `gid://shopify/ProductVariant/${match[1]}`, quantity };
  });
}

function identity(shop, customerId) {
  if (!SHOP.test(shop || '') || !CUSTOMER.test(customerId || '')) throw new CartSyncError('UNAUTHORIZED', 401);
  return `cart-sync:${createHash('sha256').update(`${shop}\0${customerId}`).digest('hex')}`;
}

export async function readCartSnapshot({ db, shop, customerId }) {
  const requestKey = identity(shop, customerId);
  const row = await db.customerRequest.findUnique({ where: { requestKey } });
  if (!row) return { revision: 0, lines: [] };
  if (row.shop !== shop || row.customerId !== customerId || row.type !== 'CART_SYNC') throw new CartSyncError('UNAUTHORIZED', 401);
  const revision = row.payload?.revision;
  if (!Number.isSafeInteger(revision) || revision < 1) throw new CartSyncError('CORRUPT_CART', 500);
  return { revision, lines: normalizeCartLines(row.payload.lines) };
}

// A revision precondition prevents a stale device from overwriting another device.
export async function writeCartSnapshot({ db, shop, customerId, revision, lines }) {
  const requestKey = identity(shop, customerId);
  if (!Number.isSafeInteger(revision) || revision < 0) throw new CartSyncError('INVALID_REVISION', 400);
  const normalized = normalizeCartLines(lines);
  const payload = { revision: revision + 1, lines: normalized };
  if (revision === 0) {
    try { await db.customerRequest.create({ data: { shop, customerId, requestKey, type: 'CART_SYNC', status: 'ACTIVE', payload } }); }
    catch (error) { if (error?.code === 'P2002') throw new CartSyncError('REVISION_CONFLICT', 409); throw error; }
  } else {
    const result = await db.customerRequest.updateMany({
      where: { requestKey, shop, customerId, type: 'CART_SYNC', payload: { path: ['revision'], equals: revision } },
      data: { payload }
    });
    if (result.count !== 1) throw new CartSyncError('REVISION_CONFLICT', 409);
  }
  return payload;
}
