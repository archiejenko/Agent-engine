import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { bundle } from "../scripts/gen-departments.ts";

it("bundled departments match departments/*/spec.md (run `pnpm gen:departments` if this fails)", () => {
  const current = readFileSync(
    resolve(import.meta.dirname, "../packages/config/src/departments.generated.ts"),
    "utf8",
  );
  expect(current).toBe(bundle());
});
