import tsconfigPaths from "vite-tsconfig-paths";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [tsconfigPaths()],
  test: {
    environment: "node",
    include: ["app/**/*.test.ts"],
    passWithNoTests: true,
    // Integration files push a fresh SQLite schema in beforeAll; with every file
    // doing that at once on a busy machine, 10s is not always enough.
    hookTimeout: 30_000,
    coverage: {
      provider: "v8",
      include: ["app/lib/**"],
      thresholds: { lines: 85, statements: 85 },
    },
  },
});
