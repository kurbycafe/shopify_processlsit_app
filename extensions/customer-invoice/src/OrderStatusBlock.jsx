/** @jsxImportSource preact */
import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect } from "preact/hooks";
import { formatIssuedAt, useInvoiceLink } from "./useInvoiceLink.js";

/** @returns {Promise<void>} */
export default async function renderOrderStatusBlock() {
  render(<OrderStatusBlock />, document.body);
}

function OrderStatusBlock() {
  const t = shopify.i18n.translate;
  const order = shopify.order.value;
  const authState = shopify.authenticationState?.value;
  const isPreAuthenticated = authState === "pre_authenticated";
  const { state, load } = useInvoiceLink(order?.id);

  useEffect(() => {
    if (order?.id && !isPreAuthenticated) load();
  }, [order?.id, isPreAuthenticated, load]);

  if (!order || order.cancelledAt) return null;

  const displayOrderName = state.orderName || order.name || "";
  const targetUrl = state.pdfUrl || state.downloadUrl;

  const handleDownloadOrLogin = async () => {
    if ((isPreAuthenticated || state.status === "loginRequired") && typeof shopify.requireLogin === "function") {
      await shopify.requireLogin();
      return;
    }
    await load(true);
  };

  return (
    <s-section heading={t("heading")}>
      <s-stack direction="block" gap="base">
        {isPreAuthenticated || state.status === "loginRequired" ? (
          <s-button variant="secondary" onClick={handleDownloadOrLogin}>
            {t("download")}
          </s-button>
        ) : null}
        {!isPreAuthenticated && state.status === "ready" && targetUrl ? (
          <>
            <s-stack direction="block" gap="small-100">
              {displayOrderName ? (
                <s-text type="strong">{t("orderNumber", { number: displayOrderName })}</s-text>
              ) : null}
              <s-text type="strong">{t("invoiceNumber", { number: state.invoiceNumber })}</s-text>
              <s-text color="subdued">{t("issuedAt", { date: formatIssuedAt(state.issuedAt) })}</s-text>
              <s-text color="subdued">{t("linkHint")}</s-text>
            </s-stack>
            <s-button variant="primary" href={targetUrl} target="_blank">
              {t("download")}
            </s-button>
          </>
        ) : null}
        {!isPreAuthenticated && state.status === "expired" ? (
          <s-stack direction="block" gap="small-200">
            <s-text color="subdued">{t("expired")}</s-text>
            <s-button variant="secondary" onClick={handleDownloadOrLogin}>
              {t("reissue")}
            </s-button>
          </s-stack>
        ) : null}
        {!isPreAuthenticated && (state.status === "idle" || state.status === "loading") ? (
          <s-skeleton-paragraph content={t("loading")}></s-skeleton-paragraph>
        ) : null}
        {!isPreAuthenticated && state.status === "pending" ? (
          <s-stack direction="block" gap="small-200">
            <s-text color="subdued">{t("pending")}</s-text>
            <s-button variant="secondary" onClick={handleDownloadOrLogin}>{t("download")}</s-button>
          </s-stack>
        ) : null}
        {!isPreAuthenticated && (state.status === "error" || state.status === "notFound") ? (
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-text color="subdued">{t("error")}</s-text>
            <s-button variant="secondary" onClick={handleDownloadOrLogin}>
              {t("retry")}
            </s-button>
          </s-stack>
        ) : null}
      </s-stack>
    </s-section>
  );
}
