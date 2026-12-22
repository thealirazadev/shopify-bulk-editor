// The webhook endpoint (routes/webhooks.tsx). Test files cannot live in
// app/routes, where every module must be a route.

import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const completeExportByGid = vi.fn();

vi.mock("~/shopify.server", () => ({
  authenticate: {
    webhook: async () => ({
      topic: "BULK_OPERATIONS_FINISH",
      shop: "hook.myshopify.com",
      payload: { admin_graphql_api_id: "gid://shopify/BulkOperation/7", status: "completed" },
    }),
  },
}));
vi.mock("~/worker/export.server", () => ({ completeExportByGid }));
vi.mock("~/db.server", () => ({ default: {} }));
vi.mock("~/lib/shop-redact.server", () => ({ redactShopData: async () => ({}) }));

const { action } = await import("./routes/webhooks");

function deliver(): Promise<Response> {
  return action({
    request: new Request("https://app.test/webhooks", { method: "POST" }),
    params: {},
    context: {},
  } as unknown as ActionFunctionArgs);
}

beforeEach(() => {
  completeExportByGid.mockReset();
});

describe("bulk_operations/finish", () => {
  it("answers Shopify before the export has finished downloading", async () => {
    completeExportByGid.mockReturnValue(new Promise(() => undefined));

    const response = await deliver();

    expect(response.status).toBe(200);
    expect(completeExportByGid).toHaveBeenCalledWith(
      "hook.myshopify.com",
      "gid://shopify/BulkOperation/7",
    );
  });

  it("still answers 200 when the background completion fails", async () => {
    completeExportByGid.mockRejectedValue(new Error("download failed"));

    const response = await deliver();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(response.status).toBe(200);
  });
});
