// Inverse-edit computation for undo. Pure and unit-tested. An undo restores the
// values the original job overwrote, so each undo item simply swaps the
// original before/after snapshots: the undo writes the old `before` and
// stale-checks against the old `after` (docs/architecture.md).

import type { PrismaClient } from "@prisma/client";

import type { Snapshot } from "./edit-set";

// Only user-driven edits and imports are reversible; exports and undos are not.
export const UNDOABLE_JOB_TYPES: ReadonlyArray<string> = ["edit", "csv_import"];
// Terminal statuses whose applied items can be undone (docs/architecture.md). A
// canceled job is included because the items it applied before stopping are real
// writes and stay reversible, matching the cancel modal's promise.
export const UNDOABLE_JOB_STATUSES: ReadonlyArray<string> = [
  "completed",
  "completed_with_errors",
  "canceled",
];

export interface UndoJobFacts {
  type: string;
  status: string;
  undoneByJobId: string | null;
}

export type UndoEligibility = { canUndo: true } | { canUndo: false; reason: string };

// Single source of truth for whether a job may be undone, shared by the job
// route's loader (to render the button/tooltip) and its action (to guard the
// request). `isLatest` says whether this job is the shop's most recent undoable
// job, resolved against the database by the caller.
export function undoEligibility(job: UndoJobFacts, isLatest: boolean): UndoEligibility {
  if (!UNDOABLE_JOB_TYPES.includes(job.type)) {
    return { canUndo: false, reason: "This job type cannot be undone." };
  }
  if (job.undoneByJobId) {
    return { canUndo: false, reason: "This job was already undone." };
  }
  if (!UNDOABLE_JOB_STATUSES.includes(job.status)) {
    return { canUndo: false, reason: "Only a completed or canceled job can be undone." };
  }
  if (!isLatest) {
    return { canUndo: false, reason: "Only the most recent applied job can be undone." };
  }
  return { canUndo: true };
}

// The shop's most recent undoable job id, or null. The Prisma client is passed
// in so this stays free of a hard `db.server` import and remains unit-testable.
export async function latestUndoableJobId(
  db: Pick<PrismaClient, "job">,
  shop: string,
): Promise<string | null> {
  const latest = await db.job.findFirst({
    where: {
      shop,
      type: { in: UNDOABLE_JOB_TYPES as string[] },
      status: { in: UNDOABLE_JOB_STATUSES as string[] },
      // A job that applied nothing (all skipped, or canceled before its first
      // item) has nothing to undo, so it must not become the "latest" and block
      // undo of the job that actually changed products. A failed item whose
      // first writes landed did change its product, so it counts too.
      OR: [{ successCount: { gt: 0 } }, { items: { some: REVERSIBLE_FAILED_ITEM } }],
    },
    orderBy: { finishedAt: "desc" },
    select: { id: true },
  });
  return latest?.id ?? null;
}

// A failed item that wrote something before it failed (see apply.server.ts).
const REVERSIBLE_FAILED_ITEM = { status: "failed", appliedJson: { not: null } };

// The items of a job that undo reverses: applied ones, and failed ones whose
// first writes landed. Use as a `jobItem.findMany` filter next to the job id.
export const REVERSIBLE_ITEMS = { OR: [{ status: "applied" }, REVERSIBLE_FAILED_ITEM] };

export interface AppliedItem {
  productGid: string;
  productTitle: string;
  status: string;
  beforeJson: string | null;
  afterJson: string | null;
  appliedJson?: string | null;
}

export interface UndoItem {
  productGid: string;
  productTitle: string;
  before: Snapshot;
  after: Snapshot;
}

// Build inverse items from a completed job's items. `applied` items are
// reversed in full; a `failed` item only for the writes that landed before it
// failed (its appliedJson). Everything else (skipped, invalid) is ignored.
export function computeInverseItems(items: AppliedItem[]): UndoItem[] {
  const out: UndoItem[] = [];

  for (const item of items) {
    let originalBefore: Snapshot;
    let originalAfter: Snapshot;
    if (item.status === "applied") {
      if (!item.beforeJson || !item.afterJson) continue;
      originalBefore = JSON.parse(item.beforeJson) as Snapshot;
      originalAfter = JSON.parse(item.afterJson) as Snapshot;
    } else if (item.status === "failed" && item.appliedJson) {
      const landed = JSON.parse(item.appliedJson) as { before: Snapshot; after: Snapshot };
      originalBefore = landed.before;
      originalAfter = landed.after;
    } else {
      continue;
    }

    out.push({
      productGid: item.productGid,
      productTitle: item.productTitle,
      before: originalAfter,
      after: originalBefore,
    });
  }

  return out;
}

// Undo jobs that ended without restoring anything durable to the original job:
// the merchant discarded the preview (or it expired), it failed, or it was
// canceled part-way. None of them set the original's undoneByJobId, so the
// original stays undoable; a fresh undo then stale-skips any product the
// earlier attempt already restored.
const ABANDONED_UNDO_STATUSES: ReadonlyArray<string> = ["discarded", "failed", "canceled"];

export type CreateUndoResult =
  { kind: "created"; jobId: string } | { kind: "pending"; jobId: string; status: string };

// Stage an undo job for `originalJobId` with its inverse items, atomically.
//
// undoOfJobId is unique, so an earlier undo attempt that was abandoned would
// otherwise block every later one with a constraint error; it is released here
// first. An undo that is still staged or in progress is returned instead of a
// second one being created. The job and its items are written in one
// transaction so the worker never sees an undo job without its items.
export async function createUndoJob(
  db: Pick<PrismaClient, "$transaction">,
  shop: string,
  originalJobId: string,
  items: UndoItem[],
): Promise<CreateUndoResult> {
  return db.$transaction(async (tx) => {
    const existing = await tx.job.findFirst({
      where: { shop, undoOfJobId: originalJobId },
      select: { id: true, status: true },
    });
    if (existing) {
      if (!ABANDONED_UNDO_STATUSES.includes(existing.status)) {
        return { kind: "pending", jobId: existing.id, status: existing.status };
      }
      await tx.job.update({ where: { id: existing.id }, data: { undoOfJobId: null } });
    }

    const undoJob = await tx.job.create({
      data: {
        shop,
        type: "undo",
        status: "staged",
        undoOfJobId: originalJobId,
        totalItems: items.length,
        items: {
          createMany: {
            data: items.map((item) => ({
              productGid: item.productGid,
              productTitle: item.productTitle,
              status: "pending",
              beforeJson: JSON.stringify(item.before),
              afterJson: JSON.stringify(item.after),
            })),
          },
        },
      },
      select: { id: true },
    });
    return { kind: "created", jobId: undoJob.id };
  });
}
