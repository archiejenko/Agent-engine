import type { Storage } from "@ae/storage";

/**
 * Core build Phase 5: the fixer's CLOSED list of fixes. Read-only to agents (rule 14, CODEOWNERS).
 *
 * In plain English: when the watcher finds one of a few known problems, the fixer may do exactly ONE of
 * these small things. Every one of them only STOPS something (pauses a campaign, an inbox or the task
 * queue); none of them can start, send, spend, raise, approve or decide anything. Archie undoes a fix
 * from the dashboard (resume), never the fixer. Each fix reports the state before and after, which is
 * written on the fix ticket as a `fix_action` event.
 *
 * This file must not import anything that sends, approves, decides, raises a budget or tier, or flips
 * a kill switch (architecture test). It writes only through the storage calls named below.
 */
export interface FixTarget {
  /** "<opportunity_id>@<version>" for a campaign. */
  opportunity?: string | null;
  inbox_id?: string | null;
  domain?: string | null;
}
export interface FixResult {
  action: string;
  before: unknown;
  after: unknown;
}
export interface FixAction {
  id: string;
  /** What it does, in plain English (shown on the fix ticket). */
  describe: string;
  run(storage: Storage, target: FixTarget): Promise<FixResult>;
  /** Whether the state this fix leaves is still in place (read-only). A fix that holds isn't re-run. */
  holds(storage: Storage, target: FixTarget): Promise<boolean>;
  /**
   * A wide fix stops more than one campaign or inbox (the whole queue, every inbox on a domain).
   * Archie (2026-12-13): a wide fix sends him an urgent Telegram alert at once, every time, even
   * while its check is still in its record-only week.
   */
  wide?: boolean;
}

/** The task queue's pause flag (the same key infra's controls use). Pausing only; never un-pausing. */
const QUEUE_PAUSED = "queue:paused";

export const FIXES: Readonly<Record<string, FixAction>> = {
  pause_campaign: {
    id: "pause_campaign",
    describe: "Pause the campaign (opportunity) so nothing more sends from it.",
    async run(storage, t) {
      const [id, v] = String(t.opportunity ?? "").split("@") as [string, string | undefined];
      if (!id || !v) throw new Error("pause_campaign needs an opportunity id@version");
      const before = (await storage.portfolio.opportunities.get(id, Number(v)))?.status ?? null;
      if (before === null) throw new Error(`no opportunity ${t.opportunity}`);
      if (before !== "paused")
        await storage.portfolio.opportunities.setStatus(id, Number(v), "paused");
      const after = (await storage.portfolio.opportunities.get(id, Number(v)))?.status ?? null;
      return { action: "pause_campaign", before: { status: before }, after: { status: after } };
    },
    async holds(storage, t) {
      const [id, v] = String(t.opportunity ?? "").split("@");
      return (await storage.portfolio.opportunities.get(id ?? "", Number(v)))?.status === "paused";
    },
  },
  pause_inbox: {
    id: "pause_inbox",
    describe: "Pause the sending inbox (daily limit 0) so nothing sends from it.",
    async run(storage, t) {
      const list = await storage.guardrails.inboxes.list();
      const i = list.find((x) => x.inbox_id === t.inbox_id);
      if (!i) throw new Error(`no inbox ${t.inbox_id}`);
      if (i.health !== "paused")
        await storage.guardrails.inboxes.setHealth(i.inbox_id, "paused", 0);
      const a = (await storage.guardrails.inboxes.list()).find((x) => x.inbox_id === t.inbox_id);
      return {
        action: "pause_inbox",
        before: { health: i.health, daily_limit: i.daily_limit },
        after: { health: a?.health, daily_limit: a?.daily_limit },
      };
    },
    async holds(storage, t) {
      const i = (await storage.guardrails.inboxes.list()).find((x) => x.inbox_id === t.inbox_id);
      return i?.health === "paused";
    },
  },
  pause_domain_inboxes: {
    id: "pause_domain_inboxes",
    describe: "Pause every inbox on the sending domain.",
    wide: true,
    async run(storage, t) {
      const list = (await storage.guardrails.inboxes.list()).filter((x) => x.domain === t.domain);
      if (!list.length) throw new Error(`no inbox on ${t.domain}`);
      for (const i of list)
        if (i.health !== "paused")
          await storage.guardrails.inboxes.setHealth(i.inbox_id, "paused", 0);
      const after = (await storage.guardrails.inboxes.list()).filter((x) => x.domain === t.domain);
      return {
        action: "pause_domain_inboxes",
        before: list.map((i) => ({ inbox_id: i.inbox_id, health: i.health })),
        after: after.map((i) => ({ inbox_id: i.inbox_id, health: i.health })),
      };
    },
    async holds(storage, t) {
      const list = (await storage.guardrails.inboxes.list()).filter((x) => x.domain === t.domain);
      return list.length > 0 && list.every((i) => i.health === "paused");
    },
  },
  pause_queue: {
    id: "pause_queue",
    describe: "Pause the task queue so no new paid work starts (Archie resumes it).",
    wide: true,
    async run(storage) {
      const before = (await storage.controls.get<boolean>(QUEUE_PAUSED)) ?? false;
      if (!before) await storage.controls.set(QUEUE_PAUSED, true, "fixer");
      const after = (await storage.controls.get<boolean>(QUEUE_PAUSED)) ?? false;
      return {
        action: "pause_queue",
        before: { queue_paused: before },
        after: { queue_paused: after },
      };
    },
    async holds(storage) {
      return (await storage.controls.get<boolean>(QUEUE_PAUSED)) === true;
    },
  },
};

/**
 * Which fix each check may use. A check not listed here is never fixed automatically: it escalates to
 * Archie (Telegram) with no action.
 */
export const FIX_FOR_CHECK: Readonly<Record<string, keyof typeof FIXES>> = {
  bounce_rate: "pause_campaign",
  bounce_inbox: "pause_inbox",
  opt_out_spike: "pause_campaign",
  complaint_rate: "pause_domain_inboxes",
  spend_velocity: "pause_queue",
};

export function fixForCheck(check: string): FixAction | null {
  const id = FIX_FOR_CHECK[check];
  return id ? (FIXES[id] ?? null) : null;
}
