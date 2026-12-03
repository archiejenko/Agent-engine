import type { DecisionsConfig } from "@ae/config";
import { OpportunityConfig } from "@ae/contracts";
import {
  type OpportunityCompileResult,
  proposeOpportunity,
  type Signature,
  startLifecycle,
} from "@ae/opportunity";
import type { DecisionRow, Storage } from "@ae/storage";

/**
 * v4 Phase 4: signing an opportunity config (PLAN.md §4). Approving the config IS signing it: one
 * decision card, resolved through the one recorded-approval path (rule 18), whose `owner_approvals` row
 * becomes the opportunity's `approval_id`. The card names the exact config hash, so a signature is for
 * one version and nothing else (a changed config is a new contract and a new card).
 *
 * The safe default is "not now": a config nobody signed never runs (rule 19).
 */
export const CONTRACT_TYPE = "opportunity_contract";

export async function openContractCard(
  storage: Storage,
  dcfg: DecisionsConfig,
  r: OpportunityCompileResult,
  o: { now?: Date; synthetic?: boolean } = {},
): Promise<DecisionRow> {
  if (!r.ok || !r.config || !r.config_hash)
    throw new Error("only a config that compiled is signed");
  const c = r.config;
  const now = o.now ?? new Date();
  await proposeOpportunity(storage, r, { now, ...(o.synthetic ? { synthetic: true } : {}) });
  const ref = `opportunity:${c.opportunity_id}@${c.version}:${r.config_hash.slice(0, 16)}`;
  const prior = (await storage.decisions.list({ type: CONTRACT_TYPE, limit: 1000 })).find(
    (d) => d.source_ref === ref,
  );
  if (prior) return prior;
  const prices = c.arms.price
    .map(
      (p) =>
        `${p.arm} ${p.monthly_gbp === null ? "not set" : `£${p.monthly_gbp}/month`}${p.assumed ? " (assumed)" : ""}`,
    )
    .join(", ");
  const blocked = Object.keys(r.blocked_stages);
  const hours = dcfg.deadline_hours[CONTRACT_TYPE] ?? 168;
  return storage.decisions.open({
    type: CONTRACT_TYPE,
    source_ref: ref,
    summary:
      `Sign opportunity ${c.opportunity_id} v${c.version}: ${c.route.route_id} × ${c.channel.channel_id} in ${c.segment.market}` +
      ` (${c.segment.segment_id}), ${c.lane} lane, budget £${c.budget.total_gbp} (≤ £${c.budget.daily_max_gbp}/day), ceiling ${c.autonomy_ceiling}.` +
      ` Prices: ${prices}.${blocked.length ? ` Until they're set, it can't enter ${blocked.join(" or ")}.` : ""}` +
      " Every draft still comes to you before it's sent (D1).",
    money_at_stake_gbp: c.budget.total_gbp,
    money_kind: "real",
    options: [
      {
        key: "sign",
        label: "Sign this config",
        effect: `Approves exactly this config (hash ${r.config_hash.slice(0, 12)}…) and starts its smoke test. Spend stays inside its caps; sends stay dry-run until live mode.`,
      },
      {
        key: "not_now",
        label: "Not now",
        effect: "Nothing runs. A changed config comes back as a new card.",
      },
    ],
    recommended: "sign",
    safe_default: "not_now",
    deadline: new Date(now.getTime() + hours * 3_600_000).toISOString(),
    context: {
      opportunity_id: c.opportunity_id,
      version: c.version,
      config_hash: r.config_hash,
      blocked_stages: r.blocked_stages,
    },
    synthetic: o.synthetic ?? false,
  });
}

/** apply() for the card. Only Archie's recorded "sign" does anything; a default never signs. */
export async function applyContractAnswer(
  storage: Storage,
  x: DecisionRow,
  option: string,
  o: { approvalId: string | null; defaulted: boolean; now: Date },
): Promise<void> {
  if (option !== "sign" || o.defaulted || !o.approvalId) return;
  const ctx = x.context as { opportunity_id: string; version: number; config_hash: string };
  const row = await storage.portfolio.opportunities.get(ctx.opportunity_id, ctx.version);
  if (!row) throw new Error(`no opportunity ${ctx.opportunity_id} v${ctx.version}`);
  // Fail closed: the row must still hold the config the card showed.
  if (row.config_hash !== ctx.config_hash)
    throw new Error("the config changed after this card opened; it isn't signed");
  if (row.status !== "proposed") return;
  await storage.portfolio.opportunities.approve(ctx.opportunity_id, ctx.version, o.approvalId);
  await startLifecycle(storage, OpportunityConfig.parse(row.config), o.now);
}

/** The signature on an opportunity version, or null (live work refuses null: compileOpportunity). */
export async function signatureFor(
  storage: Storage,
  opportunityId: string,
  version: number,
): Promise<Signature | null> {
  const row = await storage.portfolio.opportunities.get(opportunityId, version);
  if (!row?.approval_id || !["approved", "running", "scaled"].includes(row.status)) return null;
  const approval = await storage.ownerApprovals.get(row.approval_id);
  if (!approval) return null;
  return { approval_id: row.approval_id, config_hash: row.config_hash };
}
