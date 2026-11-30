// Creation of a CSV import job. Kept out of the route so the write can be
// tested against a real database.

import type { PrismaClient } from "@prisma/client";

export interface ImportJobItemInput {
  productGid: string;
  productTitle: string;
  csvRow: number;
  status: "pending" | "invalid";
  afterJson?: string | null;
  message?: string | null;
}

export interface ImportJobInput {
  shop: string;
  fileName: string;
  fileHash: string;
  items: ImportJobItemInput[];
}

// Create the import job in `staging` together with its items in one nested
// write, which Prisma runs as a single transaction. The worker claims any
// staging job on its next tick, so a job row that became visible before its
// items would be staged empty and its rows would then fail with "Missing
// staged values" at apply time.
export async function createImportJob(
  db: Pick<PrismaClient, "job">,
  input: ImportJobInput,
): Promise<string> {
  const job = await db.job.create({
    data: {
      shop: input.shop,
      type: "csv_import",
      status: "staging",
      fileName: input.fileName,
      fileHash: input.fileHash,
      totalItems: input.items.length,
      items: {
        createMany: {
          data: input.items.map((item) => ({
            productGid: item.productGid,
            productTitle: item.productTitle,
            csvRow: item.csvRow,
            status: item.status,
            afterJson: item.afterJson ?? null,
            message: item.message ?? null,
          })),
        },
      },
    },
    select: { id: true },
  });
  return job.id;
}
