import { describe, expect, it } from "vitest";
import { CORE_PACKAGE_NAME } from "./index.js";

describe("test pipeline", () => {
  it("runs a test against the core package", () => {
    expect(CORE_PACKAGE_NAME).toBe("@relaymesh/core");
  });
});