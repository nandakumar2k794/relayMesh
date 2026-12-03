import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: ["packages/*", "nodes/*", "apps/*"],
    passWithNoTests: true,
  },
});