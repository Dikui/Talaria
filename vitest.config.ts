import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    conditions: ["development"],
  },
  test: {
    include: [
      "packages/*/tests/**/*.test.ts",
      "apps/*/tests/**/*.test.{ts,tsx}",
      "plugins/*/*/tests/**/*.test.ts",
    ],
    passWithNoTests: false,
  },
});
