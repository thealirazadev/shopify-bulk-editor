import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { setupTestDb } from "./test-db";
import { createThrottler } from "./throttle.server";
import type { GraphQLBody, WorkerAdmin } from "./throttle.server";

import {
  computeInverseItems,
  createUndoJob,
  latestUndoableJobId,
  REVERSIBLE_ITEMS,
} from "~/lib/undo";

let db: PrismaClient;
let cleanup: () => Promise<void>;
let runApply: (typeof import("./apply.server"))["runApply"];

interface LiveVariant {
  id: string;
  price: string;
}
interface LiveProduct {
  status: string;
  variants: LiveVariant[];
  metafield?: { value: string } | null;
}

const COST = {
  extensions: {
    cost: {
      actualQueryCost: 10,
      throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 1000, restoreRate: 100 },
    },
  },
};

// Mock admin whose ApplyRead reflects `live`, and whose status mutation fails
// for the product id in `failStatusFor`.
function makeAdmin(live: Record<string, LiveProduct>, failStatusFor?: string): WorkerAdmin {
  return {
    graphql: async (query, options) => {
      const vars = (options?.variables ?? {}) as Record<string, unknown>;
      let data: Record<string, unknown> = {};

      if (query.includes("ApplyRead")) {
        const product = live[String(vars.id)];
        data = {
          node: product
            ? {
                id: vars.id,
                status: product.status,
                variants: { edges: product.variants.map((variant) => ({ node: variant })) },
                metafield: product.metafield ?? null,
              }
            : null,
        };
      } else if (query.includes("UpdateVariantPrices")) {
        data = { productVariantsBulkUpdate: { productVariants: [], userErrors: [] } };
      } else if (query.includes("UpdateStatus")) {
        const input = vars.input as { id: string };
        const userErrors =
          failStatusFor && input.id === failStatusFor
            ? [{ field: ["status"], message: "Status cannot be changed." }]
            : [];
        data = { productUpdate: { userErrors } };
      } else if (query.includes("AddTags")) {
        data = { tagsAdd: { userErrors: [] } };
      } else if (query.includes("RemoveTags")) {
        data = { tagsRemove: { userErrors: [] } };
      } else if (query.includes("SetMetafield")) {
        data = { metafieldsSet: { userErrors: [] } };
      }

      const body: GraphQLBody = { data, ...COST };
      return { json: async () => body };
    },
  };
}

async function seedPriceItem(jobId: string, productGid: string, variantId: string, price: string) {
  return db.jobItem.create({
    data: {
      jobId,
      productGid,
      productTitle: `Product ${productGid}`,
      status: "pending",
      beforeJson: JSON.stringify({ variants: [{ id: variantId, price: "10.00" }] }),
      afterJson: JSON.stringify({ variants: [{ id: variantId, price }] }),
    },
  });
}

beforeAll(async () => {
  const setup = await setupTestDb();
  db = setup.db;
  cleanup = setup.cleanup;
  ({ runApply } = await import("./apply.server"));
});

afterAll(async () => {
  await cleanup();
});

describe("runApply", () => {
  it("applies, stale-skips, and fails items with correct counts", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "edit", status: "queued", totalItems: 3 },
    });

    const applied = await seedPriceItem(job.id, "gid://p/1", "gid://v/1", "11.00");
    const stale = await seedPriceItem(job.id, "gid://p/2", "gid://v/2", "11.00");
    const failing = await db.jobItem.create({
      data: {
        jobId: job.id,
        productGid: "gid://p/3",
        productTitle: "Product 3",
        status: "pending",
        beforeJson: JSON.stringify({ status: "ACTIVE" }),
        afterJson: JSON.stringify({ status: "DRAFT" }),
      },
    });

    const admin = makeAdmin(
      {
        "gid://p/1": { status: "ACTIVE", variants: [{ id: "gid://v/1", price: "10.00" }] },
        // live price differs from the staged before-value -> stale
        "gid://p/2": { status: "ACTIVE", variants: [{ id: "gid://v/2", price: "12.00" }] },
        "gid://p/3": { status: "ACTIVE", variants: [] },
      },
      "gid://p/3",
    );

    await runApply(job, admin, createThrottler());

    expect((await db.jobItem.findUnique({ where: { id: applied.id } }))?.status).toBe("applied");
    expect((await db.jobItem.findUnique({ where: { id: stale.id } }))?.status).toBe(
      "skipped_stale",
    );
    const failedItem = await db.jobItem.findUnique({ where: { id: failing.id } });
    expect(failedItem?.status).toBe("failed");
    // Nothing landed before the failure, so there is nothing for undo to reverse.
    expect(failedItem?.appliedJson).toBeNull();

    const finished = await db.job.findUnique({ where: { id: job.id } });
    expect(finished?.status).toBe("completed_with_errors");
    expect(finished?.successCount).toBe(1);
    expect(finished?.failedCount).toBe(1);
    expect(finished?.skippedCount).toBe(1);
    expect(
      (finished?.successCount ?? 0) + (finished?.failedCount ?? 0) + (finished?.skippedCount ?? 0),
    ).toBe(3);
  });

  it("completes cleanly when every item succeeds", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "edit", status: "queued", totalItems: 1 },
    });
    await seedPriceItem(job.id, "gid://p/10", "gid://v/10", "11.00");
    const admin = makeAdmin({
      "gid://p/10": { status: "ACTIVE", variants: [{ id: "gid://v/10", price: "10.00" }] },
    });

    await runApply(job, admin, createThrottler());

    const finished = await db.job.findUnique({ where: { id: job.id } });
    expect(finished?.status).toBe("completed");
    expect(finished?.successCount).toBe(1);
  });

  it("resumes without re-processing already applied items", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "edit", status: "running", totalItems: 2 },
    });
    const done = await db.jobItem.create({
      data: {
        jobId: job.id,
        productGid: "gid://p/20",
        productTitle: "Done",
        status: "applied",
        beforeJson: JSON.stringify({ variants: [{ id: "gid://v/20", price: "10.00" }] }),
        afterJson: JSON.stringify({ variants: [{ id: "gid://v/20", price: "11.00" }] }),
      },
    });
    const pending = await seedPriceItem(job.id, "gid://p/21", "gid://v/21", "11.00");

    let readCount = 0;
    const base = makeAdmin({
      "gid://p/21": { status: "ACTIVE", variants: [{ id: "gid://v/21", price: "10.00" }] },
    });
    const admin: WorkerAdmin = {
      graphql: async (query, options) => {
        if (query.includes("ApplyRead")) {
          const vars = (options?.variables ?? {}) as Record<string, unknown>;
          readCount += 1;
          // The already-applied product must never be re-read.
          expect(vars.id).not.toBe("gid://p/20");
        }
        return base.graphql(query, options);
      },
    };

    await runApply(job, admin, createThrottler());

    expect(readCount).toBe(1);
    expect((await db.jobItem.findUnique({ where: { id: done.id } }))?.status).toBe("applied");
    expect((await db.jobItem.findUnique({ where: { id: pending.id } }))?.status).toBe("applied");

    const finished = await db.job.findUnique({ where: { id: job.id } });
    expect(finished?.status).toBe("completed");
    expect(finished?.successCount).toBe(2);
  });
});

describe("runApply (read failures)", () => {
  it("fails only the item whose live read errors and carries on with the rest", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "edit", status: "queued", totalItems: 2 },
    });
    const broken = await seedPriceItem(job.id, "gid://p/800", "gid://v/800", "11.00");
    const fine = await seedPriceItem(job.id, "gid://p/801", "gid://v/801", "11.00");
    const base = makeAdmin({
      "gid://p/801": { status: "ACTIVE", variants: [{ id: "gid://v/801", price: "10.00" }] },
    });
    const admin: WorkerAdmin = {
      graphql: async (query, options) => {
        const vars = (options?.variables ?? {}) as Record<string, unknown>;
        if (query.includes("ApplyRead") && vars.id === "gid://p/800") {
          // A non-retryable GraphQL error: runGraphql throws at once.
          const body: GraphQLBody = { errors: [{ message: "Something went wrong." }], ...COST };
          return { json: async () => body };
        }
        return base.graphql(query, options);
      },
    };

    await runApply(job, admin, createThrottler());

    const brokenItem = await db.jobItem.findUnique({ where: { id: broken.id } });
    expect(brokenItem?.status).toBe("failed");
    expect(brokenItem?.message).toBe("The product could not be read.");
    expect((await db.jobItem.findUnique({ where: { id: fine.id } }))?.status).toBe("applied");

    const finished = await db.job.findUnique({ where: { id: job.id } });
    expect(finished?.status).toBe("completed_with_errors");
    expect(finished?.successCount).toBe(1);
    expect(finished?.failedCount).toBe(1);
  });

  it("fails the item when a later variant page cannot be read", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "edit", status: "queued", totalItems: 1 },
    });
    const item = await seedPriceItem(job.id, "gid://p/810", "gid://v/810", "11.00");
    const admin: WorkerAdmin = {
      graphql: async (query) => {
        if (query.includes("ApplyRead")) {
          const body: GraphQLBody = {
            data: {
              node: {
                id: "gid://p/810",
                status: "ACTIVE",
                tags: [],
                metafield: null,
                variants: {
                  edges: [{ node: { id: "gid://v/810", price: "10.00" } }],
                  pageInfo: { hasNextPage: true, endCursor: "c1" },
                },
              },
            },
            ...COST,
          };
          return { json: async () => body };
        }
        const body: GraphQLBody = { errors: [{ message: "Something went wrong." }], ...COST };
        return { json: async () => body };
      },
    };

    await runApply(job, admin, createThrottler());

    expect((await db.jobItem.findUnique({ where: { id: item.id } }))?.status).toBe("failed");
    expect((await db.job.findUnique({ where: { id: job.id } }))?.status).toBe(
      "completed_with_errors",
    );
  });
});

describe("runApply (partial item failures)", () => {
  it("records the writes that landed before a later mutation failed", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "edit", status: "queued", totalItems: 1 },
    });
    const item = await db.jobItem.create({
      data: {
        jobId: job.id,
        productGid: "gid://p/820",
        productTitle: "Product 820",
        status: "pending",
        beforeJson: JSON.stringify({
          variants: [{ id: "gid://v/820", price: "10.00" }],
          status: "ACTIVE",
        }),
        afterJson: JSON.stringify({
          variants: [{ id: "gid://v/820", price: "11.00" }],
          status: "DRAFT",
        }),
      },
    });
    const admin = makeAdmin(
      { "gid://p/820": { status: "ACTIVE", variants: [{ id: "gid://v/820", price: "10.00" }] } },
      "gid://p/820",
    );

    await runApply(job, admin, createThrottler());

    const failed = await db.jobItem.findUnique({ where: { id: item.id } });
    expect(failed?.status).toBe("failed");
    expect(failed?.message).toBe("status: Status cannot be changed. (already applied: price)");
    expect(JSON.parse(failed?.appliedJson ?? "null")).toEqual({
      before: { variants: [{ id: "gid://v/820", price: "10.00" }] },
      after: { variants: [{ id: "gid://v/820", price: "11.00" }] },
    });

    // The job's undo reverses the price that landed, and nothing else.
    const finished = await db.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(finished.successCount).toBe(0);
    expect(await latestUndoableJobId(db, job.shop)).toBe(job.id);
    const reversible = await db.jobItem.findMany({ where: { jobId: job.id, ...REVERSIBLE_ITEMS } });
    const created = await createUndoJob(db, job.shop, job.id, computeInverseItems(reversible));
    if (created.kind !== "created") throw new Error("undo was not created");
    const undoJob = await db.job.update({
      where: { id: created.jobId },
      data: { status: "queued" },
    });

    const writes: unknown[] = [];
    const undoAdmin = makeAdmin({
      "gid://p/820": { status: "ACTIVE", variants: [{ id: "gid://v/820", price: "11.00" }] },
    });
    await runApply(
      undoJob,
      {
        graphql: async (query, options) => {
          if (query.includes("mutation")) writes.push(options?.variables);
          return undoAdmin.graphql(query, options);
        },
      },
      createThrottler(),
    );

    expect(writes).toEqual([
      { productId: "gid://p/820", variants: [{ id: "gid://v/820", price: "10.00" }] },
    ]);
    expect((await db.job.findUnique({ where: { id: undoJob.id } }))?.status).toBe("completed");
    expect((await db.job.findUnique({ where: { id: job.id } }))?.undoneByJobId).toBe(undoJob.id);
  });
});

const CRASH_SHOP = "test.myshopify.com";

describe("runApply (crash recovery)", () => {
  async function seedPriceAndStatusItem(
    jobId: string,
    productGid: string,
    attemptedAt: Date | null,
  ) {
    return db.jobItem.create({
      data: {
        jobId,
        productGid,
        productTitle: `Product ${productGid}`,
        status: "pending",
        attemptedAt,
        beforeJson: JSON.stringify({
          variants: [{ id: `${productGid}/v`, price: "10.00" }],
          status: "ACTIVE",
        }),
        afterJson: JSON.stringify({
          variants: [{ id: `${productGid}/v`, price: "11.00" }],
          status: "DRAFT",
        }),
      },
    });
  }

  function recordingAdmin(live: Record<string, LiveProduct>) {
    const mutations: string[] = [];
    const base = makeAdmin(live);
    const admin: WorkerAdmin = {
      graphql: async (query, options) => {
        const name = /(?:mutation|query) (\w+)/.exec(query)?.[1] ?? "";
        if (query.includes("mutation")) mutations.push(name);
        return base.graphql(query, options);
      },
    };
    return { admin, mutations };
  }

  it("marks an item attempted before its first write", async () => {
    const job = await db.job.create({
      data: { shop: CRASH_SHOP, type: "edit", status: "queued", totalItems: 1 },
    });
    const item = await seedPriceItem(job.id, "gid://p/700", "gid://v/700", "11.00");
    const base = makeAdmin({
      "gid://p/700": { status: "ACTIVE", variants: [{ id: "gid://v/700", price: "10.00" }] },
    });
    let attemptedAtWrite: Date | null | undefined;
    const admin: WorkerAdmin = {
      graphql: async (query, options) => {
        if (query.includes("UpdateVariantPrices")) {
          attemptedAtWrite = (await db.jobItem.findUnique({ where: { id: item.id } }))?.attemptedAt;
        }
        return base.graphql(query, options);
      },
    };

    await runApply(job, admin, createThrottler());

    expect(attemptedAtWrite).toBeInstanceOf(Date);
    expect((await db.jobItem.findUnique({ where: { id: item.id } }))?.status).toBe("applied");
  });

  it("finishes an item whose first writes landed before the worker died", async () => {
    const job = await db.job.create({
      data: { shop: CRASH_SHOP, type: "edit", status: "running", totalItems: 1 },
    });
    // The price write landed, the status write never ran, and the item was
    // never marked: live price is already the target, status still the old one.
    const item = await seedPriceAndStatusItem(job.id, "gid://p/701", new Date());
    const { admin, mutations } = recordingAdmin({
      "gid://p/701": { status: "ACTIVE", variants: [{ id: "gid://p/701/v", price: "11.00" }] },
    });

    await runApply(job, admin, createThrottler());

    const finished = await db.jobItem.findUnique({ where: { id: item.id } });
    expect(finished?.status).toBe("applied");
    expect(mutations).toContain("UpdateStatus");
    expect((await db.job.findUnique({ where: { id: job.id } }))?.status).toBe("completed");
  });

  it("finishes a resumed item whose writes all landed, so undo can still revert it", async () => {
    const job = await db.job.create({
      data: { shop: CRASH_SHOP, type: "edit", status: "running", totalItems: 1 },
    });
    const item = await seedPriceAndStatusItem(job.id, "gid://p/702", new Date());
    const { admin } = recordingAdmin({
      "gid://p/702": { status: "DRAFT", variants: [{ id: "gid://p/702/v", price: "11.00" }] },
    });

    await runApply(job, admin, createThrottler());

    expect((await db.jobItem.findUnique({ where: { id: item.id } }))?.status).toBe("applied");
  });

  it("still skips a first attempt whose live value already equals the target", async () => {
    const job = await db.job.create({
      data: { shop: CRASH_SHOP, type: "edit", status: "queued", totalItems: 1 },
    });
    const item = await seedPriceAndStatusItem(job.id, "gid://p/703", null);
    const { admin, mutations } = recordingAdmin({
      "gid://p/703": { status: "ACTIVE", variants: [{ id: "gid://p/703/v", price: "11.00" }] },
    });

    await runApply(job, admin, createThrottler());

    expect((await db.jobItem.findUnique({ where: { id: item.id } }))?.status).toBe("skipped_stale");
    expect(mutations).toEqual([]);
  });

  it("skips a resumed item whose live value matches neither side", async () => {
    const job = await db.job.create({
      data: { shop: CRASH_SHOP, type: "edit", status: "running", totalItems: 1 },
    });
    const item = await seedPriceAndStatusItem(job.id, "gid://p/704", new Date());
    const { admin, mutations } = recordingAdmin({
      "gid://p/704": { status: "ACTIVE", variants: [{ id: "gid://p/704/v", price: "12.00" }] },
    });

    await runApply(job, admin, createThrottler());

    expect((await db.jobItem.findUnique({ where: { id: item.id } }))?.status).toBe("skipped_stale");
    expect(mutations).toEqual([]);
  });
});

describe("runApply (undo)", () => {
  it("restores prior values and marks the original job undone", async () => {
    const original = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "edit",
        status: "completed",
        totalItems: 1,
        successCount: 1,
      },
    });
    const undoJob = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "undo",
        status: "queued",
        undoOfJobId: original.id,
        totalItems: 1,
      },
    });
    // Undo item: restore price 10.00 (before), stale-check against 11.00 (after).
    const undoItem = await db.jobItem.create({
      data: {
        jobId: undoJob.id,
        productGid: "gid://p/30",
        productTitle: "Undo me",
        status: "pending",
        beforeJson: JSON.stringify({ variants: [{ id: "gid://v/30", price: "11.00" }] }),
        afterJson: JSON.stringify({ variants: [{ id: "gid://v/30", price: "10.00" }] }),
      },
    });

    const admin = makeAdmin({
      "gid://p/30": { status: "ACTIVE", variants: [{ id: "gid://v/30", price: "11.00" }] },
    });

    await runApply(undoJob, admin, createThrottler());

    expect((await db.jobItem.findUnique({ where: { id: undoItem.id } }))?.status).toBe("applied");
    const originalAfter = await db.job.findUnique({ where: { id: original.id } });
    expect(originalAfter?.undoneByJobId).toBe(undoJob.id);
  });

  it("deletes the metafield when undo restores a previously-absent value", async () => {
    const undoJob = await db.job.create({
      data: { shop: "test.myshopify.com", type: "undo", status: "queued", totalItems: 1 },
    });
    // Original edit set a metafield on a product that had none; the undo's
    // after-value is therefore null and must delete the metafield, not set null.
    const undoItem = await db.jobItem.create({
      data: {
        jobId: undoJob.id,
        productGid: "gid://p/32",
        productTitle: "Backfilled",
        status: "pending",
        beforeJson: JSON.stringify({
          metafield: {
            namespace: "custom",
            key: "badge",
            type: "single_line_text_field",
            value: "New",
          },
        }),
        afterJson: JSON.stringify({
          metafield: {
            namespace: "custom",
            key: "badge",
            type: "single_line_text_field",
            value: null,
          },
        }),
      },
    });

    const calls: string[] = [];
    const base = makeAdmin({
      "gid://p/32": { status: "ACTIVE", variants: [], metafield: { value: "New" } },
    });
    const admin: WorkerAdmin = {
      graphql: async (query, options) => {
        if (query.includes("SetMetafield")) calls.push("set");
        if (query.includes("DeleteMetafield")) calls.push("delete");
        if (query.includes("DeleteMetafield")) {
          return {
            json: async () => ({
              data: { metafieldsDelete: { deletedMetafields: [{ key: "badge" }], userErrors: [] } },
              ...COST,
            }),
          };
        }
        return base.graphql(query, options);
      },
    };

    await runApply(undoJob, admin, createThrottler());

    expect((await db.jobItem.findUnique({ where: { id: undoItem.id } }))?.status).toBe("applied");
    expect(calls).toEqual(["delete"]);
  });

  it("skips an undo item whose live value changed since the original apply", async () => {
    const undoJob = await db.job.create({
      data: { shop: "test.myshopify.com", type: "undo", status: "queued", totalItems: 1 },
    });
    const undoItem = await db.jobItem.create({
      data: {
        jobId: undoJob.id,
        productGid: "gid://p/31",
        productTitle: "Changed",
        status: "pending",
        beforeJson: JSON.stringify({ variants: [{ id: "gid://v/31", price: "11.00" }] }),
        afterJson: JSON.stringify({ variants: [{ id: "gid://v/31", price: "10.00" }] }),
      },
    });
    // Live price is neither the original after we set (11.00): a manual change.
    const admin = makeAdmin({
      "gid://p/31": { status: "ACTIVE", variants: [{ id: "gid://v/31", price: "9.00" }] },
    });

    await runApply(undoJob, admin, createThrottler());

    expect((await db.jobItem.findUnique({ where: { id: undoItem.id } }))?.status).toBe(
      "skipped_stale",
    );
  });
});

describe("runApply (cancel)", () => {
  it("applies nothing when the job is already canceled", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "edit", status: "canceled", totalItems: 1 },
    });
    const item = await seedPriceItem(job.id, "gid://p/40", "gid://v/40", "11.00");
    const admin = makeAdmin({
      "gid://p/40": { status: "ACTIVE", variants: [{ id: "gid://v/40", price: "10.00" }] },
    });

    await runApply(job, admin, createThrottler());

    expect((await db.jobItem.findUnique({ where: { id: item.id } }))?.status).toBe("pending");
    expect((await db.job.findUnique({ where: { id: job.id } }))?.status).toBe("canceled");
  });

  it("stops between items on cancel, leaving later items pending and applied ones applied", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "edit", status: "running", totalItems: 3 },
    });
    const first = await seedPriceItem(job.id, "gid://p/50", "gid://v/50", "11.00");
    const second = await seedPriceItem(job.id, "gid://p/51", "gid://v/51", "11.00");
    const third = await seedPriceItem(job.id, "gid://p/52", "gid://v/52", "11.00");

    // Cancel lands while the first item's mutation is in flight (before it is
    // marked applied), the way the cancel action would: status flips to canceled
    // with a zero applied count. The worker must then stop at the next item
    // boundary and reconcile the count up to the item that did apply.
    let canceled = false;
    const base = makeAdmin({
      "gid://p/50": { status: "ACTIVE", variants: [{ id: "gid://v/50", price: "10.00" }] },
      "gid://p/51": { status: "ACTIVE", variants: [{ id: "gid://v/51", price: "10.00" }] },
      "gid://p/52": { status: "ACTIVE", variants: [{ id: "gid://v/52", price: "10.00" }] },
    });
    const admin: WorkerAdmin = {
      graphql: async (query, options) => {
        const result = await base.graphql(query, options);
        if (query.includes("UpdateVariantPrices") && !canceled) {
          canceled = true;
          await db.job.update({
            where: { id: job.id },
            data: {
              status: "canceled",
              finishedAt: new Date(),
              processedCount: 0,
              successCount: 0,
            },
          });
        }
        return result;
      },
    };

    await runApply(job, admin, createThrottler());

    expect((await db.jobItem.findUnique({ where: { id: first.id } }))?.status).toBe("applied");
    expect((await db.jobItem.findUnique({ where: { id: second.id } }))?.status).toBe("pending");
    expect((await db.jobItem.findUnique({ where: { id: third.id } }))?.status).toBe("pending");

    const finished = await db.job.findUnique({ where: { id: job.id } });
    expect(finished?.status).toBe("canceled");
    expect(finished?.successCount).toBe(1);
    expect(finished?.processedCount).toBe(1);
  });

  it("reconciles final counts to the item aggregate when canceled on the last item", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "edit", status: "running", totalItems: 1 },
    });
    await seedPriceItem(job.id, "gid://p/41", "gid://v/41", "11.00");

    // Simulate the cancel action landing while this (final) item's mutation is in
    // flight: it sets the job to canceled and writes counts that already include
    // the item. The per-item increment must not then double-count it.
    const base = makeAdmin({
      "gid://p/41": { status: "ACTIVE", variants: [{ id: "gid://v/41", price: "10.00" }] },
    });
    const admin: WorkerAdmin = {
      graphql: async (query, options) => {
        const result = await base.graphql(query, options);
        if (query.includes("UpdateVariantPrices")) {
          await db.job.update({
            where: { id: job.id },
            data: {
              status: "canceled",
              finishedAt: new Date(),
              processedCount: 1,
              successCount: 1,
            },
          });
        }
        return result;
      },
    };

    await runApply(job, admin, createThrottler());

    const finished = await db.job.findUnique({ where: { id: job.id } });
    const appliedCount = await db.jobItem.count({ where: { jobId: job.id, status: "applied" } });
    expect(finished?.status).toBe("canceled");
    expect(appliedCount).toBe(1);
    expect(finished?.successCount).toBe(1);
    expect(finished?.processedCount).toBe(1);
  });

  it("stops without finishing the job when another worker has taken it over", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "edit", status: "running", totalItems: 2 },
    });
    const first = await seedPriceItem(job.id, "gid://p/53", "gid://v/53", "11.00");
    const second = await seedPriceItem(job.id, "gid://p/54", "gid://v/54", "11.00");

    // Another worker re-claims the job (its heartbeat looked stale) while the
    // first item's mutation is in flight. This run must leave the job and the
    // remaining items to it.
    const takenOverAt = new Date(Date.now() + 60_000);
    const base = makeAdmin({
      "gid://p/53": { status: "ACTIVE", variants: [{ id: "gid://v/53", price: "10.00" }] },
      "gid://p/54": { status: "ACTIVE", variants: [{ id: "gid://v/54", price: "10.00" }] },
    });
    const admin: WorkerAdmin = {
      graphql: async (query, options) => {
        const result = await base.graphql(query, options);
        if (query.includes("UpdateVariantPrices")) {
          await db.job.update({ where: { id: job.id }, data: { heartbeatAt: takenOverAt } });
        }
        return result;
      },
    };

    await runApply(job, admin, createThrottler());

    expect((await db.jobItem.findUnique({ where: { id: first.id } }))?.status).toBe("applied");
    expect((await db.jobItem.findUnique({ where: { id: second.id } }))?.status).toBe("pending");
    const after = await db.job.findUnique({ where: { id: job.id } });
    expect(after?.status).toBe("running");
    expect(after?.heartbeatAt?.getTime()).toBe(takenOverAt.getTime());
  });

  describe("products with more variants than one page", () => {
    const productGid = "gid://p/big";
    const live = Array.from({ length: 300 }, (_, index) => ({
      id: `gid://v/big-${index}`,
      price: "10.00",
    }));

    function page(offset: number, size: number) {
      const next = offset + size < live.length;
      return {
        edges: live.slice(offset, offset + size).map((node) => ({ node })),
        pageInfo: { hasNextPage: next, endCursor: next ? String(offset + size) : null },
      };
    }

    // ApplyRead serves the first 250 variants; the rest come from
    // ProductVariantsPage. `priceCalls` records each price mutation's size,
    // and `failSecondChunk` makes the second one return a userError.
    function pagedAdmin(failSecondChunk = false) {
      const priceCalls: number[] = [];
      const admin: WorkerAdmin = {
        graphql: async (query, options) => {
          const vars = (options?.variables ?? {}) as Record<string, unknown>;
          let data: Record<string, unknown> = {};
          if (query.includes("ApplyRead")) {
            data = { node: { id: productGid, status: "ACTIVE", variants: page(0, 250) } };
          } else if (query.includes("ProductVariantsPage")) {
            data = { node: { variants: page(Number(vars.after), Number(vars.first)) } };
          } else if (query.includes("UpdateVariantPrices")) {
            const variants = vars.variants as unknown[];
            priceCalls.push(variants.length);
            const userErrors =
              failSecondChunk && priceCalls.length === 2
                ? [{ field: ["variants"], message: "Price is invalid." }]
                : [];
            data = { productVariantsBulkUpdate: { productVariants: [], userErrors } };
          }
          const body: GraphQLBody = { data, ...COST };
          return { json: async () => body };
        },
      };
      return { admin, priceCalls };
    }

    async function seedBigItem(jobId: string) {
      return db.jobItem.create({
        data: {
          jobId,
          productGid,
          productTitle: "Big",
          status: "pending",
          beforeJson: JSON.stringify({ variants: live }),
          afterJson: JSON.stringify({
            variants: live.map((variant) => ({ id: variant.id, price: "12.00" })),
          }),
        },
      });
    }

    it("does not mistake variants past the first read page for deleted ones", async () => {
      const job = await db.job.create({
        data: { shop: "test.myshopify.com", type: "edit", status: "queued", totalItems: 1 },
      });
      const item = await seedBigItem(job.id);
      const { admin, priceCalls } = pagedAdmin();

      await runApply(job, admin, createThrottler());

      expect((await db.jobItem.findUnique({ where: { id: item.id } }))?.status).toBe("applied");
      // Array inputs are capped at 250, so 300 prices go in two mutations.
      expect(priceCalls).toEqual([250, 50]);
    });

    it("reports how many variants were written when a later chunk fails", async () => {
      const job = await db.job.create({
        data: { shop: "test.myshopify.com", type: "edit", status: "queued", totalItems: 1 },
      });
      const item = await seedBigItem(job.id);
      const { admin } = pagedAdmin(true);

      await runApply(job, admin, createThrottler());

      const failed = await db.jobItem.findUnique({ where: { id: item.id } });
      expect(failed?.status).toBe("failed");
      expect(failed?.message).toBe(
        "price: Price is invalid. (already applied: price (250 of 300 variants))",
      );
      // Only the first chunk landed, so only those 250 variants are undoable.
      const landed = JSON.parse(failed?.appliedJson ?? "null");
      expect(landed.after.variants).toHaveLength(250);
      expect(landed.after.variants[249]).toEqual({ id: "gid://v/big-249", price: "12.00" });
      expect(landed.before.variants).toEqual(live.slice(0, 250));
    });
  });
});
