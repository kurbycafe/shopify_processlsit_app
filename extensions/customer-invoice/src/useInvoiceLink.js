import { useCallback, useEffect, useState } from "preact/hooks";

// Must match the deployed app (shopify.app.toml -> application_url).
const APP_URL = "https://process-list-beryl.vercel.app";
const ORDER_GID = /^gid:\/\/shopify\/Order\/\d+$/;
const DEFAULT_EXPIRES_SECONDS = 120;

/**
 * Requests a short-lived, single-use opaque download link for one order.
 * A fresh Shopify session token is fetched before each call, and the issued link
 * expires automatically in UI state right before server-side TTL expiry.
 *
 * @param {string | undefined} orderId
 */
export function useInvoiceLink(orderId) {
  const [state, setState] = useState({
    status: "idle",
    orderName: "",
    downloadUrl: "",
    pdfUrl: "",
    invoiceNumber: "",
    issuedAt: "",
    expiresInSeconds: DEFAULT_EXPIRES_SECONDS,
  });

  useEffect(() => {
    if (state.status !== "ready") return undefined;
    const ttlMs = Math.max(15, (state.expiresInSeconds || DEFAULT_EXPIRES_SECONDS) - 5) * 1000;
    const timer = setTimeout(() => {
      setState((prev) =>
        prev.status === "ready"
          ? { ...prev, status: "expired", downloadUrl: "", pdfUrl: "" }
          : prev,
      );
    }, ttlMs);
    return () => clearTimeout(timer);
  }, [state.status, state.pdfUrl, state.expiresInSeconds]);

  const load = useCallback(async (issue = false) => {
    if (!orderId || !ORDER_GID.test(orderId)) {
      setState((prev) => ({ ...prev, status: "error" }));
      return;
    }
    setState((prev) => ({ ...prev, status: "loading" }));
    try {
      const token = await shopify.sessionToken.get();
      const response = await fetch(`${APP_URL}/api/customer-invoice`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ orderId, issue: issue === true }),
      });
      let payload = null;
      try {
        payload = await response.json();
      } catch {}
      if (!response.ok || !payload?.data) {
        const nextStatus =
          response.status === 401
            ? "loginRequired"
            : response.status === 404
              ? "notFound"
              : "error";
        setState((prev) => ({ ...prev, status: nextStatus }));
        return;
      }
      const orderName = payload.data.orderName || "";
      const downloadUrl = payload.data.downloadUrl || "";
      const pdfUrl =
        payload.data.pdfUrl ||
        (downloadUrl ? downloadUrl.replace("/customer-invoice/", "/customer-invoice-pdf/") : "");
      const expiresInSeconds = Number(payload.data.expiresInSeconds) || DEFAULT_EXPIRES_SECONDS;
      setState(
        payload.data.status === "ready"
          ? {
              status: "ready",
              orderName,
              downloadUrl,
              pdfUrl,
              invoiceNumber: payload.data.invoiceNumber || "",
              issuedAt: payload.data.issuedAt || "",
              expiresInSeconds,
            }
          : {
              status: "pending",
              orderName,
              downloadUrl: "",
              pdfUrl: "",
              invoiceNumber: "",
              issuedAt: "",
              expiresInSeconds: DEFAULT_EXPIRES_SECONDS,
            },
      );
    } catch {
      setState((prev) => ({ ...prev, status: "error" }));
    }
  }, [orderId]);

  return { state, load };
}

export function formatIssuedAt(value) {
  if (!value) return "";
  try {
    return shopify.i18n.formatDate(new Date(value), { year: "numeric", month: "2-digit", day: "2-digit" });
  } catch {
    return "";
  }
}
