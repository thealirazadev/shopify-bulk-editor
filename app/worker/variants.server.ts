// Variant reads shared by staging and apply.
//
// Shopify rejects any query whose *requested* cost exceeds 1,000 points
// (MAX_COST_EXCEEDED) before running it, and nested connections multiply: an
// object costs 1, a connection costs 2 plus `first` times the cost of one node.
// Listing 100 products with their first 100 variants each therefore requests
// about 10,000 points. Multi-product queries ask for a small first page of
// variants instead, and products with more (Shopify allows up to 2,048) have
// the rest fetched here, one product at a time.

import { runGraphql } from "./throttle.server";
import type { Throttler, WorkerAdmin } from "./throttle.server";

export const SINGLE_QUERY_MAX_COST = 1000;

// Products per page / per `nodes(ids:)` call in multi-product queries.
export const PRODUCTS_PER_PAGE = 25;
// Variants requested per product inside those multi-product queries.
export const VARIANTS_PER_PRODUCT = 25;
// Variants per page when reading a single product (the API maximum).
export const VARIANTS_PER_NODE = 250;

// Selection set for a variants connection. Callers interpolate it after
// `variants(first: ..., after: ...)`.
export const VARIANT_CONNECTION_FIELDS =
  "edges { node { id price } } pageInfo { hasNextPage endCursor }";

export interface Variant {
  id: string;
  price: string;
}

export interface VariantConnection {
  edges: { node: Variant }[];
  // Always requested; optional so a partial response cannot crash the reader.
  pageInfo?: { hasNextPage: boolean; endCursor: string | null } | null;
}

const VARIANTS_PAGE = `#graphql
  query ProductVariantsPage($id: ID!, $first: Int!, $after: String) {
    node(id: $id) {
      ... on Product {
        variants(first: $first, after: $after) { ${VARIANT_CONNECTION_FIELDS} }
      }
    }
  }
`;

interface VariantsPageData {
  node: { variants?: VariantConnection } | null;
}

// Return every variant of a product, starting from the first page already
// read by the caller's query. Returns null if the product disappeared (or
// stopped being a product) while its later pages were being read, so the
// caller never works from a partial variant list.
export async function collectVariants(
  admin: WorkerAdmin,
  throttle: Throttler,
  productId: string,
  firstPage: VariantConnection,
): Promise<Variant[] | null> {
  const variants = firstPage.edges.map((edge) => ({ id: edge.node.id, price: edge.node.price }));
  let pageInfo = firstPage.pageInfo;

  while (pageInfo?.hasNextPage && pageInfo.endCursor) {
    const data = await runGraphql<VariantsPageData>(
      admin,
      throttle,
      "variants_page",
      VARIANTS_PAGE,
      { id: productId, first: VARIANTS_PER_NODE, after: pageInfo.endCursor },
    );
    const connection = data.node?.variants;
    if (!connection) return null;
    for (const edge of connection.edges) {
      variants.push({ id: edge.node.id, price: edge.node.price });
    }
    pageInfo = connection.pageInfo;
  }

  return variants;
}

// ---------------------------------------------------------------------------
// Requested-cost model for the queries above, used by tests to keep every
// query under SINGLE_QUERY_MAX_COST when a page size changes.

export function connectionCost(first: number, nodeCost: number): number {
  return 2 + first * nodeCost;
}

// One Product node with its id/title/status/tags scalars (free), a variants
// connection of `variantsFirst`, and optionally one metafield object.
export function productNodeCost(variantsFirst: number, withMetafield: boolean): number {
  return 1 + connectionCost(variantsFirst, 1) + (withMetafield ? 1 : 0);
}
