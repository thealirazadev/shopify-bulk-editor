// Parse a 1-based page number from a URL query parameter. The value comes
// straight from the address bar, so anything that is not a plain positive
// integer falls back to page 1. Number() would let NaN ("abc") and huge
// exponents ("1e30") through to Prisma's skip, which rejects both and turns a
// bad link into a 500; a fraction ("1.5") would carry into the pager links.
// Six digits is far past any real job list and keeps the offset a safe integer.
const PAGE_PATTERN = /^\d{1,6}$/;

export function parsePageParam(raw: string | null | undefined): number {
  if (raw === null || raw === undefined) return 1;
  const value = raw.trim();
  if (!PAGE_PATTERN.test(value)) return 1;
  return Math.max(1, Number(value));
}
