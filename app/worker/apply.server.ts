import type { Job, JobItem } from "@prisma/client";

import { runGraphql } from "./throttle.server";
import type { Throttler, WorkerAdmin } from "./throttle.server";
import { collectVariants, VARIANT_CONNECTION_FIELDS, VARIANTS_PER_NODE } from "./variants.server";
import type { Variant, VariantConnection } from "./variants.server";

import db from "~/db.server";
import { resolveTagChange } from "~/lib/edit-set";
import type { Snapshot } from "~/lib/edit-set";
import { logger } from "~/lib/logger.server";

const APPLY_READ = `#graphql
  query ApplyRead($id: ID!, $ns: String!, $key: String!, $wantMetafield: Boolean!) {
    node(id: $id) {
      ... on Product {
        id
        tags
        status
        variants(first: ${VARIANTS_PER_NODE}) { ${VARIANT_CONNECTION_FIELDS} }
        metafield(namespace: $ns, key: $key) @include(if: $wantMetafield) { value }
      }
    }
  }
`;

const UPDATE_STATUS = `#graphql
  mutation UpdateStatus($input: ProductInput!) {
    productUpdate(input: $input) { product { id } userErrors { field message } }
  }
`;

const ADD_TAGS = `#graphql
  mutation AddTags($id: ID!, $tags: [String!]!) {
    tagsAdd(id: $id, tags: $tags) { node { id } userErrors { field message } }
  }
`;

const REMOVE_TAGS = `#graphql
  mutation RemoveTags($id: ID!, $tags: [String!]!) {
    tagsRemove(id: $id, tags: $tags) { node { id } userErrors { field message } }
  }
`;

const UPDATE_PRICES = `#graphql
  mutation UpdateVariantPrices($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id }
      userErrors { field message }
    }
  }
`;

const SET_METAFIELD = `#graphql
  mutation SetMetafield($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) { metafields { id } userErrors { field message } }
  }
`;

const DELETE_METAFIELD = `#graphql
  mutation DeleteMetafield($metafields: [MetafieldIdentifierInput!]!) {
    metafieldsDelete(metafields: $metafields) {
      deletedMetafields { key }
      userErrors { field message }
    }
  }
`;

interface UserError {
  field?: string[] | null;
  message: string;
}

interface ApplyReadNode {
  node: {
    id: string;
    tags: string[];
    status: string;
    variants: VariantConnection;
    metafield: { value: string } | null;
  } | null;
}

type LiveProduct = NonNullable<ApplyReadNode["node"]>;

// Shopify's maximum size for any array input.
const MAX_INPUT_ARRAY = 250;

function chunkVariants(variants: Variant[]): Variant[][] {
  const out: Variant[][] = [];
  for (let index = 0; index < variants.length; index += MAX_INPUT_ARRAY) {
    out.push(variants.slice(index, index + MAX_INPUT_ARRAY));
  }
  return out;
}

function firstError(errors: UserError[] | undefined): string | null {
  if (errors && errors.length > 0) return errors[0].message;
  return null;
}

function metafieldReadVars(before: Snapshot): { ns: string; key: string; wantMetafield: boolean } {
  if (before.metafield) {
    return { ns: before.metafield.namespace, key: before.metafield.key, wantMetafield: true };
  }
  return { ns: "app", key: "unused", wantMetafield: false };
}

// True when the product's live value no longer matches the staged before-value
// for a price/status/metafield edit. Tags are set operations and never stale.
//
// A resumed item (one interrupted after its first write) also accepts the
// after-value: the worker may have died between a mutation landing and the
// item being marked, and that write is this job's own. Its mutations are then
// run again, which is safe because each one sets an absolute value.
function isStale(
  before: Snapshot,
  after: Snapshot,
  node: LiveProduct,
  liveVariants: Variant[],
  resumed: boolean,
): boolean {
  if (before.variants) {
    const liveById = new Map(liveVariants.map((variant) => [variant.id, variant.price]));
    const targetById = new Map(
      (after.variants ?? []).map((variant) => [variant.id, variant.price]),
    );
    for (const variant of before.variants) {
      const live = liveById.get(variant.id);
      if (live === undefined) return true;
      const target = targetById.get(variant.id);
      const landed = resumed && target !== undefined && Number(live) === Number(target);
      if (Number(live) !== Number(variant.price) && !landed) return true;
    }
  }
  if (before.status !== undefined && node.status !== before.status) {
    if (!(resumed && node.status === after.status)) return true;
  }
  if (before.metafield) {
    const liveValue = node.metafield?.value ?? null;
    if (liveValue !== before.metafield.value) {
      if (!(resumed && after.metafield && liveValue === after.metafield.value)) return true;
    }
  }
  return false;
}

async function markItem(id: string, status: string, message: string | null): Promise<string> {
  await db.jobItem.update({ where: { id }, data: { status, message } });
  return status;
}

// Apply one item's staged after-values, returning the resulting item status.
// Re-reads the live product for a stale check first (price/status/metafield),
// then runs the needed mutations in order. Any userError fails the item;
// already-applied mutations are noted.
async function applyItem(
  job: Job,
  item: JobItem,
  admin: WorkerAdmin,
  throttle: Throttler,
): Promise<string> {
  if (!item.beforeJson || !item.afterJson) {
    return markItem(item.id, "failed", "Missing staged values.");
  }

  const before = JSON.parse(item.beforeJson) as Snapshot;
  const after = JSON.parse(item.afterJson) as Snapshot;

  // A read that still fails after runGraphql's retries fails this item only.
  // Letting it escape would end the whole job as `failed`, leaving every later
  // item pending and the items already applied out of undo's reach.
  let read: ApplyReadNode;
  let liveVariants: Variant[] | null;
  try {
    read = await runGraphql<ApplyReadNode>(admin, throttle, "apply_read", APPLY_READ, {
      id: item.productGid,
      ...metafieldReadVars(before),
    });
    // Only a price edit needs the full variant list; it is paged past the
    // first 250 so a variant beyond that page is not mistaken for a deleted one.
    liveVariants =
      read.node && before.variants
        ? await collectVariants(admin, throttle, item.productGid, read.node.variants)
        : [];
  } catch (error) {
    logger.error("item read failed", {
      shop: job.shop,
      jobId: job.id,
      itemId: item.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return markItem(item.id, "failed", "The product could not be read.");
  }

  if (!read.node || !liveVariants) {
    return markItem(item.id, "failed", "Product no longer exists.");
  }
  if (isStale(before, after, read.node, liveVariants, item.attemptedAt !== null)) {
    return markItem(item.id, "skipped_stale", "Value changed since preview.");
  }

  if (item.attemptedAt === null) {
    await db.jobItem.update({ where: { id: item.id }, data: { attemptedAt: new Date() } });
  }

  const applied: string[] = [];
  // What has landed so far, for a failure part-way through (see failItem).
  const landed: LandedWrites = { before: {}, after: {} };
  const fail = (field: string, message: string, done: string[] = applied) =>
    failItem(item.id, field, message, done, landed);

  try {
    if (after.variants) {
      // Array inputs are capped at 250 items on every Shopify API, and a
      // product can have up to 2,048 variants, so prices go in chunks.
      const chunks = chunkVariants(after.variants);
      let written = 0;
      for (const variants of chunks) {
        const data = await runGraphql<{ productVariantsBulkUpdate: { userErrors: UserError[] } }>(
          admin,
          throttle,
          "prices",
          UPDATE_PRICES,
          {
            productId: item.productGid,
            variants: variants.map((variant) => ({ id: variant.id, price: variant.price })),
          },
        );
        const error = firstError(data.productVariantsBulkUpdate.userErrors);
        if (error) {
          const partial =
            written > 0 ? [`price (${written} of ${after.variants.length} variants)`] : [];
          return fail("price", error, [...applied, ...partial]);
        }
        written += variants.length;
        landPrices(landed, before, variants);
      }
      applied.push("price");
    }

    if (after.status !== undefined) {
      const data = await runGraphql<{ productUpdate: { userErrors: UserError[] } }>(
        admin,
        throttle,
        "status",
        UPDATE_STATUS,
        { input: { id: item.productGid, status: after.status } },
      );
      const error = firstError(data.productUpdate.userErrors);
      if (error) return fail("status", error);
      applied.push("status");
      land(landed, { status: before.status }, { status: after.status });
    }

    if (after.tags && before.tags) {
      // Resolve the planned delta against the live tags once, and store the
      // result before writing so undo inverts only what this job changes. A
      // resumed item reuses the stored resolution: its writes may already have
      // landed, and re-resolving would then record an empty delta.
      let added: string[];
      let removed: string[];
      let tagsBefore = before.tags;
      let tagsAfter = after.tags;
      if (before.tags.resolved) {
        added = after.tags.list.filter((entry) => !before.tags!.list.includes(entry));
        removed = before.tags.list.filter((entry) => !after.tags!.list.includes(entry));
      } else {
        const change = resolveTagChange(before.tags, after.tags, read.node.tags ?? []);
        added = change.add;
        removed = change.remove;
        tagsBefore = change.before;
        tagsAfter = change.after;
        const tagsOnly = !after.variants && after.status === undefined && !after.metafield;
        if (tagsOnly && added.length === 0 && removed.length === 0) {
          return markItem(item.id, "skipped_unchanged", "Tags already match the preview.");
        }
        await db.jobItem.update({
          where: { id: item.id },
          data: {
            beforeJson: JSON.stringify({ ...before, tags: change.before }),
            afterJson: JSON.stringify({ ...after, tags: change.after }),
          },
        });
      }
      if (added.length > 0) {
        const data = await runGraphql<{ tagsAdd: { userErrors: UserError[] } }>(
          admin,
          throttle,
          "tags_add",
          ADD_TAGS,
          { id: item.productGid, tags: added },
        );
        const error = firstError(data.tagsAdd.userErrors);
        if (error) return fail("tags", error);
        // Undo of the resolved change is safe once any part of it landed: it
        // removes what was added, and re-adding tags that were never removed
        // is a no-op.
        land(landed, { tags: tagsBefore }, { tags: tagsAfter });
      }
      if (removed.length > 0) {
        const data = await runGraphql<{ tagsRemove: { userErrors: UserError[] } }>(
          admin,
          throttle,
          "tags_remove",
          REMOVE_TAGS,
          { id: item.productGid, tags: removed },
        );
        const error = firstError(data.tagsRemove.userErrors);
        if (error) return fail("tags", error);
        land(landed, { tags: tagsBefore }, { tags: tagsAfter });
      }
      applied.push("tags");
    }

    if (after.metafield) {
      // A null after-value means the product had no metafield before this edit
      // (an undo of a backfill); metafieldsSet requires a non-null value, so the
      // restore is a delete, not a set.
      if (after.metafield.value === null) {
        const data = await runGraphql<{ metafieldsDelete: { userErrors: UserError[] } }>(
          admin,
          throttle,
          "metafield_delete",
          DELETE_METAFIELD,
          {
            metafields: [
              {
                ownerId: item.productGid,
                namespace: after.metafield.namespace,
                key: after.metafield.key,
              },
            ],
          },
        );
        const error = firstError(data.metafieldsDelete.userErrors);
        if (error) return fail("metafield", error);
      } else {
        const data = await runGraphql<{ metafieldsSet: { userErrors: UserError[] } }>(
          admin,
          throttle,
          "metafield",
          SET_METAFIELD,
          {
            metafields: [
              {
                ownerId: item.productGid,
                namespace: after.metafield.namespace,
                key: after.metafield.key,
                type: after.metafield.type,
                value: after.metafield.value,
              },
            ],
          },
        );
        const error = firstError(data.metafieldsSet.userErrors);
        if (error) return fail("metafield", error);
      }
      applied.push("metafield");
      land(landed, { metafield: before.metafield }, { metafield: after.metafield });
    }

    return markItem(item.id, "applied", null);
  } catch (error) {
    logger.error("item mutation failed", {
      shop: job.shop,
      jobId: job.id,
      itemId: item.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return fail("apply", "The update could not be completed.");
  }
}

// Before/after snapshots restricted to the writes that landed for an item.
interface LandedWrites {
  before: Snapshot;
  after: Snapshot;
}

// Record landed product-level fields (status, tags, metafield).
function land(landed: LandedWrites, before: Snapshot, after: Snapshot): void {
  Object.assign(landed.before, before);
  Object.assign(landed.after, after);
}

// Record one landed chunk of price writes, with each variant's staged before.
function landPrices(landed: LandedWrites, before: Snapshot, chunk: Variant[]): void {
  const beforeById = new Map((before.variants ?? []).map((variant) => [variant.id, variant]));
  landed.before.variants = [
    ...(landed.before.variants ?? []),
    ...chunk.map((variant) => beforeById.get(variant.id) ?? variant),
  ];
  landed.after.variants = [
    ...(landed.after.variants ?? []),
    ...chunk.map((variant) => ({ id: variant.id, price: variant.price })),
  ];
}

// Fail an item, keeping what already landed: the message names it for the
// merchant, and appliedJson lets the job's undo reverse it (a failed item is
// otherwise left out of undo). A write in flight when an exception was thrown
// is not recorded, so undo never "restores" a value that was not changed.
async function failItem(
  id: string,
  field: string,
  message: string,
  applied: string[],
  landed: LandedWrites,
): Promise<string> {
  const suffix = applied.length > 0 ? ` (already applied: ${applied.join(", ")})` : "";
  const appliedJson = Object.keys(landed.after).length > 0 ? JSON.stringify(landed) : null;
  await db.jobItem.update({
    where: { id },
    data: { status: "failed", message: `${field}: ${message}${suffix}`, appliedJson },
  });
  return "failed";
}

// Recompute the job's counts from its items. Used to seed live progress at the
// start of a run and to write the authoritative final counts.
async function computeCounts(jobId: string) {
  const grouped = await db.jobItem.groupBy({
    by: ["status"],
    where: { jobId },
    _count: { _all: true },
  });
  const count = (status: string) => grouped.find((row) => row.status === status)?._count._all ?? 0;

  const successCount = count("applied");
  const failedCount = count("failed");
  const skippedCount = count("skipped_stale") + count("skipped_unchanged") + count("invalid");
  return {
    successCount,
    failedCount,
    skippedCount,
    processedCount: successCount + failedCount + skippedCount,
  };
}

async function finalize(jobId: string, beatAt: Date): Promise<boolean> {
  const counts = await computeCounts(jobId);
  const status = counts.failedCount > 0 ? "completed_with_errors" : "completed";

  const done = await db.job.updateMany({
    where: { id: jobId, status: "running", heartbeatAt: beatAt },
    data: { ...counts, status, finishedAt: new Date(), heartbeatAt: null },
  });
  return done.count > 0;
}

// A run that stopped before its last item: if it stopped because the job was
// canceled, write the final counts from the items (the source of truth), since
// per-item increments may have raced the cancel.
async function stopEarly(job: Job): Promise<void> {
  await db.job.updateMany({
    where: { id: job.id, status: "canceled" },
    data: await computeCounts(job.id),
  });
  logger.info("apply loop stopped early", { shop: job.shop, jobId: job.id });
}

// Apply a queued (or resumed running) job one product at a time. Only pending
// items are processed, so a restart never re-applies an already-applied item.
//
// The claim on the job is its heartbeat, as in staging: every write below is
// guarded on the value this run last wrote. A run whose job was re-claimed by
// another worker (heartbeat stale for HEARTBEAT_STALE_MS) finds the value
// changed and stops, instead of applying the same items alongside the new one.
export async function runApply(job: Job, admin: WorkerAdmin, throttle: Throttler): Promise<void> {
  let beatAt = new Date();
  const started = await db.job.updateMany({
    where: { id: job.id, status: { in: ["queued", "running"] }, heartbeatAt: job.heartbeatAt },
    data: { status: "running", startedAt: job.startedAt ?? new Date(), heartbeatAt: beatAt },
  });
  if (started.count === 0) {
    await stopEarly(job);
    return;
  }

  // Seed live counts (includes staging-time skips and any resumed applies).
  await db.job.updateMany({
    where: { id: job.id, status: "running", heartbeatAt: beatAt },
    data: await computeCounts(job.id),
  });

  const pending = await db.jobItem.findMany({
    where: { jobId: job.id, status: "pending" },
    orderBy: { id: "asc" },
  });

  for (const item of pending) {
    // Canceled, or taken over by another worker: stop before the next item.
    const held = await db.job.count({
      where: { id: job.id, status: "running", heartbeatAt: beatAt },
    });
    if (held === 0) {
      await stopEarly(job);
      return;
    }

    const outcome = await applyItem(job, item, admin, throttle);
    // Guard the live-progress increment on the job still running under this
    // claim: a cancel that lands while this item's mutation is in flight writes
    // authoritative counts, and an unconditional increment on top of them would
    // double-count the item.
    const beat = new Date();
    const progressed = await db.job.updateMany({
      where: { id: job.id, status: "running", heartbeatAt: beatAt },
      data: {
        heartbeatAt: beat,
        processedCount: { increment: 1 },
        successCount: outcome === "applied" ? { increment: 1 } : undefined,
        failedCount: outcome === "failed" ? { increment: 1 } : undefined,
        skippedCount:
          outcome === "skipped_stale" || outcome === "skipped_unchanged"
            ? { increment: 1 }
            : undefined,
      },
    });
    if (progressed.count > 0) beatAt = beat;
  }

  // A cancel or takeover during the final item never hits the in-loop check;
  // only the run that still holds the job finishes it.
  if (!(await finalize(job.id, beatAt))) {
    await stopEarly(job);
    return;
  }

  // A completed undo disables a second undo of its original job.
  if (job.type === "undo" && job.undoOfJobId) {
    await db.job.updateMany({
      where: { id: job.undoOfJobId, undoneByJobId: null },
      data: { undoneByJobId: job.id },
    });
  }

  logger.info("apply job finished", { shop: job.shop, jobId: job.id });
}
