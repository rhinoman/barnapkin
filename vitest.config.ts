import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Browser tests live in test/e2e and run via `npm run test:e2e`.
    include: ["test/unit/**/*.test.ts", "test/integration/**/*.test.ts"],
    environment: "node",
  },
});
