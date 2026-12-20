import { reactRouter } from "@react-router/dev/vite";
import { defineConfig } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

// `shopify app dev` serves the app through a tunnel and sets SHOPIFY_APP_URL
// to it. Vite's dev server rejects any Host header it does not know ("Blocked
// request. This host is not allowed"), so the tunnel host has to be allowed
// explicitly or every request through the tunnel fails.
// A malformed value falls back to localhost so it cannot fail the build.
function appHost(): string {
  try {
    return new URL(process.env.SHOPIFY_APP_URL || "http://localhost").hostname;
  } catch {
    return "localhost";
  }
}

export default defineConfig({
  server: {
    port: Number(process.env.PORT || 3000),
    host: "localhost",
    allowedHosts: [appHost()],
  },
  plugins: [reactRouter(), tsconfigPaths()],
  build: {
    assetsInlineLimit: 0,
  },
});
