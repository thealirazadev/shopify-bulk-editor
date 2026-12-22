// Filter object <-> Shopify product search query. Pure and unit-tested; the
// only place a filter becomes a query string. See docs/api-contracts.md.

export type ProductStatus = "ACTIVE" | "DRAFT" | "ARCHIVED";

export interface ProductFilter {
  collectionId?: string;
  vendor?: string;
  tag?: string;
  status?: ProductStatus;
  title?: string;
}

const STATUS_VALUES: ReadonlyArray<ProductStatus> = ["ACTIVE", "DRAFT", "ARCHIVED"];
const FILTER_FIELDS = ["collectionId", "vendor", "tag", "status", "title"] as const;
// compileFilter writes the id's last path segment into the query unquoted, so
// anything but a collection gid could add search terms of its own.
const COLLECTION_GID = /^gid:\/\/shopify\/Collection\/\d+$/;

export function isProductStatus(value: string): value is ProductStatus {
  return (STATUS_VALUES as ReadonlyArray<string>).includes(value);
}

// gid://shopify/Collection/42 -> 42
function numericId(gid: string): string {
  const parts = gid.split("/");
  return parts[parts.length - 1];
}

// Single-quote a value and escape backslashes and single quotes so a value
// with spaces or quotes stays one search term.
function quote(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

// Compile a filter into a Shopify products(query:) string. Present fields AND
// together (space-separated terms are ANDed by Shopify search).
export function compileFilter(filter: ProductFilter): string {
  const terms: string[] = [];

  if (filter.collectionId) {
    terms.push(`collection_id:${numericId(filter.collectionId)}`);
  }
  if (filter.vendor && filter.vendor.trim()) {
    terms.push(`vendor:${quote(filter.vendor.trim())}`);
  }
  if (filter.tag && filter.tag.trim()) {
    terms.push(`tag:${quote(filter.tag.trim())}`);
  }
  if (filter.status && isProductStatus(filter.status)) {
    terms.push(`status:${filter.status.toLowerCase()}`);
  }
  if (filter.title && filter.title.trim()) {
    // Strip user asterisks so they cannot break the contains-match pattern,
    // then escape backslashes and single quotes.
    const escaped = filter.title
      .trim()
      .replace(/\*/g, "")
      .replace(/\\/g, "\\\\")
      .replace(/'/g, "\\'");
    // Wildcard contains-match; quote the term when it has whitespace so it
    // stays a single term.
    terms.push(/\s/.test(escaped) ? `title:*'${escaped}'*` : `title:*${escaped}*`);
  }

  return terms.join(" ");
}

// Build a filter object from browse query params (all optional).
export function filterFromParams(params: URLSearchParams): ProductFilter {
  const filter: ProductFilter = {};
  const collectionId = params.get("collectionId");
  const vendor = params.get("vendor");
  const tag = params.get("tag");
  const status = params.get("status");
  const title = params.get("title");

  if (collectionId && COLLECTION_GID.test(collectionId)) filter.collectionId = collectionId;
  if (vendor) filter.vendor = vendor;
  if (tag) filter.tag = tag;
  if (status && isProductStatus(status)) filter.status = status;
  if (title) filter.title = title;

  return filter;
}

export function isEmptyFilter(filter: ProductFilter): boolean {
  return !filter.collectionId && !filter.vendor && !filter.tag && !filter.status && !filter.title;
}

// Defensively read a stored saved-filter definition. Returns a filter limited to
// known, currently-valid fields, or null when the JSON is unreadable. This keeps
// a single corrupt or legacy row from throwing inside the product-browser loader
// and taking the whole page down with it.
export function parseSavedFilter(filterJson: string): ProductFilter | null {
  let raw: unknown;
  try {
    raw = JSON.parse(filterJson);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;

  const record = raw as Record<string, unknown>;
  const text = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() ? value : undefined;

  const filter: ProductFilter = {};
  const collectionId = text(record.collectionId);
  const vendor = text(record.vendor);
  const tag = text(record.tag);
  const title = text(record.title);
  if (collectionId && COLLECTION_GID.test(collectionId)) filter.collectionId = collectionId;
  if (vendor) filter.vendor = vendor;
  if (tag) filter.tag = tag;
  if (title) filter.title = title;
  if (typeof record.status === "string" && isProductStatus(record.status)) {
    filter.status = record.status;
  }
  return filter;
}

// Read a filter the browser sent for a new job. Unlike parseSavedFilter, a
// field that is set but invalid rejects the whole filter: dropping it would run
// the job on more products than the merchant selected.
export function filterFromInput(raw: unknown): ProductFilter | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const filter = parseSavedFilter(JSON.stringify(raw));
  if (!filter) return null;

  const record = raw as Record<string, unknown>;
  const invalid = FILTER_FIELDS.some((field) => {
    const value = record[field];
    const unset =
      value === undefined || value === null || (typeof value === "string" && !value.trim());
    return !unset && filter[field] === undefined;
  });
  return invalid ? null : filter;
}
