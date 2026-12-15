import { agentForPlaybook, loadAgentsConfig } from "@ae/config";
import { type Department, departmentOfAgent } from "@ae/config/departments";
import type { Storage } from "@ae/storage";
import type { ToolRegistry } from "../tools.ts";
import { bundledDepartments } from "./registry.ts";
import { setFollowup } from "./timers.ts";

/**
 * Departments plan PR 3: tools for department work. Internal only (no external action, no spend), so they
 * run the same in dry run. A model never calls them itself (decision C): it returns a typed answer, and
 * code calls the tool through this registry.
 */
export const DEPARTMENT_TOOLS = ["set_followup"] as const;

/** The department that owns a task's work (its playbook → agent → department), or null. */
export function departmentOfPlaybook(
  depts: Map<string, Department>,
  playbook: string,
): Department | null {
  const agent = agentForPlaybook(loadAgentsConfig(), playbook);
  const name = agent ? departmentOfAgent(depts, agent.id) : null;
  return name ? (depts.get(name) ?? null) : null;
}

export function registerDepartmentTools(
  registry: ToolRegistry,
  deps: {
    storage: Storage;
    now?: () => Date;
    departments?: () => Promise<Map<string, Department>>;
  },
) {
  registry.register(
    {
      name: "set_followup",
      description:
        "Set a follow-up timer for this task: set_followup(due_at, reason). When it is due, the department's inbox gets an event.",
      allowed_lanes: ["open", "paid_own_use"],
      external: false,
      serves_customer: false,
      allowed_roles: ["researcher", "writer", "checker", "operator"],
      rate_limit_per_min: 60,
      cost_gbp_per_call: 0,
    },
    async (args, env) => {
      const a = (args ?? {}) as { due_at?: unknown; reason?: unknown };
      const depts = await (deps.departments ?? bundledDepartments)();
      const dept = departmentOfPlaybook(depts, env.task.playbook);
      if (!dept)
        throw new Error(`set_followup: playbook ${env.task.playbook} belongs to no department`);
      const t = await setFollowup(
        { storage: deps.storage, now: deps.now ?? (() => new Date()) },
        {
          department: dept,
          task_id: env.task.task_id,
          ticket_id: env.task.ticket_id,
          due_at: String(a.due_at ?? ""),
          reason: String(a.reason ?? ""),
          created_by: `task:${env.task.task_id}`,
          synthetic: env.task.synthetic,
        },
      );
      return { result: { timer_id: t.timer_id, due_at: t.due_at, department: t.department } };
    },
  );
}
