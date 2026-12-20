// Pure mapping from webhook topic to the action it triggers. Kept separate
// from the route so the dispatch table is unit-testable without mocking
// Prisma or the Shopify webhook authenticator.
export type WebhookAction =
  | "uninstall"
  | "update-scope"
  | "bulk-finish"
  | "acknowledge-data-request"
  | "acknowledge-customer-redact"
  | "shop-redact"
  | "unhandled";

const TOPIC_ACTIONS: Record<string, WebhookAction> = {
  APP_UNINSTALLED: "uninstall",
  APP_SCOPES_UPDATE: "update-scope",
  BULK_OPERATIONS_FINISH: "bulk-finish",
  CUSTOMERS_DATA_REQUEST: "acknowledge-data-request",
  CUSTOMERS_REDACT: "acknowledge-customer-redact",
  SHOP_REDACT: "shop-redact",
};

export function actionForTopic(topic: string): WebhookAction {
  return TOPIC_ACTIONS[topic] ?? "unhandled";
}

// The X-Shopify-Shop-Domain and X-Shopify-Topic headers are not covered by
// the HMAC, which signs the body only. Before a topic deletes a shop's rows,
// the signed body has to name the same shop as the header, so a signed body
// replayed with edited headers cannot wipe another shop's data.
const PAYLOAD_SHOP_FIELD: Partial<Record<WebhookAction, string>> = {
  uninstall: "myshopify_domain",
  "shop-redact": "shop_domain",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a delivery may act on `shop`; true for topics that delete nothing. */
export function payloadMatchesShop(action: WebhookAction, payload: unknown, shop: string): boolean {
  const field = PAYLOAD_SHOP_FIELD[action];

  if (!field) {
    return true;
  }

  const value = isRecord(payload) ? payload[field] : undefined;

  return typeof value === "string" && value.trim().toLowerCase() === shop.trim().toLowerCase();
}

/**
 * The new scope list from an app/scopes_update payload
 * (`{ previous: string[], current: string[] }`), or null when the payload does
 * not have that shape, so a malformed body is ignored instead of throwing on
 * every retry.
 */
export function scopeFromPayload(payload: unknown): string | null {
  const current = isRecord(payload) ? payload.current : undefined;

  if (!Array.isArray(current) || !current.every((scope) => typeof scope === "string")) {
    return null;
  }

  return current
    .map((scope: string) => scope.trim())
    .filter((scope) => scope.length > 0)
    .join(",");
}

/**
 * The bulk operation id from a bulk_operations/finish payload, or null when the
 * body has no string `admin_graphql_api_id`, so an empty or malformed body is
 * acknowledged instead of throwing on every retry.
 */
export function bulkOperationGidFromPayload(payload: unknown): string | null {
  const gid = isRecord(payload) ? payload.admin_graphql_api_id : undefined;

  return typeof gid === "string" && gid.length > 0 ? gid : null;
}
