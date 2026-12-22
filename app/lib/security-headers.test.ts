import { ApiVersion, shopifyApp } from "@shopify/shopify-app-react-router/server";
import { describe, expect, it } from "vitest";

import { FALLBACK_FRAME_ANCESTORS, applyDocumentSecurityHeaders } from "./security-headers";

const APP_URL = "https://app.example.com";

// A real shopifyApp instance configured like app/shopify.server.ts (embedded),
// so the tests exercise the package's own header logic rather than a copy.
function packageDocumentHeaders() {
  const app = shopifyApp({
    apiKey: "test-key",
    apiSecretKey: "test-secret",
    apiVersion: ApiVersion.January25,
    appUrl: APP_URL,
    scopes: ["read_products"],
    sessionStorage: {
      storeSession: async () => true,
      loadSession: async () => undefined,
      deleteSession: async () => true,
      deleteSessions: async () => true,
      findSessionsByShop: async () => [],
    },
  });

  return (url: string) => {
    const headers = new Headers();

    app.addDocumentResponseHeaders(new Request(url), headers);
    applyDocumentSecurityHeaders(headers);

    return headers;
  };
}

describe("applyDocumentSecurityHeaders with the Shopify package headers", () => {
  const documentHeaders = packageDocumentHeaders();

  it("keeps the package's shop-specific frame-ancestors for an embedded load", () => {
    const headers = documentHeaders(`${APP_URL}/app?shop=example-shop.myshopify.com&host=abc`);
    const policy = headers.get("Content-Security-Policy");

    expect(policy).toContain("frame-ancestors https://example-shop.myshopify.com");
    expect(policy).not.toContain(FALLBACK_FRAME_ANCESTORS);
  });

  it("restricts framing to Shopify admin when the request has no shop", () => {
    const headers = documentHeaders(`${APP_URL}/auth/login`);

    expect(headers.get("Content-Security-Policy")).toBe(FALLBACK_FRAME_ANCESTORS);
  });

  it("restricts framing to Shopify admin when the shop parameter is not a shop domain", () => {
    const headers = documentHeaders(`${APP_URL}/app?shop=attacker.example.com`);

    expect(headers.get("Content-Security-Policy")).toBe(FALLBACK_FRAME_ANCESTORS);
  });

  it("never allows an arbitrary storefront to frame the fallback page", () => {
    const policy = documentHeaders(`${APP_URL}/auth/login`).get("Content-Security-Policy") ?? "";

    expect(policy).not.toContain("*.myshopify.com");
    expect(policy.split(" ").filter((part) => part.includes("*"))).toEqual(["https://*.spin.dev"]);
  });
});

describe("applyDocumentSecurityHeaders", () => {
  it("appends frame-ancestors to a policy that has other directives only", () => {
    const headers = new Headers({ "Content-Security-Policy": "default-src 'self'" });

    applyDocumentSecurityHeaders(headers);

    expect(headers.get("Content-Security-Policy")).toBe(
      `default-src 'self'; ${FALLBACK_FRAME_ANCESTORS}`,
    );
  });

  it("leaves an existing frame-ancestors directive untouched", () => {
    const policy = "default-src 'self'; frame-ancestors 'none';";
    const headers = new Headers({ "Content-Security-Policy": policy });

    applyDocumentSecurityHeaders(headers);

    expect(headers.get("Content-Security-Policy")).toBe(policy);
  });

  it("sets nosniff without overriding a value a route chose", () => {
    const fresh = new Headers();
    applyDocumentSecurityHeaders(fresh);
    expect(fresh.get("X-Content-Type-Options")).toBe("nosniff");

    const preset = new Headers({ "X-Content-Type-Options": "nosniff" });
    applyDocumentSecurityHeaders(preset);
    expect(preset.get("X-Content-Type-Options")).toBe("nosniff");
  });
});
