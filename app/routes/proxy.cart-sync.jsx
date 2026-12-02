import { authenticate } from '../shopify.server';
import prisma from '../db.server';
import { enforceRateLimit } from '../services/rateLimit.server.js';
import { CartSyncError, readCartSnapshot, writeCartSnapshot } from '../services/cartSync.server.js';
import { MobileApiError } from '../services/mobileApi.server.js';

const headers = { 'Cache-Control': 'private, no-store' };
async function handle(request) {
  try {
    const { session } = await authenticate.public.appProxy(request);
    const customerNumber = new URL(request.url).searchParams.get('logged_in_customer_id');
    if (!session?.shop || !/^\d{1,20}$/.test(customerNumber || '')) throw new CartSyncError('LOGIN_REQUIRED', 401);
    const context = { db: prisma, shop: session.shop, customerId: `gid://shopify/Customer/${customerNumber}` };
    if (request.method === 'GET') return Response.json({
      success: true, data: { ...await readCartSnapshot(context), owner: customerNumber },
    }, { headers });
    if (request.method !== 'POST') throw new CartSyncError('METHOD_NOT_ALLOWED', 405);
    await enforceRateLimit({ db: prisma, request, bucket: 'cart-sync', identity: context.customerId });
    if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) throw new CartSyncError('INVALID_INPUT', 400);
    const reader = request.body?.getReader();
    if (!reader) throw new CartSyncError('INVALID_INPUT', 400);
    const decoder = new TextDecoder();
    let bytes = 0, body = '';
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      bytes += chunk.value.byteLength;
      if (bytes > 16000) {
        await reader.cancel();
        throw new CartSyncError('INVALID_INPUT', 400);
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
    body += decoder.decode();
    let input;
    try { input = JSON.parse(body); } catch { throw new CartSyncError('INVALID_INPUT', 400); }
    if (input?.owner !== customerNumber) throw new CartSyncError('LOGIN_REQUIRED', 401);
    const data = await writeCartSnapshot({ ...context, revision: input?.revision, lines: input?.lines });
    return Response.json({ success: true, data: { ...data, owner: customerNumber } }, { headers });
  } catch (error) {
    if (error instanceof Response) return error;
    const known = error instanceof CartSyncError || error instanceof MobileApiError;
    return Response.json({ success: false, error: { code: known ? error.code : 'SERVER_ERROR', message: 'Unable to synchronize the cart.' } }, { status: known ? error.status : 500, headers });
  }
}
export const loader = ({ request }) => handle(request);
export const action = ({ request }) => handle(request);
