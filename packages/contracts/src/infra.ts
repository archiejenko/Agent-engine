import { z } from "zod";
import { Gbp, IsoDateTime, Lane, Slug, Uuid } from "./common.ts";

export const RevenuePath = z.enum([
  "sme_outreach",
  "x402_check",
  "monitoring",
  "human_check",
  "agent_house",
  "ma_brief",
  "internal",
]);
export type RevenuePath = z.infer<typeof RevenuePath>;

/** L0 draft only · L1 act after per-item approval · L2 act within limits, sampled review · L3 automatic */
export const Autonomy = z.enum(["L0", "L1", "L2", "L3"]);
export type Autonomy = z.infer<typeof Autonomy>;

export const TaskStatus = z.enum([
  "queued",
  "running",
  "awaiting_approval",
  "done",
  "failed",
  "cancelled",
]);

export const Task = z.object({
  task_id: Uuid,
  idempotency_key: z.string().min(1).max(200),
  playbook: Slug,
  playbook_version: z.number().int().positive(),
  revenue_path: RevenuePath,
  source_ref: z.string().min(1),
  lane: Lane,
  autonomy: Autonomy,
  status: TaskStatus,
  budget_gbp: Gbp,
  revenue_gbp: Gbp,
  cost_gbp: Gbp,
});
export type Task = z.infer<typeof Task>;

/** What a trigger passes to createTask(). The rest is filled from the playbook. */
export const TaskInput = Task.pick({
  idempotency_key: true,
  playbook: true,
  revenue_path: true,
  source_ref: true,
  lane: true,
});
export type TaskInput = z.infer<typeof TaskInput>;

export const Role = z.enum(["researcher", "writer", "checker", "operator"]);
export type Role = z.infer<typeof Role>;

export const RoleStep = z.object({
  id: Slug,
  role: Role,
  tools: z.array(Slug),
  output: Slug,
});
export const GateStep = z.object({ id: Slug, gate: z.literal("archie") });
export const PlaybookStep = z.union([RoleStep, GateStep]);

/** Front matter of playbooks/<name>/SKILL.md */
export const PlaybookSpec = z
  .object({
    playbook: Slug,
    version: z.number().int().positive(),
    revenue_path: RevenuePath,
    autonomy: Autonomy,
    budget_gbp: z.number().positive(),
    steps: z.array(PlaybookStep).min(1),
    done_when: z.string().min(1),
  })
  .superRefine((p, ctx) => {
    const ids = p.steps.map((s) => s.id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: "custom", path: ["steps"], message: "step ids must be unique" });
    }
    const hasGate = p.steps.some((s) => "gate" in s);
    if ((p.autonomy === "L0" || p.autonomy === "L1") && !hasGate) {
      ctx.addIssue({
        code: "custom",
        path: ["steps"],
        message: "L0 and L1 playbooks must include an approval gate",
      });
    }
  });
export type PlaybookSpec = z.infer<typeof PlaybookSpec>;

/**
 * Tool registry entry. Guardrails enforced here at the contract level:
 * - external tools (act outside / serve a customer) can never run in the licensed lane (guardrail 1)
 * - external tools can only be called by the operator role (guardrail 4)
 */
/**
 * Departments plan step 2: what a tool call does, for the proceed/block/defer policy
 * (`@ae/guardrails` actionPolicy). A tool with no `action` counts as `publish_external` (fail closed).
 */
export const ToolAction = z.enum([
  "read_internal",
  "write_internal",
  "draft",
  "send_reply_in_campaign",
  "send_campaign_email",
  "publish_external",
  "spend",
  "wallet_spend",
]);
export type ToolAction = z.infer<typeof ToolAction>;

export const ToolRegistration = z
  .object({
    name: Slug,
    description: z.string().min(1),
    allowed_lanes: z.array(Lane).min(1),
    external: z.boolean(),
    serves_customer: z.boolean(),
    allowed_roles: z.array(Role).min(1),
    rate_limit_per_min: z.number().int().positive(),
    cost_gbp_per_call: Gbp,
    /** v3 rule 20: API keys this tool needs, by catalogue name. Injected by the registry on live calls only. */
    keys: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/)).optional(),
    /**
     * Integrations I1: the tool costs money when it runs (a paid search, an Actor run, a payment), even if
     * it doesn't act on anyone. Rule 9 counts a spend as an external action, so a spending tool runs in
     * dry-run under the kill switches and in the sandbox, like an external one; unlike an external one, it
     * isn't limited to the operator role.
     */
    spends: z.boolean().optional(),
    /**
     * Integrations I1: the most one call can cost, for tools whose price varies (an Actor run, an x402
     * payment). The registry reserves this on the budget before the call and settles the real cost after.
     */
    max_cost_gbp: z.number().positive().optional(),
    /** Core build Phase 2: who is paid for this call (exa, treg, neverbounce…); "internal" when unset. */
    provider: z.string().min(1).max(40).optional(),
    /**
     * Outbound hard gate (PLAN-outbound.md §7): the action this tool performs on one business. The
     * registry refuses the call, dry run or not, unless that business holds a campaign allocation Archie
     * approved whose state allows the action.
     */
    requires_allocation: z
      .enum(["enrich", "report", "verify_email", "contacts_find", "write", "letter", "send"])
      .optional(),
    /** The argument naming the business (a CH number or business id), when the call carries one. */
    business_arg: z.string().min(1).optional(),
    /** Departments step 2: the action type the policy judges. Absent: `publish_external`. */
    action: ToolAction.optional(),
  })
  .superRefine((t, ctx) => {
    // Departments step 2: a tool can't declare itself internal while it can reach outside (it acts
    // externally, serves a customer or is handed keys), and a tool that spends must say it spends.
    const internal =
      t.action === "read_internal" || t.action === "write_internal" || t.action === "draft";
    if (internal && (t.external || t.serves_customer || (t.keys?.length ?? 0) > 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["action"],
        message:
          "a tool that acts externally, serves a customer or uses keys can't be typed internal",
      });
    }
    if (
      t.spends &&
      t.action !== undefined &&
      !t.external &&
      t.action !== "spend" &&
      t.action !== "wallet_spend"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["action"],
        message: "a tool that spends money and acts on no one must be typed spend or wallet_spend",
      });
    }
    if ((t.external || t.serves_customer) && t.allowed_lanes.includes("licensed")) {
      ctx.addIssue({
        code: "custom",
        path: ["allowed_lanes"],
        message: "external or customer-serving tools cannot allow the licensed lane",
      });
    }
    if (t.serves_customer && t.allowed_lanes.includes("paid_own_use")) {
      ctx.addIssue({
        code: "custom",
        path: ["allowed_lanes"],
        message:
          "customer-serving tools cannot allow the paid_own_use lane (bought for our own outreach, never resold)",
      });
    }
    if (t.max_cost_gbp !== undefined && t.spends !== true) {
      ctx.addIssue({
        code: "custom",
        path: ["max_cost_gbp"],
        message: "a tool with a variable cost spends money: set spends: true",
      });
    }
    if (t.max_cost_gbp !== undefined && t.max_cost_gbp < t.cost_gbp_per_call) {
      ctx.addIssue({
        code: "custom",
        path: ["max_cost_gbp"],
        message: "max_cost_gbp can't be below the usual cost per call",
      });
    }
    if (t.external && t.allowed_roles.some((r) => r !== "operator")) {
      ctx.addIssue({
        code: "custom",
        path: ["allowed_roles"],
        message: "only the operator role may call external tools",
      });
    }
  });
export type ToolRegistration = z.infer<typeof ToolRegistration>;

export const ToolCall = z.object({
  tool: Slug,
  args: z.json(),
  result: z.json(),
  blocked: z.boolean(),
  error: z.string().nullable(),
  /** Departments step 2: the action policy's verdict on this call (proceed / block / defer). */
  policy: z
    .object({
      verdict: z.enum(["proceed", "block", "defer"]),
      rule: z.string(),
      action: z.string(),
      approval_id: z.string().optional(),
      dry_run_continued: z.boolean().optional(),
    })
    .optional(),
});

export const RunLogEntry = z.object({
  task_id: Uuid,
  step_id: Slug,
  role: z.union([Role, z.literal("gate")]),
  model: z.string().nullable(),
  tool_calls: z.array(ToolCall),
  output: z.json(),
  check_result: z.object({ passed: z.boolean(), reasons: z.array(z.string()) }).nullable(),
  tokens: z.object({
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
  }),
  cost_gbp: Gbp,
  duration_ms: z.number().int().nonnegative(),
  timestamp: IsoDateTime,
  /** Set when the step ran as a node of a task graph (graph plan); null for the old runner. */
  graph_id: z.string().nullable().optional(),
  graph_version: z.number().int().positive().nullable().optional(),
  node_id: z.string().nullable().optional(),
});
export type RunLogEntry = z.infer<typeof RunLogEntry>;

export const Approval = z
  .object({
    task_id: Uuid,
    step_id: Slug,
    item_shown: z.json(),
    decision: z.enum(["approve", "edit", "reject"]),
    edited_text: z.string().min(1).nullable(),
    decided_at: IsoDateTime,
  })
  .superRefine((a, ctx) => {
    if (a.decision === "edit" && a.edited_text === null) {
      ctx.addIssue({
        code: "custom",
        path: ["edited_text"],
        message: "an edit needs the edited text",
      });
    }
    if (a.decision !== "edit" && a.edited_text !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["edited_text"],
        message: "edited_text is only for edit decisions",
      });
    }
  });
export type Approval = z.infer<typeof Approval>;
