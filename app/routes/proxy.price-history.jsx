import db from "../db.server.js";
import { authenticate } from "../shopify.server.js";
import { readPrices } from "../services/priceTimeline.server.js";

export const loader = async ({ request }) => {
  const { session } = await authenticate.public.appProxy(request);
  if (!session?.shop) return new Response(null, { status: 401 });
  const variant = new URL(request.url).searchParams.get("variant");
  if (!/^[1-9]\d{0,19}$/.test(variant ?? "")) return new Response(null, { status: 400 });
  const samples = await readPrices(db, session.shop, variant);
  return Response.json({ variant, market: "DE", currency: "EUR", samples }, {
    headers: { "Cache-Control": "private, max-age=60" },
  });
};
