// Where export CSVs live on disk. Every export is written to
// <EXPORT_DIR>/<jobId>.csv, so the path can always be derived from the job id
// instead of trusting a stored string, which keeps any deletion inside the
// export directory.

import { join } from "node:path";

export const EXPORT_DIR = "storage/exports";

// Job ids are cuids; anything else (a separator, "..") never names a file here.
const SAFE_JOB_ID = /^[A-Za-z0-9_-]+$/;

export function exportFilePath(jobId: string, dir: string = EXPORT_DIR): string {
  if (!SAFE_JOB_ID.test(jobId)) {
    throw new Error("Invalid job id for an export file path.");
  }
  return join(dir, `${jobId}.csv`);
}
