import { getShopAliases } from "../utils/shopDomain.js";
import { appendSupportMessage } from "./customerConversation.server.js";
import { listCustomerRequests } from "./customerRequests.server.js";
import { MobileApiError } from "./mobileApi.server.js";
import { dispatchMobileNotifications } from "./mobileNotificationQueue.server.js";
import { loadPickupDesk, runPickupDesk } from "./pickupDesk.server.js";
import { connectDevice, findDevice, savePushToken } from "./staffDevices.server.js";

// The staff app (dawayo-staff-app) calls this natively, so there are no CORS headers: web pages stay locked out.
const respond = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });

const INBOX_REFUSALS = {
  NOT_FOUND: "문의를 찾을 수 없습니다.",
  CUSTOMER_NOT_LINKED: "로그인 계정이 없는 문의라 앱으로 답할 수 없습니다. 고객의 이메일로 답해 주세요.",
  INVALID_INPUT: "답변이 비었거나 너무 깁니다(4000자까지).",
  CONVERSATION_FULL: "대화가 가득 찼습니다. 고객에게 새 문의를 부탁해 주세요.",
  CONFLICT: "문의가 방금 바뀌었습니다. 다시 열고 시도해 주세요.",
};

// The inbox of the admin page "고객 상담함" (app.customer-requests.jsx), through the same services.
async function runInbox({ db, shop, form }) {
  const list = async (options) => (await listCustomerRequests({ db, shop, shopAliases: getShopAliases(shop), supportOnly: true, ...options })).requests;
  const intent = form.get("intent"), id = form.get("id");
  try {
    if (intent === "inbox") return { inquiries: await list({ status: form.get("status") || "REQUESTED", summary: true }) };
    // Without an id the list below would answer with the newest inquiry.
    if (!/^[\w-]{1,100}$/.test(id || "")) return { error: INBOX_REFUSALS.NOT_FOUND };
    if (intent === "reply") {
      const { notificationQueued } = await appendSupportMessage({ db, shop, requestId: id, sender: "admin", text: form.get("text"), messageId: form.get("messageId") });
      if (notificationQueued) await dispatchMobileNotifications({ db, shop, limit: 20 }).catch(() => {});
    }
    const [inquiry] = await list({ status: "ALL", requestId: id });
    return inquiry ? { inquiry } : { error: INBOX_REFUSALS.NOT_FOUND };
  } catch (error) {
    if (error instanceof MobileApiError && INBOX_REFUSALS[error.code]) return { error: INBOX_REFUSALS[error.code] };
    throw error;
  }
}

/** GET = the counter list with the inquiries that wait for an answer, POST = one press in the app. 401 means the phone is not connected (any more). */
export function createStaffHandler({ db, graphql }) {
  return async ({ request }) => {
    if (!["GET", "POST"].includes(request.method)) return respond({ error: "Method not allowed" }, 405);
    try {
      const form = request.method === "POST" ? await request.formData().catch(() => null) : null;
      if (request.method === "POST" && !form) return respond({ error: "잘못된 요청입니다." }, 400);
      const intent = form?.get("intent");
      if (intent === "connect") {
        const token = await connectDevice({ db, secret: form.get("secret") });
        return token ? respond({ token }) : respond({ error: "이미 썼거나 15분이 지난 QR입니다. 관리자 화면에서 새 QR을 만들어 주세요." }, 400);
      }
      const device = await findDevice({ db, request });
      if (!device) return respond({ error: "연결이 끊긴 휴대폰입니다." }, 401);
      const context = { db, shop: device.shop, graphql };
      if (intent === "push_token") return respond({ saved: await savePushToken({ db, device, token: form.get("token") }) });
      if (["inbox", "inquiry", "reply"].includes(intent)) return respond(await runInbox({ db, shop: device.shop, form }));
      if (form) return respond(await runPickupDesk({ ...context, form, getStaff: () => device.name }));
      // The pickup list still loads when the inbox cannot: `inquiries: null` tells the app.
      const [desk, inbox] = await Promise.all([loadPickupDesk(context), runInbox({ db, shop: device.shop, form: new URLSearchParams({ intent: "inbox" }) }).catch((error) => (console.error("[Staff app] inbox", error), {}))]);
      return respond({ phone: device.name, ...desk, inquiries: inbox.inquiries || null });
    } catch (error) {
      console.error("[Staff app]", error);
      return respond({ error: "서버 오류입니다. 잠시 후 다시 시도해 주세요." }, 500);
    }
  };
}
