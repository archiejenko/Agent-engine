import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { collect, EXCLUDED_DIRS } from "../scripts/gen-brain.ts";

const ROOT = join(import.meta.dirname, "..");

/**
 * Archie, 2026-11-28: build reports never ship in the Worker, and CI tests the bundle that would deploy
 * (regenerated first), not whatever copy happens to be committed.
 */
describe("the Worker's brain/ bundle", () => {
  it("leaves out brain/build-reports/ (simulator write-ups) and keeps the rest of brain/", () => {
    expect(EXCLUDED_DIRS).toContain("brain/build-reports");
    const paths = collect().map((n) => n.path);
    expect(paths.filter((p) => p.startsWith("brain/build-reports/"))).toEqual([]);
    expect(paths).toContain("brain/taxonomy.md");
    expect(paths.some((p) => p.startsWith("brain/frameworks/"))).toBe(true);
  });

  it.each([".github/workflows/ci.yml", ".github/workflows/deploy.yml"])(
    "%s regenerates the bundle before typecheck and tests",
    (wf) => {
      const y = readFileSync(join(ROOT, wf), "utf8");
      const gen = y.indexOf("run: pnpm gen:brain");
      expect(gen).toBeGreaterThan(0);
      expect(gen).toBeLessThan(y.indexOf("run: pnpm typecheck"));
      expect(gen).toBeLessThan(y.indexOf("run: pnpm test"));
    },
  );
});
