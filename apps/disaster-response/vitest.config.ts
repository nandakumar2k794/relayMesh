import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "@relaymesh/disaster-response",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    passWithNoTests: true,
  },
});