import {
  loadDecisionsConfig,
  loadGuardrailsConfig,
  loadSmartleadConfig,
  SMARTLEAD_TRACKING_OFF,
  type SmartleadConfig,
} from "@ae/config";
import type { GuardrailsConfig, Market } from "@ae/contracts";
import {
  applyTrips,
  evaluateBreakers,
  type GuardEvent,
  inboxDailyLimit,
  isSuppressed,
  pickInbox,
  suppressRecipient,
} from "@ae/guardrails";
import { ToolBlockedError } from "@ae/infra";
import {
  type EmailSender,
  type InboundEmail,
  type Inbox,
  type OutboundEmail,
  type SmartleadApi,
  verifyStandardWebhook,
} from "@ae/ports";
import type { ProviderLeadRow, Storage } from "@ae/storage";
import { classifyByRules } from "./handle-reply.ts";

/**
 * Smartlead as the email provider (v4 Phase 3, integrations I3). It sits UNDER every existing check:
 * `send_email` has already passed `checkSend`, the cooldown, sender identity and placeholders before
 * anything here runs. What this module adds:
 * - one standing ONE-STEP campaign per inbox, tracking OFF, read back before use (never a sequence);
 * - the inbox is ours to pick (`pickInbox`) under the lower of our warm-up limit and Smartlead's;
 * - every lead handed over is recorded, so a suppression that lands while it's still queued pulls it
 *   (delete, else pause, else pause the whole campaign and ask Archie) before it can send;
 * - webhooks (signed, idempotent) feed sends, replies, bounces and unsubscribes back in;
 * - every suppression is also pushed to Smartlead's block list (ours stays the source of truth).
 * Dry runs never call Smartlead.
 */
export const PROVIDER = "smartlead";

export interface ProviderDeps {
  storage: Storage;
  /** Built with the injected key for a live call; absent on a dry run. */
  api: SmartleadApi | null;
  now: () => Date;
  synthetic: boolean;
  cfg?: SmartleadConfig;
  guardrails?: GuardrailsConfig;
}

export async function sha256Hex(text: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const recipientHash = (email: string) => sha256Hex(email.trim().toLowerCase());

/** Why a campaign must not be used, or null when it's one step with both tracking flags confirmed. */
export async function campaignProblem(
  api: SmartleadApi,
  campaignId: string,
): Promise<string | null> {
  const s = await api.campaignState(campaignId);
  if (s.steps !== 1) return `campaign ${campaignId} has ${s.steps} steps (one only)`;
  for (const flag of SMARTLEAD_TRACKING_OFF)
    if (!s.track_settings.includes(flag))
      return `campaign ${campaignId} doesn't have ${flag} (tracking must stay off)`;
  return null;
}

const verified = new Set<string>();
export const clearVerifiedCampaigns = () => verified.clear();

/**
 * The inbox's standing campaign: created once if missing (one step, tracking off, plain text, stop on
 * reply, our unsubscribe text, the inbox's account only), then READ BACK before first use in this isolate.
 * A campaign that reads back wrong is refused (nothing sends) and stays unused until it's fixed.
 */
export async function ensureCampaign(d: ProviderDeps, inboxId: string): Promise<string> {
  const api = d.api;
  if (!api) throw new ToolBlockedError("send_email", "no provider client on a live call");
  const cfg = d.cfg ?? loadSmartleadConfig();
  const p = await d.storage.inboxProviders.get(inboxId);
  if (!p?.account_id)
    throw new ToolBlockedError("send_email", `inbox ${inboxId} has no Smartlead account`);
  let campaignId = p.campaign_id;
  if (!campaignId) {
    const t = cfg.campaign_template;
    campaignId = await api.createCampaign(`engine-${inboxId}`);
    await api.updateSettings(campaignId, {
      track_settings: [...t.track_settings],
      stop_lead_settings: t.stop_lead_settings,
      send_as_plain_text: t.send_as_plain_text,
      unsubscribe_text: t.unsubscribe_text,
    });
    await api.saveOneStepSequence(campaignId, `{{${t.subject_field}}}`, `{{${t.body_field}}}`);
    await api.addEmailAccount(campaignId, p.account_id);
    await d.storage.inboxProviders.set(inboxId, {
      account_id: p.account_id,
      campaign_id: campaignId,
      daily_limit: p.daily_limit,
    });
    const problem = await campaignProblem(api, campaignId);
    if (problem) throw new ToolBlockedError("send_email", problem);
    await api.setCampaignStatus(campaignId, "START");
    verified.add(campaignId);
  }
  if (!verified.has(campaignId)) {
    const problem = await campaignProblem(api, campaignId);
    if (problem) throw new ToolBlockedError("send_email", problem);
    verified.add(campaignId);
  }
  return campaignId;
}

/** Each inbox's limit today: the LOWER of our warm-up limit and Smartlead's own; and what it's used. */
export async function inboxLimits(d: ProviderDeps, market: Market) {
  const w = (d.guardrails ?? loadGuardrailsConfig()).warmup;
  const now = d.now();
  const dayStart = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const out: { inbox_id: string; limit: number; sent_today: number }[] = [];
  for (const i of await d.storage.guardrails.inboxes.list(market)) {
    const ours = inboxDailyLimit(
      i,
      { bounce_rate_7d: 0, complaint_rate_7d: 0 },
      now.toISOString(),
      w,
    );
    const p = await d.storage.inboxProviders.get(i.inbox_id);
    const theirs = p?.daily_limit ?? Number.POSITIVE_INFINITY;
    out.push({
      inbox_id: i.inbox_id,
      limit: Math.min(ours, theirs, i.health === "paused" ? 0 : Number.POSITIVE_INFINITY),
      sent_today: await d.storage.providerLeads.countForInboxSince(i.inbox_id, dayStart),
    });
  }
  return out;
}

/**
 * The EmailSender behind `send_email`. A first touch adds one lead (subject and body as custom fields) to
 * the chosen inbox's one-step campaign; a follow-up replies in the earlier email's thread. Either way the
 * lead is recorded before the call reports success.
 */
export class SmartleadEmailSender implements EmailSender {
  readonly name = "smartlead";
  constructor(
    private readonly d: Omit<ProviderDeps, "api">,
    private readonly makeApi: (keys: Record<string, string>) => SmartleadApi,
    private readonly market: Market = "UK",
  ) {}

  async send(msg: OutboundEmail, dryRun: boolean, keys?: Record<string, string>) {
    if (dryRun) return { id: `dry-${crypto.randomUUID()}`, delivered: false };
    if (!keys?.SMARTLEAD_API_KEY)
      throw new ToolBlockedError("send_email", "no SMARTLEAD_API_KEY for a live send");
    const d: ProviderDeps = { ...this.d, api: this.makeApi(keys) };
    const api = d.api as SmartleadApi;
    const ref = msg.ref ?? crypto.randomUUID();
    const hash = await recipientHash(msg.to);
    // A follow-up: reply in the thread of the latest email this recipient got from us.
    const earlier = (await d.storage.providerLeads.byRecipient(PROVIDER, hash))
      .filter((l) => l.status === "sent" && l.email_stats_id)
      .at(-1);
    if (earlier && /#([2-9]|\d{2,})$/.test(ref)) {
      await api.replyInThread(earlier.campaign_id, {
        email_stats_id: earlier.email_stats_id as string,
        email_body: msg.body,
      });
      return { id: `smartlead-reply:${earlier.campaign_id}:${ref}`, delivered: true };
    }
    const inbox = pickInbox(await inboxLimits(d, this.market));
    if (!inbox) throw new ToolBlockedError("send_email", "every inbox is at its daily limit");
    const campaignId = await ensureCampaign(d, inbox.inbox_id);
    const cfg = d.cfg ?? loadSmartleadConfig();
    const added = await api.addLead(campaignId, {
      email: msg.to,
      custom_fields: {
        [cfg.campaign_template.subject_field]: msg.subject,
        [cfg.campaign_template.body_field]: msg.body,
      },
    });
    if (added.blocked)
      throw new ToolBlockedError(
        "send_email",
        "on Smartlead's own block or unsubscribe list (nothing queued)",
      );
    await d.storage.providerLeads.add({
      provider: PROVIDER,
      touch_id: ref,
      campaign_id: campaignId,
      lead_id: added.lead_id,
      inbox_id: inbox.inbox_id,
      recipient: msg.to,
      recipient_hash: hash,
      recipient_domain: msg.to.split("@")[1] ?? "",
      business_id: msg.business_id ?? null,
      status: "queued",
      synthetic: d.synthetic,
    });
    return { id: `smartlead:${campaignId}:${added.lead_id ?? ref}`, delivered: true };
  }
}

/**
 * Pulls every lead still queued at Smartlead that a suppression covers (Archie, 2026-12-01): delete it;
 * if that fails, pause it; if that fails too, pause the inbox's whole campaign and open ONE decision
 * (safe default: stay paused). Each pull is a recorded effect. A pulled lead ends `withdrawn`.
 */
export async function pullQueuedLeads(
  d: ProviderDeps,
  scope: { email?: string | null; domain?: string | null; business_id?: string | null },
  o: { dryRun: boolean },
) {
  const out = { withdrawn: 0, paused_campaigns: 0, unknown: 0 };
  const leads = await d.storage.providerLeads.queuedFor({
    recipient_hash: scope.email ? await recipientHash(scope.email) : null,
    domain: scope.domain ?? null,
    business_id: scope.business_id ?? null,
  });
  for (const l of leads) {
    const key = `pull:${PROVIDER}:${l.touch_id}`;
    if (!(await d.storage.effects.get(key)))
      await d.storage.effects.start({
        key,
        task_id: "provider",
        tool: "smartlead_pull",
        dry_run: o.dryRun,
        args: { touch_id: l.touch_id },
      });
    if (o.dryRun || !d.api || !l.lead_id) {
      // Nothing real was queued on a dry run; mark it withdrawn so it's never counted as sent.
      await d.storage.providerLeads.setStatus(PROVIDER, l.touch_id, "withdrawn");
      await d.storage.effects.finish(key, "done", { withdrawn: true, dry_run: o.dryRun });
      out.withdrawn++;
      continue;
    }
    let pulled = false;
    try {
      await d.api.deleteLead(l.campaign_id, l.lead_id);
      pulled = true;
    } catch {
      try {
        await d.api.pauseLead(l.campaign_id, l.lead_id);
        pulled = true;
      } catch {
        pulled = false;
      }
    }
    if (pulled) {
      await d.storage.providerLeads.setStatus(PROVIDER, l.touch_id, "withdrawn");
      await d.storage.effects.finish(key, "done", { withdrawn: true });
      out.withdrawn++;
      continue;
    }
    await pauseCampaignAndAsk(d, l);
    await d.storage.providerLeads.setStatus(PROVIDER, l.touch_id, "unknown");
    await d.storage.effects.finish(
      key,
      "unknown",
      null,
      "delete and pause both failed; campaign paused",
    );
    out.unknown++;
    out.paused_campaigns++;
  }
  return out;
}

async function pauseCampaignAndAsk(d: ProviderDeps, l: ProviderLeadRow) {
  try {
    await d.api?.setCampaignStatus(l.campaign_id, "PAUSED");
  } catch {
    // Still ask: the card says the campaign couldn't be paused either.
  }
  const ref = `provider_pull:${l.campaign_id}`;
  if (await d.storage.decisions.openFor("provider_pull_failed", ref)) return;
  const hours = loadDecisionsConfig().deadline_hours.provider_pull_failed ?? 24;
  const at = d.now().toISOString();
  await d.storage.decisions.open({
    type: "provider_pull_failed",
    source_ref: ref,
    summary: `A lead suppressed after it was queued at Smartlead couldn't be pulled (delete and pause both failed). The inbox's campaign ${l.campaign_id} is paused, so nothing sends until you check it in Smartlead.`,
    money_at_stake_gbp: 0,
    money_kind: "none",
    options: [
      {
        key: "stay_paused",
        label: "Keep the campaign paused",
        effect: "Nothing sends from this inbox until you check the lead in Smartlead.",
      },
    ],
    recommended: "stay_paused",
    safe_default: "stay_paused",
    deadline: new Date(Date.parse(at) + hours * 3_600_000).toISOString(),
    context: { campaign_id: l.campaign_id, touch_id: l.touch_id, inbox_id: l.inbox_id },
    synthetic: d.synthetic,
  });
}

/**
 * Suppress (our list, the source of truth), then pull any queued lead it covers, then push the address
 * to Smartlead's block list as a second lock. Every opt-out, unsubscribe and hard bounce goes through here.
 */
export async function suppressAndPull(
  d: ProviderDeps,
  r: {
    email: string;
    business_id: string | null;
    source: "opt_out" | "complaint" | "bounce";
    market: Market;
    reason: string;
  },
  o: { dryRun: boolean },
) {
  await suppressRecipient(d.storage, r);
  const pulled = await pullQueuedLeads(
    d,
    { email: r.email, business_id: r.source === "bounce" ? null : r.business_id },
    o,
  );
  const key = `block:${PROVIDER}:${await recipientHash(r.email)}`;
  if (!(await d.storage.effects.get(key))) {
    await d.storage.effects.start({
      key,
      task_id: "provider",
      tool: "smartlead_block",
      dry_run: o.dryRun,
      args: { recipient_hash: key.split(":").pop() },
    });
    if (o.dryRun || !d.api) await d.storage.effects.finish(key, "done", { dry_run: true });
    else
      try {
        await d.api.blockList([r.email.toLowerCase()]);
        await d.storage.effects.finish(key, "done", { blocked: true });
      } catch (e) {
        // Our list already holds it; a failed push is retried by the sweep, never an unblock.
        await d.storage.effects.finish(key, "not_happened", null, (e as Error).message);
      }
  }
  return pulled;
}

/** Safety net, every scheduled run: any queued lead now covered by the suppression list is pulled. */
export async function providerSweep(d: ProviderDeps, o: { dryRun: boolean }) {
  let pulled = 0;
  const at = d.now().toISOString();
  for (const l of await d.storage.providerLeads.queued(PROVIDER)) {
    if (await isSuppressed(d.storage, { email: l.recipient, business_id: l.business_id }, at)) {
      const r = await pullQueuedLeads(d, { email: l.recipient }, o);
      pulled += r.withdrawn + r.unknown;
    }
  }
  return { pulled };
}

/** A Smartlead webhook delivery, verified and handled once. The HTTP status tells Smartlead what to do. */
export async function handleSmartleadWebhook(
  d: ProviderDeps,
  req: { raw: string; id: string | null; timestamp: string | null; signature: string | null },
  secret: string | null,
  o: { dryRun: boolean; market?: Market },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const cfg = d.cfg ?? loadSmartleadConfig();
  if (!secret) return { status: 503, body: { error: "webhook_secret_not_set" } };
  const v = await verifyStandardWebhook(
    secret,
    { id: req.id, timestamp: req.timestamp, signature: req.signature },
    req.raw,
    Math.floor(d.now().getTime() / 1000),
    cfg.webhook.tolerance_seconds,
  );
  // 400 stops Smartlead retrying (help-centre article 470): right for forged or stale deliveries.
  if (v !== "ok") return { status: 400, body: { error: v } };
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(req.raw) as Record<string, unknown>;
  } catch {
    return { status: 400, body: { error: "not_json" } };
  }
  const kind = String(ev.event_type ?? "");
  if (!(cfg.webhook.events as string[]).includes(kind))
    return { status: 200, body: { ignored: kind } };
  const market = o.market ?? "UK";
  const lead = String(ev.to_email ?? ev.lead_email ?? "").toLowerCase();
  const leads = lead
    ? await d.storage.providerLeads.byRecipient(PROVIDER, await recipientHash(lead))
    : [];
  const latest = leads.at(-1);
  // Kept: a reply's payload (for the inbox) and a bounce's inbox (for that inbox's breaker).
  const keep =
    kind === "EMAIL_REPLY"
      ? ev
      : kind === "EMAIL_BOUNCE"
        ? { inbox_id: latest?.inbox_id ?? null }
        : null;
  const first = await d.storage.webhookEvents.firstSeen(PROVIDER, req.id as string, kind, keep);
  if (!first) return { status: 200, body: { replay: true } };
  switch (kind) {
    case "EMAIL_SENT": {
      const queued = leads
        .filter((l) => l.status === "queued" && String(l.campaign_id) === String(ev.campaign_id))
        .at(-1);
      if (queued)
        await d.storage.providerLeads.setStatus(PROVIDER, queued.touch_id, "sent", {
          email_stats_id: String(ev.message_id ?? "") || null,
        });
      return { status: 200, body: { handled: kind } };
    }
    case "EMAIL_REPLY": {
      // Stored above for the inbox (untrusted). An opt-out in the words is acted on at once, by rules.
      const cls = classifyByRules({
        message_id: req.id as string,
        touch_id: null,
        from: lead,
        subject: String(ev.subject ?? ""),
        body: String(ev.preview_text ?? ev.reply_body ?? ""),
        received_at: String(ev.time_replied ?? d.now().toISOString()),
      });
      if (cls === "opt_out")
        await suppressAndPull(
          d,
          {
            email: lead,
            business_id: latest?.business_id ?? null,
            source: "opt_out",
            market,
            reason: "replied asking not to be contacted",
          },
          o,
        );
      return { status: 200, body: { handled: kind, opt_out: cls === "opt_out" } };
    }
    case "LEAD_UNSUBSCRIBED":
      await suppressAndPull(
        d,
        {
          email: lead,
          business_id: latest?.business_id ?? null,
          source: "opt_out",
          market,
          reason: "unsubscribed in Smartlead",
        },
        o,
      );
      return { status: 200, body: { handled: kind } };
    case "EMAIL_BOUNCE": {
      await suppressAndPull(
        d,
        {
          email: lead,
          business_id: null,
          source: "bounce",
          market,
          reason: "hard bounce (Smartlead)",
        },
        o,
      );
      const tripped = latest?.inbox_id ? await bounceBreaker(d, latest.inbox_id, market) : 0;
      return { status: 200, body: { handled: kind, breaker_trips: tripped } };
    }
  }
  return { status: 200, body: { ignored: kind } };
}

/** Feeds this inbox's recent bounces to the breakers (more than 5 hard bounces an hour pauses it, one card). */
async function bounceBreaker(d: ProviderDeps, inboxId: string, market: Market) {
  const cfg = d.cfg ?? loadSmartleadConfig();
  const since = new Date(
    d.now().getTime() - cfg.bounce_breaker_window_hours * 3_600_000,
  ).toISOString();
  const bounces = (await d.storage.webhookEvents.since(PROVIDER, "EMAIL_BOUNCE", since)).filter(
    (b) => (b.payload as { inbox_id?: string | null } | null)?.inbox_id === inboxId,
  );
  // Per-inbox events only (the per-inbox-per-hour rule); the rate rule needs sends, which aren't fed here.
  const events: GuardEvent[] = bounces.map((b) => ({
    kind: "bounce",
    opportunity: "provider@1",
    inbox_id: inboxId,
    domain: "",
    hard: true,
    at: b.received_at,
  }));
  const trips = evaluateBreakers(events, d.now().toISOString()).filter(
    (t) => t.inbox_id === inboxId,
  );
  if (!trips.length) return 0;
  await applyTrips(d.storage, trips, {
    now: d.now().toISOString(),
    market,
    synthetic: d.synthetic,
  });
  return trips.length;
}

/** The Inbox port over stored reply webhooks, so the existing inbox processing runs unchanged. */
export class SmartleadInbox implements Inbox {
  constructor(private readonly storage: Storage) {}
  async poll(since: string): Promise<InboundEmail[]> {
    const out: InboundEmail[] = [];
    for (const e of await this.storage.webhookEvents.since(PROVIDER, "EMAIL_REPLY", since)) {
      const p = (e.payload ?? {}) as Record<string, unknown>;
      const from = String(p.to_email ?? "").toLowerCase();
      const original = from ? (await this.storage.outbox.forRecipient(from)).at(-1) : undefined;
      out.push({
        id: `smartlead:${e.event_id}`,
        from,
        to: String(p.from_email ?? ""),
        subject: String(p.subject ?? ""),
        body: String(p.preview_text ?? String(p.reply_body ?? "").replace(/<[^>]+>/g, " ")),
        received_at: e.received_at,
        in_reply_to: original?.id ?? null,
      });
    }
    return out;
  }
}
