import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Browser tests live in test/e2e and run via `npm run test:e2e`.
    include: ["test/unit/**/*.test.ts", "test/integration/**/*.test.ts"],
    environment: "node",
    coverage: {
      // The web board runs in the browser, where only the e2e suite exercises it.
      include: ["src/server/**", "src/shared/**"],
      reporter: ["text", "html"],
    },
  },
});
