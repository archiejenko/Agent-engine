import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EVAL_MANIFEST, REAL_EVAL_RUNS } from "@ae/nodes/eval-record";
import { describe, expect, it } from "vitest";
import { currentManifest, readRealRuns } from "../scripts/eval-record.ts";

/** Addition 4: the bundled record matches the files, so the Worker enforces what's checked in. */
const ROOT = join(import.meta.dirname, "..");

describe("the real-model eval record (addition 4)", () => {
  it("evals/manifest.json and the bundled manifest hold the CURRENT hash of every eval set", () => {
    const now = currentManifest(ROOT);
    expect(JSON.parse(readFileSync(join(ROOT, "evals/manifest.json"), "utf8"))).toEqual(now);
    expect(EVAL_MANIFEST).toEqual(now);
  });
  it("the bundled real-model runs are exactly evals/real-model.json", () => {
    expect(REAL_EVAL_RUNS).toEqual(
      readRealRuns(ROOT).map(({ eval_set, sha256, model, at, passed }) => ({
        eval_set,
        sha256,
        model,
        at,
        passed,
      })),
    );
  });
  it("the Worker's sender never overrides the precondition", () => {
    const src = readFileSync(join(ROOT, "apps/api/src/runtime-worker.ts"), "utf8");
    const call = src.slice(src.indexOf("new SmartleadEmailSender("));
    const block = call.slice(0, call.indexOf("\n    ),") + 1);
    expect(block).toMatch(/HttpSmartleadApi/);
    expect(block).not.toMatch(/=>\s*null|evalGate|"UK",/);
  });
});
