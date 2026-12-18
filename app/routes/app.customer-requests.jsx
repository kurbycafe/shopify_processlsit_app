import { appendSupportMessage, updateSupportInternal } from "../services/customerConversation.server.js";
import { getSupportTemplates, saveSupportTemplates } from "../services/supportTemplates.server.js";
import { Page } from "@shopify/polaris";
import { authenticate } from "../shopify.server.js";
import prisma from "../db.server.js";
import { listCustomerRequests, updateCustomerRequest } from "../services/customerRequests.server.js";
import { getShopAliases } from "../utils/shopDomain.js";
import { dispatchMobileNotifications } from "../services/mobileNotificationQueue.server.js";
import { MobileApiError } from "../services/mobileApi.server.js";
import CustomerRequestsHub from "../components/CustomerRequestsHub.jsx";

// Keeps the admin menu on screen and offers a retry when this screen fails.
export { RouteErrorBoundary as ErrorBoundary } from "../components/common/RouteErrorBoundary.jsx";

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const search = new URL(request.url).searchParams;
  const status = search.get("status") || "REQUESTED";
  const type = search.get("type") || null;
  try {
    const needTemplates = search.get("group") === "support" && !search.has("id");
    const [listResult, templates] = await Promise.all([
      listCustomerRequests({
        db: prisma,
        shop: session.shop,
        shopAliases: getShopAliases(session.shop),
        status,
        type,
        after: search.get("cursor"),
        search: search.get("q") || "",
        supportOnly: search.get("group") === "support",
        requestId: search.get("id") || null,
        summary: search.get("summary") === "1" && search.get("group") === "support",
      }),
      needTemplates ? getSupportTemplates({ db: prisma, shop: session.shop }) : Promise.resolve(undefined),
    ]);
    return {
      ...listResult,
      status,
      type,
      ...(needTemplates ? { templates } : {}),
      shop: session.shop,
      error: null,
    };
  } catch (error) {
    return Response.json(
      {
        requests: [],
        nextCursor: null,
        status,
        type,
        error:
          error instanceof MobileApiError
            ? error.message
            : "고객 요청을 불러오지 못했습니다. 다시 시도해주세요.",
      },
      { status: error instanceof MobileApiError ? error.status : 503 }
    );
  }
};

export const action = async ({ request }) => {
  const { session, admin } = await authenticate.admin(request);
  if (request.method !== "POST") {
    return Response.json(
      { error: "POST 요청이 필요합니다." },
      { status: 405, headers: { Allow: "POST" } }
    );
  }
  const form = await request.formData();
  const replyValue = form.has("reply") ? String(form.get("reply") ?? "") : undefined;
  try {
    if (form.get("intent") === "support_templates") {
      let templates; try { templates = JSON.parse(String(form.get("templates") || "")); } catch { throw new MobileApiError(400, "INVALID_INPUT", "템플릿 형식이 올바르지 않습니다."); }
      return await saveSupportTemplates({ db: prisma, shop: session.shop, templates });
    }
    if (form.get("intent") === "conversation_message") {
      let photos; try { photos = JSON.parse(String(form.get("photos") || "[]")); } catch { throw new MobileApiError(400, "INVALID_INPUT", "사진 형식이 올바르지 않습니다."); }
      const result = await appendSupportMessage({ db: prisma, shop: session.shop, requestId: form.get("id"), sender: "admin", text: form.get("text"), messageId: form.get("messageId"), photos });
      if (result.notificationQueued) await dispatchMobileNotifications({ db: prisma, shop: session.shop, limit: 20 }).catch(() => {});
      return result;
    }
    if (form.get("intent") === "conversation_internal") {
      return await updateSupportInternal({ db: prisma, shop: session.shop, requestId: form.get("id"), note: form.get("note"), assignee: form.get("assignee") });
    }
    const result = await updateCustomerRequest({
      db: prisma,
      shop: session.shop,
      id: form.get("id"),
      status: form.get("status"),
      reply: replyValue,
      admin,
      applyTags: form.get("applyTags") === "true",
    });
    if (replyValue?.trim()) {
      await dispatchMobileNotifications({ db: prisma, shop: session.shop, limit: 20 }).catch(() => {});
    }
    return result;
  } catch (error) {
    return Response.json(
      {
        error:
          error instanceof MobileApiError
            ? error.message
            : "요청 상태를 저장하지 못했습니다. 다시 시도해주세요.",
      },
      { status: error instanceof MobileApiError ? error.status : 503 }
    );
  }
};

export default function CustomerRequestsPage() {
  return (
    <Page title="고객 상담함" backAction={{ content: "대시보드", url: "/app" }} fullWidth>
      <CustomerRequestsHub />
    </Page>
  );
}
