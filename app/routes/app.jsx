import { useEffect, useRef, useState } from "react";
import { Outlet, useLoaderData, useFetcher, useRouteError, useLocation, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";
import { AppProvider as PolarisAppProvider } from "@shopify/polaris";
import polarisStyles from "@shopify/polaris/build/esm/styles.css?url";
import koTranslations from "@shopify/polaris/locales/ko.json";
import { waitUntil } from "@vercel/functions";
import shopify, { authenticate } from "../shopify.server";
import { ensureRequiredWebhooksInBackground } from "../services/webhookRegistration.server.js";
import { countOpenOrders } from "../services/dashboardData.server.js";

import { AppFeedbackProvider } from "../components/common/AppFeedback.jsx";
import AppLoadingState from "../components/common/AppLoadingState.jsx";

import operationsStyles from "../styles/operations.css?url";

export const links = () => [
  { rel: "stylesheet", href: polarisStyles },
  { rel: "stylesheet", href: operationsStyles },
];

export function shouldRevalidate({ currentUrl, nextUrl, formMethod, defaultShouldRevalidate }) {
  if (formMethod) return defaultShouldRevalidate;
  if (currentUrl.searchParams.get("shop") !== nextUrl.searchParams.get("shop")) {
    return defaultShouldRevalidate;
  }
  return false;
}

// Order webhooks deliver cancellation and return requests in real time; this
// poll only catches what a missed webhook would otherwise lose.
const CANCELLATION_POLL_INTERVAL_MS = 5 * 60 * 1000;
// Delay the first fallback poll so it does not compete with initial screen loaders.
const INITIAL_CANCELLATION_POLL_DELAY_MS = 6 * 1000;
// Shorter waits only get the loading bar, so quick screens do not flash a spinner.
const SCREEN_LOADING_DELAY_MS = 300;
const OFFLINE_SESSION_CHECK_TTL_MS = 5 * 60 * 1000;
const lastOfflineSessionCheck = new Map();

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);

  if (session?.shop) {
    // Keep the offline session fresh for background webhooks at most once per 5 min per shop,
    // without blocking admin page loaders or form-action revalidations.
    const now = Date.now();
    const lastChecked = lastOfflineSessionCheck.get(session.shop) || 0;
    if (now - lastChecked >= OFFLINE_SESSION_CHECK_TTL_MS) {
      lastOfflineSessionCheck.set(session.shop, now);
      const offlineCheck = shopify.unauthenticated.admin(session.shop).catch((offlineErr) => {
        lastOfflineSessionCheck.delete(session.shop);
        console.warn("[App Root] Offline session health check blip:", offlineErr?.message);
      });
      if (typeof waitUntil === "function") waitUntil(offlineCheck);
    }

    // Re-register any missing order/fulfillment/inventory webhook in the background.
    const appUrl = process.env.SHOPIFY_APP_URL;
    if (appUrl) {
      const registering = ensureRequiredWebhooksInBackground(admin, session.shop, appUrl);
      if (typeof waitUntil === "function") waitUntil(registering);
    }
  }

  return { apiKey: process.env.SHOPIFY_API_KEY || "", openOrders: await countOpenOrders(admin) };
};

export default function App() {
  const { apiKey, openOrders: openAtStart } = useLoaderData();
  const checkFetcher = useFetcher();
  // Shopify's app menu has no number badge of its own, so the count is part of the label; the 5-minute check keeps it fresh.
  const openOrders = checkFetcher.data?.openOrders ?? openAtStart;
  const location = useLocation();
  const lastLoggedPathRef = useRef("");

  useEffect(() => {
    const currentPath = location.pathname;
    if (!currentPath || currentPath === lastLoggedPathRef.current) return;
    lastLoggedPathRef.current = currentPath;

    let savedInspector = "";
    try {
      savedInspector = localStorage.getItem("dawayo_inspector_name") || "";
    } catch {}

    const fd = new FormData();
    fd.append("path", currentPath);
    if (savedInspector) fd.append("user", savedInspector);

    fetch("/api/log-tab", {
      method: "POST",
      body: fd,
      credentials: "same-origin",
    }).catch(() => {});
  }, [location.pathname]);

  const checkRef = useRef(checkFetcher);
  checkRef.current = checkFetcher;
  useEffect(() => {
    let lastStarted = 0;
    const poll = () => {
      if (document.visibilityState === 'hidden' || !navigator.onLine || checkRef.current.state !== 'idle') return;
      if (Date.now() - lastStarted < CANCELLATION_POLL_INTERVAL_MS) return;
      lastStarted = Date.now();
      checkRef.current.load('/api/check-cancellations');
    };
    // Defer initial maintenance check slightly so it does not compete with initial screen data.
    const initialTimer = setTimeout(poll, INITIAL_CANCELLATION_POLL_DELAY_MS);
    const interval = setInterval(poll, CANCELLATION_POLL_INTERVAL_MS);
    document.addEventListener('visibilitychange', poll);
    window.addEventListener('online', poll);
    return () => {
      clearTimeout(initialTimer);
      clearInterval(interval);
      document.removeEventListener('visibilitychange', poll);
      window.removeEventListener('online', poll);
    };
  }, []);

  return (
    <AppProvider embedded apiKey={apiKey}>
      <s-app-nav>
        <s-link href="/app">대시보드</s-link>
        <s-link href="/app/pick-list">처리중 리스트</s-link>
        <s-link href="/app/lieferschein">{`납품서(Lieferschein)${openOrders ? ` ${openOrders}` : ""}`}</s-link>
        <s-link href="/app/inspect">주문 검수</s-link>
        <s-link href="/app/pickups">매장 픽업</s-link>
        <s-link href="/app/container-catalog">컨테이너 입고</s-link>
        <s-link href="/app/customer-requests">고객 상담함</s-link>
        <s-link href="/app/back-in-stock">재입고 수요 관리</s-link>
        <s-link href="/app/app-management">모바일 앱 관리</s-link>
        <s-link href="/app/settings">시스템 연동 설정</s-link>
      </s-app-nav>
      <PolarisAppProvider i18n={koTranslations}>
        <AppFeedbackProvider>
          <NavigationFeedback />
          <Outlet />
        </AppFeedbackProvider>
      </PolarisAppProvider>
    </AppProvider>
  );
}

// Moving between screens waits on Shopify and Odoo reads. Without a signal the
// previous screen just sits there, so the admin loading bar runs for every
// navigation and a spinner covers the old screen once the wait is noticeable.
function NavigationFeedback() {
  const navigation = useNavigation();
  const location = useLocation();
  const isNavigating = navigation.state !== "idle";
  const isChangingScreen = navigation.state === "loading" && navigation.location?.pathname !== location.pathname;
  const [showOverlay, setShowOverlay] = useState(false);

  useEffect(() => {
    window.shopify?.loading?.(isNavigating);
    return () => { window.shopify?.loading?.(false); };
  }, [isNavigating]);

  useEffect(() => {
    if (!isChangingScreen) { setShowOverlay(false); return undefined; }
    const timer = setTimeout(() => setShowOverlay(true), SCREEN_LOADING_DELAY_MS);
    return () => clearTimeout(timer);
  }, [isChangingScreen]);

  if (!showOverlay) return null;
  return (
    <div className="app-screen-loading" role="status" aria-live="polite">
      <AppLoadingState message="화면을 불러오는 중입니다..." />
    </div>
  );
}

// Shopify needs React Router to catch some thrown responses, so that their headers are included in the response.
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
