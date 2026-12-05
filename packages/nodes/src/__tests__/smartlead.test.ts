import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type InfraConfig, loadInfraConfig, loadSmartleadConfig } from "@ae/config";
import {
  allocateForTest,
  createTask,
  KeyRing,
  parsePlaybook,
  processInbox,
  registerOutreachTools,
  setKillSwitch,
  ToolRegistry,
} from "@ae/infra";
import {
  FakeKeyStore,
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
  ensureCampaign,
  handleSmartleadWebhook,
  inboxLimits,
  type ProviderDeps,
  providerSweep,
  SmartleadEmailSender,
  SmartleadInbox,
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
const send = async (to: string, attempt = 1) => {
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
  it("a campaign whose tracking doesn't read back off is refused, and nothing is queued", async () => {
    api.ignoreTrackingSettings = true;
    await expect(send("info@acme.example")).rejects.toThrow(/tracking must stay off/);
    expect([...api.leads.values()]).toHaveLength(0);
  });
  it("a campaign changed to two steps behind our back is refused on read-back", async () => {
    const id = await ensureCampaign(deps, "inbox_a");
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
    const r = await send("info@acme.example");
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
        { to: "info@acme.example", subject: "s", body: "b", from: "hello@sender.example" } as never,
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
