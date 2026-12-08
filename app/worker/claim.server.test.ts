import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { setupTestDb } from "./test-db";
import { createThrottler } from "./throttle.server";
import type { GraphQLBody, WorkerAdmin } from "./throttle.server";

let db: PrismaClient;
let cleanup: () => Promise<void>;
let claimNextJob: (typeof import("./claim.server"))["claimNextJob"];
let staleMs: number;
let runStaging: (typeof import("./stage.server"))["runStaging"];
let markStaging: (typeof import("~/lib/job-transitions.server"))["markStaging"];
let markQueued: (typeof import("~/lib/job-transitions.server"))["markQueued"];

const SHOP = "claim.myshopify.com";
const EDIT_SET = JSON.stringify({ operations: [{ field: "status", op: "set", value: "DRAFT" }] });

// Staging read for one ACTIVE product with a single variant.
const stagingAdmin: WorkerAdmin = {
  graphql: async (_query, options) => {
    const vars = (options?.variables ?? {}) as { ids?: string[] };
    const body: GraphQLBody = {
      data: {
        nodes: (vars.ids ?? []).map((id) => ({
          id,
          title: "One",
          status: "ACTIVE",
          tags: [],
          variants: { edges: [{ node: { id: "gid://v/1", price: "10.00" } }] },
          metafield: null,
        })),
      },
      extensions: {
        cost: {
          throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 1000, restoreRate: 100 },
        },
      },
    };
    return { json: async () => body };
  },
};

async function draftEdit() {
  return db.job.create({
    data: {
      shop: SHOP,
      type: "edit",
      status: "draft",
      selectionJson: JSON.stringify({ mode: "explicit", productIds: ["gid://p/1"] }),
    },
  });
}

beforeAll(async () => {
  const setup = await setupTestDb();
  db = setup.db;
  cleanup = setup.cleanup;
  ({ claimNextJob, HEARTBEAT_STALE_MS: staleMs } = await import("./claim.server"));
  ({ runStaging } = await import("./stage.server"));
  ({ markStaging, markQueued } = await import("~/lib/job-transitions.server"));
});

beforeEach(async () => {
  await db.jobItem.deleteMany();
  await db.job.deleteMany();
});

afterAll(async () => {
  await cleanup();
});

describe("claimNextJob", () => {
  it("claims an edit job that was staged and then applied", async () => {
    const draft = await draftEdit();

    expect(await markStaging(SHOP, draft.id, EDIT_SET)).toBe(true);
    const staging = await claimNextJob();
    expect(staging?.id).toBe(draft.id);
    await runStaging(staging!, stagingAdmin, createThrottler());

    expect(await markQueued(SHOP, draft.id)).toBe(true);
    const queued = await claimNextJob();
    expect(queued?.id).toBe(draft.id);
    expect(queued?.status).toBe("queued");
  });

  it("claims a re-staged job immediately instead of after the stale window", async () => {
    const draft = await draftEdit();

    await markStaging(SHOP, draft.id, EDIT_SET);
    const first = await claimNextJob();
    await runStaging(first!, stagingAdmin, createThrottler());

    // The merchant edits the operations and stages again.
    expect(await markStaging(SHOP, draft.id, EDIT_SET)).toBe(true);
    const again = await claimNextJob();
    expect(again?.id).toBe(draft.id);
    expect(again?.status).toBe("staging");
  });

  it("refuses to re-stage a staged undo or import job", async () => {
    const heartbeatAt = new Date();
    const undo = await db.job.create({
      data: { shop: SHOP, type: "undo", status: "staged", heartbeatAt },
    });
    const csvImport = await db.job.create({
      data: { shop: SHOP, type: "csv_import", status: "staged", heartbeatAt },
    });

    expect(await markStaging(SHOP, undo.id, EDIT_SET)).toBe(false);
    expect(await markStaging(SHOP, csvImport.id, EDIT_SET)).toBe(false);

    for (const job of [undo, csvImport]) {
      const after = await db.job.findUnique({ where: { id: job.id } });
      expect(after?.status).toBe("staged");
      expect(after?.editSetJson).toBeNull();
      expect(after?.heartbeatAt?.getTime()).toBe(heartbeatAt.getTime());
    }
    expect(await claimNextJob()).toBeNull();
  });

  it("does not claim a job another worker heartbeated recently", async () => {
    await db.job.create({
      data: { shop: SHOP, type: "edit", status: "running", heartbeatAt: new Date() },
    });
    expect(await claimNextJob()).toBeNull();
  });

  it("re-claims a running apply job whose heartbeat went stale", async () => {
    const now = new Date();
    const job = await db.job.create({
      data: {
        shop: SHOP,
        type: "undo",
        status: "running",
        heartbeatAt: new Date(now.getTime() - staleMs - 1000),
      },
    });
    const claimed = await claimNextJob(now);
    expect(claimed?.id).toBe(job.id);
    expect(claimed?.heartbeatAt?.getTime()).toBe(now.getTime());
  });

  it("recovers a queued job whose worker died before it started running", async () => {
    const now = new Date();
    const stale = new Date(now.getTime() - staleMs - 1000);
    const edit = await db.job.create({
      data: { shop: SHOP, type: "edit", status: "queued", heartbeatAt: stale },
    });
    const exportJob = await db.job.create({
      data: { shop: SHOP, type: "export", status: "queued", heartbeatAt: stale },
    });

    expect((await claimNextJob(now))?.id).toBe(edit.id);
    expect((await claimNextJob(now))?.id).toBe(exportJob.id);
  });

  it("never re-claims a running export, which completes by webhook or poll", async () => {
    await db.job.create({
      data: {
        shop: SHOP,
        type: "export",
        status: "running",
        heartbeatAt: new Date(Date.now() - staleMs - 60_000),
      },
    });
    expect(await claimNextJob()).toBeNull();
  });

  it("lets only one of two concurrent claimers win the same job", async () => {
    const draft = await draftEdit();
    await markStaging(SHOP, draft.id, EDIT_SET);

    const [first, second] = await Promise.all([claimNextJob(), claimNextJob()]);
    const winners = [first, second].filter(Boolean);
    expect(winners).toHaveLength(1);
  });
});
