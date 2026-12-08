import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { setupTestDb } from "./test-db";
import { createThrottler } from "./throttle.server";
import type { GraphQLBody, WorkerAdmin } from "./throttle.server";
import { PRODUCTS_PER_PAGE, VARIANTS_PER_NODE, VARIANTS_PER_PRODUCT } from "./variants.server";

let db: PrismaClient;
let cleanup: () => Promise<void>;
let runStaging: (typeof import("./stage.server"))["runStaging"];

interface LiveProduct {
  id: string;
  title: string;
  status: string;
  tags: string[];
  variants: { id: string; price: string }[];
}

const COST = {
  extensions: {
    cost: {
      throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 1000, restoreRate: 100 },
    },
  },
};

// A variants connection page starting at `offset`, as Shopify pages it.
function variantPage(product: LiveProduct, offset: number, size: number) {
  const slice = product.variants.slice(offset, offset + size);
  const next = offset + size < product.variants.length;
  return {
    edges: slice.map((variant) => ({ node: variant })),
    pageInfo: { hasNextPage: next, endCursor: next ? String(offset + size) : null },
  };
}

function productNode(product: LiveProduct) {
  return {
    id: product.id,
    title: product.title,
    status: product.status,
    tags: product.tags,
    variants: variantPage(product, 0, VARIANTS_PER_PRODUCT),
    metafield: null,
  };
}

// Mock admin for StageByIds, StageByQuery (no filtering) and the follow-up
// ProductVariantsPage reads. `otherNodes` are ids of non-product objects,
// which `nodes(ids:)` returns as an empty object. `calls` records every query
// name with its page-size variable.
// `currencyCode`, when given, is returned as the shop's currency.
function nodesAdmin(
  products: LiveProduct[],
  otherNodes: string[] = [],
  currencyCode: string | null = null,
) {
  const byId = new Map(products.map((product) => [product.id, product]));
  const calls: string[] = [];
  const admin: WorkerAdmin = {
    graphql: async (query, options) => {
      const vars = (options?.variables ?? {}) as {
        ids?: string[];
        id?: string;
        first?: number;
        after?: string | null;
      };
      let data: Record<string, unknown> = {};
      if (query.includes("StageByIds")) {
        calls.push(`StageByIds:${vars.ids?.length}`);
        data = {
          nodes: (vars.ids ?? []).map((id) => {
            if (otherNodes.includes(id)) return {};
            const product = byId.get(id);
            return product ? productNode(product) : null;
          }),
        };
      } else if (query.includes("StageByQuery")) {
        calls.push(`StageByQuery:${vars.first}`);
        const start = Number(vars.after ?? 0);
        const size = vars.first ?? 0;
        const next = start + size < products.length;
        data = {
          products: {
            edges: products.slice(start, start + size).map((product) => ({
              node: productNode(product),
            })),
            pageInfo: { hasNextPage: next, endCursor: next ? String(start + size) : null },
          },
        };
      } else if (query.includes("ProductVariantsPage")) {
        calls.push(`ProductVariantsPage:${vars.first}`);
        const product = byId.get(String(vars.id));
        data = {
          node: product
            ? { variants: variantPage(product, Number(vars.after), vars.first ?? 0) }
            : null,
        };
      }
      if (currencyCode && (query.includes("StageByIds") || query.includes("StageByQuery"))) {
        data.shop = { currencyCode };
      }
      const body: GraphQLBody = { data, ...COST };
      return { json: async () => body };
    },
  };
  return Object.assign(admin, { calls });
}

function manyVariants(productNumber: number, count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `gid://v/${productNumber}-${index}`,
    price: "10.00",
  }));
}

beforeAll(async () => {
  const setup = await setupTestDb();
  db = setup.db;
  cleanup = setup.cleanup;
  ({ runStaging } = await import("./stage.server"));
});

afterAll(async () => {
  await cleanup();
});

describe("runStaging (edit)", () => {
  it("snapshots before-values and computes absolute after-values", async () => {
    const job = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "edit",
        status: "staging",
        editSetJson: JSON.stringify({
          operations: [{ field: "price", op: "adjust_percent", value: "10" }],
        }),
        selectionJson: JSON.stringify({ mode: "explicit", productIds: ["gid://p/1", "gid://p/2"] }),
      },
    });

    const admin = nodesAdmin([
      {
        id: "gid://p/1",
        title: "One",
        status: "ACTIVE",
        tags: [],
        variants: [{ id: "gid://v/1", price: "10.00" }],
      },
      {
        id: "gid://p/2",
        title: "Two",
        status: "ACTIVE",
        tags: [],
        variants: [{ id: "gid://v/2", price: "20.00" }],
      },
    ]);

    await runStaging(job, admin, createThrottler());

    const finished = await db.job.findUnique({ where: { id: job.id } });
    expect(finished?.status).toBe("staged");
    expect(finished?.totalItems).toBe(2);

    const items = await db.jobItem.findMany({
      where: { jobId: job.id },
      orderBy: { productGid: "asc" },
    });
    const after1 = JSON.parse(items[0].afterJson ?? "{}");
    expect(after1.variants[0].price).toBe("11.00");
    const before1 = JSON.parse(items[0].beforeJson ?? "{}");
    expect(before1.variants[0].price).toBe("10.00");
    expect(items[0].status).toBe("pending");
  });

  it("stages every variant of a product with more than one page of them", async () => {
    const job = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "edit",
        status: "staging",
        editSetJson: JSON.stringify({
          operations: [{ field: "price", op: "set", value: "15.00" }],
        }),
        selectionJson: JSON.stringify({ mode: "explicit", productIds: ["gid://p/big"] }),
      },
    });
    const admin = nodesAdmin([
      {
        id: "gid://p/big",
        title: "Big",
        status: "ACTIVE",
        tags: [],
        variants: manyVariants(1, 300),
      },
    ]);

    await runStaging(job, admin, createThrottler());

    const [item] = await db.jobItem.findMany({ where: { jobId: job.id } });
    const before = JSON.parse(item.beforeJson ?? "{}");
    const after = JSON.parse(item.afterJson ?? "{}");
    expect(before.variants).toHaveLength(300);
    expect(after.variants).toHaveLength(300);
    expect(after.variants[299]).toEqual({ id: "gid://v/1-299", price: "15.00" });
    // 25 on the first page, then 250 and 25 from the follow-up pages.
    expect(admin.calls).toEqual([
      "StageByIds:1",
      `ProductVariantsPage:${VARIANTS_PER_NODE}`,
      `ProductVariantsPage:${VARIANTS_PER_NODE}`,
    ]);
  });

  it("pages filter selections and id chunks at the cost-safe size", async () => {
    const products = Array.from({ length: 30 }, (_, index) => ({
      id: `gid://p/q${String(index).padStart(2, "0")}`,
      title: `Q${index}`,
      status: "ACTIVE",
      tags: [],
      variants: manyVariants(index, 1),
    }));
    const byFilter = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "edit",
        status: "staging",
        editSetJson: JSON.stringify({
          operations: [{ field: "status", op: "set", value: "DRAFT" }],
        }),
        selectionJson: JSON.stringify({ mode: "filter", filter: {} }),
      },
    });
    const filterAdmin = nodesAdmin(products);
    await runStaging(byFilter, filterAdmin, createThrottler());
    expect(filterAdmin.calls).toEqual([
      `StageByQuery:${PRODUCTS_PER_PAGE}`,
      `StageByQuery:${PRODUCTS_PER_PAGE}`,
    ]);
    expect(await db.jobItem.count({ where: { jobId: byFilter.id } })).toBe(30);

    const byIds = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "edit",
        status: "staging",
        editSetJson: JSON.stringify({
          operations: [{ field: "status", op: "set", value: "DRAFT" }],
        }),
        selectionJson: JSON.stringify({
          mode: "explicit",
          productIds: products.map((product) => product.id),
        }),
      },
    });
    const idsAdmin = nodesAdmin(products);
    await runStaging(byIds, idsAdmin, createThrottler());
    expect(idsAdmin.calls).toEqual([`StageByIds:${PRODUCTS_PER_PAGE}`, "StageByIds:5"]);
  });
});

// Run `hook` before the admin answers each staging page read (by call number).
function withHook(admin: WorkerAdmin, hook: (call: number) => Promise<void>): WorkerAdmin {
  let call = 0;
  return {
    graphql: async (query, options) => {
      if (query.includes("StageByIds") || query.includes("StageByQuery")) {
        call += 1;
        await hook(call);
      }
      return admin.graphql(query, options);
    },
  };
}

function pageOfProducts(prefix: string, count: number): LiveProduct[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `gid://p/${prefix}${String(index).padStart(2, "0")}`,
    title: `${prefix}${index}`,
    status: "ACTIVE",
    tags: [],
    variants: manyVariants(index, 1),
  }));
}

describe("runStaging heartbeat", () => {
  it("keeps the job heartbeat fresh while it reads pages", async () => {
    const claimedAt = new Date(Date.now() - 90 * 1000);
    const job = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "edit",
        status: "staging",
        heartbeatAt: claimedAt,
        editSetJson: JSON.stringify({
          operations: [{ field: "status", op: "set", value: "DRAFT" }],
        }),
        selectionJson: JSON.stringify({ mode: "filter", filter: {} }),
      },
    });
    const seen: (Date | null)[] = [];
    const admin = withHook(nodesAdmin(pageOfProducts("hb", 30)), async () => {
      const current = await db.job.findUnique({ where: { id: job.id } });
      seen.push(current?.heartbeatAt ?? null);
    });

    await runStaging(job, admin, createThrottler());

    expect(seen).toHaveLength(2);
    // Already refreshed before the first read, and again before the second.
    expect(seen[0]!.getTime()).toBeGreaterThan(claimedAt.getTime());
    expect(seen[1]!.getTime()).toBeGreaterThanOrEqual(seen[0]!.getTime());
    expect((await db.job.findUnique({ where: { id: job.id } }))?.status).toBe("staged");
    expect(await db.jobItem.count({ where: { jobId: job.id } })).toBe(30);
  });

  it("stops without writing items when another worker took the edit job over", async () => {
    const job = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "edit",
        status: "staging",
        heartbeatAt: new Date(Date.now() - 3 * 60 * 1000),
        editSetJson: JSON.stringify({
          operations: [{ field: "status", op: "set", value: "DRAFT" }],
        }),
        selectionJson: JSON.stringify({ mode: "filter", filter: {} }),
      },
    });
    const otherClaim = new Date(Date.now() + 5000);
    const admin = withHook(nodesAdmin(pageOfProducts("to", 30)), async (call) => {
      if (call === 1) {
        await db.job.update({ where: { id: job.id }, data: { heartbeatAt: otherClaim } });
      }
    });

    await runStaging(job, admin, createThrottler());

    const after = await db.job.findUnique({ where: { id: job.id } });
    expect(after?.status).toBe("staging");
    expect(after?.heartbeatAt?.getTime()).toBe(otherClaim.getTime());
    expect(await db.jobItem.count({ where: { jobId: job.id } })).toBe(0);
  });

  it("stops without touching items when another worker took the import job over", async () => {
    const job = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "csv_import",
        status: "staging",
        heartbeatAt: new Date(Date.now() - 3 * 60 * 1000),
      },
    });
    await db.jobItem.create({
      data: {
        jobId: job.id,
        productGid: "gid://p/imp",
        productTitle: "Import",
        status: "pending",
        afterJson: JSON.stringify({ status: "DRAFT" }),
      },
    });
    const otherClaim = new Date(Date.now() + 5000);
    const admin = withHook(
      nodesAdmin([
        { id: "gid://p/imp", title: "Import", status: "ACTIVE", tags: [], variants: [] },
      ]),
      async () => {
        await db.job.update({ where: { id: job.id }, data: { heartbeatAt: otherClaim } });
      },
    );

    await runStaging(job, admin, createThrottler());

    const after = await db.job.findUnique({ where: { id: job.id } });
    expect(after?.status).toBe("staging");
    const item = await db.jobItem.findFirst({ where: { jobId: job.id } });
    expect(item?.beforeJson).toBeNull();
    expect(item?.status).toBe("pending");
  });
});

describe("runStaging in the shop currency", () => {
  it("rounds edit prices to whole units for a zero-decimal currency", async () => {
    const job = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "edit",
        status: "staging",
        editSetJson: JSON.stringify({
          operations: [{ field: "price", op: "adjust_percent", value: "10" }],
        }),
        selectionJson: JSON.stringify({ mode: "explicit", productIds: ["gid://p/yen"] }),
      },
    });
    const admin = nodesAdmin(
      [
        {
          id: "gid://p/yen",
          title: "Yen",
          status: "ACTIVE",
          tags: [],
          variants: [{ id: "gid://v/yen", price: "1234.0" }],
        },
      ],
      [],
      "JPY",
    );

    await runStaging(job, admin, createThrottler());

    const [item] = await db.jobItem.findMany({ where: { jobId: job.id } });
    expect(JSON.parse(item.afterJson ?? "{}").variants).toEqual([
      { id: "gid://v/yen", price: "1357" },
    ]);
  });

  it("keeps three decimals for a three-decimal currency", async () => {
    const job = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "edit",
        status: "staging",
        editSetJson: JSON.stringify({
          operations: [{ field: "price", op: "adjust_percent", value: "10" }],
        }),
        selectionJson: JSON.stringify({ mode: "filter", filter: {} }),
      },
    });
    const admin = nodesAdmin(
      [
        {
          id: "gid://p/kwd",
          title: "Dinar",
          status: "ACTIVE",
          tags: [],
          variants: [{ id: "gid://v/kwd", price: "1.235" }],
        },
      ],
      [],
      "KWD",
    );

    await runStaging(job, admin, createThrottler());

    const [item] = await db.jobItem.findMany({ where: { jobId: job.id } });
    expect(JSON.parse(item.afterJson ?? "{}").variants).toEqual([
      { id: "gid://v/kwd", price: "1.359" },
    ]);
  });

  it("marks an import row invalid when its price has more decimals than the currency keeps", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "csv_import", status: "staging" },
    });
    await db.jobItem.createMany({
      data: [
        {
          jobId: job.id,
          productGid: "gid://p/y1",
          productTitle: "Fraction",
          status: "pending",
          afterJson: JSON.stringify({ variants: [{ id: "gid://v/y1", price: "1000.50" }] }),
        },
        {
          jobId: job.id,
          productGid: "gid://p/y2",
          productTitle: "Whole",
          status: "pending",
          afterJson: JSON.stringify({ variants: [{ id: "gid://v/y2", price: "1200.00" }] }),
        },
      ],
    });
    const admin = nodesAdmin(
      [
        {
          id: "gid://p/y1",
          title: "Fraction",
          status: "ACTIVE",
          tags: [],
          variants: [{ id: "gid://v/y1", price: "1000.0" }],
        },
        {
          id: "gid://p/y2",
          title: "Whole",
          status: "ACTIVE",
          tags: [],
          variants: [{ id: "gid://v/y2", price: "1000.0" }],
        },
      ],
      [],
      "JPY",
    );

    await runStaging(job, admin, createThrottler());

    const fraction = await db.jobItem.findFirst({
      where: { jobId: job.id, productGid: "gid://p/y1" },
    });
    const whole = await db.jobItem.findFirst({
      where: { jobId: job.id, productGid: "gid://p/y2" },
    });
    expect(fraction?.status).toBe("invalid");
    expect(fraction?.message).toBe(
      "Price 1000.50 for variant gid://v/y1 has more decimal places than JPY allows (0).",
    );
    expect(whole?.status).toBe("pending");
  });
});

describe("runStaging (csv_import)", () => {
  it("marks rows that already match as skipped_unchanged", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "csv_import", status: "staging" },
    });
    await db.jobItem.createMany({
      data: [
        {
          jobId: job.id,
          productGid: "gid://p/10",
          productTitle: "Change",
          status: "pending",
          afterJson: JSON.stringify({ variants: [{ id: "gid://v/10", price: "12.00" }] }),
        },
        {
          jobId: job.id,
          productGid: "gid://p/11",
          productTitle: "Same",
          status: "pending",
          afterJson: JSON.stringify({ variants: [{ id: "gid://v/11", price: "10.00" }] }),
        },
      ],
    });

    const admin = nodesAdmin([
      {
        id: "gid://p/10",
        title: "Change",
        status: "ACTIVE",
        tags: [],
        variants: [{ id: "gid://v/10", price: "10.00" }],
      },
      {
        id: "gid://p/11",
        title: "Same",
        status: "ACTIVE",
        tags: [],
        variants: [{ id: "gid://v/11", price: "10.00" }],
      },
    ]);

    await runStaging(job, admin, createThrottler());

    const change = await db.jobItem.findFirst({
      where: { jobId: job.id, productGid: "gid://p/10" },
    });
    const same = await db.jobItem.findFirst({ where: { jobId: job.id, productGid: "gid://p/11" } });
    expect(change?.status).toBe("pending");
    expect(same?.status).toBe("skipped_unchanged");
    expect((await db.job.findUnique({ where: { id: job.id } }))?.status).toBe("staged");
  });

  it("captures before-prices for variants past the first page", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "csv_import", status: "staging" },
    });
    await db.jobItem.create({
      data: {
        jobId: job.id,
        productGid: "gid://p/20",
        productTitle: "Big",
        status: "pending",
        afterJson: JSON.stringify({ variants: [{ id: "gid://v/20-120", price: "12.00" }] }),
      },
    });
    const admin = nodesAdmin([
      {
        id: "gid://p/20",
        title: "Big",
        status: "ACTIVE",
        tags: [],
        variants: manyVariants(20, 150),
      },
    ]);

    await runStaging(job, admin, createThrottler());

    const item = await db.jobItem.findFirst({ where: { jobId: job.id } });
    expect(item?.status).toBe("pending");
    expect(JSON.parse(item?.beforeJson ?? "{}").variants).toEqual([
      { id: "gid://v/20-120", price: "10.00" },
    ]);
  });

  it("marks a product invalid when a row's variant is not on it, instead of staging $0.00", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "csv_import", status: "staging" },
    });
    await db.jobItem.create({
      data: {
        jobId: job.id,
        productGid: "gid://p/40",
        productTitle: "Shirt",
        status: "pending",
        afterJson: JSON.stringify({
          variants: [
            { id: "gid://v/40", price: "12.00" },
            { id: "gid://v/999", price: "12.00" },
          ],
          status: "DRAFT",
        }),
      },
    });
    const admin = nodesAdmin([
      {
        id: "gid://p/40",
        title: "Shirt",
        status: "ACTIVE",
        tags: [],
        variants: [{ id: "gid://v/40", price: "10.00" }],
      },
    ]);

    await runStaging(job, admin, createThrottler());

    const item = await db.jobItem.findFirst({ where: { jobId: job.id } });
    expect(item?.status).toBe("invalid");
    expect(item?.message).toBe("Variant gid://v/999 is not on this product.");
    expect(item?.beforeJson).toBeNull();
    expect((await db.job.findUnique({ where: { id: job.id } }))?.status).toBe("staged");
  });

  it("marks a row whose id is not a product as invalid instead of failing the job", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "csv_import", status: "staging" },
    });
    await db.jobItem.createMany({
      data: [
        {
          jobId: job.id,
          productGid: "gid://shopify/ProductVariant/30",
          productTitle: "Wrong column",
          status: "pending",
          afterJson: JSON.stringify({ status: "DRAFT" }),
        },
        {
          jobId: job.id,
          productGid: "gid://p/31",
          productTitle: "Fine",
          status: "pending",
          afterJson: JSON.stringify({ status: "DRAFT" }),
        },
      ],
    });
    const admin = nodesAdmin(
      [{ id: "gid://p/31", title: "Fine", status: "ACTIVE", tags: [], variants: [] }],
      ["gid://shopify/ProductVariant/30"],
    );

    await runStaging(job, admin, createThrottler());

    const wrong = await db.jobItem.findFirst({
      where: { jobId: job.id, productGid: "gid://shopify/ProductVariant/30" },
    });
    expect(wrong?.status).toBe("invalid");
    expect((await db.job.findUnique({ where: { id: job.id } }))?.status).toBe("staged");
  });
});
