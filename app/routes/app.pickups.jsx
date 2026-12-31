import { useLoaderData, useRevalidator } from "react-router";
import { Page } from "@shopify/polaris";
import { authenticate } from "../shopify.server.js";
import prisma from "../db.server.js";
import { getInspectorName } from "../services/inspectorService.server.js";
import { MobileApiError } from "../services/mobileApi.server.js";
import { collectPickup, findPickup, listPickups, markReady, readPickupCode, undoCollect } from "../services/pickupDesk.server.js";
import { executeGraphQLWithRetry } from "../utils/shopifyApi.js";
import PickupDesk from "../components/pickup/PickupDesk.jsx";

// Keeps the admin menu on screen and offers a retry when this screen fails.
export { RouteErrorBoundary as ErrorBoundary } from "../components/common/RouteErrorBoundary.jsx";

const context = ({ admin, session }) => ({ db: prisma, shop: session.shop, graphql: (_shop, document, variables) => executeGraphQLWithRetry(admin, document, variables) });

export const loader = async ({ request }) => {
  const auth = await authenticate.admin(request);
  try {
    return { shop: auth.session.shop, ...await listPickups(context(auth)), error: null };
  } catch (error) {
    console.error("[Pickup desk] list", error);
    return { shop: auth.session.shop, today: "", waiting: [], collected: [], error: "픽업 목록을 불러오지 못했습니다." };
  }
};

export const action = async ({ request }) => {
  const auth = await authenticate.admin(request);
  const form = await request.formData();
  const intent = form.get("intent");
  const options = { ...context(auth), id: String(form.get("id") || ""), code: readPickupCode(form.get("code")) };
  try {
    if (intent === "collect") {
      const staff = String(form.get("staff") || "") || await getInspectorName(auth.admin, auth.session);
      return { pickup: { ...await collectPickup({ ...options, staff }), justCollected: true } };
    }
    const run = { ready: markReady, undo: undoCollect }[intent] || findPickup;
    return { pickup: await run(options) };
  } catch (error) {
    if (error instanceof MobileApiError && error.code === "PICKUP_REFUSED") return { error: error.message };
    console.error("[Pickup desk]", intent, error);
    return { error: "Shopify에 연결하지 못했습니다. 다시 시도해주세요." };
  }
};

export default function PickupsPage() {
  const data = useLoaderData();
  const { revalidate, state } = useRevalidator();
  return (
    <Page title="매장 픽업" backAction={{ content: "대시보드", url: "/app" }} secondaryActions={[{ content: "새로고침", loading: state === "loading", onAction: revalidate }]}>
      <PickupDesk {...data} onReload={revalidate} reloading={state === "loading"} />
    </Page>
  );
}
