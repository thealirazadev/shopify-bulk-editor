import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { setupTestDb } from "../worker/test-db";

import { exportFilePath } from "./export-files.server";
import { redactShopData } from "./shop-redact.server";

let db: PrismaClient;
let cleanup: () => Promise<void>;
let exportDir: string;

const SHOP_A = "a.myshopify.com";
const SHOP_B = "b.myshopify.com";

async function seedShop(shop: string) {
  const exported = await db.job.create({ data: { shop, type: "export", status: "completed" } });
  const resultPath = exportFilePath(exported.id, exportDir);
  await writeFile(resultPath, "product_id,title\n1,Shirt\n", "utf8");
  await db.job.update({ where: { id: exported.id }, data: { resultPath } });

  // An export whose file was written but never recorded on the row.
  const unrecorded = await db.job.create({ data: { shop, type: "export", status: "canceled" } });
  await writeFile(exportFilePath(unrecorded.id, exportDir), "product_id\n2\n", "utf8");

  const edit = await db.job.create({ data: { shop, type: "edit", status: "completed" } });
  await db.jobItem.create({
    data: {
      jobId: edit.id,
      productGid: "gid://shopify/Product/1",
      productTitle: "Shirt",
      status: "applied",
    },
  });
  await db.savedFilter.create({ data: { shop, name: "Sale", filterJson: "{}" } });
  await db.savedEditSet.create({ data: { shop, name: "Ten off", editSetJson: "{}" } });
  await db.session.create({
    data: { id: `offline_${shop}`, shop, state: "s", isOnline: false, accessToken: "token" },
  });

  return { exportedId: exported.id, unrecordedId: unrecorded.id };
}

beforeAll(async () => {
  const setup = await setupTestDb();
  db = setup.db;
  cleanup = setup.cleanup;
  exportDir = await mkdtemp(join(tmpdir(), "sbe-exports-"));
});

afterAll(async () => {
  await cleanup();
  await rm(exportDir, { recursive: true, force: true });
});

describe("redactShopData", () => {
  it("deletes the shop's export files and rows and leaves other shops alone", async () => {
    const shopA = await seedShop(SHOP_A);
    const shopB = await seedShop(SHOP_B);

    const result = await redactShopData(db, SHOP_A, exportDir);

    expect(result).toEqual({ jobs: 3, exportJobs: 2 });
    const files = await readdir(exportDir);
    expect(files).not.toContain(`${shopA.exportedId}.csv`);
    expect(files).not.toContain(`${shopA.unrecordedId}.csv`);
    expect(files.sort()).toEqual([`${shopB.exportedId}.csv`, `${shopB.unrecordedId}.csv`].sort());

    expect(await db.job.count({ where: { shop: SHOP_A } })).toBe(0);
    expect(await db.jobItem.count({ where: { job: { shop: SHOP_A } } })).toBe(0);
    expect(await db.savedFilter.count({ where: { shop: SHOP_A } })).toBe(0);
    expect(await db.savedEditSet.count({ where: { shop: SHOP_A } })).toBe(0);
    expect(await db.session.count({ where: { shop: SHOP_A } })).toBe(0);

    expect(await db.job.count({ where: { shop: SHOP_B } })).toBe(3);
    expect(await db.jobItem.count({ where: { job: { shop: SHOP_B } } })).toBe(1);
    expect(await db.savedFilter.count({ where: { shop: SHOP_B } })).toBe(1);
    expect(await db.session.count({ where: { shop: SHOP_B } })).toBe(1);
  });

  it("is safe to repeat when the files are already gone", async () => {
    await expect(redactShopData(db, SHOP_A, exportDir)).resolves.toEqual({
      jobs: 0,
      exportJobs: 0,
    });
  });

  it("keeps the rows when a file cannot be removed, so a retry can find it", async () => {
    const shop = "c.myshopify.com";
    const exported = await db.job.create({ data: { shop, type: "export", status: "completed" } });
    // A directory where the file should be makes rm fail without recursive.
    await mkdir(exportFilePath(exported.id, exportDir));

    await expect(redactShopData(db, shop, exportDir)).rejects.toThrow();
    expect(await db.job.count({ where: { shop } })).toBe(1);

    await rm(exportFilePath(exported.id, exportDir), { recursive: true, force: true });
    await expect(redactShopData(db, shop, exportDir)).resolves.toEqual({
      jobs: 1,
      exportJobs: 1,
    });
  });
});

describe("exportFilePath", () => {
  it("places the file under the export directory by job id", () => {
    expect(exportFilePath("clx123abc", "storage/exports")).toBe("storage/exports/clx123abc.csv");
  });

  it("rejects an id that could escape the directory", () => {
    expect(() => exportFilePath("../secrets")).toThrow("Invalid job id");
    expect(() => exportFilePath("a/b")).toThrow("Invalid job id");
    expect(() => exportFilePath("")).toThrow("Invalid job id");
  });
});
