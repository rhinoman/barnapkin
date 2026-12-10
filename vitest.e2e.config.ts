import { defineConfig } from "vitest/config";

// Browser tests against the built board (run `npm run build` first; `npm run test:e2e` does).
export default defineConfig({
  test: {
    include: ["test/e2e/**/*.e2e.test.ts"],
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
