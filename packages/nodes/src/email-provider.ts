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
import {
  K,
  queueSafetyPaused,
  raiseIncident,
  recordKindEvent,
  type SuppressFn,
  ToolBlockedError,
} from "@ae/infra";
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
  await assertCampaignMaySend(d, row, inboxId);
  return campaignId;
}

/**
 * Review fix 3 (2026-12-14): the ONE send gate. Every email that leaves through Smartlead passes it, the
 * first email (a lead added to the campaign) and every follow-up or reply in a thread alike:
 * 1. the campaign is ACTIVE in the engine (a paused, awaiting or merely approved campaign sends nothing);
 * 2. it was launched with a real dashboard approval by Archie for exactly this campaign;
 * 3. its settings read back from Smartlead as safe (once per isolate, like before);
 * 4. its inbox isn't paused and is under today's limit (the lower of our warm-up limit and Smartlead's).
 * Any failure throws ToolBlockedError: nothing is sent.
 */
async function assertCampaignMaySend(
  d: ProviderDeps,
  row: ProviderCampaignRow,
  inboxId: string,
  market: Market = "UK",
): Promise<void> {
  const campaignId = row.campaign_id;
  if (row.engine_status !== "active") {
    if (row.engine_status !== "launch_approved") await openLaunchCard(d, inboxId, campaignId);
    throw new ToolBlockedError(
      "send_email",
      row.engine_status === "launch_approved"
        ? `campaign ${campaignId} is approved and starts at the next provider sweep`
        : `campaign ${campaignId} is paused until you launch it on the dashboard`,
    );
  }
  const approval = await validLaunchApproval(d, row);
  if (approval)
    throw new ToolBlockedError("send_email", `campaign ${campaignId}: ${approval}: refused`);
  if (!verified.has(campaignId)) {
    if (!d.api) throw new ToolBlockedError("send_email", "no provider client on a live call");
    const problem = await campaignProblem(d.api, campaignId, { forSend: true });
    if (problem) throw new ToolBlockedError("send_email", problem);
    verified.add(campaignId);
  }
  const inbox = (await inboxLimits(d, market)).find((i) => i.inbox_id === inboxId);
  if (!inbox) throw new ToolBlockedError("send_email", `inbox ${inboxId} isn't a known inbox`);
  if (inbox.limit <= 0)
    throw new ToolBlockedError("send_email", `inbox ${inboxId} is paused (limit 0 today)`);
  if (inbox.sent_today >= inbox.limit)
    throw new ToolBlockedError(
      "send_email",
      `inbox ${inboxId} is at its daily limit (${inbox.sent_today} of ${inbox.limit})`,
    );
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

/** What Smartlead said after we asked it to pause a campaign: read back, never assumed. */
export interface SmartleadPauseResult {
  campaign_id: string;
  /** True only when Smartlead's own status, read back after the pause, is a not-sending one. */
  confirmed: boolean;
  /** Smartlead's status as read back, or null when it couldn't be read. */
  smartlead_status: string | null;
  /** Why it isn't confirmed (the pause call or the read-back failed), in plain words. */
  error: string | null;
}

/**
 * Review fix 4 (2026-12-14): pauses ONE campaign at Smartlead through its API and reads the status back.
 * Pausing is always allowed (it can only stop sends), so it runs even while the kill switch or dry run
 * blocks other external actions. If Smartlead doesn't confirm a not-sending status, an URGENT incident is
 * raised whose text states Smartlead's confirmed status (or that it couldn't be read), never what we
 * intended. The engine row is moved to paused either way, so the engine itself sends nothing from it.
 */
export async function pauseAtSmartlead(
  d: ProviderDeps,
  campaignId: string,
  o: { reason: string; actor: string },
): Promise<SmartleadPauseResult> {
  const at = d.now().toISOString();
  let error: string | null = null;
  let status: string | null = null;
  if (!d.api) error = "no Smartlead client (no key saved)";
  else {
    try {
      await d.api.setCampaignStatus(campaignId, "PAUSED");
    } catch (e) {
      error = `the pause call failed (${(e as Error).message.slice(0, 200)})`;
    }
    try {
      // Read back whatever happened above: the status is Smartlead's, not ours.
      status = (await d.api.campaignState(campaignId)).status;
      await d.storage.providerCampaigns.observe(campaignId, status, at);
    } catch (e) {
      error = `${error ? `${error}; ` : ""}the status couldn't be read back (${(e as Error).message.slice(0, 200)})`;
    }
  }
  const confirmed = status !== null && !isSending(status);
  const row = await d.storage.providerCampaigns.get(campaignId);
  if (row) {
    await d.storage.providerCampaigns.addEvent({
      campaign_id: campaignId,
      at,
      kind: "pause",
      from_status: row.engine_status,
      to_status: "paused",
      observed_status: status,
      actor: o.actor,
      detail: { reason: o.reason, confirmed, smartlead_status: status, error },
    });
    await pauseRow(d, row, o.reason, o.actor);
  }
  verified.delete(campaignId);
  if (!confirmed) {
    const said =
      status === null
        ? "Smartlead's status could not be read, so it is NOT confirmed paused"
        : `Smartlead's confirmed status is ${status}, which still sends`;
    await raiseIncident(
      { storage: d.storage, now: d.now },
      {
        key: `smartlead_pause_unconfirmed:${campaignId}`,
        check: "smartlead_pause_unconfirmed",
        title: `Smartlead campaign ${campaignId} is NOT confirmed paused`,
        summary: `We asked Smartlead to pause campaign ${campaignId} (${o.reason}). ${said}${error ? ` (${error})` : ""}. Pause it in Smartlead now. The engine sends nothing from it either way.`,
        evidence: [
          { campaign_id: campaignId, smartlead_status: status, error, reason: o.reason, at },
        ],
        priority: "urgent",
        synthetic: d.synthetic,
      },
      o.actor,
    );
  }
  return { campaign_id: campaignId, confirmed, smartlead_status: status, error };
}

/** The controls the pause enforcer reads. */
const KILL_GLOBAL = K.global;
const KILL_OUTREACH = K.playbook("sme_outreach");

/**
 * Review M1 (2026-12-14): the SENDING pause in force, if any: the global or sme_outreach kill switch, or
 * a safety pause of the queue (`queue:paused`: Archie, the fixer, a low-runway card). A spend-cap pause
 * lives under its own key (`queue:budget_paused`) and is never read here, so a cap refusal can neither
 * stand in for a safety pause nor overwrite or hide one. Null when nothing blocks sending.
 */
export async function sendingPause(storage: ProviderDeps["storage"]): Promise<string | null> {
  const c = storage.controls;
  if (
    (await c.get<boolean>(KILL_GLOBAL)) === true ||
    (await c.get<boolean>(KILL_OUTREACH)) === true
  )
    return "a kill switch is on";
  if (await queueSafetyPaused(storage)) return "the task queue is paused";
  return null;
}

/**
 * Review fix 4: every pause, by Archie, a breaker, the watcher or the fixer, reaches Smartlead. Works out
 * which campaigns must not send and pauses each one that might still be sending (engine row active or
 * approved, or Smartlead last seen sending), with the read-back above:
 * - the global or sme_outreach kill switch on, or a safety pause of the queue (review M1: whatever the
 *   spend-cap pause key says): every campaign;
 * - an inbox paused (breaker, fixer, postmaster or Archie): that inbox's campaign;
 * - an opportunity paused or killed (fixer or Archie): every campaign holding a queued lead of its
 *   businesses.
 * A campaign already paused on both sides is left alone (no calls). Resuming is never automatic: Archie
 * launches the campaign again on the dashboard.
 */
export async function enforcePauses(
  d: ProviderDeps,
  actor = "provider_sweep",
): Promise<SmartleadPauseResult[]> {
  const blocking = await sendingPause(d.storage);
  const why = new Map<string, string>();
  const rows = await d.storage.providerCampaigns.list();
  const live = rows.filter(
    (r) =>
      r.engine_status === "active" ||
      r.engine_status === "launch_approved" ||
      (r.observed_status !== null && isSending(r.observed_status)),
  );
  if (!live.length) return [];
  if (blocking) for (const r of live) why.set(r.campaign_id, blocking);
  const inboxes = await d.storage.guardrails.inboxes.list();
  for (const r of live) {
    if (why.has(r.campaign_id)) continue;
    const i = inboxes.find((x) => x.inbox_id === r.inbox_id);
    if (i?.health === "paused") why.set(r.campaign_id, `inbox ${r.inbox_id} is paused`);
  }
  const stopped = (await d.storage.portfolio.opportunities.latest()).filter(
    (o) => o.status === "paused" || o.status === "killed",
  );
  if (stopped.length) {
    const queued = await d.storage.providerLeads.queued(PROVIDER);
    for (const o of stopped) {
      const businesses = new Set(
        (await d.storage.campaignAllocations.forOpportunity(o.opportunity_id)).map(
          (a) => a.business_id,
        ),
      );
      for (const l of queued)
        if (l.business_id && businesses.has(l.business_id) && !why.has(l.campaign_id))
          if (live.some((r) => r.campaign_id === l.campaign_id))
            why.set(l.campaign_id, `opportunity ${o.opportunity_id} is ${o.status}`);
    }
  }
  const out: SmartleadPauseResult[] = [];
  for (const [id, reason] of why) out.push(await pauseAtSmartlead(d, id, { reason, actor }));
  return out;
}

/**
 * The ONLY place a campaign is started (a static test checks no other code sends the start status). For each
 * campaign Archie approved on the dashboard: check the approval again, use it up (one approval, one
 * start), re-run every launch check, then START and read the status back.
 */
export async function launchApprovedCampaigns(d: ProviderDeps, actor = "provider_sweep") {
  const reoffered: string[] = [];
  const started: string[] = [];
  const refused: { campaign_id: string; why: string }[] = [];
  if (!d.api) return { started, refused, reoffered };
  for (const row of await d.storage.providerCampaigns.list()) {
    if (row.engine_status !== "launch_approved") continue;
    assertAgentMay(actor, "campaign_launch");
    const at = d.now().toISOString();
    // Review M1: no campaign starts while a sending pause is in force (a kill switch, or a safety pause
    // of the queue, whatever the spend-cap pause says). The approval isn't used up; the campaign stays
    // paused and Archie launches it again once the pause is lifted.
    const paused = await sendingPause(d.storage);
    let checks: LaunchChecks | null = null;
    let why = paused
      ? `${paused}: no campaign starts while it is`
      : await validLaunchApproval(d, row);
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
      // Not the status we asked for: pause it at Smartlead too, and read that back (review fix 4).
      await pauseAtSmartlead(d, row.campaign_id, {
        reason: `started, but Smartlead reports ${s.status}`,
        actor,
      });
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
    reoffered.push(...(await reofferHeldEmails(d, row.campaign_id)));
  }
  return { started, refused, reoffered };
}

/**
 * Go-live question, settled (2026-12-14): after Archie presses Launch, an email that was approved but
 * held because its campaign wasn't launched yet does NOT send by itself. It goes back to Archie as a
 * fresh draft card ("approve again"), because the approval was given for an email that then sat for an
 * unknown time, and a launch is not an approval of any one email. Nothing sends until he approves it
 * again; a rejected or defaulted card sends nothing (rule 19). Returns the task ids put back.
 *
 * Only the draft-card path (playbook tasks stopped by the launch hold) is reopened. The held send
 * recorded "not_happened", so approving again may send it once (rule 17).
 */
export const LAUNCH_HOLD = (campaignId: string) =>
  new RegExp(
    `campaign ${campaignId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is (paused until you launch it|approved and starts at the next provider sweep)`,
  );

export async function reofferHeldEmails(d: ProviderDeps, campaignId: string): Promise<string[]> {
  const held = LAUNCH_HOLD(campaignId);
  const out: string[] = [];
  for (const t of await d.storage.tasks.list({ status: "failed", limit: 1000 })) {
    if (!t.error || !held.test(t.error)) continue;
    const gate = (await d.storage.approvals.forTask(t.task_id))
      .filter((a) => a.decision !== "reject")
      .at(-1);
    if (!gate) continue; // never approved at a gate: nothing to put back
    const state = { ...(t.state as Record<string, unknown>) };
    const outputs = { ...((state.outputs as Record<string, unknown>) ?? {}) };
    delete outputs.approved;
    state.outputs = outputs;
    // The same item Archie saw, waiting at the same gate; approving it runs the send step again.
    state.awaiting = { step_id: gate.step_id, item: gate.item_shown, kind: "gate" };
    await d.storage.tasks.update(t.task_id, {
      status: "awaiting_approval",
      error: null,
      state,
    });
    out.push(t.task_id);
  }
  return out;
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
  const what = `the engine has campaign ${row.campaign_id} as ${row.engine_status} but Smartlead reports ${observed}`;
  // Review fix 4: paused through the API and READ BACK; the incident states what Smartlead confirms.
  const pause = providerSends
    ? await pauseAtSmartlead(d, row.campaign_id, {
        reason: `status mismatch: ${what}`,
        actor: "provider_sweep",
      })
    : null;
  await d.storage.providerCampaigns.addEvent({
    campaign_id: row.campaign_id,
    at,
    kind: "mismatch",
    from_status: row.engine_status,
    to_status: "paused",
    observed_status: observed,
    actor: "provider_sweep",
    detail: {
      paused_at_smartlead: pause ? pause.confirmed : null,
      smartlead_status_after: pause ? pause.smartlead_status : observed,
    },
  });
  await pauseRow(d, row, `status mismatch: ${what}`);
  await raiseIncident(
    { storage: d.storage, now: d.now },
    {
      key: `campaign_status_mismatch:${row.campaign_id}`,
      check: "campaign_status_mismatch",
      title: `Smartlead campaign ${row.campaign_id} status mismatch`,
      summary: `${what}. ${
        pause
          ? pause.confirmed
            ? `Smartlead now confirms ${pause.smartlead_status}.`
            : `Smartlead does NOT confirm a pause: its status reads ${pause.smartlead_status ?? "as unknown (it couldn't be read)"}. Pause it there now.`
          : "The engine stopped using it."
      } Nothing sends from it until you launch it again on the dashboard.`,
      evidence: [
        {
          campaign_id: row.campaign_id,
          inbox_id: row.inbox_id,
          engine_status: row.engine_status,
          smartlead_status: observed,
          smartlead_status_after_pause: pause?.smartlead_status ?? null,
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
  ) {}

  async send(msg: OutboundEmail, dryRun: boolean, keys?: Record<string, string>) {
    if (dryRun) return { id: `dry-${crypto.randomUUID()}`, delivered: false };
    // Phase 5 deny-list: a live send by the watcher or the fixer is refused before anything happens.
    // Review fix 8: the guard checks the REAL actor (the asking task's playbook), never a fixed label,
    // and a live send that doesn't say who asked is refused.
    if (!msg.actor?.trim())
      throw new ToolBlockedError("send_email", "a live send must name who asked for it: refused");
    assertAgentMay(msg.actor, "send_start");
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
      .filter((l) => l.status === "sent" && (l.email_stats_id || l.lead_id))
      .at(-1);
    if (earlier && /#([2-9]|\d{2,})$/.test(ref)) {
      // Review fix 3: a follow-up passes the same send gate as a first email (campaign active, launch
      // approval, settings read back, inbox health and daily limit). A paused campaign sends nothing.
      const row = await d.storage.providerCampaigns.get(earlier.campaign_id);
      if (!row || !earlier.inbox_id)
        throw new ToolBlockedError(
          "send_email",
          `campaign ${earlier.campaign_id} has no launch record or inbox: refused`,
        );
      await assertCampaignMaySend(d, row, earlier.inbox_id, this.market);
      const statsId = earlier.email_stats_id ?? (await threadStatsId(api, earlier));
      if (!statsId)
        throw new ToolBlockedError(
          "send_email",
          "no Smartlead stats_id for the earlier email, so the follow-up can't go in its thread: refused",
        );
      await api.replyInThread(earlier.campaign_id, {
        email_stats_id: statsId,
        email_body: msg.body,
      });
      // Counted against the inbox's daily limit like a first email (never a thread anchor: no stats id).
      await d.storage.providerLeads.add({
        provider: PROVIDER,
        touch_id: ref,
        campaign_id: earlier.campaign_id,
        lead_id: earlier.lead_id,
        inbox_id: earlier.inbox_id,
        recipient: msg.to,
        recipient_hash: hash,
        recipient_domain: msg.to.split("@")[1] ?? "",
        business_id: msg.business_id ?? null,
        status: "sent",
        synthetic: d.synthetic,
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
  // Review fix 4: through the API and read back; still ask either way.
  const r = await pauseAtSmartlead(d, l.campaign_id, {
    reason: "a suppressed lead couldn't be pulled",
    actor: "suppression",
  });
  const ref = `provider_pull:${l.campaign_id}`;
  if (await d.storage.decisions.openFor("provider_pull_failed", ref)) return;
  const hours = loadDecisionsConfig().deadline_hours.provider_pull_failed ?? 24;
  const at = d.now().toISOString();
  await d.storage.decisions.open({
    type: "provider_pull_failed",
    source_ref: ref,
    summary: `A lead suppressed after it was queued at Smartlead couldn't be pulled (delete and pause both failed). ${
      r.confirmed
        ? `The inbox's campaign ${l.campaign_id} is paused (Smartlead confirms ${r.smartlead_status})`
        : `Pausing the inbox's campaign ${l.campaign_id} is NOT confirmed by Smartlead (status ${r.smartlead_status ?? "unreadable"}): pause it there now`
    }; nothing sends until you check it in Smartlead.`,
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
  let launched: Awaited<ReturnType<typeof launchApprovedCampaigns>> = {
    started: [],
    refused: [],
    reoffered: [],
  };
  // Review fix 4: pauses first, and even on a dry run or with the kill switch on (pausing can only stop
  // sends). It calls Smartlead only for a campaign that might still be sending.
  const paused = d.api ? await enforcePauses(d) : [];
  // Otherwise a dry run never touches Smartlead at all.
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
    paused: paused.map((p) => ({
      campaign_id: p.campaign_id,
      confirmed: p.confirmed,
      smartlead_status: p.smartlead_status,
    })),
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
  // Review fix 4: through the API and read back (an unconfirmed pause raises an urgent incident).
  const r = await pauseAtSmartlead(d, campaignId, { reason: problem, actor: "provider_sweep" });
  const paused = r.confirmed;
  const ref = `provider_campaign:${campaignId}`;
  // One card per campaign while it's open (the sweep runs every 5 minutes; it never stacks cards).
  if (await d.storage.decisions.openFor("provider_campaign_unsafe", ref)) return;
  const hours = loadDecisionsConfig().deadline_hours.provider_campaign_unsafe ?? 24;
  await d.storage.decisions.open({
    type: "provider_campaign_unsafe",
    source_ref: ref,
    summary: `Smartlead campaign ${campaignId} (inbox ${inboxId}) changed behind our back: ${problem}. ${
      paused
        ? `Smartlead confirms it ${r.smartlead_status}`
        : `Smartlead does NOT confirm a pause (status ${r.smartlead_status ?? "unreadable"}), so pause it in Smartlead now`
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
    context: {
      campaign_id: campaignId,
      inbox_id: inboxId,
      problem,
      paused,
      smartlead_status: r.smartlead_status,
    },
    synthetic: d.synthetic,
  });
}

/** A Smartlead webhook delivery, verified and handled once. The HTTP status tells Smartlead what to do. */
/**
 * Review fix 9 (2026-12-14): the checks a Smartlead delivery must pass BEFORE anything reads the
 * database: a secret is set, the body is within the size limit, and the signature and timestamp are
 * valid. Returns null when it passes, else the answer to send. The route calls this first; the handler
 * calls it again (so no caller can skip it).
 */
/**
 * The `stats_id` of the latest email we sent a lead, from Smartlead's message history (the documented
 * source for a lead who hasn't replied). Null when Smartlead has none: the caller then refuses.
 */
async function threadStatsId(
  api: SmartleadApi,
  l: { campaign_id: string; lead_id: string | null },
): Promise<string | null> {
  if (!l.lead_id) return null;
  const sent = (await api.leadMessageHistory(l.campaign_id, l.lead_id)).filter(
    (h) => h.type.toUpperCase() === "SENT",
  );
  return sent.at(-1)?.stats_id ?? null;
}

export async function precheckSmartleadDelivery(
  req: { raw: string; id: string | null; timestamp: string | null; signature: string | null },
  secret: string | null,
  now: Date,
  cfg: SmartleadConfig = loadSmartleadConfig(),
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  if (!secret) return { status: 503, body: { error: "webhook_secret_not_set" } };
  if (new TextEncoder().encode(req.raw).length > cfg.webhook.max_body_bytes)
    return { status: 413, body: { error: "too_large" } };
  const v = await verifyStandardWebhook(
    secret,
    { id: req.id, timestamp: req.timestamp, signature: req.signature },
    req.raw,
    Math.floor(now.getTime() / 1000),
    cfg.webhook.tolerance_seconds,
  );
  // 400 stops Smartlead retrying (help-centre article 470): right for forged or stale deliveries.
  return v === "ok" ? null : { status: 400, body: { error: v } };
}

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
): Promise<{ status: number; body: Record<string, unknown>; wake?: string }> {
  const cfg = d.cfg ?? loadSmartleadConfig();
  const pre = await precheckSmartleadDelivery(req, secret, d.now(), cfg);
  if (pre) return pre;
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
  // Departments plan PR 2: a reply is also an event in its department's inbox (a pointer to the stored
  // payload, never a copy). Recorded on a replay too (it adds nothing if already there), so a delivery
  // whose first attempt died between the two writes still reaches the inbox.
  const event =
    kind === "EMAIL_REPLY"
      ? await recordKindEvent(d.storage, {
          source: "smartlead",
          source_id: req.id as string,
          kind: "reply_received",
          payload: { provider: PROVIDER, webhook_event_id: req.id as string },
          untrusted: true,
          now: d.now(),
          synthetic: d.synthetic,
        })
      : null;
  const wake = event ? { wake: event.department } : {};
  if (!first) return { status: 200, body: { replay: true }, ...wake };
  switch (kind) {
    case "EMAIL_SENT": {
      const queued = leads
        .filter((l) => l.status === "queued" && String(l.campaign_id) === String(ev.campaign_id))
        .at(-1);
      // EMAIL_SENT's `message_id` is the email's Message-ID, not the `stats_id` a threaded reply needs
      // (Smartlead webhook events reference, read 2026-12-22), so no thread id is recorded here.
      if (queued) await d.storage.providerLeads.setStatus(PROVIDER, queued.touch_id, "sent");
      return { status: 200, body: { handled: kind } };
    }
    case "EMAIL_REPLY": {
      // The documented thread id: answer in this thread with email_stats_id = stats_id.
      const statsId = typeof ev.stats_id === "string" && ev.stats_id ? ev.stats_id : null;
      const anchor = leads
        .filter((l) => l.status === "sent" && String(l.campaign_id) === String(ev.campaign_id))
        .at(-1);
      if (statsId && anchor)
        await d.storage.providerLeads.setStatus(PROVIDER, anchor.touch_id, anchor.status, {
          email_stats_id: statsId,
        });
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
        ...wake,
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
  // Review fix 4: a breaker's pause reaches Smartlead at once (read back; unconfirmed = urgent incident).
  if (d.api) await enforcePauses(d, "breaker");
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
  // Review fix 4: a breaker's pause reaches Smartlead at once (read back; unconfirmed = urgent incident).
  if (d.api) await enforcePauses(d, "breaker");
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
