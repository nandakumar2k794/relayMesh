import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "@relaymesh/relay-agent",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    passWithNoTests: true,
  },
});