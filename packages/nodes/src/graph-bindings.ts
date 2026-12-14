import { type InfraConfig, tradingDisclosure } from "@ae/config";
import type { CompiledGraph, Lane, NodeResult } from "@ae/contracts";
import type { Bindings, NodeContext, NodeOutcome, RunState } from "@ae/graph";
import { runGraph } from "@ae/graph";
import { checkAllocation, isSuppressed } from "@ae/guardrails";
import {
  type CompanyBrief,
  composeEmail,
  contactBlock,
  type EmailDraft,
  runModelBatches,
  type SpendGateway,
  type ToolRegistry,
} from "@ae/infra";
import type { BatchModelPort, CostMeter } from "@ae/ports";
import type { Storage, StoredTask } from "@ae/storage";
import { opportunityOfTask, type VerificationContext } from "@ae/verification";
import { briefNode } from "./brief.ts";
import { complyNode } from "./comply.ts";
import { detectSignal } from "./detect-signal.ts";
import { sendNode } from "./send.ts";
import type { BatchEnv, SendEnv } from "./types.ts";
import { verifyNode } from "./verify.ts";
import { writeMessageNode } from "./write-message.ts";

/**
 * v4 Phase 4: the bindings that let the ONE interpreter (`runGraph`) run a compiled opportunity graph.
 * Each core node keeps its own env (the types are the guardrail): deterministic nodes get no model,
 * batched nodes reach the model only through the model-jobs queue, and only send@1 gets the tool
 * registry. The binding maps graph state to a node's input and its output back to the declared keys.
 *
 * A batched node that's still waiting for its batch returns "waiting" (kind "model_batch");
 * `driveOpportunityRun` runs the batch tick and resumes it. An approval returns "waiting" (kind "gate")
 * until Archie decides.
 */
export interface Recipient {
  email: string;
  recipient_type: "corporate" | "sole_trader" | "partnership" | "unknown";
  company_type: string | null;
  ch_matched: boolean;
  company_domain: string | null;
  contact_source: { source_id: string; registered: boolean; harvested: boolean };
  /** Outbound Phase 6: the enriched contact, so comply re-checks the named-person rules at draft time. */
  kind?: "role_address" | "named_person";
  email_verified?: "valid" | "invalid" | "disposable" | "catchall" | "unknown" | null;
  named?: {
    source_id: string;
    tool_id: string;
    fetched_at: string;
    lia_ref: string;
    notice_status?: number | null;
    provider?: string | null;
    confidence?: number | null;
    provider_verified?: boolean | null;
  } | null;
  /** D10: the business-controlled domains with provenance, and (US) whether the business publishes it. */
  controlled_domains?: { domain: string; source: string; field: string; fetched_at: string }[];
  published_by_business?: boolean;
}
export interface TouchInput {
  touch_id: string;
  opportunity_id: string;
  version: number;
  business_id: string;
  channel_id: string;
  inbox_id: string | null;
  market: "UK" | "US";
  region: string | null;
  arm_id: string | null;
  price_arm: string | null;
  /** v4 Phase 5: how the price arm was chosen. */
  arm_policy?: "hash" | "bandit" | "holdout" | null;
  holdout: boolean;
  /** Outbound Phase 6: what the send carries (PLAN-outbound.md §9); none on older touches. */
  origin?: "icp" | "signal" | "local" | null;
  contact_id?: string | null;
  contact_kind?: "role_address" | "named_person" | null;
  offer_id?: string | null;
  signal_ids?: string[];
  source_ids?: string[];
  lia_ref?: string | null;
}

export interface OpportunityBindingDeps {
  storage: Storage;
  cfg: InfraConfig;
  ctx: VerificationContext;
  now: () => Date;
  synthetic: boolean;
  lane: Lane;
  tools: ToolRegistry;
  task: StoredTask;
  /** True while the kill switch keeps external actions simulated (rule 9). Recorded on comply's audit row. */
  dryRun: boolean;
  meter?: CostMeter;
}

class BindingError extends Error {}

const entityOf = (businessId: string) => {
  const m = businessId.match(/^gb-ch:([A-Z0-9]{8})$/i);
  if (!m) throw new BindingError(`not a Companies House business id: ${businessId}`);
  return (m[1] as string).toUpperCase();
};

/**
 * The comply node's input for a draft: exactly what send_email will send (the draft plus the sender's
 * footer). Shared by the comply node and the re-check of a draft Archie edited.
 */
export function complyInputFor(
  d: Pick<OpportunityBindingDeps, "cfg" | "now" | "dryRun">,
  o: { draft: EmailDraft; recipient: Recipient; touch: TouchInput; brief?: CompanyBrief },
): Parameters<typeof complyNode>[0] {
  const s = d.cfg.sender;
  return {
    check: {
      market: o.touch.market,
      channel_id: o.touch.channel_id,
      recipient: {
        email: o.recipient.email,
        recipient_type: o.recipient.recipient_type,
        company_type: o.recipient.company_type,
        ch_matched: o.recipient.ch_matched,
        // D10: the website domain is business-controlled for every send (outbound or not).
        business_domain: o.recipient.company_domain,
        ...(o.recipient.controlled_domains
          ? { controlled_domains: o.recipient.controlled_domains }
          : {}),
        ...(o.recipient.published_by_business !== undefined
          ? { published_by_business: o.recipient.published_by_business }
          : {}),
        ...(o.recipient.kind
          ? {
              kind: o.recipient.kind,
              email_verified: o.recipient.email_verified ?? null,
            }
          : {}),
      },
      ...(o.recipient.named !== undefined ? { named: o.recipient.named } : {}),
      contact_source: o.recipient.contact_source,
      message: {
        from_name: s.name,
        from_address: s.from_email,
        reply_to: s.from_email,
        subject: o.draft.subject,
        body: composeEmail(o.draft.body, d.cfg),
        first_touch: true,
      },
      sender: {
        legal_line: tradingDisclosure(s),
        postal_address: s.address,
        sending_domain: s.from_email.split("@")[1] ?? "",
      },
      last_contact_at: null,
      now: d.now().toISOString(),
    } as never,
    meta: {
      opportunity_id: o.touch.opportunity_id,
      touch_id: o.touch.touch_id,
      business_id: o.touch.business_id,
      source_ids: ["companies_house"],
      fact_ids: o.brief?.facts.map((f) => f.fact_id) ?? [],
      dry_run: d.dryRun,
    },
  };
}

export function opportunityBindings(d: OpportunityBindingDeps): Bindings {
  // Every model call a node makes is labelled with its task, opportunity and node, so the cost ledger
  // can split P&L per opportunity and per cost kind (v4 Phase 5).
  const base = (runId: string, nodeRef?: string): BatchEnv => ({
    storage: d.storage,
    ctx: d.ctx,
    now: d.now,
    synthetic: d.synthetic,
    lane: d.lane,
    run_id: runId,
    meter: {
      task_id: d.task.task_id,
      playbook: d.task.playbook,
      revenue_path: d.task.revenue_path,
      opportunity_id: opportunityOfTask(d.task),
      ...(nodeRef ? { node_id: nodeRef } : {}),
      ...(d.meter ?? {}),
    },
  });
  const result = <O>(
    r: NodeResult<O>,
    onDone: (o: O) => Record<string, unknown>,
    onFailed?: (failure: string, detail: string) => Record<string, unknown> | null,
  ): NodeOutcome => {
    if (r.status === "waiting") return { status: "waiting", kind: "model_batch", item: r.on };
    if (r.status === "failed" && r.failure === "rate_limited")
      return { status: "waiting", kind: "rate_limit", item: r.detail };
    if (r.status === "failed") {
      const w = onFailed?.(r.failure, r.detail);
      if (w) return { status: "done", writes: w, costGbp: r.cost_gbp };
      throw new BindingError(`${r.failure}: ${r.detail}`);
    }
    return { status: "done", writes: onDone(r.output), costGbp: r.cost_gbp };
  };

  return {
    async run(c: NodeContext): Promise<NodeOutcome> {
      const n = c.node;
      const i = c.inputs as Record<string, unknown>;
      const cfg = (n.config ?? {}) as Record<string, unknown>;
      const env = base(c.runId, n.ref);
      const draft = i.draft as EmailDraft | undefined;
      const recipient = i.recipient as Recipient | undefined;
      const touch = i.touch as TouchInput | undefined;
      if (n.kind === "approval") return { status: "waiting", kind: "gate", item: i };
      if (n.kind === "function") {
        if (!recipient || !touch) throw new BindingError(`${n.id} needs recipient and touch`);
        const at = d.now().toISOString();
        // The hard gate (PLAN-outbound.md §7): only a business Archie allocated to THIS campaign, in a
        // state that allows writing to it. It runs first, so nothing is briefed or drafted otherwise;
        // send@1 checks the allocation again (action send) at send time.
        if (n.ref === "allocation_gate")
          return {
            status: "done",
            writes: {
              outreach_allowed: (
                await checkAllocation(d.storage, {
                  business_id: touch.business_id,
                  opportunity_id: touch.opportunity_id,
                  action: "write",
                })
              ).allowed,
            },
          };
        if (n.ref === "suppression_check")
          return {
            status: "done",
            writes: {
              outreach_allowed:
                (await isSuppressed(
                  d.storage,
                  { email: recipient.email, business_id: touch.business_id },
                  at,
                )) === null,
            },
          };
        if (n.ref === "contact_cooldown")
          return {
            status: "done",
            writes: {
              outreach_allowed:
                (await contactBlock(d.storage, d.cfg, entityOf(touch.business_id), {
                  now: d.now(),
                  // This touch's own task isn't "another draft in progress" (v4 Phase 4b fix).
                  taskId: d.task.task_id,
                  threadId: `opportunity:${touch.touch_id}`,
                })) === null,
            },
          };
        throw new BindingError(`function ${n.ref} isn't bound for opportunity graphs`);
      }
      if (n.kind !== "subgraph") throw new BindingError(`${n.kind} nodes aren't bound here`);
      switch (n.ref) {
        case "detect_signal@1":
          return result(
            await detectSignal(
              {
                signal_id: String(cfg.signal_id),
                entities: [entityOf(String(i.business_id))],
                as_of: String(i.as_of),
                ...(typeof cfg.min_confidence === "number"
                  ? { min_confidence: cfg.min_confidence }
                  : {}),
              },
              env,
            ),
            (o) => {
              const s = o.signals[0];
              // A hit: the signal was computed from confident facts and isn't at its floor.
              return { signal_hit: !!s && s.normalised > 0, signal_facts: s?.fact_ids ?? [] };
            },
          );
        case "brief@1":
          return result(
            await briefNode({ business_id: String(i.business_id), as_of: String(i.as_of) }, env),
            (o) => ({ company_brief: o.company_brief }),
          );
        case "write_message@1":
          return result(
            await writeMessageNode(
              {
                company_brief: i.company_brief as CompanyBrief,
                offer: String(i.offer),
                template: String(i.template),
                arm: String(i.arm),
              },
              env,
            ),
            (o) => ({ draft: o.draft }),
          );
        case "verify@1": {
          const brief = i.company_brief as CompanyBrief;
          if (!draft) throw new BindingError("verify needs a draft");
          return result(
            await verifyNode(
              {
                text: `${draft.subject}\n\n${draft.body}`,
                facts: brief.facts.map((f) => ({
                  fact_id: f.fact_id,
                  statement: f.statement,
                  key: f.key,
                })),
                ignore: [brief.company_name, brief.company_name.replace(/ (LIMITED|LTD)$/i, "")],
              },
              env,
            ),
            (o) => ({ verified: true, verify_report: o }),
            // A rejected draft is a recorded "no", never an exception: the run stops at check.
            (failure, detail) =>
              failure === "unsupported_claim"
                ? { verified: false, verify_report: { failure, detail } }
                : null,
          );
        }
        case "comply@1": {
          if (!draft || !recipient || !touch)
            throw new BindingError("comply needs draft, recipient, touch");
          return result(
            await complyNode(
              complyInputFor(d, {
                draft,
                recipient,
                touch,
                brief: i.company_brief as CompanyBrief | undefined,
              }),
              env,
            ),
            (o) => ({ send_allowed: o.allow, comply_report: o }),
          );
        }
        case "send@1": {
          if (!draft || !recipient || !touch)
            throw new BindingError("send needs draft, recipient, touch");
          const report = i.comply_report as { pack: string; basis: string | null };
          const sendEnv: SendEnv = { ...env, tools: d.tools, task: d.task };
          return result(
            await sendNode(
              {
                touch: {
                  ...touch,
                  node_run_id: c.runId,
                  contact_id: touch.contact_id ?? null,
                  basis: (report.basis ?? "corporate_b2b") as "corporate_b2b",
                  compliance_pack: report.pack,
                },
                recipient: recipient.email,
                send_args: {
                  thread_id: `opportunity:${touch.touch_id}`,
                  attempt: 1,
                  entity_id: entityOf(touch.business_id),
                  contact_source: recipient.contact_source.source_id,
                  company_type: recipient.company_type,
                  company_domain: recipient.company_domain,
                  subject: draft.subject,
                  body: draft.body,
                },
              },
              sendEnv,
            ),
            (o) => ({ delivery: o }),
            // Refused at send time (suppressed since comply, a paused inbox): recorded, never retried.
            (failure, detail) =>
              failure === "suppressed_at_send" || failure === "breaker_tripped"
                ? { delivery: { sent: false, failure, detail } }
                : null,
          );
        }
      }
      throw new BindingError(`no binding for ${n.ref}`);
    },
  };
}

/**
 * Runs a compiled opportunity graph until it finishes, stops, or waits on Archie. A node waiting for its
 * model batch is resumed after a batch tick (at most `maxBatchRounds` times; then the run stays waiting
 * and the scheduled batch job picks it up later).
 */
export async function driveOpportunityRun(
  compiled: CompiledGraph,
  bindings: Bindings,
  state: RunState,
  o: {
    storage: Storage;
    batch: BatchModelPort | null;
    maxBatchRounds?: number;
    /** Review fix 1+2: the caller's spend gateway; absent, runModelBatches makes one (items still hold). */
    gateway?: SpendGateway;
  },
  resume?: Parameters<typeof runGraph>[3],
): Promise<RunState> {
  let s = await runGraph(compiled, bindings, state, resume);
  let rounds = 0;
  while (s.status === "waiting" && s.waitingItem === "event:model_batch" && o.batch) {
    if (rounds++ >= (o.maxBatchRounds ?? 5)) break;
    await runModelBatches(o.storage, o.batch, o.gateway ? { gateway: o.gateway } : {});
    const node = compiled.spec.nodes.find((n) => n.id === s.waitingOn);
    if (!node) break;
    const out = await bindings.run({
      runId: s.runId,
      node,
      iteration: s.iterations[node.id] ?? 0,
      inputs: Object.fromEntries(node.reads.map((k) => [k, s.values[k]])),
      compiled,
    });
    if (out.status === "waiting") continue;
    s = await runGraph(compiled, bindings, s, { nodeId: node.id, outcome: out });
  }
  return s;
}
