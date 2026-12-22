// Security headers for every HTML document the app serves, applied after the
// Shopify package's addDocumentResponseHeaders.
//
// The package sets `Content-Security-Policy: frame-ancestors ...` for an
// embedded app only when the request carries a valid `shop` query parameter.
// Any document without one (the /auth/login form, an error page, a link
// opened with the parameter stripped or altered) went out with no
// frame-ancestors directive at all, so any site could frame it. This fills
// that gap with the Shopify admin origins the package itself allows, minus the
// shop-specific one it could not work out, so the page still renders inside
// Shopify admin but nowhere else.

/** The admin origins the Shopify package allows, without the per-shop origin. */
export const SHOPIFY_ADMIN_FRAME_ANCESTORS = [
  "https://admin.shopify.com",
  "https://*.spin.dev",
  "https://admin.myshopify.io",
  "https://admin.shop.dev",
] as const;

export const FALLBACK_FRAME_ANCESTORS = `frame-ancestors ${SHOPIFY_ADMIN_FRAME_ANCESTORS.join(" ")};`;

function hasFrameAncestors(policy: string): boolean {
  return policy
    .split(";")
    .some((directive) => directive.trim().toLowerCase().startsWith("frame-ancestors"));
}

/**
 * Makes sure a document response restricts who may frame it and opts out of
 * MIME sniffing. A frame-ancestors directive already present (the package's
 * shop-specific one, or one a route set) is left exactly as it is.
 */
export function applyDocumentSecurityHeaders(headers: Headers): void {
  const policy = headers.get("Content-Security-Policy")?.trim();

  if (!policy) {
    headers.set("Content-Security-Policy", FALLBACK_FRAME_ANCESTORS);
  } else if (!hasFrameAncestors(policy)) {
    const separator = policy.endsWith(";") ? " " : "; ";
    headers.set("Content-Security-Policy", `${policy}${separator}${FALLBACK_FRAME_ANCESTORS}`);
  }

  if (!headers.has("X-Content-Type-Options")) {
    headers.set("X-Content-Type-Options", "nosniff");
  }
}
