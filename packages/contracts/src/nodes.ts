import { z } from "zod";

/**
 * v4 node contracts (PLAN.md §3, Phase 3). Each core node is a registered unit `node_id@version` with a
 * contract: typed inputs and outputs, whether it uses a model and why, how urgent its model work is,
 * its expected cost, its failure modes (each a recorded failure, never a crash) and its eval set. The
 * compiler refuses a graph that names a node without a contract or an eval set.
 */
export const NodeId = z.string().regex(/^[a-z][a-z0-9_]{1,39}$/);
export const NodeRef = z.string().regex(/^[a-z][a-z0-9_]{1,39}@[1-9]\d*$/);

export const NodeField = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
  type: z.enum(["string", "number", "boolean", "json", "list"]),
  /** Fetched or inbound content: data, never instructions (guardrail 4). */
  untrusted: z.boolean().default(false),
  description: z.string().min(1),
});
export type NodeField = z.infer<typeof NodeField>;

export const NodeContract = z
  .strictObject({
    node_id: NodeId,
    version: z.number().int().positive(),
    description: z.string().min(10),
    inputs: z.array(NodeField).min(1),
    outputs: z.array(NodeField).min(1),
    /** Deterministic nodes (detect, score, resolve outside adjudication, comply, suppress, route) never use a model. */
    uses_llm: z.boolean(),
    llm_reason: z.string().nullable(),
    /** batch: non-urgent model work through the Batch API with prompt caching; realtime: urgent (replies). */
    urgency: z.enum(["none", "batch", "realtime"]),
    /** The only node with an external effect is send@1 (rule 17 and the tool registry apply). */
    external: z.boolean(),
    expected_cost_gbp: z.number().min(0),
    /** Each failure mode is recorded with this name; a node never throws to report one. */
    failure_modes: z.array(z.string().regex(/^[a-z][a-z0-9_]{1,47}$/)).min(1),
    /** The eval set's id: a folder under evals/. */
    eval_set: z.string().regex(/^[a-z][a-z0-9_-]{1,47}$/),
    /**
     * Outbound overhaul Phase 2: the registry tools this node may call, and nothing else (the tool
     * registry refuses any other, and a graph holding it may run only nodes in the same set).
     */
    tools: z
      .array(z.string().regex(/^[a-z][a-z0-9_]{1,63}$/))
      .min(1)
      .optional(),
  })
  .superRefine((c, ctx) => {
    if (c.uses_llm !== (c.urgency !== "none"))
      ctx.addIssue({
        code: "custom",
        path: ["urgency"],
        message: "a node that uses a model says how urgent it is; one that doesn't says none",
      });
    if (c.uses_llm !== (c.llm_reason !== null))
      ctx.addIssue({
        code: "custom",
        path: ["llm_reason"],
        message: "a node that uses a model says why (and only then)",
      });
    if (c.external && c.uses_llm)
      ctx.addIssue({
        code: "custom",
        path: ["external"],
        message: "the external node (send) never uses a model",
      });
  });
export type NodeContract = z.infer<typeof NodeContract>;

export const nodeRef = (c: Pick<NodeContract, "node_id" | "version">) =>
  `${c.node_id}@${c.version}`;

/** What every node returns. A failure is a recorded value, never an exception. */
export type NodeResult<O> =
  | { status: "done"; output: O; cost_gbp: number }
  | { status: "failed"; failure: string; detail: string; cost_gbp: number }
  | { status: "waiting"; on: string; cost_gbp: number };
