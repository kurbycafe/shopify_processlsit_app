// Automatic app notifications that are switched off. Take one out of the list to send it again.
// shipped: order shipped, inspection: warehouse check finished, restock: product back in stock
export const DISABLED_NOTIFICATIONS = new Set(["shipped", "inspection", "restock"]);
