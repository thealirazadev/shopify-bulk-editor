import type { Job } from "@prisma/client";

import db from "~/db.server";

// A running job whose worker has not heartbeated for this long is presumed dead
// and may be re-claimed (docs/architecture.md).
export const HEARTBEAT_STALE_MS = 2 * 60 * 1000;

// Claim one job that needs active processing: a fresh staging/queued job, or a
// job whose worker died mid-phase (stale heartbeat). Optimistic guard on the
// heartbeat so only one claimer wins.
export async function claimNextJob(now: Date = new Date()): Promise<Job | null> {
  const staleBefore = new Date(now.getTime() - HEARTBEAT_STALE_MS);

  const candidate = await db.job.findFirst({
    where: {
      OR: [
        // Fresh staging/queued work for any type (export only ever starts here).
        { status: { in: ["staging", "queued"] }, heartbeatAt: null },
        // Crash recovery: a worker claimed the job (heartbeat set) and died
        // before moving it on. A queued job of any type stays queued until its
        // worker starts it, so it is recoverable too.
        { status: { in: ["staging", "queued"] }, heartbeatAt: { lt: staleBefore } },
        // A running apply/undo resumes from its pending items. Running exports
        // finish via webhook or the export poller, never by re-claiming.
        {
          type: { in: ["edit", "csv_import", "undo"] },
          status: "running",
          heartbeatAt: { lt: staleBefore },
        },
      ],
    },
    orderBy: { createdAt: "asc" },
  });

  if (!candidate) return null;

  const claimed = await db.job.updateMany({
    where: { id: candidate.id, heartbeatAt: candidate.heartbeatAt },
    data: { heartbeatAt: now },
  });
  if (claimed.count === 0) return null;

  return db.job.findUnique({ where: { id: candidate.id } });
}
