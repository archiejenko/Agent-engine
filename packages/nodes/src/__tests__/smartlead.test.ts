import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type InfraConfig,
  loadDecisionsConfig,
  loadInfraConfig,
  loadSmartleadConfig,
} from "@ae/config";
import { AgentLimitError, fixerStorage } from "@ae/guardrails";
import {
  allocateForTest,
  createTask,
  decide,
  expireDecisions,
  K,
  KeyRing,
  parsePlaybook,
  processInbox,
  queuePaused,
  registerOutreachTools,
  SpendCapError,
  SpendGateway,
  setKillSwitch,
  setQueuePaused,
  syncDecisions,
  ToolRegistry,
} from "@ae/infra";
import {
  FakeKeyStore,
  FakeModel,
  FakeSmartleadApi,
  InMemoryQueue,
  signStandardWebhook,
  verifyStandardWebhook,
} from "@ae/ports";
import type { Storage, StoredTask } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearVerifiedCampaigns,
  enforcePauses,
  ensureCampaign,
  handleSmartleadWebhook,
  inboxLimits,
  LAUNCH_DECISION,
  launchApprovedCampaigns,
  launchRef,
  type ProviderDeps,
  providerSweep,
  reofferHeldEmails,
  SmartleadEmailSender,
  SmartleadInbox,
  sha256Hex,
} from "../email-provider.ts";
import { isHostileReply } from "../handle-reply.ts";
import { realEvalProblem } from "../real-evals.ts";
import { makeSuppressor } from "../suppress.ts";

/** v4 Phase 3, integrations I3: Smartlead as the email provider (fakes only; no network). */
const ROOT = join(import.meta.dirname, "../../../..");
const SECRET = `whsec_${btoa("smartlead-test-signing-secret-32bytes!!")}`;
const ENTITY = "01234567";

let storage: Storage;
let api: FakeSmartleadApi;
let made: number;
let deps: ProviderDeps;
let tools: ToolRegistry;
let task: StoredTask;
let cfg: InfraConfig;
/** The one suppression function, live (not dry run) against the fake Smartlead. */
const suppress = () =>
  makeSuppressor({ storage, api: () => api, dryRun: async () => false, synthetic: true });

const liveCfg = (): InfraConfig => {
  const c = structuredClone(loadInfraConfig());
  c.sender.from_email = "hello@sender.example";
  c.sender.legal.company_number = "12345678";
  c.sender.legal.registered_office = "1 Test Street, Manchester";
  return c;
};

const sendArgs = (to: string, attempt = 1, entity = ENTITY) => ({
  thread_id: `opportunity:sl-${to}`,
  attempt,
  entity_id: entity,
  recipients: [to],
  contact_source: "company_website",
  company_type: "ltd",
  company_domain: to.split("@")[1],
  subject: "A quick idea",
  body: "Hello",
});
/** One company per recipient (the 90-day per-company cooldown would block a second send to the same one). */
const entityFor = (to: string) => {
  let h = 0;
  for (const ch of to) h = (h * 31 + ch.charCodeAt(0)) % 100_000_000;
  return String(h).padStart(8, "0");
};
/**
 * Archie's decision 2: a new campaign is created PAUSED. This goes through the real path: the first
 * attempt creates it and opens the launch card; Archie approves it on the dashboard; the sweep re-checks
 * and starts it. Returns the campaign id (or null if the card can't offer "launch").
 */
const launchInbox = async (): Promise<string | null> => {
  const p = await storage.inboxProviders.get("inbox_a");
  const row = p?.campaign_id ? await storage.providerCampaigns.get(p.campaign_id) : null;
  if (row?.engine_status === "active") return row.campaign_id;
  await ensureCampaign(deps, "inbox_a").catch(() => null);
  const id = (await storage.inboxProviders.get("inbox_a"))?.campaign_id as string;
  const card = await storage.decisions.openFor(LAUNCH_DECISION, launchRef(id));
  if (!card?.options.some((o) => o.key === "launch")) return null;
  await decide(
    { storage, cfg, dcfg: loadDecisionsConfig(), now: () => new Date() },
    card.id,
    "launch",
    "archie",
    {},
    { channel: "dashboard" },
  );
  await providerSweep(deps, { dryRun: false });
  return id;
};
const send = async (to: string, attempt = 1, o: { launch?: boolean } = {}) => {
  if (o.launch !== false) await launchInbox();
  // Since outbound Phase 3 a send needs an approved campaign allocation (PLAN-outbound.md §7).
  const entity = entityFor(to);
  if (!(await storage.campaignAllocations.forBusiness(`gb-ch:${entity}`)).length)
    await allocateForTest(storage, cfg, [entity]);
  return tools.call("send_email", sendArgs(to, attempt, entity), {
    task,
    role: "operator",
    step_tools: ["send_email"],
  });
};

async function webhook(
  body: Record<string, unknown>,
  o: { id?: string; ts?: number; secret?: string } = {},
) {
  const raw = JSON.stringify(body);
  const id = o.id ?? `msg_${crypto.randomUUID()}`;
  const ts = String(o.ts ?? Math.floor(Date.now() / 1000));
  return handleSmartleadWebhook(
    { ...deps, api },
    {
      raw,
      id,
      timestamp: ts,
      signature: await signStandardWebhook(o.secret ?? SECRET, id, ts, raw),
    },
    SECRET,
    { dryRun: false, suppress: suppress() },
  );
}

beforeEach(async () => {
  clearVerifiedCampaigns();
  storage = await openSqliteStorage(":memory:");
  api = new FakeSmartleadApi([
    { id: "1", from_email: "hello@sender.example", message_per_day: 30, daily_sent_count: 0 },
  ]);
  made = 0;
  deps = { storage, api, now: () => new Date(), synthetic: true };
  const warm = new Date(Date.now() - 40 * 86_400_000).toISOString();
  await storage.guardrails.inboxes.add({
    inbox_id: "inbox_a",
    domain: "sender.example",
    market: "UK",
    warmup_started_at: warm,
  });
  await storage.guardrails.inboxes.setHealth("inbox_a", "ok", 40);
  await storage.inboxProviders.set("inbox_a", {
    account_id: "1",
    campaign_id: null,
    daily_limit: 30,
  });
  cfg = liveCfg();
  tools = new ToolRegistry(storage, cfg);
  const store = new FakeKeyStore();
  await store.put("SMARTLEAD_API_KEY", "smartlead-test-key-0123456789");
  tools.keys = new KeyRing(store, storage);
  const sender = new SmartleadEmailSender(
    { storage, now: () => new Date(), synthetic: true },
    () => {
      made++;
      return api;
    },
    "UK",
    // These tests are about the send path itself; the real-model eval precondition has its own tests.
    () => null,
  );
  registerOutreachTools(tools, { storage, cfg, email: sender });
  const SKILL = readFileSync(join(ROOT, "playbooks/sme_outreach/SKILL.md"), "utf8");
  task = (
    await createTask(
      storage,
      cfg,
      new Map([["sme_outreach", await parsePlaybook(SKILL)]]),
      new InMemoryQueue(),
      {
        idempotency_key: "sl",
        playbook: "sme_outreach",
        revenue_path: "sme_outreach",
        source_ref: "test:sl",
        lane: "open",
      },
    )
  ).task;
  await setKillSwitch(storage, "global", false, "test");
});

describe("config: one step, tracking off (Archie, 2026-12-01)", () => {
  it("the shipped template loads with both DONT_TRACK flags and one step", () => {
    const c = loadSmartleadConfig();
    expect(c.campaign_template.track_settings).toEqual([
      "DONT_TRACK_EMAIL_OPEN",
      "DONT_TRACK_LINK_CLICK",
    ]);
    expect(c.campaign_template.sequence_steps).toBe(1);
  });
  it("a two-step sequence or tracking left on is refused", () => {
    const raw = JSON.parse(readFileSync(join(ROOT, "packages/config/src/smartlead.json"), "utf8"));
    expect(() =>
      loadSmartleadConfig({
        ...raw,
        campaign_template: { ...raw.campaign_template, sequence_steps: 2 },
      }),
    ).toThrow(/one step only/);
    expect(() =>
      loadSmartleadConfig({
        ...raw,
        campaign_template: { ...raw.campaign_template, track_settings: ["DONT_TRACK_LINK_CLICK"] },
      }),
    ).toThrow(/DONT_TRACK_EMAIL_OPEN is required/);
  });
});

describe("campaigns: created one-step with tracking off, read back before use", () => {
  it("the first send sets up the inbox's campaign, and it reads back right", async () => {
    await send("info@acme.example");
    const [id, c] = [...api.campaigns.entries()][0] ?? [];
    expect(id).toBeTruthy();
    expect(c?.steps).toBe(1);
    expect(c?.track).toEqual(["DONT_TRACK_EMAIL_OPEN", "DONT_TRACK_LINK_CLICK"]);
    expect(c?.accounts).toEqual(["1"]);
  });
  it("a campaign whose tracking doesn't read back off can't be launched, and nothing is queued", async () => {
    api.ignoreTrackingSettings = true;
    expect(await launchInbox()).toBeNull();
    const id = (await storage.inboxProviders.get("inbox_a"))?.campaign_id as string;
    const card = await storage.decisions.openFor(LAUNCH_DECISION, launchRef(id));
    expect(card?.summary).toMatch(/open and click tracking aren't both off/);
    expect(card?.options.map((o) => o.key)).toEqual(["stay_paused"]);
    await expect(send("info@acme.example")).rejects.toThrow(/paused until you launch it/);
    expect([...api.leads.values()]).toHaveLength(0);
    expect(api.statusHistory.some((h) => h.status === "ACTIVE")).toBe(false);
  });
  it("a campaign changed to two steps behind our back is refused on read-back", async () => {
    const id = (await launchInbox()) as string;
    clearVerifiedCampaigns();
    const c = api.campaigns.get(id);
    if (c) c.steps = 2;
    await expect(ensureCampaign(deps, "inbox_a")).rejects.toThrow(/2 steps/);
  });
});

describe("the queued-lead pull (Archie's addition 1)", () => {
  it("a lead queued, then suppressed (opt-out), never sends", async () => {
    await send("info@acme.example");
    expect([...api.leads.values()].map((l) => l.state)).toEqual(["queued"]);
    await suppress()({
      email: "info@acme.example",
      business_id: `gb-ch:${ENTITY}`,
      source: "opt_out",
      market: "UK",
      reason: "test",
    });
    expect(api.flush()).toEqual([]);
    expect([...api.leads.values()].map((l) => l.state)).toEqual(["deleted"]);
    const lead = (await storage.providerLeads.queued("smartlead")).length;
    expect(lead).toBe(0);
    expect(api.blocked).toContain("info@acme.example");
  });
  it("a LEAD_UNSUBSCRIBED webhook pulls the queued lead too", async () => {
    await send("info@acme.example");
    const r = await webhook({
      event_type: "LEAD_UNSUBSCRIBED",
      lead_email: "info@acme.example",
      campaign_id: 1000,
    });
    expect(r.status).toBe(200);
    expect(api.flush()).toEqual([]);
  });
  it("a suppression written elsewhere (the dashboard) is caught by the sweep before Smartlead sends", async () => {
    await send("info@acme.example");
    await storage.guardrails.suppression.add({
      key: "acme.example",
      reason: "domain opt-out",
      scope: "domain",
      market: "UK",
      source: "opt_out",
    } as never);
    const r = await providerSweep(deps, { dryRun: false });
    expect(r.pulled).toBe(1);
    expect(api.flush()).toEqual([]);
  });
  it("when delete AND pause fail, the campaign is paused, ONE card opens, and nothing sends", async () => {
    await send("info@acme.example");
    await send("info@other.example");
    api.failDeletes = true;
    api.failPauses = true;
    await suppress()({
      email: "info@acme.example",
      business_id: null,
      source: "opt_out",
      market: "UK",
      reason: "t",
    });
    expect(api.flush()).toEqual([]);
    const cards = await storage.decisions.list({ type: "provider_pull_failed", limit: 10 });
    expect(cards).toHaveLength(1);
    expect(cards[0]?.safe_default).toBe("stay_paused");
  });
  it("a lead NOT covered by the suppression still sends", async () => {
    await send("info@acme.example");
    await send("info@other.example");
    await suppress()({
      email: "info@acme.example",
      business_id: null,
      source: "opt_out",
      market: "UK",
      reason: "t",
    });
    expect(api.flush().map((x) => x.email)).toEqual(["info@other.example"]);
  });
});

describe("webhooks: signed, once only", () => {
  it("a replay (same webhook-id) is ignored", async () => {
    const body = { event_type: "LEAD_UNSUBSCRIBED", lead_email: "x@acme.example", campaign_id: 1 };
    const a = await webhook(body, { id: "msg_same" });
    const b = await webhook(body, { id: "msg_same" });
    expect(a.body).toEqual({ handled: "LEAD_UNSUBSCRIBED" });
    expect(b.body).toEqual({ replay: true });
  });
  it("a forged signature and a stale timestamp are refused with 400 (Smartlead stops retrying)", async () => {
    const forged = await webhook(
      { event_type: "LEAD_UNSUBSCRIBED", lead_email: "x@acme.example" },
      { secret: `whsec_${btoa("not-our-secret-at-all-32-bytes!!!!")}` },
    );
    expect(forged).toEqual({ status: 400, body: { error: "bad_signature" } });
    const stale = await webhook(
      { event_type: "LEAD_UNSUBSCRIBED", lead_email: "x@acme.example" },
      { ts: Math.floor(Date.now() / 1000) - 3600 },
    );
    expect(stale).toEqual({ status: 400, body: { error: "stale" } });
    expect(
      await storage.guardrails.suppression.firstListed(
        ["x@acme.example"],
        new Date().toISOString(),
      ),
    ).toBeNull();
  });
  it("the signature check matches the Standard Webhooks scheme", async () => {
    const sig = await signStandardWebhook(SECRET, "msg_1", "1700000000", '{"a":1}');
    expect(
      await verifyStandardWebhook(
        SECRET,
        { id: "msg_1", timestamp: "1700000000", signature: `v1,bad ${sig}` },
        '{"a":1}',
        1700000000,
        300,
      ),
    ).toBe("ok");
    expect(
      await verifyStandardWebhook(
        SECRET,
        { id: "msg_1", timestamp: "1700000000", signature: sig },
        '{"a":2}',
        1700000000,
        300,
      ),
    ).toBe("bad_signature");
  });
  it("open and click events are never subscribed: they're acknowledged and ignored", async () => {
    const r = await webhook({ event_type: "EMAIL_OPEN", to_email: "x@acme.example" });
    expect(r.body).toEqual({ ignored: "EMAIL_OPEN" });
  });
});

describe("bounces feed the breaker", () => {
  it("more than 5 hard bounces from one inbox in an hour pause that inbox (one card)", async () => {
    for (let i = 0; i < 6; i++) await send(`info@b${i}.example`);
    let last: Awaited<ReturnType<typeof webhook>> | null = null;
    for (let i = 0; i < 6; i++)
      last = await webhook({
        event_type: "EMAIL_BOUNCE",
        to_email: `info@b${i}.example`,
        campaign_id: 1000,
      });
    expect(last?.body.breaker_trips).toBe(1);
    expect(await storage.decisions.list({ type: "breaker", limit: 10 })).toHaveLength(1);
    const inbox = (await storage.guardrails.inboxes.list("UK")).find(
      (i) => i.inbox_id === "inbox_a",
    );
    expect(inbox?.health).toBe("paused");
    expect(
      await storage.guardrails.suppression.firstListed(
        ["info@b0.example"],
        new Date().toISOString(),
      ),
    ).not.toBeNull();
  });
});

describe("sending through Smartlead, under every existing check", () => {
  it("dry run never builds the client or touches Smartlead", async () => {
    await setKillSwitch(storage, "global", true, "test");
    const r = await send("info@acme.example", 1, { launch: false });
    expect(r.dry_run).toBe(true);
    expect(made).toBe(0);
    expect(api.calls).toEqual([]);
  });
  it("the same task and arguments never queue twice (rule 17)", async () => {
    await send("info@acme.example");
    await send("info@acme.example");
    expect([...api.leads.values()]).toHaveLength(1);
  });
  it("a suppressed address is refused by send_email's own checks before Smartlead sees it", async () => {
    await storage.suppressions.add("info@acme.example", "opted out");
    const r = await send("info@acme.example");
    expect((r.result as { sent: boolean }).sent).toBe(false);
    expect(api.calls.filter((c) => c.op === "addLead")).toEqual([]);
  });
  it("the inbox's limit is the lower of ours (40 after warm-up) and Smartlead's (30)", async () => {
    const [a] = await inboxLimits(deps, "UK");
    expect(a?.limit).toBe(30);
    await storage.inboxProviders.set("inbox_a", {
      account_id: "1",
      campaign_id: null,
      daily_limit: 100,
    });
    expect((await inboxLimits(deps, "UK"))[0]?.limit).toBe(40);
  });
});

describe("replies come in through the existing inbox processing", () => {
  it("a reply webhook stops the thread's follow-ups", async () => {
    await send("info@acme.example");
    await webhook({
      event_type: "EMAIL_SENT",
      to_email: "info@acme.example",
      campaign_id: 1000,
      message_id: "m1",
    });
    await webhook({
      event_type: "EMAIL_REPLY",
      to_email: "info@acme.example",
      from_email: "hello@sender.example",
      subject: "Re: A quick idea",
      preview_text: "Sounds good, call me",
      campaign_id: 1000,
    });
    const inbox = new SmartleadInbox(storage);
    const got = await inbox.poll("2000-01-01");
    expect(got).toHaveLength(1);
    expect(got[0]?.in_reply_to).toBeTruthy();
    const r = await processInbox(storage, cfg, inbox, "2000-01-01", suppress());
    expect(r.replies).toBe(1);
  });
});

describe("v4 Phase 4, addition 2: the sweep re-reads every campaign", () => {
  it("tracking switched on behind our back: the sweep pauses the campaign and opens ONE card", async () => {
    await send("info@acme.example");
    const [id, c] = [...api.campaigns.entries()][0] ?? [];
    if (c) c.track = ["DONT_TRACK_LINK_CLICK"]; // open tracking turned on in Smartlead's UI
    const a = await providerSweep(deps, { dryRun: false });
    const b = await providerSweep(deps, { dryRun: false }); // every 5 minutes: never a second card
    expect(a.unsafe_campaigns).toEqual([id]);
    expect(b.unsafe_campaigns).toEqual([id]);
    expect(api.campaigns.get(id as string)?.status).toBe("PAUSED");
    const cards = await storage.decisions.list({ type: "provider_campaign_unsafe", limit: 10 });
    expect(cards).toHaveLength(1);
    expect(cards[0]?.safe_default).toBe("stay_paused");
    expect(cards[0]?.summary).toMatch(/DONT_TRACK_EMAIL_OPEN/);
    // Nothing more goes into it: the next send re-reads the campaign and is refused.
    await expect(send("info@second.example")).rejects.toThrow(/paused|tracking/);
  });
  it("a campaign changed to more than one step is paused by the sweep too", async () => {
    await send("info@acme.example");
    const [id, c] = [...api.campaigns.entries()][0] ?? [];
    if (c) c.steps = 2;
    expect((await providerSweep(deps, { dryRun: false })).unsafe_campaigns).toEqual([id]);
    expect(api.campaigns.get(id as string)?.status).toBe("PAUSED");
    expect(
      await storage.decisions.list({ type: "provider_campaign_unsafe", limit: 10 }),
    ).toHaveLength(1);
  });
  it("a campaign that reads back right is left alone", async () => {
    await send("info@acme.example");
    expect((await providerSweep(deps, { dryRun: false })).unsafe_campaigns).toEqual([]);
    expect([...api.campaigns.values()][0]?.status).toBe("ACTIVE");
  });
  it("a dry-run sweep never reads Smartlead", async () => {
    await send("info@acme.example");
    const before = api.calls.length;
    await providerSweep(deps, { dryRun: true });
    expect(api.calls.length).toBe(before);
  });
});

describe("v4 Phase 4, addition 3: hostile replies count as complaints for the breaker", () => {
  const reply = (to: string, text: string) =>
    webhook({
      event_type: "EMAIL_REPLY",
      to_email: to,
      from_email: "hello@sender.example",
      subject: "Re: A quick idea",
      preview_text: text,
      campaign_id: 1000,
    });
  it("a hostile reply is suppressed AND counted: the complaint breaker pauses the domain's inboxes", async () => {
    await send("info@acme.example");
    const r = await reply("info@acme.example", "This is spam. Reported.");
    expect(r.body).toMatchObject({ complaint: true, breaker_trips: 1 });
    expect(await storage.suppressions.isSuppressed("info@acme.example")).toBe(true);
    expect((await storage.guardrails.inboxes.list())[0]?.health).toBe("paused");
    const cards = await storage.decisions.list({ type: "breaker", limit: 10 });
    expect(cards).toHaveLength(1);
    expect(cards[0]?.context).toMatchObject({ kind: "complaint_rate" });
  });
  it("a bare STOP is an opt-out and a complaint", async () => {
    await send("info@acme.example");
    const r = await reply("info@acme.example", "STOP");
    expect(r.body).toMatchObject({ opt_out: true, complaint: true });
  });
  it("a polite opt-out is suppressed but not counted as a complaint", async () => {
    await send("info@acme.example");
    const r = await reply("info@acme.example", "Please remove us from your list, thanks.");
    expect(r.body).toMatchObject({ opt_out: true, complaint: false, breaker_trips: 0 });
    expect(await storage.suppressions.isSuppressed("info@acme.example")).toBe(true);
    expect((await storage.guardrails.inboxes.list())[0]?.health).toBe("ok");
  });
  it("the hostile-reply rules: spam, reported, abuse and a bare stop count; look-alikes don't", () => {
    const h = (body: string) => isHostileReply({ subject: "Re: A quick idea", body });
    for (const t of [
      "This is spam",
      "Reported.",
      "I'll be reporting you to the ICO",
      "Piss off",
      "STOP",
      "Hi, please stop.",
      "Stop it now!",
      "This is a scam",
    ])
      expect(h(t), t).toBe(true);
    for (const t of [
      "Could you stop by on Thursday?",
      "Send me the report you mentioned",
      "Please stop emailing us, we're not interested.",
      "Sounds good, call me",
    ])
      expect(h(t), t).toBe(false);
  });
});

describe("v4 Phase 4, addition 4: no live send before the real-model evals pass", () => {
  it("the production sender refuses a live send while any eval set lacks a real-model pass; nothing reaches Smartlead", async () => {
    const strict = new SmartleadEmailSender(
      { storage, now: () => new Date(), synthetic: true },
      () => {
        made++;
        return api;
      },
    );
    expect(realEvalProblem()).toMatch(/missing .*handle_reply/);
    await expect(
      strict.send(
        {
          to: "info@acme.example",
          subject: "s",
          body: "b",
          from: "hello@sender.example",
          actor: "sme_outreach",
        } as never,
        false,
        { SMARTLEAD_API_KEY: "k" },
      ),
    ).rejects.toThrow(/real model/);
    expect(made).toBe(0);
    expect(api.calls).toEqual([]);
    // A dry run is unaffected.
    expect(
      (await strict.send({ to: "info@acme.example", subject: "s", body: "b" } as never, true))
        .delivered,
    ).toBe(false);
  });
  it("every set needs a pass at its CURRENT hash: a stale or failed run doesn't count", () => {
    const manifest = { a: "h1", b: "h2" };
    const run = (eval_set: string, sha256: string, passed = true) => ({
      eval_set,
      sha256,
      passed,
      model: "m",
      at: "2026-12-02",
    });
    expect(realEvalProblem(["a", "b"], manifest, [run("a", "h1"), run("b", "h2")])).toBeNull();
    expect(realEvalProblem(["a", "b"], manifest, [run("a", "h1"), run("b", "old")])).toMatch(
      /missing b$/,
    );
    expect(realEvalProblem(["a", "b"], manifest, [run("a", "h1"), run("b", "h2", false)])).toMatch(
      /missing b$/,
    );
    expect(realEvalProblem(["a", "b"], manifest, [])).toMatch(/missing a, b$/);
  });
});

describe("Archie's decision 2 (2026-12-13): campaigns are created PAUSED; only a dashboard launch starts one", () => {
  const ddeps = (now = () => new Date()) => ({
    storage,
    cfg,
    dcfg: loadDecisionsConfig(),
    now,
  });
  const campaignId = async () =>
    (await storage.inboxProviders.get("inbox_a"))?.campaign_id as string;
  const card = async () =>
    storage.decisions.openFor(LAUNCH_DECISION, launchRef(await campaignId()));
  const everActive = () => api.statusHistory.some((h) => h.status === "ACTIVE");
  /** Smartlead changes a campaign's status on its side (not through our API calls). */
  const smartleadSets = (id: string, status: string) => {
    const c = api.campaigns.get(id);
    if (c) c.status = status;
  };

  it("a new campaign is created paused, a launch card shows the checks, and the send is refused", async () => {
    await expect(ensureCampaign(deps, "inbox_a")).rejects.toThrow(/paused until you launch it/);
    const id = await campaignId();
    expect(api.statusHistory.filter((h) => h.id === id).map((h) => h.status)).toEqual([
      "DRAFTED",
      "PAUSED",
    ]);
    expect((await storage.providerCampaigns.get(id))?.engine_status).toBe("awaiting_launch");
    const c = await card();
    expect(c?.options.map((o) => o.key)).toEqual(["launch", "stay_paused"]);
    expect(c?.safe_default).toBe("stay_paused");
    // What Archie sees: the sequence copy, the sending inbox, tracking off and the daily limit.
    expect(c?.summary).toMatch(
      /Sequence copy: 1 step\(s\): subject "\{\{subject\}\}", body "\{\{body\}\}"/,
    );
    expect(c?.summary).toMatch(/Sending inbox: hello@sender\.example \(inbox inbox_a/);
    expect(c?.summary).toMatch(
      /Tracking off: tracking settings: DONT_TRACK_EMAIL_OPEN, DONT_TRACK_LINK_CLICK/,
    );
    expect(c?.summary).toMatch(/Daily send limit: 30 a day \(our warm-up limit 40, Smartlead's 30/);
    // A second attempt never stacks a second card.
    await expect(ensureCampaign(deps, "inbox_a")).rejects.toThrow(/paused/);
    expect(await storage.decisions.list({ type: LAUNCH_DECISION, limit: 10 })).toHaveLength(1);
    expect(everActive()).toBe(false);
  });

  it("without an approval, sweeps never start it", async () => {
    await ensureCampaign(deps, "inbox_a").catch(() => null);
    for (let i = 0; i < 3; i++) await providerSweep(deps, { dryRun: false });
    expect(everActive()).toBe(false);
    expect([...api.leads.values()]).toHaveLength(0);
  });

  it("a defaulted launch card (no answer by the deadline) starts nothing", async () => {
    await ensureCampaign(deps, "inbox_a").catch(() => null);
    const late = new Date(Date.now() + 30 * 86_400_000);
    await expireDecisions(ddeps(() => late));
    const c = await storage.decisions.get(
      (await storage.decisions.list({ type: LAUNCH_DECISION, limit: 1 }))[0]?.id as string,
    );
    expect(c?.status).toBe("defaulted");
    await providerSweep(deps, { dryRun: false });
    expect(everActive()).toBe(false);
    expect((await storage.providerCampaigns.get(await campaignId()))?.engine_status).toBe(
      "awaiting_launch",
    );
  });

  it("a launch can't be approved from Telegram", async () => {
    await ensureCampaign(deps, "inbox_a").catch(() => null);
    const c = await card();
    await expect(
      decide(ddeps(), c?.id as string, "launch", "archie (telegram)", {}, { channel: "telegram" }),
    ).rejects.toThrow(/telegram_refused/);
    await providerSweep(deps, { dryRun: false });
    expect(everActive()).toBe(false);
  });

  it("Archie's dashboard launch: the sweep re-checks, starts it once, and both sides say active", async () => {
    await ensureCampaign(deps, "inbox_a").catch(() => null);
    const c = await card();
    const id = await campaignId();
    await decide(ddeps(), c?.id as string, "launch", "archie", {}, { channel: "dashboard" });
    expect((await storage.providerCampaigns.get(id))?.engine_status).toBe("launch_approved");
    expect(everActive()).toBe(false); // nothing starts in decide(): only the sweep starts it
    const r = await providerSweep(deps, { dryRun: false });
    expect(r.launched).toEqual([id]);
    const row = await storage.providerCampaigns.get(id);
    expect(row?.engine_status).toBe("active");
    expect(row?.observed_status).toBe("ACTIVE");
    expect(
      api.calls.filter(
        (x) => x.op === "setCampaignStatus" && (x.args as { status: string }).status === "START",
      ),
    ).toHaveLength(1);
    // A later sweep finds them matching: no mismatch, no incident, no second start.
    const again = await providerSweep(deps, { dryRun: false });
    expect(again.mismatches).toEqual([]);
    expect(again.launched).toEqual([]);
    expect(await storage.tickets.list({ type: "incident", includeSynthetic: true })).toHaveLength(
      0,
    );
    await send("info@acme.example");
    expect([...api.leads.values()]).toHaveLength(1);
  });

  it("a check that fails between approval and start stops the launch (stays paused, one card)", async () => {
    await ensureCampaign(deps, "inbox_a").catch(() => null);
    const id = await campaignId();
    await decide(
      ddeps(),
      (await card())?.id as string,
      "launch",
      "archie",
      {},
      { channel: "dashboard" },
    );
    const c = api.campaigns.get(id);
    if (c) c.track = ["DONT_TRACK_LINK_CLICK"]; // open tracking switched on behind our back
    const r = await providerSweep(deps, { dryRun: false });
    expect(r.launched).toEqual([]);
    expect(everActive()).toBe(false);
    expect((await storage.providerCampaigns.get(id))?.engine_status).toBe("paused");
    expect(
      await storage.decisions.list({ type: "provider_campaign_unsafe", limit: 10 }),
    ).toHaveLength(1);
  });

  it("a forged or reused approval never starts a campaign", async () => {
    await ensureCampaign(deps, "inbox_a").catch(() => null);
    const id = await campaignId();
    // Forged: the row says approved, but there is no dashboard decision behind it.
    await storage.providerCampaigns.setStatus({
      campaign_id: id,
      from: "awaiting_launch",
      to: "launch_approved",
      actor: "someone",
      reason: "forged",
      at: new Date().toISOString(),
      launch: { decision_id: "dec_fake", approval_id: "appr_fake" },
    });
    expect((await providerSweep(deps, { dryRun: false })).launch_refused[0]?.why).toMatch(
      /different campaign|no owner approval/,
    );
    expect(everActive()).toBe(false);
    // Reused: a real approval, used once, then copied back onto the row.
    expect(
      await storage.providerCampaigns.events({ campaign_id: id, kind: "check_failed" }),
    ).toHaveLength(1);
    // The original launch card is still open; Archie approves it for real.
    const c = await card();
    await decide(ddeps(), c?.id as string, "launch", "archie", {}, { channel: "dashboard" });
    await providerSweep(deps, { dryRun: false });
    expect((await storage.providerCampaigns.get(id))?.engine_status).toBe("active");
    const used = (await storage.providerCampaigns.get(id)) as {
      launch_decision_id: string;
      approval_id: string;
    };
    smartleadSets(id, "PAUSED"); // Smartlead paused it: the engine follows (mismatch)
    await providerSweep(deps, { dryRun: false });
    expect((await storage.providerCampaigns.get(id))?.engine_status).toBe("paused");
    await storage.providerCampaigns.setStatus({
      campaign_id: id,
      from: "paused",
      to: "launch_approved",
      actor: "someone",
      reason: "replayed",
      at: new Date().toISOString(),
      launch: { decision_id: used.launch_decision_id, approval_id: used.approval_id },
    });
    const starts = () =>
      api.calls.filter(
        (x) => x.op === "setCampaignStatus" && (x.args as { status: string }).status === "START",
      ).length;
    const before = starts();
    const r = await providerSweep(deps, { dryRun: false });
    expect(r.launch_refused[0]?.why).toMatch(/already used/);
    expect(starts()).toBe(before);
  });

  it("started in Smartlead behind our back: paused at once, recorded, ONE incident", async () => {
    await ensureCampaign(deps, "inbox_a").catch(() => null);
    const id = await campaignId();
    await api.setCampaignStatus(id, "START"); // someone pressed start in Smartlead
    const r = await providerSweep(deps, { dryRun: false });
    expect(r.mismatches).toEqual([id]);
    expect(api.campaigns.get(id)?.status).toBe("PAUSED");
    expect((await storage.providerCampaigns.get(id))?.engine_status).toBe("paused");
    await api.setCampaignStatus(id, "START");
    await providerSweep(deps, { dryRun: false });
    const incidents = await storage.tickets.list({ type: "incident", includeSynthetic: true });
    expect(incidents).toHaveLength(1); // deduped on the finding key while open
    expect(incidents[0]?.finding_key).toBe(`campaign_status_mismatch:${id}`);
    expect(incidents[0]?.status).toBe("in_progress");
    const ev = await storage.tickets.events(incidents[0]?.ticket_id as string);
    expect(ev.filter((e) => e.kind === "comment").length).toBeGreaterThanOrEqual(2);
    expect((await storage.alerts.list({ limit: 10 })).some((a) => a.kind === "watcher")).toBe(true);
    expect(
      await storage.providerCampaigns.events({ campaign_id: id, kind: "mismatch" }),
    ).toHaveLength(2);
  });

  it("paused in Smartlead while the engine had it active: the engine stops using it and asks again", async () => {
    const id = (await launchInbox()) as string;
    smartleadSets(id, "PAUSED");
    const r = await providerSweep(deps, { dryRun: false });
    expect(r.mismatches).toEqual([id]);
    expect((await storage.providerCampaigns.get(id))?.engine_status).toBe("paused");
    await expect(send("info@acme.example", 1, { launch: false })).rejects.toThrow(
      /paused until you launch it/,
    );
    expect(await card()).not.toBeNull(); // a fresh launch card
  });

  it("the watcher and the fixer can never create or launch a campaign", async () => {
    await expect(ensureCampaign(deps, "inbox_a", "watcher")).rejects.toThrow(AgentLimitError);
    expect(api.calls.filter((c) => c.op === "createCampaign")).toHaveLength(0);
    await ensureCampaign(deps, "inbox_a").catch(() => null);
    await decide(
      ddeps(),
      (await card())?.id as string,
      "launch",
      "archie",
      {},
      { channel: "dashboard" },
    );
    await expect(launchApprovedCampaigns(deps, "fixer")).rejects.toThrow(AgentLimitError);
    expect(everActive()).toBe(false);
  });

  it("START is sent from one place only: launchApprovedCampaigns", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          if (["node_modules", "__tests__", "dist", ".git", "data"].includes(e.name)) continue;
          walk(p);
        } else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) {
          const text = readFileSync(p, "utf8");
          if (/\.setCampaignStatus\([^)]*"START"/.test(text)) hits.push(p.slice(ROOT.length + 1));
        }
      }
    };
    walk(join(ROOT, "packages"));
    walk(join(ROOT, "apps"));
    expect(hits).toEqual(["packages/nodes/src/email-provider.ts"]);
    const src = readFileSync(join(ROOT, "packages/nodes/src/email-provider.ts"), "utf8");
    const fn = src.slice(src.indexOf("export async function launchApprovedCampaigns"));
    const body = fn.slice(0, fn.indexOf("\n}\n"));
    expect(src.match(/"START"/g)).toHaveLength(1);
    expect(body).toMatch(/"START"/);
  });
});

/**
 * Review fix 3 (2026-12-14): a follow-up (a reply in the earlier email's thread) passes the SAME send gate
 * as a first email: campaign active in the engine, launched with Archie's dashboard approval, settings
 * read back, inbox healthy and under today's limit. A paused campaign sends nothing at all.
 */
describe("review fix 3: follow-ups and thread replies go through the same send gate", () => {
  const keys = { SMARTLEAD_API_KEY: "smartlead-test-key-0123456789" };
  const sender = () =>
    new SmartleadEmailSender(
      { storage, now: () => new Date(), synthetic: true },
      () => api,
      "UK",
      () => null,
    );
  const msg = (ref: string) => ({
    to: "info@acme.example",
    from: "hello@sender.example",
    subject: "Re: A quick idea",
    body: "Following up",
    ref,
    actor: "sme_outreach",
  });
  const replies = () => api.calls.filter((c) => c.op === "replyInThread");
  /** The fake Smartlead's lead id for an address (what addLead returned). */
  const leadIdOf = (email: string) =>
    [...api.leads.entries()].filter(([, l]) => l.email === email).at(-1)?.[0] as string;
  /** A first email queued and reported sent by Smartlead (so a thread exists to reply in). */
  const firstEmailSent = async () => {
    await send("info@acme.example");
    const campaign = (await storage.inboxProviders.get("inbox_a"))?.campaign_id as string;
    await webhook({
      event_type: "EMAIL_SENT",
      to_email: "info@acme.example",
      campaign_id: Number(campaign),
      message_id: "<msg-1@sender.example>",
    });
    const sent = (await storage.providerLeads.queued("smartlead")).length;
    expect(sent).toBe(0); // the lead is now "sent"
    // Smartlead's message history gives the stats_id a threaded reply needs.
    api.history.set(leadIdOf("info@acme.example"), [
      { stats_id: "stats-1", type: "SENT", message_id: "<msg-1@sender.example>", time: null },
    ]);
    return campaign;
  };

  /**
   * Smartlead's webhook events reference (api.smartlead.ai/api-reference/webhooks/events, read 2026-12-22):
   * "To answer in the same thread, call Reply to Campaign Lead with email_stats_id = stats_id". These
   * payloads are the documented example shapes, field for field.
   */
  const DOC_EMAIL_SENT = (campaign: string) => ({
    event_type: "EMAIL_SENT",
    from_email: "hello@sender.example",
    to_email: "info@acme.example",
    to_name: "John Doe",
    time_sent: "2025-01-15T09:00:00Z",
    campaign_name: "Q1 Outreach",
    campaign_id: Number(campaign),
    sequence_number: 1,
    custom_subject: "A quick idea",
    custom_email_message: "<html>Email body content...</html>",
    message_id: "abc123def456",
  });
  const DOC_EMAIL_REPLY = (campaign: string) => ({
    event_type: "EMAIL_REPLY",
    from_email: "hello@sender.example",
    subject: "Re: A quick idea",
    to_email: "info@acme.example",
    to_name: "John Doe",
    time_replied: "2025-01-15T11:00:00Z",
    reply_body: "<html>Thanks for reaching out. I'm interested...</html>",
    preview_text: "Thanks for reaching out. I'm interested...",
    campaign_name: "Q1 Outreach",
    campaign_id: Number(campaign),
    client_id: 456,
    sequence_number: 1,
    stats_id: "9f0c2a1e-5b7d-4c3e-8a21-0d6f4b2e7c91",
    sl_email_lead_id: 7890,
    sl_email_lead_map_id: 4567,
    reply_source: "CAMPAIGN",
    sent_message: { message_id: "<sw-1a2b3c@yourcompany.com>", time: "2025-01-15T09:00:00Z" },
    reply_message: {
      message_id: "<CAF9x2@mail.example.com>",
      subject: "Re: A quick idea",
      text: "Thanks for reaching out. I'm interested...",
      time: "2025-01-15T11:00:00Z",
      in_reply_to: "<sw-1a2b3c@yourcompany.com>",
      references: ["<sw-1a2b3c@yourcompany.com>"],
    },
  });
  const sentEmailAndCampaign = async () => {
    await send("info@acme.example");
    const campaign = (await storage.inboxProviders.get("inbox_a"))?.campaign_id as string;
    await webhook(DOC_EMAIL_SENT(campaign));
    return campaign;
  };

  it("EMAIL_SENT's message_id is never used as the thread id", async () => {
    await sentEmailAndCampaign();
    const rows = await storage.providerLeads.byRecipient(
      "smartlead",
      await sha256Hex("info@acme.example"),
    );
    expect(rows.at(-1)?.status).toBe("sent");
    expect(rows.at(-1)?.email_stats_id).toBeNull();
    // No history at Smartlead and no reply: the follow-up is refused rather than sent unthreaded.
    await expect(sender().send(msg("t1#2"), false, keys)).rejects.toThrow(/no Smartlead stats_id/);
    expect(replies()).toHaveLength(0);
    expect(api.replies.some((r) => r.email_stats_id === "abc123def456")).toBe(false);
  });

  it("a reply's stats_id is recorded and a later threaded send uses it", async () => {
    const campaign = await sentEmailAndCampaign();
    await webhook(DOC_EMAIL_REPLY(campaign));
    const row = (
      await storage.providerLeads.byRecipient("smartlead", await sha256Hex("info@acme.example"))
    ).at(-1);
    expect(row?.email_stats_id).toBe("9f0c2a1e-5b7d-4c3e-8a21-0d6f4b2e7c91");
    await sender().send(msg("t1#2"), false, keys);
    expect(api.replies.at(-1)?.email_stats_id).toBe("9f0c2a1e-5b7d-4c3e-8a21-0d6f4b2e7c91");
    // The recorded stats id is used directly: no history lookup needed.
    expect(api.calls.some((c) => c.op === "leadMessageHistory")).toBe(false);
  });

  it("a follow-up to a lead who hasn't replied takes the SENT stats_id from message history", async () => {
    await sentEmailAndCampaign();
    api.history.set(leadIdOf("info@acme.example"), [
      { stats_id: "stats-sent-1", type: "SENT", message_id: "abc123def456", time: null },
    ]);
    await sender().send(msg("t1#2"), false, keys);
    expect(api.replies.at(-1)?.email_stats_id).toBe("stats-sent-1");
  });

  it("review fix 8: the send guard checks the real actor; the watcher, the fixer or no actor is refused", async () => {
    for (const actor of ["_watcher", "_fixer", "fixer", undefined]) {
      await expect(
        sender().send({ ...msg("t9#1"), actor } as never, false, keys),
        String(actor),
      ).rejects.toThrow(actor ? /may not send start/ : /must name who asked/);
    }
    expect(api.calls).toEqual([]);
  });
  it("on an active, launched campaign a follow-up replies in the thread and counts toward the daily limit", async () => {
    await firstEmailSent();
    const before = (await inboxLimits(deps, "UK"))[0]?.sent_today ?? 0;
    const r = await sender().send(msg("t1#2"), false, keys);
    expect(r.delivered).toBe(true);
    expect(replies()).toHaveLength(1);
    expect((await inboxLimits(deps, "UK"))[0]?.sent_today).toBe(before + 1);
  });

  it("a paused campaign sends nothing: the follow-up is refused and Smartlead never sees it", async () => {
    const id = await firstEmailSent();
    await storage.providerCampaigns.setStatus({
      campaign_id: id,
      from: "active",
      to: "paused",
      actor: "archie",
      reason: "paused from the dashboard",
      at: new Date().toISOString(),
    });
    await expect(sender().send(msg("t1#2"), false, keys)).rejects.toThrow(/paused/);
    expect(replies()).toHaveLength(0);
  });

  it("an inbox paused by the breaker refuses follow-ups too", async () => {
    await firstEmailSent();
    await storage.guardrails.inboxes.setHealth("inbox_a", "paused", 0);
    await expect(sender().send(msg("t1#2"), false, keys)).rejects.toThrow(/paused/);
    expect(replies()).toHaveLength(0);
  });

  it("an inbox at its daily limit refuses follow-ups too", async () => {
    await firstEmailSent();
    await storage.inboxProviders.set("inbox_a", {
      account_id: "1",
      campaign_id: (await storage.inboxProviders.get("inbox_a"))?.campaign_id ?? null,
      daily_limit: 1, // the first email already used it
    });
    await expect(sender().send(msg("t1#2"), false, keys)).rejects.toThrow(/daily limit/);
    expect(replies()).toHaveLength(0);
  });

  it("a campaign marked active without a valid dashboard launch approval refuses follow-ups and first emails", async () => {
    const id = await firstEmailSent();
    // Someone moves the row to active by hand, pointing at an approval that doesn't exist.
    const at = new Date().toISOString();
    await storage.providerCampaigns.setStatus({
      campaign_id: id,
      from: "active",
      to: "active",
      actor: "test",
      reason: "forged",
      at,
      launch: { decision_id: "dec_forged", approval_id: "appr_forged" },
    });
    expect((await storage.providerCampaigns.get(id))?.approval_id).toBe("appr_forged");
    await expect(sender().send(msg("t1#2"), false, keys)).rejects.toThrow(/approval/);
    expect(replies()).toHaveLength(0);
    // The first-email path runs the same gate.
    await expect(ensureCampaign(deps, "inbox_a")).rejects.toThrow(/approval/);
  });
});

/**
 * Review fix 4 (2026-12-14): any pause, by Archie, a breaker, the watcher or the fixer, pauses the actual
 * Smartlead campaign through the API and READS the status back. If Smartlead doesn't confirm, an urgent
 * incident is raised whose text states Smartlead's confirmed status, not what we intended.
 */
describe("review fix 4: every pause reaches Smartlead and is confirmed", () => {
  const status = (id: string) => api.campaigns.get(id)?.status;
  const incidents = () => storage.tickets.list({ type: "incident", includeSynthetic: true });

  it("the kill switch: the sweep pauses the live campaign even on a dry run, and reads it back", async () => {
    const id = (await launchInbox()) as string;
    expect(status(id)).toBe("ACTIVE");
    await setKillSwitch(storage, "global", true, "archie (dashboard)");
    // With the kill switch on the job runs the sweep as a dry run: pausing still goes through.
    const r = await providerSweep(deps, { dryRun: true });
    expect(r.paused).toEqual([{ campaign_id: id, confirmed: true, smartlead_status: "PAUSED" }]);
    expect(status(id)).toBe("PAUSED");
    expect((await storage.providerCampaigns.get(id))?.engine_status).toBe("paused");
    expect(await incidents()).toHaveLength(0);
    // Already paused on both sides: no more calls.
    const calls = api.calls.length;
    await providerSweep(deps, { dryRun: true });
    expect(api.calls.length).toBe(calls);
  });

  it("Smartlead doesn't confirm: an URGENT incident states Smartlead's own status", async () => {
    const id = (await launchInbox()) as string;
    // Smartlead accepts the call but the campaign stays ACTIVE.
    api.setCampaignStatus = async () => {};
    await setKillSwitch(storage, "global", true, "archie (dashboard)");
    const [r] = await enforcePauses(deps, "archie (dashboard)");
    expect(r).toMatchObject({ campaign_id: id, confirmed: false, smartlead_status: "ACTIVE" });
    const [inc] = await incidents();
    expect(inc?.priority).toBe("urgent");
    expect(inc?.finding_key).toBe(`smartlead_pause_unconfirmed:${id}`);
    expect(inc?.summary).toMatch(/Smartlead's confirmed status is ACTIVE/);
    // The engine itself sends nothing from it either way.
    expect((await storage.providerCampaigns.get(id))?.engine_status).toBe("paused");
  });

  it("Smartlead can't be read back: the incident says the status is unknown, never 'paused'", async () => {
    const id = (await launchInbox()) as string;
    await setKillSwitch(storage, "global", true, "archie (telegram)");
    api.campaignState = async () => {
      throw new Error("Smartlead 503");
    };
    const [r] = await enforcePauses(deps, "archie (telegram)");
    expect(r).toMatchObject({ campaign_id: id, confirmed: false, smartlead_status: null });
    const [inc] = await incidents();
    expect(inc?.summary).toMatch(/status could not be read/);
    expect(inc?.summary).not.toMatch(/is paused/);
  });

  it("a breaker pausing an inbox pauses its Smartlead campaign at once", async () => {
    const id = (await launchInbox()) as string;
    await storage.guardrails.inboxes.setHealth("inbox_a", "paused", 0);
    const [r] = await enforcePauses(deps, "breaker");
    expect(r).toMatchObject({ campaign_id: id, confirmed: true });
    expect(status(id)).toBe("PAUSED");
  });

  it("the fixer pausing the queue pauses Smartlead; a spend cap pausing the queue does not", async () => {
    const id = (await launchInbox()) as string;
    // Review M1: a spend cap writes its own key; it is not a sending pause.
    await storage.controls.set(K.budgetPaused, true, "budget");
    expect(await enforcePauses(deps)).toEqual([]);
    expect(status(id)).toBe("ACTIVE");
    await storage.controls.set("queue:paused", true, "fixer");
    const [r] = await enforcePauses(deps, "fixer");
    expect(r).toMatchObject({ campaign_id: id, confirmed: true, smartlead_status: "PAUSED" });
  });

  it("nothing paused: no Smartlead calls at all", async () => {
    await launchInbox();
    const calls = api.calls.length;
    expect(await enforcePauses(deps)).toEqual([]);
    expect(api.calls.length).toBe(calls);
  });
});

/**
 * Go-live question, settled (2026-12-14): after Launch, an email held for the launch does NOT send by
 * itself. It comes back as a fresh draft card and sends only if Archie approves it again.
 */
describe("the held first email after Launch: back to Archie as a fresh draft card", () => {
  const holdTask = async (campaign: string) => {
    await storage.approvals.add({
      task_id: task.task_id,
      step_id: "approve",
      item_shown: { subject: "A quick idea", body: "Hello" },
      decision: "approve",
      edited_text: null,
    });
    await storage.tasks.update(task.task_id, {
      status: "failed",
      error: `tool send_email blocked: campaign ${campaign} is paused until you launch it on the dashboard`,
      state: { next_step: 4, attempts: 1, outputs: { approved: true, company_brief: null } },
    });
  };
  it("Launch starts the campaign but sends nothing; the held email waits for a new approval", async () => {
    await ensureCampaign(deps, "inbox_a").catch(() => null);
    const id = (await storage.inboxProviders.get("inbox_a"))?.campaign_id as string;
    await holdTask(id);
    const launch = await storage.decisions.openFor(LAUNCH_DECISION, launchRef(id));
    await decide(
      { storage, cfg, dcfg: loadDecisionsConfig(), now: () => new Date() },
      launch?.id as string,
      "launch",
      "archie",
      {},
      { channel: "dashboard" },
    );
    const r = await launchApprovedCampaigns(deps);
    expect(r.started).toEqual([id]);
    expect(r.reoffered).toEqual([task.task_id]);
    // Nothing was queued or sent at Smartlead by the launch itself.
    expect([...api.leads.values()]).toHaveLength(0);
    expect(api.calls.filter((c) => c.op === "replyInThread")).toHaveLength(0);
    const t = await storage.tasks.get(task.task_id);
    expect(t?.status).toBe("awaiting_approval");
    expect(t?.error).toBeNull();
    const st = t?.state as { awaiting?: { step_id: string; kind: string }; outputs: object };
    expect(st.awaiting).toMatchObject({ step_id: "approve", kind: "gate" });
    expect(st.outputs).not.toHaveProperty("approved");
    // The decisions sync opens a fresh draft card for it (one decisions queue, rule 18).
    await syncDecisions({ storage, cfg, dcfg: loadDecisionsConfig(), now: () => new Date() });
    const fresh = await storage.decisions.openFor("draft", `task:${task.task_id}`);
    expect(fresh?.safe_default).toBe("reject");
  });
  it("failed tasks for other reasons, or for another campaign, are left alone", async () => {
    await holdTask("other_campaign");
    expect(await reofferHeldEmails(deps, "camp_x")).toEqual([]);
    expect((await storage.tasks.get(task.task_id))?.status).toBe("failed");
    await storage.tasks.update(task.task_id, { error: "tool send_email blocked: rate limit" });
    expect(await reofferHeldEmails(deps, "other_campaign")).toEqual([]);
  });
});

describe("review M1: a spend-cap refusal never overwrites or hides a safety pause", () => {
  /** A real cap refusal through the spend gateway (the global day has no room for one call). */
  const capRefusal = async () => {
    const infra = structuredClone(loadInfraConfig());
    infra.caps.global_per_day_gbp = 0;
    const model = new SpendGateway({ storage, infra }).model(
      new FakeModel({ p: () => '{"class":"question"}' }),
    );
    await expect(
      model.complete({
        prompt_id: "p",
        prompt_version: 1,
        role: "checker",
        system: "s",
        user: "u",
        max_tokens: 50,
        meter: { system: "replies" },
      }),
    ).rejects.toBeInstanceOf(SpendCapError);
  };
  const oldLaunchCard = async () => {
    await ensureCampaign(deps, "inbox_a").catch(() => null);
    const id = (await storage.inboxProviders.get("inbox_a"))?.campaign_id as string;
    const card = await storage.decisions.openFor(LAUNCH_DECISION, launchRef(id));
    return { id, card };
  };
  const approve = (cardId: string) =>
    decide(
      { storage, cfg, dcfg: loadDecisionsConfig(), now: () => new Date() },
      cardId,
      "launch",
      "archie",
      {},
      { channel: "dashboard" },
    );
  const starts = () =>
    api.calls.filter(
      (c) => c.op === "setCampaignStatus" && (c.args as { status: string }).status === "START",
    );

  it("fixer pause, then a cap refusal, then the old launch card approved: the campaign stays paused", async () => {
    const { id, card } = await oldLaunchCard();
    expect(card?.options.some((o) => o.key === "launch")).toBe(true);
    // 1. The fixer pauses the queue (a safety pause).
    await fixerStorage(storage).queue.pause();
    // 2. A spend cap refuses a call: it writes its OWN key and leaves the safety pause untouched.
    await capRefusal();
    expect(await storage.controls.get(K.budgetPaused)).toBe(true);
    expect(await storage.controls.get(K.queuePaused)).toBe(true);
    const row = (await storage.controls.all()) as Record<string, unknown>;
    expect(row[K.queuePaused]).toBe(true);
    expect(await queuePaused(storage)).toBe(true);
    // 3. Archie approves the old launch card on the dashboard.
    await approve(card?.id as string);
    // The launch step on its own refuses: a safety pause is in force, whatever the budget key says.
    const l = await launchApprovedCampaigns(deps);
    expect(l.started).toEqual([]);
    expect(l.refused[0]?.why).toMatch(/the task queue is paused/);
    // The full sweep (kill switch off, so it would launch) starts nothing either.
    const r = await providerSweep(deps, { dryRun: false });
    expect(r.launched).toEqual([]);
    // No START call, still paused on both sides.
    expect(starts()).toHaveLength(0);
    expect(api.campaigns.get(id)?.status).not.toBe("ACTIVE");
    expect((await storage.providerCampaigns.get(id))?.engine_status).toBe("paused");
  });

  it("the cap refusal can't clear the safety pause's author: enforcePauses still pauses a live campaign", async () => {
    const id = (await launchInbox()) as string;
    expect(api.campaigns.get(id)?.status).toBe("ACTIVE");
    await capRefusal(); // a budget pause alone is not a sending pause
    expect(await enforcePauses(deps)).toEqual([]);
    expect(api.campaigns.get(id)?.status).toBe("ACTIVE");
    await fixerStorage(storage).queue.pause();
    await capRefusal(); // written after the safety pause: must not hide it
    const out = await enforcePauses(deps);
    expect(out).toEqual([
      expect.objectContaining({ campaign_id: id, confirmed: true, smartlead_status: "PAUSED" }),
    ]);
    expect(api.campaigns.get(id)?.status).toBe("PAUSED");
  });

  it("a budget pause alone stops paid work but not a launch; Archie's resume clears both keys", async () => {
    const { id, card } = await oldLaunchCard();
    await capRefusal();
    expect(await queuePaused(storage)).toBe(true);
    await approve(card?.id as string);
    await providerSweep(deps, { dryRun: false });
    expect(api.campaigns.get(id)?.status).toBe("ACTIVE");
    await setQueuePaused(storage, false, "archie (dashboard)");
    expect(await queuePaused(storage)).toBe(false);
    expect(await storage.controls.get(K.budgetPaused)).toBe(false);
  });
});
