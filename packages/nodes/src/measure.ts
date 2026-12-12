import type { NodeResult } from "@ae/contracts";
import { done, failed, type NodeEnv } from "./types.ts";

/**
 * measure@1 (deterministic, PLAN.md §3). Stage metrics for one opportunity over a window. Learning uses
 * real, non-holdout, live sends only; synthetic, holdout and dry-run sends are counted and shown
 * separately (rule 10), never mixed in. Rates come with 95% Wilson intervals (all maths in code).
 */
export interface Rate {
  n: number;
  k: number;
  rate: number | null;
  low: number | null;
  high: number | null;
}
export interface MeasureOutput {
  sends: number;
  bounced: number;
  reply: Rate;
  positive: Rate;
  opt_out: Rate;
  excluded: { synthetic: number; holdout: number; dry_run: number };
}

/** 95% Wilson score interval for k successes in n trials. */
export function wilson(k: number, n: number, z = 1.959964): Rate {
  if (n === 0) return { n, k, rate: null, low: null, high: null };
  const p = k / n;
  const d = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return { n, k, rate: p, low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

export async function measureNode(
  input: { opportunity_id: string; window: { from: string; to: string } },
  env: NodeEnv,
): Promise<NodeResult<MeasureOutput>> {
  if (!input.opportunity_id || input.window.from >= input.window.to)
    return failed("bad_input", "an opportunity and a window (from < to) are needed");
  const inWindow = (await env.storage.touches.forOpportunity(input.opportunity_id)).filter(
    (t) => t.created_at >= input.window.from && t.created_at < input.window.to,
  );
  const excluded = {
    synthetic: inWindow.filter((t) => t.synthetic).length,
    holdout: inWindow.filter((t) => !t.synthetic && t.holdout).length,
    dry_run: inWindow.filter((t) => !t.synthetic && !t.holdout && t.dry_run).length,
  };
  const real = inWindow.filter((t) => !t.synthetic && !t.holdout && !t.dry_run);
  const sent = real.filter((t) => t.status === "sent" || t.status === "bounced");
  if (!inWindow.length) return failed("no_data", "no touches in the window");
  const replies = (await env.storage.replies.forTouches(sent.map((t) => t.touch_id))).filter(
    (r) => !r.synthetic,
  );
  const touched = (cls: string[]) =>
    new Set(replies.filter((r) => cls.includes(r.class)).map((r) => r.touch_id)).size;
  const n = sent.length;
  return done({
    sends: n,
    bounced: real.filter((t) => t.status === "bounced").length,
    reply: wilson(touched(["positive", "question", "not_now", "opt_out"]), n),
    positive: wilson(touched(["positive"]), n),
    opt_out: wilson(touched(["opt_out"]), n),
    excluded,
  });
}
