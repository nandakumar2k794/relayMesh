import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

describe("better-sqlite3 native binding", () => {
  it("loads and runs SELECT 1 on an in-memory database", () => {
    const db = new Database(":memory:");
    try {
      const row = db.prepare("SELECT 1 AS one").get() as { one: number };
      expect(row.one).toBe(1);
    } finally {
      db.close();
    }
  });
});
