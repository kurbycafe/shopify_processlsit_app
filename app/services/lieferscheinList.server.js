import { executeGraphQLWithRetry } from "../utils/shopifyApi.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import { DEFAULT_TIMEZONE } from "../utils/dateTime.js";

const LINE_ITEM_PAGINATION_CONCURRENCY = 3;

const LIST_ORDER_LINE_ITEMS_QUERY = `#graphql
  query getLieferscheinListOrderLineItems($id: ID!, $after: String!) {
    order(id: $id) {
      id
      lineItems(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        edges {
          node {
            id
            quantity
            currentQuantity
            unfulfilledQuantity
            variant {
              id
              product {
                producttype: metafield(namespace: "custom", key: "producttype") { value }
              }
            }
          }
        }
      }
    }
  }
`;

const LIST_DRAFT_ORDER_LINE_ITEMS_QUERY = `#graphql
  query getLieferscheinListDraftLineItems($id: ID!, $after: String!) {
    draftOrder(id: $id) {
      id
      lineItems(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        edges {
          node {
            id
            quantity
            variant {
              id
              product {
                producttype: metafield(namespace: "custom", key: "producttype") { value }
              }
            }
          }
        }
      }
    }
  }
`;

/**
 * Fetches remaining line item pages only for orders/drafts exceeding the initial 50-item page
 * so temperature flags, ice-package detection, and total counts remain accurate on large B2B orders.
 */
export async function completeListLineItems(
  admin,
  edges,
  { isDraftMode = false, query = executeGraphQLWithRetry } = {}
) {
  const needsMore = (edges || []).filter((edge) => edge?.node?.lineItems?.pageInfo?.hasNextPage);
  if (needsMore.length === 0) return;

  const gql = isDraftMode ? LIST_DRAFT_ORDER_LINE_ITEMS_QUERY : LIST_ORDER_LINE_ITEMS_QUERY;
  await mapWithConcurrency(needsMore, LINE_ITEM_PAGINATION_CONCURRENCY, async (edge) => {
    const node = edge.node;
    let connection = node.lineItems;
    const allEdges = [...(connection.edges || [])];
    const seen = new Set(allEdges.map((e) => e?.node?.id).filter(Boolean));
    const cursors = new Set();

    while (connection?.pageInfo?.hasNextPage) {
      const after = connection.pageInfo.endCursor;
      if (!after || cursors.has(after)) break;
      cursors.add(after);

      const payload = await query(admin, gql, { id: node.id, after });
      if (payload?.errors?.length) break;
      const nextConnection = isDraftMode
        ? payload?.data?.draftOrder?.lineItems
        : payload?.data?.order?.lineItems;
      if (!nextConnection || !Array.isArray(nextConnection.edges) || nextConnection.edges.length === 0) break;

      for (const itemEdge of nextConnection.edges) {
        const itemId = itemEdge?.node?.id;
        if (itemId && seen.has(itemId)) continue;
        if (itemId) seen.add(itemId);
        allEdges.push(itemEdge);
      }
      connection = nextConnection;
    }

    node.lineItems = {
      ...connection,
      edges: allEdges,
    };
  });
}

export function formatBerlinOrderDateTime(isoString) {
  if (!isoString) return { createdAt: "-", createdTime: "-" };
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return { createdAt: "-", createdTime: "-" };
  return {
    createdAt: date.toLocaleDateString("de-DE", { timeZone: DEFAULT_TIMEZONE }),
    createdTime: date.toLocaleTimeString("de-DE", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: DEFAULT_TIMEZONE,
    }),
  };
}

export function formatBerlinPrintedAt(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString("de-DE", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: DEFAULT_TIMEZONE,
  });
}
