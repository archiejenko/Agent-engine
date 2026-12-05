import type { NodeResult } from "@ae/contracts";
import { SIGNALS } from "@ae/opportunity";
import { getVerifiedFacts } from "@ae/verification";
import { done, failed, lanesFor, type NodeEnv } from "./types.ts";

/**
 * detect_signal@1 (deterministic, PLAN.md §3). A signal's value per entity from verified facts as they
 * stood at `as_of` (point in time: no fact with valid_from after as_of is read). Facts below the
 * confidence floor are dropped, so their signal is skipped and counted, never guessed.
 */
export interface DetectSignalInput {
  signal_id: string;
  entities: string[];
  as_of: string;
  min_confidence?: number;
}
export interface DetectSignalOutput {
  signals: { entity_id: string; value: number; normalised: number; fact_ids: string[] }[];
  skipped: number;
}

export async function detectSignal(
  input: DetectSignalInput,
  env: NodeEnv,
): Promise<NodeResult<DetectSignalOutput>> {
  const impl = SIGNALS[input.signal_id];
  if (!impl) return failed("bad_input", `unknown signal ${input.signal_id}`);
  if (!input.entities.length) return done({ signals: [], skipped: 0 });
  const facts = await getVerifiedFacts(env.storage, env.ctx, {
    entities: input.entities,
    fields: impl.def.inputs,
    minConfidence: input.min_confidence ?? impl.def.min_input_confidence,
    asOf: input.as_of,
    lanes: lanesFor(env.lane),
    caller: "opportunity",
  });
  const byEntity = new Map<string, Map<string, (typeof facts)[number]>>();
  for (const f of facts) {
    const m = byEntity.get(f.entity_id) ?? new Map();
    m.set(f.field, f);
    byEntity.set(f.entity_id, m);
  }
  const asOfMs = Date.parse(input.as_of.length === 10 ? `${input.as_of}T23:59:59Z` : input.as_of);
  const out: DetectSignalOutput = { signals: [], skipped: 0 };
  for (const e of input.entities) {
    const r = impl.compute(byEntity.get(e) ?? new Map(), asOfMs);
    if (r.value === null) {
      out.skipped++;
      continue;
    }
    out.signals.push({
      entity_id: e,
      value: r.value,
      normalised: impl.normalise(r.value),
      fact_ids: r.fact_ids,
    });
  }
  return done(out);
}
