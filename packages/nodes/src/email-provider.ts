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
  assertAgentMay,
  evaluateBreakers,
  type GuardEvent,
  inboxDailyLimit,
  isSuppressed,
  pickInbox,
} from "@ae/guardrails";
import { raiseIncident, type SuppressFn, ToolBlockedError } from "@ae/infra";
import {
  type EmailSender,
  type InboundEmail,
  type Inbox,
  type OutboundEmail,
  type SmartleadApi,
  type SmartleadCampaignState,
  verifyStandardWebhook,
} from "@ae/ports";
import type { ProviderCampaignRow, ProviderLeadRow, Storage } from "@ae/storage";
import { classifyByRules, countsAsComplaint } from "./handle-reply.ts";
import { realEvalProblem } from "./real-evals.ts";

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

/** Why a campaign (as read back) must not be used, or null when it's one step with tracking off. */
export function stateProblem(
  s: SmartleadCampaignState,
  campaignId: string,
  /** Before a send, a paused or stopped campaign is refused too (it was paused for a reason). */
  o: { forSend?: boolean } = {},
): string | null {
  if (o.forSend && ["PAUSED", "STOPPED", "COMPLETED", "ARCHIVED", "DRAFTED"].includes(s.status))
    return `campaign ${campaignId} is ${s.status.toLowerCase()}`;
  if (s.steps !== 1) return `campaign ${campaignId} has ${s.steps} steps (one only)`;
  for (const flag of SMARTLEAD_TRACKING_OFF)
    if (!s.track_settings.includes(flag))
      return `campaign ${campaignId} doesn't have ${flag} (tracking must stay off)`;
  return null;
}

/** Why a campaign must not be used, or null when it's one step with both tracking flags confirmed. */
export async function campaignProblem(
  api: SmartleadApi,
  campaignId: string,
  o: { forSend?: boolean } = {},
): Promise<string | null> {
  return stateProblem(await api.campaignState(campaignId), campaignId, o);
}

const verified = new Set<string>();
export const clearVerifiedCampaigns = () => verified.clear();

/**
 * Archie's decision 2 (2026-12-13): every new Smartlead campaign is created PAUSED, and the ONLY thing
 * that may start one is Archie's dashboard launch approval (a `provider_campaign_launch` card; Telegram
 * can't approve it, telegram.json). Before it starts, the provider sweep re-runs `launchChecks` (sequence
 * copy, sending inbox, tracking off, daily limit) and those are what the launch card shows.
 */
export const LAUNCH_DECISION = "provider_campaign_launch";
export const launchRef = (campaignId: string) => `provider_launch:${campaignId}`;
/** Smartlead statuses that mean "not sending". Anything else counts as sending (fail closed). */
const NOT_SENDING = new Set(["DRAFTED", "PAUSED", "STOPPED", "COMPLETED", "ARCHIVED"]);
const isSending = (status: string) => !NOT_SENDING.has(status.toUpperCase());

export interface LaunchCheck {
  name: string;
  ok: boolean;
  /** What Archie sees on the card. */
  shown: string;
  problem?: string;
}
export interface LaunchChecks {
  ok: boolean;
  problems: string[];
  items: LaunchCheck[];
  at: string;
}

/** The inbox's daily limit today: the LOWER of our warm-up limit and Smartlead's own (0 when paused). */
async function inboxLimitToday(d: ProviderDeps, inboxId: string) {
  const w = (d.guardrails ?? loadGuardrailsConfig()).warmup;
  const now = d.now().toISOString();
  const i = (await d.storage.guardrails.inboxes.list()).find((x) => x.inbox_id === inboxId);
  if (!i) return { inbox: null, ours: 0 };
  const ours =
    i.health === "paused"
      ? 0
      : inboxDailyLimit(i, { bounce_rate_7d: 0, complaint_rate_7d: 0 }, now, w);
  return { inbox: i, ours };
}

/**
 * Everything checked before a campaign may start, read back from Smartlead (not from what we asked for).
 * Pure reads: nothing here changes anything.
 */
export async function launchChecks(
  d: ProviderDeps,
  inboxId: string,
  campaignId: string,
): Promise<LaunchChecks> {
  const api = d.api;
  const at = d.now().toISOString();
  if (!api)
    return {
      ok: false,
      problems: ["no Smartlead client (dry run)"],
      items: [],
      at,
    };
  const t = (d.cfg ?? loadSmartleadConfig()).campaign_template;
  const s = await api.campaignState(campaignId);
  const accounts = await api.campaignAccounts(campaignId);
  const p = await d.storage.inboxProviders.get(inboxId);
  const { inbox, ours } = await inboxLimitToday(d, inboxId);
  const items: LaunchCheck[] = [];
  const add = (name: string, ok: boolean, shown: string, problem: string) =>
    items.push(ok ? { name, ok, shown } : { name, ok, shown, problem });

  add(
    "Not sending yet",
    !isSending(s.status),
    `Smartlead status: ${s.status}`,
    `campaign ${campaignId} is already ${s.status} in Smartlead before its launch`,
  );
  const want = { subject: `{{${t.subject_field}}}`, body: `{{${t.body_field}}}` };
  const seq = s.sequence ?? [];
  const seqOk =
    s.steps === 1 &&
    seq.length === 1 &&
    seq[0]?.subject === want.subject &&
    seq[0]?.body === want.body;
  add(
    "Sequence copy",
    seqOk,
    `${s.steps} step(s): subject "${seq[0]?.subject ?? "?"}", body "${seq[0]?.body ?? "?"}". Each email's own subject and body are filled in per lead, only after the checker has passed them.`,
    `the sequence isn't exactly one step of ${want.subject} / ${want.body}`,
  );
  add(
    "Plain text, stop on reply, opt-out line",
    s.send_as_plain_text === true &&
      s.stop_lead_settings === t.stop_lead_settings &&
      s.unsubscribe_text === t.unsubscribe_text,
    `plain text: ${s.send_as_plain_text ?? "?"}; stops on: ${s.stop_lead_settings ?? "?"}; opt-out line: "${s.unsubscribe_text ?? "?"}"`,
    "plain text, stop-on-reply or the opt-out line didn't read back as set",
  );
  const trackOk = SMARTLEAD_TRACKING_OFF.every((f) => s.track_settings.includes(f));
  add(
    "Tracking off",
    trackOk,
    `tracking settings: ${s.track_settings.join(", ") || "none"}`,
    "open and click tracking aren't both off",
  );
  const acc = accounts[0];
  const domain = (acc?.from_email.split("@")[1] ?? "").toLowerCase();
  add(
    "Sending inbox",
    accounts.length === 1 &&
      !!p?.account_id &&
      acc?.id === p.account_id &&
      !!inbox &&
      domain === inbox.domain,
    accounts.length
      ? `${accounts.map((a) => a.from_email).join(", ")} (inbox ${inboxId}, domain ${inbox?.domain ?? "?"})`
      : "no inbox attached",
    `the campaign must send from exactly inbox ${inboxId}'s own account on ${inbox?.domain ?? "its domain"}`,
  );
  const theirs = acc?.message_per_day ?? 0;
  const limit = Math.min(ours, theirs);
  add(
    "Daily send limit",
    limit > 0,
    `${limit} a day (our warm-up limit ${ours}, Smartlead's ${theirs}; the lower one applies)`,
    `the daily limit is ${limit}: nothing could send`,
  );
  const problems = items.filter((i) => !i.ok).map((i) => i.problem as string);
  return { ok: problems.length === 0, problems, items, at };
}

/** One launch card per campaign while it's open. Launch is dashboard-only; the safe default stays paused. */
async function openLaunchCard(d: ProviderDeps, inboxId: string, campaignId: string) {
  const ref = launchRef(campaignId);
  const open = await d.storage.decisions.openFor(LAUNCH_DECISION, ref);
  if (open) return open.id;
  let checks: LaunchChecks;
  try {
    checks = await launchChecks(d, inboxId, campaignId);
  } catch (e) {
    checks = {
      ok: false,
      problems: [`couldn't read the campaign back (${(e as Error).message.slice(0, 200)})`],
      items: [],
      at: d.now().toISOString(),
    };
  }
  await d.storage.providerCampaigns.setChecks(campaignId, checks, d.now().toISOString());
  const lines = checks.items.map((i) => `${i.ok ? "OK" : "PROBLEM"} · ${i.name}: ${i.shown}`);
  const hours = loadDecisionsConfig().deadline_hours[LAUNCH_DECISION] ?? 72;
  const x = await d.storage.decisions.open({
    type: LAUNCH_DECISION,
    source_ref: ref,
    summary: `Launch Smartlead campaign ${campaignId} (inbox ${inboxId})? It was created PAUSED and nothing sends from it until you launch it here. ${
      checks.ok
        ? "All checks passed:"
        : `It can't launch yet: ${checks.problems.join("; ")}. Fix it in Smartlead; a new card opens at the next send.`
    }\n${lines.join("\n")}\nThe engine re-runs every check just before it starts the campaign.`,
    money_at_stake_gbp: 0,
    money_kind: "none",
    options: [
      ...(checks.ok
        ? [
            {
              key: "launch",
              label: "Launch it",
              effect:
                "Dashboard only. The engine re-checks the sequence copy, inbox, tracking and daily limit, then starts the campaign in Smartlead.",
            },
          ]
        : []),
      {
        key: "stay_paused",
        label: "Keep it paused",
        effect: "Nothing sends from this inbox's campaign.",
      },
    ],
    recommended: checks.ok ? "launch" : "stay_paused",
    safe_default: "stay_paused",
    deadline: new Date(d.now().getTime() + hours * 3_600_000).toISOString(),
    context: { campaign_id: campaignId, inbox_id: inboxId, checks },
    synthetic: d.synthetic,
  });
  return x.id;
}

/**
 * The inbox's standing campaign. Created once if missing (one step, tracking off, plain text, stop on
 * reply, our opt-out line, the inbox's account only) and left PAUSED, with a launch card for Archie.
 * Until Archie launches it from the dashboard (and the sweep has re-checked and started it), every send
 * through it is refused. A launched campaign is still READ BACK before first use in this isolate.
 */
export async function ensureCampaign(
  d: ProviderDeps,
  inboxId: string,
  /** Who is asking (the send path). The watcher and fixer may never create a campaign (Phase 5). */
  actor = "send_email",
): Promise<string> {
  const api = d.api;
  if (!api) throw new ToolBlockedError("send_email", "no provider client on a live call");
  const cfg = d.cfg ?? loadSmartleadConfig();
  const p = await d.storage.inboxProviders.get(inboxId);
  if (!p?.account_id)
    throw new ToolBlockedError("send_email", `inbox ${inboxId} has no Smartlead account`);
  let campaignId = p.campaign_id;
  const at = d.now().toISOString();
  if (!campaignId) {
    assertAgentMay(actor, "campaign_create");
    const t = cfg.campaign_template;
    campaignId = await api.createCampaign(`engine-${inboxId}`);
    // Recorded at once, so a failure part-way can never leave an unrecorded campaign behind.
    await d.storage.inboxProviders.set(inboxId, {
      account_id: p.account_id,
      campaign_id: campaignId,
      daily_limit: p.daily_limit,
    });
    await d.storage.providerCampaigns.create({
      campaign_id: campaignId,
      provider: PROVIDER,
      inbox_id: inboxId,
      engine_status: "awaiting_launch",
      observed_status: null,
      reason: "created paused; waiting for Archie's launch approval",
      synthetic: d.synthetic,
      at,
    });
    await api.updateSettings(campaignId, {
      track_settings: [...t.track_settings],
      stop_lead_settings: t.stop_lead_settings,
      send_as_plain_text: t.send_as_plain_text,
      unsubscribe_text: t.unsubscribe_text,
    });
    await api.saveOneStepSequence(campaignId, `{{${t.subject_field}}}`, `{{${t.body_field}}}`);
    await api.addEmailAccount(campaignId, p.account_id);
    // Created PAUSED (Archie's decision 2). Smartlead creates campaigns as DRAFTED, which doesn't send
    // either; we pause it explicitly and then read the status back.
    try {
      await api.setCampaignStatus(campaignId, "PAUSED");
    } catch {
      // A draft may refuse a pause; the read-back below decides.
    }
    const s = await api.campaignState(campaignId);
    await d.storage.providerCampaigns.observe(campaignId, s.status, at);
    if (isSending(s.status))
      throw new ToolBlockedError(
        "send_email",
        `new campaign ${campaignId} reads back as ${s.status}, not paused: refused`,
      );
  }
  let row = await d.storage.providerCampaigns.get(campaignId);
  if (!row)
    // A campaign from before this rule: it must be launched by Archie like a new one.
    row = await d.storage.providerCampaigns.create({
      campaign_id: campaignId,
      provider: PROVIDER,
      inbox_id: inboxId,
      engine_status: "paused",
      observed_status: null,
      reason: "existed before launch approvals; needs Archie's launch approval",
      synthetic: d.synthetic,
      at,
    });
  if (row.engine_status !== "active") {
    if (row.engine_status !== "launch_approved") await openLaunchCard(d, inboxId, campaignId);
    throw new ToolBlockedError(
      "send_email",
      row.engine_status === "launch_approved"
        ? `campaign ${campaignId} is approved and starts at the next provider sweep`
        : `campaign ${campaignId} is paused until you launch it on the dashboard`,
    );
  }
  if (!verified.has(campaignId)) {
    const problem = await campaignProblem(api, campaignId, { forSend: true });
    if (problem) throw new ToolBlockedError("send_email", problem);
    verified.add(campaignId);
  }
  return campaignId;
}

/**
 * Whether a launch decision is a real dashboard approval by Archie for exactly this campaign: decided
 * (not defaulted) with "launch", answered on the dashboard, with its owner approval on record.
 */
async function validLaunchApproval(
  d: ProviderDeps,
  row: ProviderCampaignRow,
): Promise<string | null> {
  if (!row.launch_decision_id || !row.approval_id) return "no launch approval recorded";
  const x = await d.storage.decisions.get(row.launch_decision_id);
  const ctx = (x?.context ?? {}) as { campaign_id?: string };
  if (!x || x.type !== LAUNCH_DECISION || ctx.campaign_id !== row.campaign_id)
    return "the launch approval is for a different campaign";
  if (x.status !== "decided" || x.chosen_option !== "launch")
    return "the launch card wasn't approved";
  if (x.channel !== "dashboard") return "a launch can only be approved on the dashboard";
  if (x.approval_id !== row.approval_id || !(await d.storage.ownerApprovals.get(row.approval_id)))
    return "no owner approval on record for this launch";
  return null;
}

async function pauseRow(
  d: ProviderDeps,
  row: ProviderCampaignRow,
  reason: string,
  actor = "provider_sweep",
) {
  verified.delete(row.campaign_id);
  for (const from of ["active", "launch_approved", "awaiting_launch"] as const)
    if (row.engine_status === from)
      await d.storage.providerCampaigns.setStatus({
        campaign_id: row.campaign_id,
        from,
        to: "paused",
        actor,
        reason,
        at: d.now().toISOString(),
      });
}

/**
 * The ONLY place a campaign is started (a static test checks no other code sends the start status). For each
 * campaign Archie approved on the dashboard: check the approval again, use it up (one approval, one
 * start), re-run every launch check, then START and read the status back.
 */
export async function launchApprovedCampaigns(d: ProviderDeps, actor = "provider_sweep") {
  const started: string[] = [];
  const refused: { campaign_id: string; why: string }[] = [];
  if (!d.api) return { started, refused };
  for (const row of await d.storage.providerCampaigns.list()) {
    if (row.engine_status !== "launch_approved") continue;
    assertAgentMay(actor, "campaign_launch");
    const at = d.now().toISOString();
    const bad = await validLaunchApproval(d, row);
    let checks: LaunchChecks | null = null;
    let why = bad;
    if (!why) {
      try {
        checks = await launchChecks(d, row.inbox_id, row.campaign_id);
        if (!checks.ok) why = checks.problems.join("; ");
      } catch (e) {
        why = `couldn't read the campaign back (${(e as Error).message.slice(0, 200)})`;
      }
    }
    if (!why && !(await d.storage.ownerApprovals.use(row.approval_id as string)))
      why = "that launch approval was already used";
    if (why) {
      await d.storage.providerCampaigns.addEvent({
        campaign_id: row.campaign_id,
        at,
        kind: "check_failed",
        from_status: row.engine_status,
        to_status: "paused",
        observed_status: row.observed_status,
        actor,
        detail: { why, checks },
      });
      await pauseRow(d, row, `launch refused: ${why}`, actor);
      await pauseUnsafeCampaign(d, row.inbox_id, row.campaign_id, `launch refused: ${why}`);
      refused.push({ campaign_id: row.campaign_id, why });
      continue;
    }
    await d.api.setCampaignStatus(row.campaign_id, "START");
    const s = await d.api.campaignState(row.campaign_id);
    await d.storage.providerCampaigns.observe(row.campaign_id, s.status, at);
    if (s.status.toUpperCase() !== "ACTIVE") {
      await pauseRow(d, row, `started, but Smartlead reports ${s.status}`, actor);
      refused.push({ campaign_id: row.campaign_id, why: `Smartlead reports ${s.status}` });
      continue;
    }
    await d.storage.providerCampaigns.setStatus({
      campaign_id: row.campaign_id,
      from: "launch_approved",
      to: "active",
      actor,
      reason: `launched with Archie's approval ${row.approval_id}`,
      at,
      checks,
    });
    verified.add(row.campaign_id);
    started.push(row.campaign_id);
  }
  return { started, refused };
}

/**
 * Archie's decision 2: the engine's status and Smartlead's must always match. Any difference is put
 * right towards NOT sending (Smartlead is paused, or the engine stops using the campaign), recorded as a
 * mismatch, and raised as one incident.
 */
async function reconcileStatus(d: ProviderDeps, row: ProviderCampaignRow, observed: string) {
  const at = d.now().toISOString();
  await d.storage.providerCampaigns.observe(row.campaign_id, observed, at);
  const engineSends = row.engine_status === "active";
  const providerSends = isSending(observed);
  if (engineSends === providerSends && (!engineSends || observed.toUpperCase() === "ACTIVE"))
    return null;
  let paused = true;
  if (providerSends)
    try {
      await d.api?.setCampaignStatus(row.campaign_id, "PAUSED");
    } catch {
      paused = false;
    }
  const what = `the engine has campaign ${row.campaign_id} as ${row.engine_status} but Smartlead reports ${observed}`;
  await d.storage.providerCampaigns.addEvent({
    campaign_id: row.campaign_id,
    at,
    kind: "mismatch",
    from_status: row.engine_status,
    to_status: "paused",
    observed_status: observed,
    actor: "provider_sweep",
    detail: { paused_at_smartlead: providerSends ? paused : null },
  });
  await pauseRow(d, row, `status mismatch: ${what}`);
  await raiseIncident(
    { storage: d.storage, now: d.now },
    {
      key: `campaign_status_mismatch:${row.campaign_id}`,
      check: "campaign_status_mismatch",
      title: `Smartlead campaign ${row.campaign_id} status mismatch`,
      summary: `${what}. ${
        providerSends
          ? paused
            ? "It's paused in Smartlead now."
            : "Pausing it in Smartlead FAILED: pause it there now."
          : "The engine stopped using it."
      } Nothing sends from it until you launch it again on the dashboard.`,
      evidence: [
        {
          campaign_id: row.campaign_id,
          inbox_id: row.inbox_id,
          engine_status: row.engine_status,
          smartlead_status: observed,
          at,
        },
      ],
      priority: "urgent",
      synthetic: d.synthetic,
    },
    "provider_sweep",
  );
  return what;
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
    /**
     * Addition 4 (2026-12-02): a live send is refused until every node's eval set has passed on the real
     * model at its current hash. Production always uses the default; only tests of the send path itself
     * pass a stand-in (and a test proves the default refuses).
     */
    private readonly evalGate: () => string | null = () => realEvalProblem(),
    /** Who sends (Phase 5): the tool registry already refuses the watcher's and fixer's playbooks. */
    private readonly actor = "send_email",
  ) {}

  async send(msg: OutboundEmail, dryRun: boolean, keys?: Record<string, string>) {
    if (dryRun) return { id: `dry-${crypto.randomUUID()}`, delivered: false };
    // Phase 5 deny-list: a live send by the watcher or the fixer is refused before anything happens.
    assertAgentMay(this.actor, "send_start");
    const notYet = this.evalGate();
    if (notYet) throw new ToolBlockedError("send_email", notYet);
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
 * Every scheduled run (5 minutes):
 * 1. Archie's addition 2 (2026-12-02): every inbox's campaign is RE-READ from Smartlead. One with
 *    tracking on or more than one step (changed behind our back) is paused at once and one card opens;
 *    the next send re-reads it too, so nothing goes out until it's fixed.
 * 2. Archie's decision 2 (2026-12-13): the engine's status and Smartlead's are compared; any mismatch is
 *    put right towards not sending and raised as an incident. Then any campaign Archie launched on the
 *    dashboard is re-checked and started (the only place a campaign is ever started).
 * 3. A backstop only: any queued lead now covered by the suppression list is pulled. Every suppression
 *    already pulls at once through `suppress()`; this catches one whose pull failed or raced a send.
 */
export async function providerSweep(d: ProviderDeps, o: { dryRun: boolean }) {
  let pulled = 0;
  const unsafe: string[] = [];
  const mismatches: string[] = [];
  let launched: Awaited<ReturnType<typeof launchApprovedCampaigns>> = { started: [], refused: [] };
  // Reading is harmless, but a dry run never touches Smartlead at all (no client is built for one).
  if (!o.dryRun && d.api) {
    for (const p of await d.storage.inboxProviders.list()) {
      if (!p.campaign_id) continue;
      let problem: string | null;
      let state: SmartleadCampaignState | null = null;
      try {
        state = await d.api.campaignState(p.campaign_id);
        problem = stateProblem(state, p.campaign_id);
      } catch (e) {
        // Can't read it back: treat it as unsafe (fail closed), like a wrong setting.
        problem = `campaign ${p.campaign_id} couldn't be read back (${(e as Error).message})`;
      }
      const row = await d.storage.providerCampaigns.get(p.campaign_id);
      if (row && state) {
        const m = await reconcileStatus(d, row, state.status);
        if (m) mismatches.push(p.campaign_id);
      }
      if (!problem) continue;
      unsafe.push(p.campaign_id);
      verified.delete(p.campaign_id);
      const fresh = await d.storage.providerCampaigns.get(p.campaign_id);
      if (fresh) await pauseRow(d, fresh, problem);
      await pauseUnsafeCampaign(d, p.inbox_id, p.campaign_id, problem);
    }
    launched = await launchApprovedCampaigns(d);
  }
  const at = d.now().toISOString();
  for (const l of await d.storage.providerLeads.queued(PROVIDER)) {
    if (await isSuppressed(d.storage, { email: l.recipient, business_id: l.business_id }, at)) {
      const r = await pullQueuedLeads(d, { email: l.recipient }, o);
      pulled += r.withdrawn + r.unknown;
    }
  }
  return {
    pulled,
    unsafe_campaigns: unsafe,
    mismatches,
    launched: launched.started,
    launch_refused: launched.refused,
  };
}

async function pauseUnsafeCampaign(
  d: ProviderDeps,
  inboxId: string,
  campaignId: string,
  problem: string,
) {
  let paused = true;
  try {
    await d.api?.setCampaignStatus(campaignId, "PAUSED");
  } catch {
    paused = false;
  }
  const ref = `provider_campaign:${campaignId}`;
  // One card per campaign while it's open (the sweep runs every 5 minutes; it never stacks cards).
  if (await d.storage.decisions.openFor("provider_campaign_unsafe", ref)) return;
  const hours = loadDecisionsConfig().deadline_hours.provider_campaign_unsafe ?? 24;
  await d.storage.decisions.open({
    type: "provider_campaign_unsafe",
    source_ref: ref,
    summary: `Smartlead campaign ${campaignId} (inbox ${inboxId}) changed behind our back: ${problem}. ${
      paused ? "It's paused" : "Pausing it FAILED, so pause it in Smartlead now"
    }; nothing sends from it until it's one step with open and click tracking off again.`,
    money_at_stake_gbp: 0,
    money_kind: "none",
    options: [
      {
        key: "stay_paused",
        label: "Keep it paused",
        effect:
          "Nothing sends from this inbox. Fix the campaign in Smartlead (one step, tracking off), then resume it there; the next sweep re-reads it.",
      },
    ],
    recommended: "stay_paused",
    safe_default: "stay_paused",
    deadline: new Date(d.now().getTime() + hours * 3_600_000).toISOString(),
    context: { campaign_id: campaignId, inbox_id: inboxId, problem, paused },
    synthetic: d.synthetic,
  });
}

/** A Smartlead webhook delivery, verified and handled once. The HTTP status tells Smartlead what to do. */
export async function handleSmartleadWebhook(
  d: ProviderDeps,
  req: { raw: string; id: string | null; timestamp: string | null; signature: string | null },
  secret: string | null,
  o: {
    dryRun: boolean;
    market?: Market;
    /** The one suppression function (Archie, 2026-12-02): writes our list and pulls queued leads. */
    suppress: SuppressFn;
  },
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
      // Stored above for the inbox (untrusted). An opt-out or complaint in the words is acted on at once,
      // by rules; a hostile reply is also counted as a complaint for the breaker (Archie, 2026-12-02).
      const msg = {
        message_id: req.id as string,
        touch_id: null,
        from: lead,
        subject: String(ev.subject ?? ""),
        body: String(ev.preview_text ?? ev.reply_body ?? ""),
        received_at: String(ev.time_replied ?? d.now().toISOString()),
      };
      const cls = classifyByRules(msg);
      const complaint = countsAsComplaint(cls, msg);
      if (cls === "opt_out" || cls === "complaint" || complaint)
        await o.suppress({
          email: lead,
          business_id: latest?.business_id ?? null,
          source: complaint ? "complaint" : "opt_out",
          market,
          reason: complaint
            ? "hostile reply or complaint (counted for the complaint breaker)"
            : "replied asking not to be contacted",
        });
      const trips = complaint
        ? await recordComplaint(d, {
            event_id: req.id as string,
            inbox_id: latest?.inbox_id ?? null,
            market,
          })
        : 0;
      return {
        status: 200,
        body: { handled: kind, opt_out: cls === "opt_out", complaint, breaker_trips: trips },
      };
    }
    case "LEAD_UNSUBSCRIBED":
      await o.suppress({
        email: lead,
        business_id: latest?.business_id ?? null,
        source: "opt_out",
        market,
        reason: "unsubscribed in Smartlead",
      });
      return { status: 200, body: { handled: kind } };
    case "EMAIL_BOUNCE": {
      await o.suppress({
        email: lead,
        business_id: null,
        source: "bounce",
        market,
        reason: "hard bounce (Smartlead)",
      });
      const tripped = latest?.inbox_id ? await bounceBreaker(d, latest.inbox_id, market) : 0;
      return { status: 200, body: { handled: kind, breaker_trips: tripped } };
    }
  }
  return { status: 200, body: { ignored: kind } };
}

/** Feeds this inbox's recent bounces to the breakers (more than 5 hard bounces an hour pauses it, one card). */
/**
 * A complaint (or a hostile reply) against the sending domain of the inbox it answered: stored once, then
 * the complaint-rate breaker runs for that domain over its window (complaints ÷ sends from the domain's
 * inboxes). A trip pauses every inbox on the domain and opens a breaker card.
 */
export async function recordComplaint(
  d: ProviderDeps,
  c: { event_id: string; inbox_id: string | null; market: Market },
): Promise<number> {
  const inboxes = await d.storage.guardrails.inboxes.list();
  const domain = inboxes.find((i) => i.inbox_id === c.inbox_id)?.domain;
  if (!domain) return 0; // a reply we can't tie to one of our inboxes can't be counted against one
  await d.storage.webhookEvents.firstSeen(PROVIDER, `complaint:${c.event_id}`, "COMPLAINT", {
    inbox_id: c.inbox_id,
    domain,
  });
  const window = (d.guardrails ?? loadGuardrailsConfig()).breakers.complaint_rate.window_days;
  const since = new Date(d.now().getTime() - window * 86_400_000).toISOString();
  const events: GuardEvent[] = (await d.storage.webhookEvents.since(PROVIDER, "COMPLAINT", since))
    .filter((e) => (e.payload as { domain?: string } | null)?.domain === domain)
    .map((e) => ({ kind: "complaint", opportunity: "provider@1", domain, at: e.received_at }));
  for (const i of inboxes.filter((x) => x.domain === domain)) {
    const n = await d.storage.providerLeads.countForInboxSince(i.inbox_id, since);
    for (let k = 0; k < n; k++)
      events.push({
        kind: "send",
        opportunity: "provider@1",
        inbox_id: i.inbox_id,
        domain,
        at: since,
      });
  }
  const trips = evaluateBreakers(events, d.now().toISOString()).filter(
    (t) => t.kind === "complaint_rate" && t.domain === domain,
  );
  if (!trips.length) return 0;
  await applyTrips(d.storage, trips, {
    now: d.now().toISOString(),
    market: c.market,
    synthetic: d.synthetic,
  });
  return trips.length;
}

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

/**
 * Smartlead replies received since `since`, each tied to the touch it answers (the recipient's latest
 * lead). For the interested-reply card (Archie, 2026-12-04); opt-outs were already acted on when the
 * webhook arrived. The words are untrusted: they only ever reach the reply classifier as data.
 */
export async function providerRepliesSince(storage: ProviderDeps["storage"], since: string) {
  const out: {
    message_id: string;
    touch_id: string;
    from: string;
    subject: string;
    body: string;
    received_at: string;
  }[] = [];
  for (const e of await storage.webhookEvents.since(PROVIDER, "EMAIL_REPLY", since)) {
    const ev = (e.payload ?? {}) as Record<string, unknown>;
    const lead = String(ev.to_email ?? ev.lead_email ?? "").toLowerCase();
    if (!lead) continue;
    const latest = (
      await storage.providerLeads.byRecipient(PROVIDER, await recipientHash(lead))
    ).at(-1);
    if (!latest?.touch_id) continue;
    out.push({
      message_id: `smartlead:${e.event_id}`,
      touch_id: latest.touch_id,
      from: lead,
      subject: String(ev.subject ?? ""),
      body: String(ev.preview_text ?? ev.reply_body ?? ""),
      received_at: String(ev.time_replied ?? e.received_at),
    });
  }
  return out;
}
