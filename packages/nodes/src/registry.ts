import type { NodeResult } from "@ae/contracts";
import { NODE_CATALOGUE } from "@ae/graph";
import { adjudicateNode } from "./adjudicate.ts";
import { briefNode } from "./brief.ts";
import { complyNode } from "./comply.ts";
import { contactsFindNode, verifyEmailNode } from "./contacts.ts";
import { detectSignal } from "./detect-signal.ts";
import { enrichNode } from "./enrich.ts";
import { handleReplyNode } from "./handle-reply.ts";
import { icpResearchNode } from "./icp-research.ts";
import { listBuildNode } from "./list-build.ts";
import { mapCellNode } from "./map-cell.ts";
import { measureNode } from "./measure.ts";
import { nextBestOfferNode } from "./next-best-offer.ts";
import { planGenerateNode } from "./plan-generate.ts";
import { answerReplyNode } from "./reply-agent.ts";
import { reportNode } from "./report.ts";
import { resolveEntityNode } from "./resolve.ts";
import { sendNode } from "./send.ts";
import { verifyNode } from "./verify.ts";
import { writeMessageNode } from "./write-message.ts";

/**
 * The implementation behind each catalogued node (v4 Phase 3). `env` says what the node may hold:
 * deterministic nodes get no model; batch nodes reach the model only through the model-jobs queue;
 * handle_reply alone gets a real-time model; send alone gets the tool registry.
 */
/**
 * `tools`: contacts_find, verify_email and report (outbound Phase 5): the tool registry for their own
 * per-business tools (each call carries its allocation) and a page fetcher, and no model.
 */
/** `map`: map_cell's env, the tool registry (for its four mapping tools only) and no model. */
/**
 * `grounded`: the Gemini port with Google grounding and a page fetcher (outbound Phase 4, decision D3),
 * and no tool registry. Only the nodes in GROUNDED_NODES may hold it.
 */
export type NodeEnvKind =
  | "deterministic"
  | "batch"
  | "enrich"
  | "realtime"
  | "send"
  | "map"
  | "grounded"
  | "tools";

/** Decision D3: Gemini runs icp_research and list_build only. */
export const GROUNDED_NODES = ["icp_research", "list_build"] as const;
// biome-ignore lint/suspicious/noExplicitAny: each node checks its own input type.
type Run = (input: any, env: any) => Promise<NodeResult<unknown>>;

export const NODE_IMPLS: Record<string, { env: NodeEnvKind; run: Run }> = {
  "detect_signal@1": { env: "deterministic", run: detectSignal },
  "resolve_entity@1": { env: "deterministic", run: resolveEntityNode },
  "comply@1": { env: "deterministic", run: complyNode },
  "measure@1": { env: "deterministic", run: measureNode },
  "send@1": { env: "send", run: sendNode },
  "resolve_adjudicate@1": { env: "batch", run: adjudicateNode },
  "brief@1": { env: "batch", run: briefNode },
  "verify@1": { env: "batch", run: verifyNode },
  "write_message@1": { env: "batch", run: writeMessageNode },
  "enrich@1": { env: "enrich", run: enrichNode },
  "handle_reply@1": { env: "realtime", run: handleReplyNode },
  "answer_reply@1": { env: "realtime", run: answerReplyNode },
  "map_cell@1": { env: "map", run: mapCellNode },
  "plan_generate@1": { env: "deterministic", run: planGenerateNode },
  "icp_research@1": { env: "grounded", run: icpResearchNode },
  "list_build@1": { env: "grounded", run: listBuildNode },
  "contacts_find@1": { env: "tools", run: contactsFindNode },
  "verify_email@1": { env: "tools", run: verifyEmailNode },
  "report@1": { env: "tools", run: reportNode },
  "next_best_offer@1": { env: "deterministic", run: nextBestOfferNode },
};

/** Every catalogued node has an implementation whose env matches its contract. */
export function implProblems(): string[] {
  const out: string[] = [];
  for (const c of NODE_CATALOGUE) {
    const ref = `${c.node_id}@${c.version}`;
    const impl = NODE_IMPLS[ref];
    if (!impl) out.push(`${ref} has no implementation`);
    else if (
      (impl.env === "grounded") !==
      (GROUNDED_NODES as readonly string[]).includes(c.node_id)
    )
      out.push(`${ref}: only ${GROUNDED_NODES.join(" and ")} run on the grounded (Gemini) env`);
    else if (impl.env === "grounded" && !c.uses_llm)
      out.push(`${ref} is deterministic but its env (grounded) can reach a model`);
    else if (impl.env === "grounded") continue;
    else if (!c.uses_llm && !["deterministic", "send", "map", "tools"].includes(impl.env))
      out.push(`${ref} is deterministic but its env (${impl.env}) can reach a model`);
    else if (c.urgency === "batch" && !["batch", "enrich"].includes(impl.env))
      out.push(`${ref} is batched but its env is ${impl.env}`);
    else if (c.urgency === "realtime" && impl.env !== "realtime")
      out.push(`${ref} is real-time but its env is ${impl.env}`);
  }
  for (const ref of Object.keys(NODE_IMPLS))
    if (!NODE_CATALOGUE.some((c) => `${c.node_id}@${c.version}` === ref))
      out.push(`${ref} isn't catalogued`);
  return out;
}
