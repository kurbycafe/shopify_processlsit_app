// Customer-entered order numbers are not Shopify's internal numeric IDs.
export function customerOrderLink(shop, record) {
  const store = /^([a-z0-9][a-z0-9-]*)\.myshopify\.com$/i.exec(shop || "")?.[1];
  if (!store) return null;
  const refs = [record?.orderId, record?.payload?.orderId, record?.payload?.orderName]
    .filter(value => typeof value === "string").map(value => value.trim()).filter(Boolean);
  const gid = refs.map(value => /^gid:\/\/shopify\/Order\/(\d+)$/.exec(value)).find(Boolean);
  const base = `https://admin.shopify.com/store/${store}/orders`;
  if (gid) return { url: `${base}/${gid[1]}`, label: "Shopify 주문 바로가기" };
  if (!refs.length) return null;
  return { url: `${base}?query=${encodeURIComponent(record?.payload?.orderName || refs[0])}`, label: "Shopify에서 주문 검색" };
}
