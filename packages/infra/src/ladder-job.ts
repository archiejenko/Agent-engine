import type { DecisionsConfig } from "@ae/config";
import type { OpportunityConfig } from "@ae/contracts";
import type { DecisionRow, Storage } from "@ae/storage";
import { approveVolume, type LadderResult, ladderTick } from "./ladder.ts";

/**
 * v4 Phase 5: the autonomy ladder on every scheduled tick (the decisions job). Each running
 * opportunity's graph nodes take at most one step; a demotion is written at once and raises an alert;
 * D1 → S2 is automatic; S2 → V3 only opens a card, and only Archie's recorded "approve" moves it
 * (rule 14). A synthetic opportunity's ladder runs on its own synthetic evidence only.
 */
export const LADDER_CARD_TYPE = "autonomy_promotion";

function graphNodes(compiled: string | null): string[] {
  try {
    const g = JSON.parse(compiled ?? "null") as {
      spec?: { nodes?: { id: string; kind: string }[] };
    };
    return (g?.spec?.nodes ?? [])
      .filter((n) => n.kind === "subgraph" || n.kind === "function")
      .map((n) => n.id);
  } catch {
    return [];
  }
}

export async function autonomyLadderTick(
  storage: Storage,
  o: { dcfg: DecisionsConfig; now: Date },
): Promise<{ opportunity_id: string; results: LadderResult[] }[]> {
  const out: { opportunity_id: string; results: LadderResult[] }[] = [];
  for (const row of await storage.portfolio.opportunities.latest()) {
    if (row.status !== "running") continue;
    const c = row.config as unknown as OpportunityConfig;
    const nodes = graphNodes(row.compiled_graph);
    if (nodes.length === 0) continue;
    const results = await ladderTick(storage, c, {
      nodes,
      now: o.now,
      synthetic: row.synthetic,
    });
    for (const r of results) {
      if (r.move.kind === "demote")
        await storage.alerts.raise(
          "autonomy_demoted",
          `${c.opportunity_id} v${c.version}: node ${r.node_id} moved down ${r.from} → ${r.move.to} (${r.move.reason})`,
          { opportunity_id: c.opportunity_id, node_id: r.node_id, synthetic: row.synthetic },
        );
      if (r.move.kind === "ask_archie") {
        const ref = `ladder:${c.opportunity_id}@${c.version}:${r.node_id}`;
        const open = (await storage.decisions.list({ type: LADDER_CARD_TYPE, limit: 1000 })).some(
          (x) => x.source_ref === ref && x.status === "open",
        );
        if (open) continue;
        const hours = o.dcfg.deadline_hours[LADDER_CARD_TYPE] ?? 168;
        await storage.decisions.open({
          type: LADDER_CARD_TYPE,
          source_ref: ref,
          summary: `${c.opportunity_id}: move ${r.node_id} to V3 (volume)? ${r.move.reason}.`,
          money_at_stake_gbp: 0,
          money_kind: "none",
          options: [
            {
              key: "approve",
              label: "Approve volume",
              effect:
                "Sends go up to the deliverability limit; you review a 5% sample after the fact.",
            },
            { key: "stay", label: "Stay at S2", effect: "Nothing changes." },
          ],
          recommended: "stay",
          safe_default: "stay",
          deadline: new Date(o.now.getTime() + hours * 3_600_000).toISOString(),
          context: {
            kind: "autonomy_promotion",
            opportunity_id: c.opportunity_id,
            version: c.version,
            node_id: r.node_id,
          },
          synthetic: row.synthetic,
        });
      }
    }
    out.push({ opportunity_id: c.opportunity_id, results });
  }
  return out;
}

/** Only Archie's recorded "approve" moves a node to V3 (rule 14); a default or "stay" changes nothing. */
export async function applyLadderAnswer(
  storage: Storage,
  x: DecisionRow,
  option: string,
  o: { defaulted: boolean; approvalId: string | null; now: Date },
): Promise<void> {
  if (option !== "approve" || o.defaulted || !o.approvalId) return;
  const ctx = x.context as { opportunity_id: string; version: number; node_id: string };
  const row = await storage.portfolio.opportunities.get(ctx.opportunity_id, ctx.version);
  if (!row) return;
  await approveVolume(storage, row.config as unknown as OpportunityConfig, {
    node_id: ctx.node_id,
    approval_id: o.approvalId,
    now: o.now,
    synthetic: row.synthetic,
  });
}
