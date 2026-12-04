import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "@relaymesh/command-center",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx", "server/**/*.test.ts"],
    passWithNoTests: true,
  },
});
