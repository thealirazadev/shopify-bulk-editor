import { describe, expect, it } from "vitest";

import {
  actionForTopic,
  bulkOperationGidFromPayload,
  payloadMatchesShop,
  scopeFromPayload,
} from "./webhook-topics";

describe("actionForTopic", () => {
  it("maps every registered lifecycle, bulk, and compliance topic", () => {
    expect(actionForTopic("APP_UNINSTALLED")).toBe("uninstall");
    expect(actionForTopic("APP_SCOPES_UPDATE")).toBe("update-scope");
    expect(actionForTopic("BULK_OPERATIONS_FINISH")).toBe("bulk-finish");
    expect(actionForTopic("CUSTOMERS_DATA_REQUEST")).toBe("acknowledge-data-request");
    expect(actionForTopic("CUSTOMERS_REDACT")).toBe("acknowledge-customer-redact");
    expect(actionForTopic("SHOP_REDACT")).toBe("shop-redact");
  });

  it("falls back to unhandled for an unknown topic", () => {
    expect(actionForTopic("ORDERS_CREATE")).toBe("unhandled");
  });
});

const SHOP = "bulk-test.myshopify.com";

describe("payloadMatchesShop", () => {
  it("requires the signed uninstall body to name the header's shop", () => {
    expect(payloadMatchesShop("uninstall", { myshopify_domain: SHOP }, SHOP)).toBe(true);
    expect(
      payloadMatchesShop("uninstall", { myshopify_domain: " Bulk-Test.myshopify.com" }, SHOP),
    ).toBe(true);
    expect(payloadMatchesShop("uninstall", { myshopify_domain: "other.myshopify.com" }, SHOP)).toBe(
      false,
    );
    expect(payloadMatchesShop("uninstall", {}, SHOP)).toBe(false);
  });

  it("requires the signed shop/redact body to name the header's shop", () => {
    expect(payloadMatchesShop("shop-redact", { shop_domain: SHOP }, SHOP)).toBe(true);
    expect(payloadMatchesShop("shop-redact", { shop_domain: "other.myshopify.com" }, SHOP)).toBe(
      false,
    );
    expect(payloadMatchesShop("shop-redact", { myshopify_domain: SHOP }, SHOP)).toBe(false);
    expect(payloadMatchesShop("shop-redact", null, SHOP)).toBe(false);
    expect(payloadMatchesShop("shop-redact", [SHOP], SHOP)).toBe(false);
  });

  it("does not check topics that delete nothing", () => {
    expect(payloadMatchesShop("bulk-finish", {}, SHOP)).toBe(true);
    expect(payloadMatchesShop("update-scope", null, SHOP)).toBe(true);
  });
});

describe("scopeFromPayload", () => {
  it("joins the current scope list", () => {
    expect(scopeFromPayload({ previous: [], current: ["read_products", " write_products "] })).toBe(
      "read_products,write_products",
    );
  });

  it("returns null for a payload without a string list", () => {
    expect(scopeFromPayload({})).toBeNull();
    expect(scopeFromPayload({ current: "read_products" })).toBeNull();
    expect(scopeFromPayload({ current: ["read_products", 7] })).toBeNull();
    expect(scopeFromPayload(null)).toBeNull();
  });
});

describe("bulkOperationGidFromPayload", () => {
  it("reads the bulk operation id from a finish payload", () => {
    const gid = "gid://shopify/BulkOperation/123";
    const payload = { admin_graphql_api_id: gid, status: "completed" };

    expect(bulkOperationGidFromPayload(payload)).toBe(gid);
  });

  it("returns null for a body without a string id instead of throwing", () => {
    expect(bulkOperationGidFromPayload(null)).toBeNull();
    expect(bulkOperationGidFromPayload("not an object")).toBeNull();
    expect(bulkOperationGidFromPayload({})).toBeNull();
    expect(bulkOperationGidFromPayload({ admin_graphql_api_id: 123 })).toBeNull();
    expect(bulkOperationGidFromPayload({ admin_graphql_api_id: "" })).toBeNull();
  });
});
