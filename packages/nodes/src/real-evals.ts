import { NODE_CATALOGUE } from "@ae/graph";
import { EVAL_MANIFEST, REAL_EVAL_RUNS } from "./eval-record.generated.ts";

/**
 * v4 Phase 4, Archie's addition 4 (2026-12-02): no node sends live until its eval set has passed on the
 * real model, at the set's CURRENT hash (a changed set needs a re-run), recorded by
 * `pnpm eval:nodes --real` in `evals/real-model.json` and `docs/gates/v4-real-evals.md`.
 * Returns why a live send must be refused, or null when every set is covered. Dry runs never ask.
 */
export function realEvalProblem(
  sets: string[] = [...new Set(NODE_CATALOGUE.map((n) => n.eval_set))],
  manifest: Record<string, string> = EVAL_MANIFEST,
  runs: typeof REAL_EVAL_RUNS = REAL_EVAL_RUNS,
): string | null {
  const missing: string[] = [];
  for (const set of [...sets].sort()) {
    const hash = manifest[set];
    const ok = runs.some((r) => r.eval_set === set && r.passed && hash && r.sha256 === hash);
    if (!ok) missing.push(set);
  }
  return missing.length
    ? `no live send until every node's eval set has passed on the real model at its current version (pnpm eval:nodes --real): missing ${missing.join(", ")}`
    : null;
}
