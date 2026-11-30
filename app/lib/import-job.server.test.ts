import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createImportJob } from "./import-job.server";

import { setupTestDb } from "~/worker/test-db";

let db: PrismaClient;
let cleanup: () => Promise<void>;

beforeAll(async () => {
  const setup = await setupTestDb();
  db = setup.db;
  cleanup = setup.cleanup;
});

afterAll(async () => {
  await cleanup();
});

describe("createImportJob", () => {
  it("creates the staging job with every row and the total in one write", async () => {
    const jobId = await createImportJob(db, {
      shop: "import.myshopify.com",
      fileName: "products.csv",
      fileHash: "abc123",
      items: [
        {
          productGid: "gid://shopify/Product/1",
          productTitle: "One",
          csvRow: 2,
          status: "pending",
          afterJson: JSON.stringify({ status: "DRAFT" }),
        },
        {
          productGid: "",
          productTitle: "Broken",
          csvRow: 3,
          status: "invalid",
          message: "row 3, column price: not a number",
        },
      ],
    });

    const job = await db.job.findUnique({
      where: { id: jobId },
      include: { items: { orderBy: { csvRow: "asc" } } },
    });
    expect(job).toMatchObject({
      shop: "import.myshopify.com",
      type: "csv_import",
      status: "staging",
      fileName: "products.csv",
      fileHash: "abc123",
      totalItems: 2,
      heartbeatAt: null,
    });
    expect(job?.items).toHaveLength(2);
    expect(job?.items[0]).toMatchObject({ status: "pending", message: null, csvRow: 2 });
    expect(job?.items[1]).toMatchObject({ status: "invalid", afterJson: null, csvRow: 3 });
  });
});
