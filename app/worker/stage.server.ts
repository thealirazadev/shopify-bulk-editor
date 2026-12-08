import type { Job } from "@prisma/client";

import { runGraphql } from "./throttle.server";
import type { Throttler, WorkerAdmin } from "./throttle.server";
import {
  collectVariants,
  PRODUCTS_PER_PAGE,
  VARIANT_CONNECTION_FIELDS,
  VARIANTS_PER_PRODUCT,
} from "./variants.server";
import type { VariantConnection } from "./variants.server";

import db from "~/db.server";
import { computeItem, currencyDecimals, validateEditSet } from "~/lib/edit-set";
import type { EditSet, ItemComputation, ProductState, Snapshot } from "~/lib/edit-set";
import { compileFilter } from "~/lib/filters";
import { JOB_ITEM_CAP } from "~/lib/jobs";
import type { Selection } from "~/lib/jobs";
import { logger } from "~/lib/logger.server";

// Both stay small enough that a page's requested cost fits under Shopify's
// single-query cap; see variants.server.ts.
const STAGE_PAGE_SIZE = PRODUCTS_PER_PAGE;
const ID_CHUNK = PRODUCTS_PER_PAGE;

const PRODUCT_FIELDS = `
  id
  title
  status
  tags
  variants(first: ${VARIANTS_PER_PRODUCT}) { ${VARIANT_CONNECTION_FIELDS} }
  metafield(namespace: $ns, key: $key) @include(if: $wantMetafield) { value type }
`;

// Both staging queries also read the shop currency, so prices are rounded to
// the decimal places the store keeps for it.
const STAGE_BY_QUERY = `#graphql
  query StageByQuery($first: Int!, $after: String, $query: String, $ns: String!, $key: String!, $wantMetafield: Boolean!) {
    shop { currencyCode }
    products(first: $first, after: $after, query: $query, sortKey: TITLE) {
      edges { node { ${PRODUCT_FIELDS} } }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

const STAGE_BY_IDS = `#graphql
  query StageByIds($ids: [ID!]!, $ns: String!, $key: String!, $wantMetafield: Boolean!) {
    shop { currencyCode }
    nodes(ids: $ids) {
      ... on Product { ${PRODUCT_FIELDS} }
    }
  }
`;

interface RawProduct {
  id: string;
  title: string;
  status: string;
  tags: string[];
  variants: VariantConnection;
  metafield: { value: string; type: string } | null;
}

interface StagedProduct extends ProductState {
  id: string;
  title: string;
}

interface ShopCurrency {
  shop?: { currencyCode?: string | null } | null;
}

interface StageNodesData extends ShopCurrency {
  nodes: (RawProduct | Record<string, never> | null)[];
}

interface StageQueryData extends ShopCurrency {
  products: {
    edges: { node: RawProduct }[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  };
}

// The claim on a staging job is its heartbeat. Staging refreshes it while it
// reads, so a long staging run is not mistaken for a dead worker and re-claimed
// by another instance (HEARTBEAT_STALE_MS). Each refresh is guarded on the value
// this worker last wrote: when it no longer matches, another worker has taken
// the job over (or it left `staging`), and this run stops without writing.
const BEAT_EVERY_MS = 15 * 1000;

class StagingLeaseLost extends Error {}

interface Lease {
  jobId: string;
  beatAt: Date | null;
  lastWrite: number;
}

function leaseFor(job: Job): Lease {
  return { jobId: job.id, beatAt: job.heartbeatAt, lastWrite: 0 };
}

// Refresh the heartbeat; `force` writes even inside the interval (page reads
// and the steps that write staged data always check the claim).
async function beat(lease: Lease, force = true): Promise<void> {
  if (!force && Date.now() - lease.lastWrite < BEAT_EVERY_MS) return;
  const now = new Date();
  const updated = await db.job.updateMany({
    where: { id: lease.jobId, status: "staging", heartbeatAt: lease.beatAt },
    data: { heartbeatAt: now },
  });
  if (updated.count === 0) throw new StagingLeaseLost();
  // One staging run awaits each beat in turn, so no other write to the lease
  // can land between the read above and these assignments.
  // eslint-disable-next-line require-atomic-updates
  lease.beatAt = now;
  // eslint-disable-next-line require-atomic-updates
  lease.lastWrite = now.getTime();
}

// Build the staged state of a product, reading any variants past the first
// page. Null when the product vanished while those pages were read.
async function toStaged(
  node: RawProduct,
  admin: WorkerAdmin,
  throttle: Throttler,
  lease: Lease,
): Promise<StagedProduct | null> {
  const variants = await collectVariants(admin, throttle, node.id, node.variants);
  // A product with many variants takes several more reads.
  await beat(lease, false);
  if (!variants) return null;
  return {
    id: node.id,
    title: node.title,
    status: node.status,
    tags: node.tags,
    variants,
    metafield: node.metafield ? { value: node.metafield.value, type: node.metafield.type } : null,
  };
}

// `nodes(ids:)` returns null for an unknown id and an empty object for an id of
// another type (the `... on Product` fragment does not match); only the
// latter would otherwise reach toStaged and crash on the missing fields.
function isProductNode(node: RawProduct | Record<string, never> | null): node is RawProduct {
  return node !== null && typeof (node as RawProduct).id === "string" && "variants" in node;
}

function metafieldVars(editSet: EditSet): { ns: string; key: string; wantMetafield: boolean } {
  const op = editSet.operations.find((entry) => entry.field === "metafield");
  if (op && op.field === "metafield") {
    return { ns: op.namespace, key: op.key, wantMetafield: true };
  }
  return { ns: "app", key: "unused", wantMetafield: false };
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
}

interface Targets {
  products: StagedProduct[];
  // Null when the response carried no shop currency (prices then use 2 decimals).
  currencyCode: string | null;
}

// Fetch every targeted product's live state for the selection.
async function fetchTargets(
  selection: Selection,
  editSet: EditSet,
  admin: WorkerAdmin,
  throttle: Throttler,
  lease: Lease,
): Promise<Targets> {
  const mf = metafieldVars(editSet);
  const results: StagedProduct[] = [];
  let currencyCode: string | null = null;

  if (selection.mode === "explicit") {
    for (const ids of chunk(selection.productIds, ID_CHUNK)) {
      await beat(lease);
      const data = await runGraphql<StageNodesData>(admin, throttle, "stage_nodes", STAGE_BY_IDS, {
        ids,
        ...mf,
      });
      currencyCode ??= data.shop?.currencyCode ?? null;
      for (const node of data.nodes) {
        if (!isProductNode(node)) continue;
        const staged = await toStaged(node, admin, throttle, lease);
        if (staged) results.push(staged);
      }
    }
    return { products: results, currencyCode };
  }

  let after: string | null = null;
  const query = compileFilter(selection.filter);
  do {
    await beat(lease);
    const data: StageQueryData = await runGraphql<StageQueryData>(
      admin,
      throttle,
      "stage_query",
      STAGE_BY_QUERY,
      { first: STAGE_PAGE_SIZE, after, query: query || undefined, ...mf },
    );
    currencyCode ??= data.shop?.currencyCode ?? null;
    for (const edge of data.products.edges) {
      const staged = await toStaged(edge.node, admin, throttle, lease);
      if (staged) results.push(staged);
    }
    after = data.products.pageInfo.hasNextPage ? data.products.pageInfo.endCursor : null;
    if (results.length > JOB_ITEM_CAP) break;
  } while (after);

  return { products: results, currencyCode };
}

// Decimal places in a price string, ignoring trailing zeros ("1200.00" has 0).
function priceDecimals(price: string): number {
  const fraction = price.split(".")[1] ?? "";
  return fraction.replace(/0+$/, "").length;
}

// Live values for the fields an import row targets, used as the before-snapshot.
function buildImportBefore(product: StagedProduct, after: Snapshot): Snapshot {
  const before: Snapshot = {};
  if (after.variants) {
    const liveById = new Map(product.variants.map((variant) => [variant.id, variant.price]));
    before.variants = after.variants.map((variant) => ({
      id: variant.id,
      price: liveById.get(variant.id) ?? "0.00",
    }));
  }
  if (after.status !== undefined) before.status = product.status;
  if (after.tags) before.tags = { list: product.tags, delta: [] };
  return before;
}

function importUnchanged(before: Snapshot, after: Snapshot): boolean {
  if (after.variants && before.variants) {
    const liveById = new Map(before.variants.map((variant) => [variant.id, variant.price]));
    for (const variant of after.variants) {
      if (Number(liveById.get(variant.id)) !== Number(variant.price)) return false;
    }
  }
  if (after.status !== undefined && before.status !== after.status) return false;
  if (after.tags && before.tags) {
    const liveSet = [...before.tags.list].sort().join(",");
    const nextSet = [...after.tags.list].sort().join(",");
    if (liveSet !== nextSet) return false;
  }
  return true;
}

// Stage a CSV import: its JobItems already carry the absolute after-values from
// the file; fetch live values for the before-snapshot and mark unchanged rows.
async function runImportStaging(
  job: Job,
  admin: WorkerAdmin,
  throttle: Throttler,
  lease: Lease,
): Promise<void> {
  const items = await db.jobItem.findMany({ where: { jobId: job.id, status: "pending" } });
  const gids = [...new Set(items.map((item) => item.productGid))];
  const live = new Map<string, StagedProduct>();
  let currencyCode: string | null = null;

  for (const ids of chunk(gids, ID_CHUNK)) {
    await beat(lease);
    const data = await runGraphql<StageNodesData>(admin, throttle, "stage_nodes", STAGE_BY_IDS, {
      ids,
      ns: "app",
      key: "unused",
      wantMetafield: false,
    });
    currencyCode ??= data.shop?.currencyCode ?? null;
    for (const node of data.nodes) {
      if (!isProductNode(node)) continue;
      const staged = await toStaged(node, admin, throttle, lease);
      if (staged) live.set(staged.id, staged);
    }
  }

  const decimals = currencyDecimals(currencyCode);
  // Check the claim once more before the first write to the items.
  await beat(lease);

  for (const item of items) {
    await beat(lease, false);
    const after = JSON.parse(item.afterJson ?? "{}") as Snapshot;
    const product = live.get(item.productGid);
    if (!product) {
      await db.jobItem.update({
        where: { id: item.id },
        data: { status: "invalid", message: "Product not found in store." },
      });
      continue;
    }
    // A variant id that is not on the product (deleted, or a typo for another
    // product's variant) has no before-price. Staging it would preview the
    // change from $0.00, and at apply the stale check would then skip the whole
    // product as "changed since preview".
    const liveVariantIds = new Set(product.variants.map((variant) => variant.id));
    const missing = after.variants?.find((variant) => !liveVariantIds.has(variant.id));
    if (missing) {
      await db.jobItem.update({
        where: { id: item.id },
        data: { status: "invalid", message: `Variant ${missing.id} is not on this product.` },
      });
      continue;
    }
    // The file allows two decimals, but a zero-decimal currency (JPY) keeps
    // none: Shopify would round the written price, and the stored after-value
    // would then no longer match the store at the stale and undo checks.
    const overPrecise = after.variants?.find((variant) => priceDecimals(variant.price) > decimals);
    if (overPrecise) {
      await db.jobItem.update({
        where: { id: item.id },
        data: {
          status: "invalid",
          message: `Price ${overPrecise.price} for variant ${overPrecise.id} has more decimal places than ${currencyCode} allows (${decimals}).`,
        },
      });
      continue;
    }
    const before = buildImportBefore(product, after);
    const status = importUnchanged(before, after) ? "skipped_unchanged" : "pending";
    await db.jobItem.update({
      where: { id: item.id },
      data: { beforeJson: JSON.stringify(before), status },
    });
  }

  const total = await db.jobItem.count({ where: { jobId: job.id } });
  await db.job.updateMany({
    where: { id: job.id, status: "staging", heartbeatAt: lease.beatAt },
    data: { status: "staged", totalItems: total, heartbeatAt: new Date() },
  });
  logger.info("staged import job", { shop: job.shop, jobId: job.id, totalItems: total });
}

// Stage a job by snapshotting before-values and resolving absolute after-values.
export async function runStaging(job: Job, admin: WorkerAdmin, throttle: Throttler): Promise<void> {
  const lease = leaseFor(job);
  try {
    if (job.type === "csv_import") {
      await runImportStaging(job, admin, throttle, lease);
    } else {
      await runEditStaging(job, admin, throttle, lease);
    }
  } catch (error) {
    if (!(error instanceof StagingLeaseLost)) throw error;
    logger.info("staging stopped: job claimed by another worker or no longer staging", {
      shop: job.shop,
      jobId: job.id,
    });
  }
}

async function runEditStaging(
  job: Job,
  admin: WorkerAdmin,
  throttle: Throttler,
  lease: Lease,
): Promise<void> {
  if (job.type !== "edit") {
    throw new Error(`Staging not implemented for job type ${job.type}`);
  }

  const parsed = validateEditSet(JSON.parse(job.editSetJson ?? "null"));
  if (!parsed.valid) {
    await failJob(lease, "INVALID_INPUT", "The edit set is no longer valid.");
    return;
  }

  const selection = JSON.parse(job.selectionJson ?? "null") as Selection | null;
  if (!selection) {
    await failJob(lease, "INVALID_INPUT", "The selection is missing.");
    return;
  }

  // Idempotent restart: clear any partially staged items first, once this
  // worker has confirmed it still holds the job.
  await beat(lease);
  await db.jobItem.deleteMany({ where: { jobId: job.id } });

  const { products: targets, currencyCode } = await fetchTargets(
    selection,
    parsed.editSet,
    admin,
    throttle,
    lease,
  );
  if (targets.length > JOB_ITEM_CAP) {
    await failJob(
      lease,
      "LIMIT_EXCEEDED",
      `Selection resolves to more than ${JOB_ITEM_CAP} products.`,
    );
    return;
  }

  const decimals = currencyDecimals(currencyCode);
  const items = targets.map((target) => {
    const computed: ItemComputation = computeItem(target, parsed.editSet, decimals);
    return {
      jobId: job.id,
      productGid: target.id,
      productTitle: target.title,
      beforeJson: JSON.stringify(computed.before),
      afterJson: JSON.stringify(computed.after),
      status: computed.status,
      message: computed.message ?? null,
    };
  });

  // Another worker may have taken the job over during the last reads; it
  // clears and rewrites the items itself, so this run must not add to them.
  await beat(lease);
  if (items.length > 0) {
    await db.jobItem.createMany({ data: items });
  }

  await db.job.updateMany({
    where: { id: job.id, status: "staging", heartbeatAt: lease.beatAt },
    data: { status: "staged", totalItems: items.length, heartbeatAt: new Date() },
  });

  logger.info("staged edit job", { shop: job.shop, jobId: job.id, totalItems: items.length });
}

async function failJob(lease: Lease, code: string, message: string): Promise<void> {
  await db.job.updateMany({
    where: { id: lease.jobId, status: "staging", heartbeatAt: lease.beatAt },
    data: { status: "failed", errorCode: code, errorMessage: message, finishedAt: new Date() },
  });
}
