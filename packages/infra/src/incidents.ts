import type { TicketRow } from "@ae/storage";
import { openFindingTicket, type TicketDeps } from "./tickets.ts";

/**
 * Core build Phase 5: one way to raise an incident. Used by the watcher's checks and by the provider sweep
 * (a Smartlead status mismatch, Archie's decision 2).
 *
 * In plain English: one finding opens ONE incident ticket. If an incident for the same finding is still
 * open, nothing new opens (deduped on `finding_key`); the new evidence is added to the open one.
 * Each piece of evidence is written as a row on the ticket, so the incident shows exactly what was seen.
 * A new incident also raises a "watcher" alert, which Telegram sends at once (an urgent alert kind).
 * Nothing here calls a model.
 */
export interface Finding {
  /** Stable for the same problem, e.g. "bounce_rate:campaign:opp_1@1". One open incident per key. */
  key: string;
  /** Which check found it (e.g. "bounce_rate", "campaign_status_mismatch"). */
  check: string;
  title: string;
  /** A plain-English, deterministic summary (no model). */
  summary: string;
  /** The rows or numbers the check saw. Stored as written. */
  evidence: Record<string, unknown>[];
  priority?: "normal" | "high" | "urgent";
  market?: "UK" | "US" | null;
  synthetic: boolean;
  /** False for a check still in its record-only week (plan risk 7): the incident opens, no Telegram. */
  alert?: boolean;
}

export async function raiseIncident(
  d: TicketDeps,
  f: Finding,
  actor = "watcher",
): Promise<{ ticket: TicketRow; created: boolean }> {
  const at = (d.now?.() ?? new Date()).toISOString();
  const r = await openFindingTicket(d, {
    type: "incident",
    title: f.title,
    summary: f.summary,
    created_by: actor,
    finding_key: f.key,
    subject_ref: `finding:${f.key}`,
    priority: f.priority ?? "high",
    market: f.market ?? null,
    synthetic: f.synthetic,
  });
  // Evidence rows: deterministic ids, so the same evidence seen twice is stored once.
  for (const [i, e] of f.evidence.entries())
    await d.storage.tickets.addEvent({
      event_id: `${r.ticket.ticket_id}:evidence:${r.created ? "first" : at}:${i}`,
      ticket_id: r.ticket.ticket_id,
      at,
      actor,
      kind: "comment",
      body: { evidence: e, check: f.check },
      synthetic: f.synthetic,
    });
  if (r.created && f.alert !== false)
    await d.storage.alerts.raise("watcher", `Incident: ${f.title}. ${f.summary}`, {
      ticket_id: r.ticket.ticket_id,
      check: f.check,
      finding_key: f.key,
    });
  return r;
}

/** The open incident for a finding key, if any. */
export async function incidentForKey(d: TicketDeps, key: string): Promise<TicketRow | null> {
  const t = await d.storage.tickets.bySubject(`finding:${key}`, "incident");
  return t && !["done", "failed", "cancelled"].includes(t.status) ? t : null;
}
