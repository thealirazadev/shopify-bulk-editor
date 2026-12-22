import { parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";

import { JOB_ITEM_CAP } from "./jobs";

// CSV export serialization and import parsing/validation. Uses
// csv-stringify/csv-parse so quoting and escaping are never hand-rolled.

export const CSV_COLUMNS = [
  "product_id",
  "variant_id",
  "handle",
  "product_title",
  "variant_title",
  "vendor",
  "status",
  "tags",
  "price",
] as const;

// Prefix cells that a spreadsheet could read as a formula so they render as
// text instead of executing it. Leading tab (0x09) and
// carriage return (0x0D) are triggers too, so they are guarded alongside the
// = + - @ characters.
export function escapeCsvCell(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

// Reverses escapeCsvCell on import, so an exported file re-imports unchanged:
// without this a tag such as "-20%" came back as "'-20%" and the import
// rewrote the product's tags. Only a quote followed by a trigger character is
// removed, which is exactly what the export adds.
export function unescapeCsvCell(value: string): string {
  return /^'[=+\-@\t\r]/.test(value) ? value.slice(1) : value;
}

interface BulkProduct {
  id: string;
  title?: string;
  handle?: string;
  vendor?: string | null;
  status?: string;
  tags?: string[];
}

interface BulkVariant {
  id: string;
  title?: string;
  price?: string;
  __parentId?: string;
}

function parseJsonl(jsonl: string): Record<string, unknown>[] {
  return jsonl
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// Convert a Shopify bulk-operation JSONL result into export CSV. Product lines
// carry scalar fields; variant lines carry `__parentId` pointing at a product.
export function jsonlToCsv(jsonl: string): string {
  const products = new Map<string, BulkProduct>();
  const variants: BulkVariant[] = [];

  for (const node of parseJsonl(jsonl)) {
    const id = String(node.id ?? "");
    if (id.includes("/ProductVariant/")) {
      variants.push(node as unknown as BulkVariant);
    } else if (id.includes("/Product/")) {
      products.set(id, node as unknown as BulkProduct);
    }
  }

  const records = variants.map((variant) => {
    const product = variant.__parentId ? products.get(variant.__parentId) : undefined;
    const cells = [
      product?.id ?? "",
      variant.id,
      product?.handle ?? "",
      product?.title ?? "",
      variant.title ?? "",
      product?.vendor ?? "",
      product?.status ?? "",
      (product?.tags ?? []).join(", "),
      variant.price ?? "",
    ];
    return cells.map(escapeCsvCell);
  });

  // The BOM makes Excel open the file as UTF-8, and save it back as "CSV UTF-8",
  // instead of reading every non-ASCII character as Windows-1252.
  return stringify(records, {
    bom: true,
    header: true,
    columns: CSV_COLUMNS as unknown as string[],
  });
}

// The upload's text, or null when it is not UTF-8. A lenient decode would turn
// every byte of a Windows-1252 file (Excel's plain "CSV" format) that is not
// valid UTF-8 into U+FFFD, and the import would then write those characters
// into the store's tags. A leading BOM is dropped.
export function decodeCsvUpload(bytes: ArrayBuffer | Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Import parsing and validation. Every row gets a precise `row N, column X`
// message; valid rows aggregate into per-product targets (docs/api-contracts.md).

export interface ImportProduct {
  productGid: string;
  productTitle: string;
  variants: { variantId: string; price: string }[];
  status: string | null;
  tags: string[] | null;
  firstRow: number;
}

export interface ImportInvalidRow {
  csvRow: number;
  message: string;
  productTitle: string;
}

export interface ImportParseResult {
  ok: boolean;
  error?: string;
  products: ImportProduct[];
  invalidRows: ImportInvalidRow[];
  unknownColumns: string[];
  rowCount: number;
}

const KNOWN_COLUMNS = new Set(CSV_COLUMNS as unknown as string[]);
// The columns an import may change; product_id/variant_id only identify the target.
const EDITABLE_COLUMNS = ["price", "status", "tags"];
const STATUS_VALUES = ["ACTIVE", "DRAFT", "ARCHIVED"];
// Money with at most two decimal places. Shopify rounds prices to the currency's
// decimal precision, so accepting three-plus decimals here would let the stored
// after-value drift from what the store keeps, breaking later stale/undo checks.
const AMOUNT = /^\d+(\.\d{1,2})?$/;
const OVER_PRECISION = /^\d+\.\d{3,}$/;
// The id formats the export writes. Anything else would reach staging as a
// `nodes(ids:)` argument, where a malformed id fails the whole request (and so
// the whole import) rather than one row.
const PRODUCT_GID = /^gid:\/\/shopify\/Product\/\d+$/;
const VARIANT_GID = /^gid:\/\/shopify\/ProductVariant\/\d+$/;

function fail(message: string): ImportParseResult {
  return {
    ok: false,
    error: message,
    products: [],
    invalidRows: [],
    unknownColumns: [],
    rowCount: 0,
  };
}

// Split a tags cell into a de-duplicated list. Shopify stores tags as a set,
// so a repeated tag would only make the staged list differ from the live one
// and turn an unchanged row into a no-op "applied" item.
function validTags(raw: string): { tags: string[] } | { error: string } {
  const tags = [
    ...new Set(
      raw
        .split(",")
        .map((tag) => tag.trim())
        .filter((tag) => tag.length > 0),
    ),
  ];
  for (const tag of tags) {
    if (tag.length > 255) return { error: "a tag is longer than 255 characters" };
  }
  return { tags };
}

// Tags are a set: the same tags in another order are not a conflict.
function sameTagSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const set = new Set(left);
  return right.every((tag) => set.has(tag));
}

export function parseImportCsv(content: string): ImportParseResult {
  let rows: string[][];
  try {
    rows = parse(content, { skip_empty_lines: true, trim: true, relax_column_count: true });
  } catch {
    return fail("The file could not be read as CSV.");
  }

  if (rows.length === 0) return fail("The file is empty.");

  const header = rows[0].map((name) => name.trim());
  const index = (name: string) => header.indexOf(name);
  if (index("product_id") === -1 || index("variant_id") === -1) {
    return fail("Missing required column: product_id and variant_id are required.");
  }

  // A known column appearing twice is rejected rather than silently resolved to
  // the first occurrence, which would drop the values under the later duplicate.
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const name of header) {
    if (!KNOWN_COLUMNS.has(name)) continue;
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  if (duplicates.size > 0) {
    return fail(`Duplicate column: ${[...duplicates].join(", ")} appears more than once.`);
  }

  // Without at least one editable column the import can change nothing; every row
  // would stage as skipped_unchanged, so reject it up front rather than let the
  // merchant apply a silent no-op.
  if (!EDITABLE_COLUMNS.some((name) => header.includes(name))) {
    return fail("The file has no editable columns. Include at least one of: price, status, tags.");
  }

  const dataRows = rows.slice(1);
  if (dataRows.length === 0) return fail("The file has no data rows.");
  if (dataRows.length > JOB_ITEM_CAP) {
    return fail(`The file has more than ${JOB_ITEM_CAP} data rows.`);
  }

  const unknownColumns = header.filter((name) => !KNOWN_COLUMNS.has(name));
  const cols = {
    productId: index("product_id"),
    variantId: index("variant_id"),
    productTitle: index("product_title"),
    price: index("price"),
    status: index("status"),
    tags: index("tags"),
  };

  const products = new Map<string, ImportProduct>();
  // First valid row seen for each variant, to catch a variant listed twice.
  const variantRows = new Map<
    string,
    { csvRow: number; productGid: string; price: string | null }
  >();
  const invalidRows: ImportInvalidRow[] = [];

  dataRows.forEach((row, idx) => {
    const csvRow = idx + 1;
    const cell = (col: number) => (col >= 0 ? unescapeCsvCell((row[col] ?? "").trim()) : "");
    const productGid = cell(cols.productId);
    const variantId = cell(cols.variantId);
    const productTitle = cell(cols.productTitle) || productGid || `Row ${csvRow}`;
    const invalid = (message: string) => invalidRows.push({ csvRow, message, productTitle });

    if (!productGid || !variantId) {
      invalid(`row ${csvRow}, column ${productGid ? "variant_id" : "product_id"}: required`);
      return;
    }
    if (!PRODUCT_GID.test(productGid)) {
      invalid(
        `row ${csvRow}, column product_id: "${productGid}" is not a product ID like gid://shopify/Product/123`,
      );
      return;
    }
    if (!VARIANT_GID.test(variantId)) {
      invalid(
        `row ${csvRow}, column variant_id: "${variantId}" is not a variant ID like gid://shopify/ProductVariant/123`,
      );
      return;
    }

    let price: string | null = null;
    if (cols.price >= 0 && cell(cols.price) !== "") {
      const raw = cell(cols.price);
      if (!AMOUNT.test(raw)) {
        const detail = OVER_PRECISION.test(raw)
          ? "has more than two decimal places"
          : "is not a valid amount";
        invalid(`row ${csvRow}, column price: "${raw}" ${detail}`);
        return;
      }
      price = raw;
    }

    let status: string | null = null;
    if (cols.status >= 0 && cell(cols.status) !== "") {
      const raw = cell(cols.status);
      if (!STATUS_VALUES.includes(raw)) {
        invalid(`row ${csvRow}, column status: "${raw}" is not ACTIVE, DRAFT, or ARCHIVED`);
        return;
      }
      status = raw;
    }

    let tags: string[] | null = null;
    if (cols.tags >= 0) {
      const parsed = validTags(cell(cols.tags));
      if ("error" in parsed) {
        invalid(`row ${csvRow}, column tags: ${parsed.error}`);
        return;
      }
      tags = parsed.tags;
    }

    // A variant listed twice is harmless when the rows agree, and ambiguous
    // otherwise: both prices would be sent and the later one would silently win.
    const earlier = variantRows.get(variantId);
    if (earlier && earlier.productGid !== productGid) {
      invalid(
        `row ${csvRow}, column product_id: variant is listed under another product in row ${earlier.csvRow}`,
      );
      return;
    }
    if (earlier && price !== null && earlier.price !== null && price !== earlier.price) {
      invalid(`row ${csvRow}, column price: conflicts with row ${earlier.csvRow}`);
      return;
    }

    const existing = products.get(productGid);
    if (!existing) {
      products.set(productGid, {
        productGid,
        productTitle,
        variants: price === null ? [] : [{ variantId, price }],
        status,
        tags,
        firstRow: csvRow,
      });
      variantRows.set(variantId, { csvRow, productGid, price });
      return;
    }

    if (status !== null && existing.status !== null && status !== existing.status) {
      invalid(`row ${csvRow}, column status: conflicts with row ${existing.firstRow}`);
      return;
    }
    if (tags !== null && existing.tags !== null && !sameTagSet(tags, existing.tags)) {
      invalid(`row ${csvRow}, column tags: conflicts with row ${existing.firstRow}`);
      return;
    }
    if (price !== null && !existing.variants.some((variant) => variant.variantId === variantId)) {
      existing.variants.push({ variantId, price });
    }
    if (!earlier) {
      variantRows.set(variantId, { csvRow, productGid, price });
    } else if (earlier.price === null && price !== null) {
      earlier.price = price;
    }
    if (existing.status === null) existing.status = status;
    if (existing.tags === null) existing.tags = tags;
  });

  return {
    ok: true,
    products: [...products.values()],
    invalidRows,
    unknownColumns,
    rowCount: dataRows.length,
  };
}
