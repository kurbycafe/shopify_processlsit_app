import { waitUntil } from "@vercel/functions";
import { authenticate } from "../shopify.server";
import { recordTabUsage } from "../services/usageLogger.server.js";
import { getInspectorName } from "../services/inspectorService.server.js";

export const action = async ({ request }) => {
  try {
    let session = null;
    let admin = null;
    try {
      const auth = await authenticate.admin(request);
      session = auth.session;
      admin = auth.admin;
    } catch {
      // Telemetry should never crash or throw if session auth is absent or expired
    }

    const formData = await request.formData();
    const path = String(formData.get("path") || "").trim();
    const clientUser = String(formData.get("user") || "").trim();

    let user = clientUser;
    if (!user && admin && session) {
      try {
        user = await getInspectorName(admin, session);
      } catch {
        user = session?.firstName || session?.email || "staff";
      }
    }

    if (session?.shop && path) {
      const task = recordTabUsage({
        shop: session.shop,
        path,
        user: user || session.email || null,
      }).catch(() => {});
      if (typeof waitUntil === "function") {
        waitUntil(task);
      } else {
        await task;
      }
    }

    return Response.json(
      { success: true },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (err) {
    return Response.json(
      { success: false, error: err?.message },
      { status: 200, headers: { "Cache-Control": "private, no-store" } }
    );
  }
};

export const loader = async () => {
  return Response.json(
    { success: true },
    { headers: { "Cache-Control": "private, no-store" } }
  );
};
