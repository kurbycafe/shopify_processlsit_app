import { loadPickupDesk, runPickupDesk } from "./pickupDesk.server.js";
import { connectDevice, findDevice } from "./staffDevices.server.js";

// The staff app (dawayo-staff-app) calls this natively, so there are no CORS headers: web pages stay locked out.
const respond = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });

/** GET = the counter list, POST = one press in the app. 401 means the phone is not connected (any more). */
export function createStaffHandler({ db, graphql }) {
  return async ({ request }) => {
    if (!["GET", "POST"].includes(request.method)) return respond({ error: "Method not allowed" }, 405);
    try {
      const form = request.method === "POST" ? await request.formData().catch(() => null) : null;
      if (request.method === "POST" && !form) return respond({ error: "잘못된 요청입니다." }, 400);
      if (form?.get("intent") === "connect") {
        const token = await connectDevice({ db, secret: form.get("secret") });
        return token ? respond({ token }) : respond({ error: "이미 썼거나 15분이 지난 QR입니다. 관리자 화면에서 새 QR을 만들어 주세요." }, 400);
      }
      const device = await findDevice({ db, request });
      if (!device) return respond({ error: "연결이 끊긴 휴대폰입니다." }, 401);
      const context = { db, shop: device.shop, graphql };
      return respond(form ? await runPickupDesk({ ...context, form, getStaff: () => device.name }) : { phone: device.name, ...await loadPickupDesk(context) });
    } catch (error) {
      console.error("[Staff app]", error);
      return respond({ error: "서버 오류입니다. 잠시 후 다시 시도해 주세요." }, 500);
    }
  };
}
