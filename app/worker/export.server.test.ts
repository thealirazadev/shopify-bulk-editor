import { access, readdir, readFile, rm } from "node:fs/promises";

import type { PrismaClient } from "@prisma/client";
import { parse } from "csv-parse/sync";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { setupTestDb } from "./test-db";
import { createThrottler } from "./throttle.server";
import type { GraphQLBody, WorkerAdmin } from "./throttle.server";

let db: PrismaClient;
let cleanup: () => Promise<void>;
let completeExportJob: (typeof import("./export.server"))["completeExportJob"];
let runExportStart: (typeof import("./export.server"))["runExportStart"];

const JSONL = [
  JSON.stringify({
    id: "gid://shopify/Product/1",
    title: "Blue Shirt",
    handle: "blue-shirt",
    vendor: "Acme",
    status: "ACTIVE",
    tags: ["sale"],
  }),
  JSON.stringify({
    id: "gid://shopify/ProductVariant/11",
    title: "Small",
    price: "10.00",
    __parentId: "gid://shopify/Product/1",
  }),
].join("\n");

const COST = {
  extensions: {
    cost: {
      throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 1000, restoreRate: 100 },
    },
  },
};

function statusAdmin(status: string, url: string | null): WorkerAdmin {
  return {
    graphql: async () => {
      const body: GraphQLBody = {
        data: { node: { id: "gid://op/1", status, errorCode: null, objectCount: 2, url } },
        ...COST,
      };
      return { json: async () => body };
    },
  };
}

beforeAll(async () => {
  const setup = await setupTestDb();
  db = setup.db;
  cleanup = setup.cleanup;
  ({ completeExportJob, runExportStart } = await import("./export.server"));
});

afterAll(async () => {
  await cleanup();
});

describe("completeExportJob", () => {
  it("downloads the JSONL, writes CSV, and completes the job", async () => {
    const job = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "export",
        status: "running",
        bulkOperationGid: "gid://op/1",
      },
    });

    await completeExportJob(
      job,
      statusAdmin("COMPLETED", "https://example.test/result.jsonl"),
      createThrottler(),
      async () => JSONL,
    );

    const finished = await db.job.findUnique({ where: { id: job.id } });
    expect(finished?.status).toBe("completed");
    expect(finished?.resultPath).toBe(`storage/exports/${job.id}.csv`);

    const csv = await readFile(finished!.resultPath!, "utf8");
    const rows = parse(csv, { bom: true, columns: true }) as Record<string, string>[];
    expect(rows).toHaveLength(1);
    expect(rows[0].variant_id).toBe("gid://shopify/ProductVariant/11");
    await rm(finished!.resultPath!, { force: true });
  });

  it("is idempotent: a second call does not re-complete", async () => {
    const job = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "export",
        status: "running",
        bulkOperationGid: "gid://op/1",
      },
    });

    const admin = statusAdmin("COMPLETED", null);
    await completeExportJob(job, admin, createThrottler(), async () => "");
    const first = await db.job.findUnique({ where: { id: job.id } });

    // Re-run with the already-completed job snapshot; the guarded transition
    // must not run again.
    await completeExportJob(job, admin, createThrottler(), async () => "");
    const second = await db.job.findUnique({ where: { id: job.id } });

    expect(first?.status).toBe("completed");
    expect(second?.finishedAt?.getTime()).toBe(first?.finishedAt?.getTime());
    await rm(second!.resultPath!, { force: true });
  });

  it("leaves the winner's file alone when it loses the webhook/poller race", async () => {
    const job = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "export",
        status: "running",
        bulkOperationGid: "gid://op/1",
      },
    });
    const admin = statusAdmin("COMPLETED", "https://example.test/result.jsonl");

    await completeExportJob(job, admin, createThrottler(), async () => JSONL);
    const path = `storage/exports/${job.id}.csv`;
    const written = await readFile(path, "utf8");

    // The other entry point still holds the snapshot taken while the job ran.
    let downloads = 0;
    await completeExportJob(job, admin, createThrottler(), async () => {
      downloads += 1;
      return "";
    });

    expect(downloads).toBe(0);
    expect(await readFile(path, "utf8")).toBe(written);
    await rm(path, { force: true });
  });

  it("leaves no temporary file behind", async () => {
    const job = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "export",
        status: "running",
        bulkOperationGid: "gid://op/1",
      },
    });

    await completeExportJob(
      job,
      statusAdmin("COMPLETED", "https://example.test/result.jsonl"),
      createThrottler(),
      async () => JSONL,
    );

    const leftovers = (await readdir("storage/exports")).filter(
      (name) => name.startsWith(job.id) && name !== `${job.id}.csv`,
    );
    expect(leftovers).toEqual([]);
    await rm(`storage/exports/${job.id}.csv`, { force: true });
  });

  it("removes the file it wrote when the job stopped running meanwhile", async () => {
    const job = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "export",
        status: "running",
        bulkOperationGid: "gid://op/1",
      },
    });
    // Canceled (for example by app/uninstalled) while the download was in flight.
    await db.job.update({ where: { id: job.id }, data: { status: "canceled" } });

    await completeExportJob(
      job,
      statusAdmin("COMPLETED", "https://example.test/result.jsonl"),
      createThrottler(),
      async () => JSONL,
    );

    const after = await db.job.findUnique({ where: { id: job.id } });
    expect(after?.status).toBe("canceled");
    expect(after?.resultPath).toBeNull();
    await expect(access(`storage/exports/${job.id}.csv`)).rejects.toThrow();
  });

  it("removes the file it wrote when the job row was erased meanwhile", async () => {
    const job = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "export",
        status: "running",
        bulkOperationGid: "gid://op/1",
      },
    });
    await db.job.delete({ where: { id: job.id } });

    await completeExportJob(
      job,
      statusAdmin("COMPLETED", "https://example.test/result.jsonl"),
      createThrottler(),
      async () => JSONL,
    );

    await expect(access(`storage/exports/${job.id}.csv`)).rejects.toThrow();
  });

  it("fails the job when the bulk operation failed", async () => {
    const job = await db.job.create({
      data: {
        shop: "test.myshopify.com",
        type: "export",
        status: "running",
        bulkOperationGid: "gid://op/1",
      },
    });

    await completeExportJob(job, statusAdmin("FAILED", null), createThrottler(), async () => "");

    const finished = await db.job.findUnique({ where: { id: job.id } });
    expect(finished?.status).toBe("failed");
    expect(finished?.errorCode).toBe("UPSTREAM_ERROR");
  });
});

// Answers StartExport with a new operation, and records every query it gets.
function startAdmin(calls: string[], onStart?: () => Promise<void>): WorkerAdmin {
  return {
    graphql: async (query: string) => {
      calls.push(query.includes("bulkOperationCancel") ? "cancel" : "start");
      let data: unknown;
      if (query.includes("bulkOperationCancel")) {
        data = {
          bulkOperationCancel: {
            bulkOperation: { id: "gid://op/9", status: "CANCELING" },
            userErrors: [],
          },
        };
      } else {
        await onStart?.();
        data = {
          bulkOperationRunQuery: {
            bulkOperation: { id: "gid://op/9", status: "CREATED" },
            userErrors: [],
          },
        };
      }
      const body = { data, ...COST } as GraphQLBody;
      return { json: async () => body };
    },
  };
}

describe("runExportStart", () => {
  it("records the operation and moves the job to running", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "export", status: "queued" },
    });
    const calls: string[] = [];

    await runExportStart(job, startAdmin(calls), createThrottler());

    const started = await db.job.findUnique({ where: { id: job.id } });
    expect(started?.status).toBe("running");
    expect(started?.bulkOperationGid).toBe("gid://op/9");
    expect(calls).toEqual(["start"]);
  });

  it("cancels the operation it started when the job was canceled meanwhile", async () => {
    const job = await db.job.create({
      data: { shop: "test.myshopify.com", type: "export", status: "queued" },
    });
    const calls: string[] = [];

    await runExportStart(
      job,
      startAdmin(calls, async () => {
        await db.job.update({ where: { id: job.id }, data: { status: "canceled" } });
      }),
      createThrottler(),
    );

    const after = await db.job.findUnique({ where: { id: job.id } });
    expect(after?.status).toBe("canceled");
    expect(after?.bulkOperationGid).toBeNull();
    expect(calls).toEqual(["start", "cancel"]);
  });
});
