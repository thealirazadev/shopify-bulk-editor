import { describe, expect, it } from "vitest";

import { createThrottler } from "./throttle.server";
import type { GraphQLBody, WorkerAdmin } from "./throttle.server";
import {
  collectVariants,
  connectionCost,
  productNodeCost,
  PRODUCTS_PER_PAGE,
  SINGLE_QUERY_MAX_COST,
  VARIANTS_PER_NODE,
  VARIANTS_PER_PRODUCT,
} from "./variants.server";
import type { VariantConnection } from "./variants.server";

const COST = {
  extensions: {
    cost: {
      actualQueryCost: 5,
      throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 1000, restoreRate: 100 },
    },
  },
};

function variants(from: number, count: number) {
  return Array.from({ length: count }, (_, offset) => ({
    id: `gid://shopify/ProductVariant/${from + offset}`,
    price: "10.00",
  }));
}

function page(list: { id: string; price: string }[], endCursor: string | null): VariantConnection {
  return {
    edges: list.map((node) => ({ node })),
    pageInfo: { hasNextPage: endCursor !== null, endCursor },
  };
}

// Serves ProductVariantsPage requests from `pages`, keyed by the `after` cursor.
function pagesAdmin(pages: Record<string, VariantConnection | null>) {
  const seen: { after: unknown; first: unknown }[] = [];
  const admin: WorkerAdmin = {
    graphql: async (_query, options) => {
      const vars = options?.variables ?? {};
      seen.push({ after: vars.after, first: vars.first });
      const connection = pages[String(vars.after)];
      const body: GraphQLBody = {
        data: { node: connection ? { variants: connection } : null },
        ...COST,
      };
      return { json: async () => body };
    },
  };
  return { admin, seen };
}

describe("requested query cost", () => {
  it("matches Shopify's documented example", () => {
    // products(first: 1) { edges { node { title } } } -> requestedQueryCost 3
    expect(connectionCost(1, 1)).toBe(3);
  });

  it("explains why the old staging page was rejected", () => {
    expect(connectionCost(100, productNodeCost(100, true))).toBeGreaterThan(SINGLE_QUERY_MAX_COST);
    expect(50 * productNodeCost(100, true)).toBeGreaterThan(SINGLE_QUERY_MAX_COST);
  });

  it("keeps the staging page under the single-query cap", () => {
    const cost = connectionCost(PRODUCTS_PER_PAGE, productNodeCost(VARIANTS_PER_PRODUCT, true));
    expect(cost).toBeLessThanOrEqual(SINGLE_QUERY_MAX_COST);
  });

  it("keeps a nodes(ids:) chunk under the single-query cap", () => {
    const cost = PRODUCTS_PER_PAGE * productNodeCost(VARIANTS_PER_PRODUCT, true);
    expect(cost).toBeLessThanOrEqual(SINGLE_QUERY_MAX_COST);
  });

  it("keeps single-product reads under the single-query cap", () => {
    // node(id:) { ... on Product { ... } } for the apply read and variant pages.
    expect(1 + productNodeCost(VARIANTS_PER_NODE, true)).toBeLessThanOrEqual(SINGLE_QUERY_MAX_COST);
  });
});

describe("collectVariants", () => {
  it("returns the first page without another call when it is the only page", async () => {
    const { admin, seen } = pagesAdmin({});
    const result = await collectVariants(
      admin,
      createThrottler(),
      "gid://shopify/Product/1",
      page(variants(1, 3), null),
    );
    expect(result).toHaveLength(3);
    expect(seen).toHaveLength(0);
  });

  it("follows the cursor until the last page", async () => {
    const { admin, seen } = pagesAdmin({
      c1: page(variants(26, 250), "c2"),
      c2: page(variants(276, 10), null),
    });
    const result = await collectVariants(
      admin,
      createThrottler(),
      "gid://shopify/Product/1",
      page(variants(1, 25), "c1"),
    );

    expect(result).toHaveLength(285);
    expect(result?.at(-1)?.id).toBe("gid://shopify/ProductVariant/285");
    expect(seen).toEqual([
      { after: "c1", first: VARIANTS_PER_NODE },
      { after: "c2", first: VARIANTS_PER_NODE },
    ]);
  });

  it("returns null when the product disappears between pages", async () => {
    const { admin } = pagesAdmin({ c1: null });
    const result = await collectVariants(
      admin,
      createThrottler(),
      "gid://shopify/Product/1",
      page(variants(1, 25), "c1"),
    );
    expect(result).toBeNull();
  });

  it("treats a missing pageInfo as the last page", async () => {
    const { admin, seen } = pagesAdmin({});
    const result = await collectVariants(admin, createThrottler(), "gid://shopify/Product/1", {
      edges: variants(1, 2).map((node) => ({ node })),
    });
    expect(result).toHaveLength(2);
    expect(seen).toHaveLength(0);
  });
});
