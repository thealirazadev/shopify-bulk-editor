// Erase everything this app holds for a shop, for the shop/redact compliance
// webhook. That includes the export CSVs on disk: they hold the shop's product
// catalogue and would otherwise outlive the job rows that point at them, with
// nothing left to find and remove them later.

import { rm } from "node:fs/promises";

import type { PrismaClient } from "@prisma/client";

import { EXPORT_DIR, exportFilePath } from "./export-files.server";

type RedactDb = Pick<
  PrismaClient,
  "$transaction" | "job" | "jobItem" | "savedFilter" | "savedEditSet" | "session"
>;

export interface RedactResult {
  jobs: number;
  exportJobs: number;
}

export async function redactShopData(
  db: RedactDb,
  shop: string,
  exportDir: string = EXPORT_DIR,
): Promise<RedactResult> {
  // Files go first, while the rows that name them still exist. If a delete
  // fails the error propagates, the webhook answers 500, and Shopify's retry
  // finds the same jobs again. Every export job is covered, not only those with
  // a resultPath, because a file can be on disk before the row records it.
  const exportJobs = await db.job.findMany({
    where: { shop, type: "export" },
    select: { id: true },
  });
  for (const exportJob of exportJobs) {
    await rm(exportFilePath(exportJob.id, exportDir), { force: true });
  }

  const [, jobs] = await db.$transaction([
    db.jobItem.deleteMany({ where: { job: { shop } } }),
    db.job.deleteMany({ where: { shop } }),
    db.savedFilter.deleteMany({ where: { shop } }),
    db.savedEditSet.deleteMany({ where: { shop } }),
    db.session.deleteMany({ where: { shop } }),
  ]);

  return { jobs: jobs.count, exportJobs: exportJobs.length };
}
