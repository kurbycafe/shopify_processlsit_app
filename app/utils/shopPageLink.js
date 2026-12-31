// A page of the shop that the app can open: /products/<handle>, /collections/<handle>
// or /collections/<handle>/<tag>. Handles may contain Korean letters.
const PART = "[\\p{L}\\p{N}][\\p{L}\\p{N}_-]{0,199}";
const PAGE = new RegExp(`^/(?:products/${PART}|collections/${PART}(?:/${PART})?)$`, "u");
const HOSTS = new Set(["dawayo.de", "www.dawayo.de"]);

export const isShopPagePath = (path) => typeof path === "string" && path.length <= 450 && PAGE.test(path);

/** Path of a dawayo.de address or of a path typed by hand, or null when the app cannot open it. */
export function shopPagePath(value) {
  let url;
  try {
    const text = String(value || "").trim();
    url = new URL(/^(?:www\.)?dawayo\.de\//i.test(text) ? `https://${text}` : text, "https://dawayo.de");
    if (!/^https?:$/.test(url.protocol) || !HOSTS.has(url.hostname)) return null;
    const path = decodeURIComponent(url.pathname).normalize("NFC")
      .replace(/^\/[a-z]{2}(?:-[a-z]{2})?(?=\/)/i, "").replace(/\/+$/, "")
      .replace(/^\/collections\/[^/]+(?=\/products\/)/, "");
    return isShopPagePath(path) ? path : null;
  } catch { return null; }
}

/** Where a campaign leads: nothing = home, a product id or number, or a page of the shop. */
export function campaignTarget(value) {
  const text = String(value || "").trim();
  if (!text) return { type: "home" };
  const product = /^(?:gid:\/\/shopify\/Product\/)?(\d+)$/.exec(text);
  if (product) return { type: "product", id: `gid://shopify/Product/${product[1]}` };
  const path = /^(?:https?:\/\/|\/|(?:www\.)?dawayo\.de\/)/i.test(text) ? shopPagePath(text) : null;
  return path ? { type: "link", path } : null;
}
