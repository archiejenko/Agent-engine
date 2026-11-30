import type { GuardrailsConfig } from "@ae/contracts";

/**
 * Deliverability limits per inbox (PLAN.md §9): start at ~10 a day, double every week while the inbox's
 * 7-day bounce and complaint rates stay healthy, never above the cap. An unhealthy or paused inbox
 * gets 0 (the bounce and complaint breakers say why).
 */
export function inboxDailyLimit(
  inbox: { warmup_started_at: string | null; health: "warming" | "ok" | "paused" },
  stats: { bounce_rate_7d: number; complaint_rate_7d: number },
  now: string,
  w: GuardrailsConfig["warmup"],
): number {
  if (inbox.health === "paused" || !inbox.warmup_started_at) return 0;
  if (
    stats.bounce_rate_7d >= w.healthy_bounce_max ||
    stats.complaint_rate_7d >= w.healthy_complaint_max
  )
    return 0;
  const days = Math.max(0, (Date.parse(now) - Date.parse(inbox.warmup_started_at)) / 86_400_000);
  const doublings = Math.floor(days / w.double_every_days);
  return Math.min(w.max_per_day, w.start_per_day * 2 ** doublings);
}

/** The inbox with the most room left today, or null when every inbox is at its limit. */
export function pickInbox<T extends { inbox_id: string; limit: number; sent_today: number }>(
  inboxes: T[],
): T | null {
  const open = inboxes.filter((i) => i.sent_today < i.limit);
  open.sort(
    (a, b) =>
      b.limit - b.sent_today - (a.limit - a.sent_today) || a.inbox_id.localeCompare(b.inbox_id),
  );
  return open[0] ?? null;
}
