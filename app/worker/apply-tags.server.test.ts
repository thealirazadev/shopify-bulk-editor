import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { setupTestDb } from "./test-db";
import { createThrottler } from "./throttle.server";
import type { GraphQLBody, WorkerAdmin } from "./throttle.server";

import { computeInverseItems } from "~/lib/undo";
import type { Snapshot } from "~/lib/edit-set";

let db: PrismaClient;
let cleanup: () => Promise<void>;
let runApply: (typeof import("./apply.server"))["runApply"];

const SHOP = "tags.myshopify.com";
const PRODUCT = "gid://shopify/Product/1";
const VARIANT = "gid://shopify/ProductVariant/1";

interface Calls {
  added: string[][];
  removed: string[][];
}

// A one-product store whose tag mutations really change the live tag list, so
// a test can apply a job, change the store, and then apply its undo.
function store(initial: { tags: string[]; price?: string }) {
  const live = { tags: [...initial.tags], price: initial.price ?? "10.00", status: "ACTIVE" };
  const calls: Calls = { added: [], removed: [] };

  const admin: WorkerAdmin = {
    graphql: async (query, options) => {
      const vars = (options?.variables ?? {}) as Record<string, unknown>;
      let data: Record<string, unknown> = {};
      if (query.includes("ApplyRead")) {
        data = {
          node: {
            id: PRODUCT,
            tags: [...live.tags],
            status: live.status,
            variants: { edges: [{ node: { id: VARIANT, price: live.price } }] },
            metafield: null,
          },
        };
      } else if (query.includes("AddTags")) {
        const tags = vars.tags as string[];
        calls.added.push(tags);
        for (const tag of tags) if (!live.tags.includes(tag)) live.tags.push(tag);
        data = { tagsAdd: { userErrors: [] } };
      } else if (query.includes("RemoveTags")) {
        const tags = vars.tags as string[];
        calls.removed.push(tags);
        live.tags = live.tags.filter((tag) => !tags.includes(tag));
        data = { tagsRemove: { userErrors: [] } };
      } else if (query.includes("UpdateVariantPrices")) {
        const variants = vars.variants as { price: string }[];
        live.price = variants[0].price;
        data = { productVariantsBulkUpdate: { productVariants: [], userErrors: [] } };
      }
      const body: GraphQLBody = {
        data,
        extensions: {
          cost: {
            actualQueryCost: 10,
            throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 1000, restoreRate: 100 },
          },
        },
      };
      return { json: async () => body };
    },
  };

  return { admin, live, calls };
}

async function job(type: "edit" | "undo", before: Snapshot, after: Snapshot) {
  const row = await db.job.create({
    data: { shop: SHOP, type, status: "queued", totalItems: 1 },
  });
  await db.jobItem.create({
    data: {
      jobId: row.id,
      productGid: PRODUCT,
      productTitle: "One",
      status: "pending",
      beforeJson: JSON.stringify(before),
      afterJson: JSON.stringify(after),
    },
  });
  return row;
}

async function itemsOf(jobId: string) {
  return db.jobItem.findMany({ where: { jobId } });
}

// Stage and run the undo of a finished job, the way the job route does.
async function undo(jobId: string, admin: WorkerAdmin) {
  const inverse = computeInverseItems(await itemsOf(jobId));
  if (inverse.length === 0) return null;
  const undoJob = await job("undo", inverse[0].before, inverse[0].after);
  await runApply(undoJob, admin, createThrottler());
  return undoJob;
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

describe("runApply tag changes against live tags", () => {
  it("adds a planned tag, and its undo removes only that tag", async () => {
    const { admin, live, calls } = store({ tags: ["summer"] });
    const edit = await job(
      "edit",
      { tags: { list: ["summer"], delta: ["sale"] } },
      { tags: { list: ["summer", "sale"], delta: ["sale"] } },
    );

    await runApply(edit, admin, createThrottler());
    expect(calls.added).toEqual([["sale"]]);
    expect((await itemsOf(edit.id))[0].status).toBe("applied");

    // The merchant adds a tag of their own before undoing.
    live.tags.push("vip");
    await undo(edit.id, admin);
    expect(calls.removed).toEqual([["sale"]]);
    expect(live.tags).toEqual(["summer", "vip"]);
  });

  it("does not let undo remove a tag that was added outside the job", async () => {
    // Staged as "add sale" while the product had no sale tag; the merchant
    // added it by hand before the job ran. The price change still applies.
    const { admin, live, calls } = store({ tags: ["sale"] });
    const edit = await job(
      "edit",
      { variants: [{ id: VARIANT, price: "10.00" }], tags: { list: [], delta: ["sale"] } },
      { variants: [{ id: VARIANT, price: "12.00" }], tags: { list: ["sale"], delta: ["sale"] } },
    );

    await runApply(edit, admin, createThrottler());
    expect(calls.added).toEqual([]);
    const [item] = await itemsOf(edit.id);
    expect(item.status).toBe("applied");
    expect(JSON.parse(item.afterJson ?? "{}").tags).toEqual({
      list: ["sale"],
      delta: [],
      resolved: true,
    });

    await undo(edit.id, admin);
    expect(live.price).toBe("10.00");
    expect(calls.removed).toEqual([]);
    expect(live.tags).toEqual(["sale"]);
  });

  it("skips a tag-only item whose change is already in the store", async () => {
    const { admin, calls } = store({ tags: [] });
    const edit = await job(
      "edit",
      { tags: { list: ["clearance"], delta: ["clearance"] } },
      { tags: { list: [], delta: ["clearance"] } },
    );

    await runApply(edit, admin, createThrottler());
    expect(calls.removed).toEqual([]);
    const [item] = await itemsOf(edit.id);
    expect(item.status).toBe("skipped_unchanged");

    const finished = await db.job.findUnique({ where: { id: edit.id } });
    expect(finished).toMatchObject({ status: "completed", successCount: 0, skippedCount: 1 });
    expect(computeInverseItems(await itemsOf(edit.id))).toEqual([]);
  });

  it("keeps the stored resolution when an interrupted item is resumed", async () => {
    // A worker resolved the change and added the tag, then died before
    // marking the item applied. The resumed run must not re-resolve against
    // the now-tagged product and record an empty delta.
    const { admin, live, calls } = store({ tags: ["sale"] });
    const edit = await job(
      "edit",
      { tags: { list: [], delta: ["sale"], resolved: true } },
      { tags: { list: ["sale"], delta: ["sale"], resolved: true } },
    );

    await runApply(edit, admin, createThrottler());
    expect(calls.added).toEqual([["sale"]]);
    expect((await itemsOf(edit.id))[0].status).toBe("applied");

    await undo(edit.id, admin);
    expect(live.tags).toEqual([]);
  });
});
