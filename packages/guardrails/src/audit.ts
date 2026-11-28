import type { AuditEntry } from "@ae/contracts";
import type { Storage } from "@ae/storage";

/**
 * The audit log (PLAN.md §6): what was sent or blocked, to whom (hashed: the plaintext stays in core), on
 * what basis, from which sources and facts, under which pack and guardrail bundle. Append-only.
 */
export async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function recordAudit(
  storage: Storage,
  e: Omit<AuditEntry, "audit_id" | "recipient_hash"> & { recipient: string | null },
): Promise<AuditEntry> {
  const { recipient, ...rest } = e;
  const entry: AuditEntry = {
    ...rest,
    audit_id: crypto.randomUUID(),
    recipient_hash: recipient ? await sha256Hex(recipient.trim().toLowerCase()) : null,
  };
  await storage.auditLog.append(entry);
  return entry;
}
