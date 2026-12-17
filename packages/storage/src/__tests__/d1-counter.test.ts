import { describe, expect, it } from "vitest";
import { type D1Like, type D1StatementLike, d1Driver } from "../d1.ts";

const fakeD1 = (): D1Like => {
  const stmt: D1StatementLike = {
    bind: () => stmt,
    all: async <T>() => ({ results: [] as T[] }),
    run: async () => ({ meta: { changes: 1 } }),
  };
  return { prepare: () => stmt, batch: async () => [] };
};

describe("d1Driver call counter (per-job subrequest logging)", () => {
  it("counts one per query and one per non-empty batch", async () => {
    const counter = { calls: 0 };
    const d = d1Driver(fakeD1(), counter);
    await d.all("SELECT 1");
    await d.run("UPDATE t SET a = 1");
    await d.batch([
      { sql: "INSERT INTO t VALUES (1)", params: [] },
      { sql: "INSERT INTO t VALUES (2)", params: [] },
    ]);
    await d.batch([]);
    expect(counter.calls).toBe(3);
  });

  it("works unchanged without a counter", async () => {
    await expect(d1Driver(fakeD1()).all("SELECT 1")).resolves.toEqual([]);
  });
});
