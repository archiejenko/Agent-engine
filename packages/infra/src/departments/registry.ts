import { agentForPlaybook, loadAgentsConfig } from "@ae/config";
import {
  type Department,
  departmentForKind,
  departmentOfAgent,
  loadDepartments,
} from "@ae/config/departments";
import type { EventSource, Storage } from "@ae/storage";
import { recordEvent } from "./inbox.ts";

/** The bundled department specs, parsed once per isolate (parsing hashes each spec). */
let cached: Promise<Map<string, Department>> | null = null;
export function bundledDepartments(): Promise<Map<string, Department>> {
  cached ??= loadDepartments();
  return cached;
}

/**
 * Records an event for whichever department handles its kind (the specs' `handles`). Returns that
 * department, or null when no department takes this kind (nothing is recorded).
 */
export async function recordKindEvent(
  storage: Storage,
  e: {
    source: EventSource;
    source_id: string;
    kind: string;
    payload?: Record<string, unknown>;
    untrusted: boolean;
    ticket_id?: string | null;
    now: Date;
    synthetic?: boolean;
  },
  departments?: Map<string, Department>,
): Promise<{ department: string; inserted: boolean } | null> {
  const department = departmentForKind(departments ?? (await bundledDepartments()), e.kind);
  if (!department) return null;
  const { inserted } = await recordEvent(storage, { ...e, department });
  return { department, inserted };
}

/** The department that owns a task's work (its playbook → agent → department), or null. */
export function departmentOfPlaybook(
  depts: Map<string, Department>,
  playbook: string,
): Department | null {
  const agent = agentForPlaybook(loadAgentsConfig(), playbook);
  const name = agent ? departmentOfAgent(depts, agent.id) : null;
  return name ? (depts.get(name) ?? null) : null;
}
