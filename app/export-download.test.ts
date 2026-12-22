// The export download route (routes/app.jobs.$id.download.tsx). Test files
// cannot live in app/routes, where every module must be a route.

import { mkdir, rm, writeFile } from "node:fs/promises";

import type { PrismaClient } from "@prisma/client";
import type { LoaderFunctionArgs } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { setupTestDb } from "./worker/test-db";

vi.mock("~/shopify.server", () => ({
  authenticate: { admin: async () => ({ session: { shop: "download.myshopify.com" } }) },
}));

let db: PrismaClient;
let cleanup: () => Promise<void>;
let loader: (args: LoaderFunctionArgs) => Promise<Response>;

beforeAll(async () => {
  const setup = await setupTestDb();
  db = setup.db;
  cleanup = setup.cleanup;
  ({ loader } = await import("./routes/app.jobs.$id.download"));
});

afterAll(async () => {
  await cleanup();
});

function call(id: string): Promise<Response> {
  return loader({
    request: new Request(`https://app.test/app/jobs/${id}/download`),
    params: { id },
    context: {},
  } as unknown as LoaderFunctionArgs);
}

async function rejection(promise: Promise<unknown>): Promise<Response> {
  try {
    await promise;
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
  throw new Error("expected the loader to throw a Response");
}

describe("export download", () => {
  it("streams the CSV the export wrote, with its length", async () => {
    const job = await db.job.create({
      data: { shop: "download.myshopify.com", type: "export", status: "completed" },
    });
    const path = `storage/exports/${job.id}.csv`;
    const csv =
      "\uFEFFproduct_id,variant_id\ngid://shopify/Product/1,gid://shopify/ProductVariant/1\n";
    await mkdir("storage/exports", { recursive: true });
    await writeFile(path, csv, "utf8");
    await db.job.update({ where: { id: job.id }, data: { resultPath: path } });

    const response = await call(job.id);

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(response.headers.get("Content-Length")).toBe(String(Buffer.byteLength(csv)));
    expect(Buffer.from(await response.arrayBuffer()).toString("utf8")).toBe(csv);
    await rm(path, { force: true });
  });

  it("reads the file named by the job id, not a path stored on the row", async () => {
    const job = await db.job.create({
      data: {
        shop: "download.myshopify.com",
        type: "export",
        status: "completed",
        resultPath: "package.json",
      },
    });

    const response = await rejection(call(job.id));

    expect(response.status).toBe(404);
  });

  it("answers 404 for another shop's export", async () => {
    const job = await db.job.create({
      data: { shop: "other.myshopify.com", type: "export", status: "completed" },
    });
    const path = `storage/exports/${job.id}.csv`;
    await writeFile(path, "x", "utf8");
    await db.job.update({ where: { id: job.id }, data: { resultPath: path } });

    const response = await rejection(call(job.id));

    expect(response.status).toBe(404);
    await rm(path, { force: true });
  });

  it("answers 404 when the file is gone", async () => {
    const job = await db.job.create({
      data: {
        shop: "download.myshopify.com",
        type: "export",
        status: "completed",
        resultPath: "storage/exports/missing.csv",
      },
    });

    const response = await rejection(call(job.id));

    expect(response.status).toBe(404);
  });
});
