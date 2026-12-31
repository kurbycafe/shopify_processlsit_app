import { useLoaderData, useRevalidator } from "react-router";
import { BlockStack, Page } from "@shopify/polaris";
import QRCode from "qrcode";
import { authenticate } from "../shopify.server.js";
import prisma from "../db.server.js";
import { getInspectorName } from "../services/inspectorService.server.js";
import { loadPickupDesk, runPickupDesk } from "../services/pickupDesk.server.js";
import { inviteDevice, listDevices, removeDevice } from "../services/staffDevices.server.js";
import { executeGraphQLWithRetry } from "../utils/shopifyApi.js";
import PickupDesk from "../components/pickup/PickupDesk.jsx";
import StaffPhones from "../components/pickup/StaffPhones.jsx";

// Keeps the admin menu on screen and offers a retry when this screen fails.
export { RouteErrorBoundary as ErrorBoundary } from "../components/common/RouteErrorBoundary.jsx";

const context = ({ admin, session }) => ({ db: prisma, shop: session.shop, graphql: (_shop, document, variables) => executeGraphQLWithRetry(admin, document, variables) });

export const loader = async ({ request }) => {
  const options = context(await authenticate.admin(request));
  const [desk, phones] = await Promise.all([loadPickupDesk({ ...options, collectedDays: 30 }), listDevices(options)]);
  return { shop: options.shop, desk, phones };
};

export const action = async ({ request }) => {
  const auth = await authenticate.admin(request);
  const options = context(auth);
  const form = await request.formData();
  if (form.get("intent") === "invite_phone") {
    const secret = await inviteDevice({ ...options, name: form.get("name") });
    return { qr: await QRCode.toDataURL(`DAWAYO-STAFF:${secret}`, { width: 480, margin: 2 }) };
  }
  if (form.get("intent") === "remove_phone") {
    await removeDevice({ ...options, id: String(form.get("id") || "") });
    return null;
  }
  return runPickupDesk({ ...options, form, getStaff: async () => String(form.get("staff") || "") || getInspectorName(auth.admin, auth.session) });
};

export default function PickupsPage() {
  const { shop, desk, phones } = useLoaderData();
  const { revalidate, state } = useRevalidator();
  return (
    <Page title="매장 픽업" backAction={{ content: "대시보드", url: "/app" }} secondaryActions={[{ content: "새로고침", loading: state === "loading", onAction: revalidate }]}>
      <BlockStack gap="400">
        <PickupDesk {...desk} shop={shop} onReload={revalidate} reloading={state === "loading"} />
        <StaffPhones key={phones.map(({ id }) => id).join()} phones={phones} />
      </BlockStack>
    </Page>
  );
}
