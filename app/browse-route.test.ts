// The product browser's loader (routes/app._index.tsx). Test files cannot live
// in app/routes, where every module must be a route.

import type { LoaderFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const graphql = vi.fn();

vi.mock("~/shopify.server", () => ({
  authenticate: {
    admin: async () => ({ admin: { graphql }, session: { shop: "browse.myshopify.com" } }),
  },
}));

vi.mock("~/db.server", () => ({
  default: { savedFilter: { findMany: async () => [] } },
}));

const { loader } = await import("./routes/app._index");

function load(): Promise<unknown> {
  return loader({
    request: new Request("https://app.test/app"),
    params: {},
    context: {},
  } as unknown as LoaderFunctionArgs);
}

beforeEach(() => {
  graphql.mockReset();
});

describe("product browser loader", () => {
  it("lets the package's re-authorize response through", async () => {
    const response = new Response(null, {
      status: 401,
      headers: { "X-Shopify-Retry-Invalid-Session-Request": "1" },
    });
    graphql.mockRejectedValue(response);

    await expect(load()).rejects.toBe(response);
  });

  it("still shows the error banner when the Admin API call fails otherwise", async () => {
    graphql.mockRejectedValue(new Error("network down"));

    const result = (await load()) as { error: { code: string } | null };

    expect(result.error?.code).toBe("UPSTREAM_ERROR");
  });
});
