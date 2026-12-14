import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadInfraConfig } from "@ae/config";
import { type Claim, LaneRefusedError, type NodeResult } from "@ae/contracts";
import { NODE_CATALOGUE } from "@ae/graph";
import {
  createTask,
  KeyRing,
  parsePlaybook,
  registerOutreachTools,
  runModelBatches,
  ToolRegistry,
} from "@ae/infra";
import { FakeBatchModel, FakeEmailSender, FakeKeyStore, FakeModel, InMemoryQueue } from "@ae/ports";
import type { Storage, StoredTask } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { defaultContext, getVerifiedFacts, ingestClaims, stableUuid } from "@ae/verification";
import { beforeEach, describe, expect, it } from "vitest";
import { briefNode, checkSentence } from "../brief.ts";
import { detectSignal } from "../detect-signal.ts";
import { enrichNode } from "../enrich.ts";
import { NODE_FAKE_HANDLERS } from "../fakes.ts";
import { classifyByRules, handleReplyNode } from "../handle-reply.ts";
import { measureNode, wilson } from "../measure.ts";
import { implProblems } from "../registry.ts";
import { resolveEntityNode } from "../resolve.ts";
import { sendNode } from "../send.ts";
import { allocateTestBusinesses, seedTestOpportunity } from "../testing.ts";
import type { BatchEnv, NodeEnv } from "../types.ts";
import { verifyNode } from "../verify.ts";
import { writeMessageNode } from "../write-message.ts";

const ROOT = join(import.meta.dirname, "../../../..");
const ENTITY = "01234567";
const BIZ = `gb-ch:${ENTITY}`;
const RUN = "0123456789abcdef0123456789abcdef";
let storage: Storage;
let env: BatchEnv;
let model: FakeModel;

async function seed(s: Storage) {
  const ctx = defaultContext();
  const run = (await s.runs.start({ kind: "seed" })).run_id;
  const now = new Date().toISOString();
  const c = async (
    field: string,
    value: Claim["value"],
    source = "companies_house",
    tier = 1,
  ): Promise<Claim> => ({
    claim_id: await stableUuid([source, ENTITY, field, JSON.stringify(value)]),
    entity_id: ENTITY,
    raw_entity_ref: { source_id: ENTITY, name: "ACME WIDGETS LTD" },
    field,
    value,
    source,
    source_tier: tier,
    lane: "open",
    method: "api",
    evidence: { kind: "record", ref: "test" },
    observed_at: now,
    published_at: now,
    fetched_at: now,
    run_id: run,
  });
  await ingestClaims(s, ctx, { run_id: run, fetched_at: now }, [
    await c("company_name", "ACME WIDGETS LTD"),
    await c("incorporation_date", "2012-05-01"),
    await c("website_copyright_year", 2016, "company_website", 3),
    await c("website_mobile_ready", false, "company_website", 3),
  ]);
}

/** Runs a batched node to completion: ask, let the batch job answer, ask again. */
async function settle<O>(fn: () => Promise<NodeResult<O>>): Promise<NodeResult<O>> {
  for (let i = 0; i < 4; i++) {
    const r = await fn();
    if (r.status !== "waiting") return r;
    await runModelBatches(storage, new FakeBatchModel(model));
  }
  return fn();
}

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  await seed(storage);
  model = new FakeModel(NODE_FAKE_HANDLERS);
  env = {
    storage,
    ctx: defaultContext(),
    now: () => new Date(),
    synthetic: true,
    lane: "open",
    run_id: RUN,
    // Review fix 1+2: every model call is charged somewhere before it runs. In production a node's
    // calls carry its task; these tests charge the planner's system budget.
    meter: { system: "planner" },
  };
});

describe("every catalogued node has the right kind of implementation (v4 Phase 3)", () => {
  it("no node is missing, and no deterministic node's env can reach a model", () => {
    expect(implProblems()).toEqual([]);
  });

  it("every catalogued node's eval set is checked in under evals/", () => {
    for (const c of NODE_CATALOGUE)
      expect(existsSync(join(ROOT, "evals", c.eval_set, "cases.json")), c.eval_set).toBe(true);
  });

  it("the deterministic node files import no model code (static check)", () => {
    for (const f of [
      "detect-signal.ts",
      "resolve.ts",
      "comply.ts",
      "measure.ts",
      "send.ts",
      "map-cell.ts",
      "market-map.ts",
      "maps-csv.ts",
      "plan-generate.ts",
    ]) {
      const src = readFileSync(join(ROOT, "packages/nodes/src", f), "utf8");
      expect(src, f).not.toMatch(
        /askBatched|batchedCall|ModelClient|\.complete\(|model-jobs|from "@ae\/ports"|RealtimeEnv|BatchEnv/,
      );
    }
  });

  it("running every deterministic node queues no model job and calls no model (runtime check)", async () => {
    await detectSignal(
      { signal_id: "filing_health", entities: [ENTITY], as_of: new Date().toISOString() },
      env as NodeEnv,
    );
    await resolveEntityNode(
      { raw_ref: { name: "ACME WIDGETS LTD", company_number: ENTITY }, market: "UK" },
      env as NodeEnv,
    );
    await measureNode(
      { opportunity_id: "opp_x", window: { from: "2026-01-01", to: "2027-01-01" } },
      env as NodeEnv,
    );
    expect(await storage.modelJobs.pending()).toEqual([]);
    expect(model.calls).toHaveLength(0);
  });
});

describe("batched nodes never call the model directly", () => {
  it("brief waits on a model job, the batch job answers, the brief comes back", async () => {
    const first = await briefNode({ business_id: BIZ, as_of: new Date().toISOString() }, env);
    expect(first.status).toBe("waiting");
    expect(model.calls).toHaveLength(0);
    expect(await storage.modelJobs.pending()).toHaveLength(1);
    const r = await settle(() =>
      briefNode({ business_id: BIZ, as_of: new Date().toISOString() }, env),
    );
    expect(r.status).toBe("done");
    expect(model.calls).toHaveLength(1);
    const job =
      (await storage.modelJobs.submitted()).length + (await storage.modelJobs.pending()).length;
    expect(job).toBe(0);
  });
});

describe("brief@1 drops any sentence it can't trace", () => {
  it("keeps cited sentences and drops the rest by code", async () => {
    const r = await settle(() =>
      briefNode({ business_id: BIZ, as_of: new Date().toISOString() }, env),
    );
    expect(r.status === "done" && r.output.sentences.length).toBeGreaterThan(0);
    if (r.status !== "done") return;
    const brief = r.output.company_brief;
    const f = brief.facts[0];
    if (!f) throw new Error("no fact");
    expect(checkSentence({ text: "They won an award in 2019.", fact_ids: [] }, brief)).toMatch(
      /no fact/,
    );
    expect(
      checkSentence({ text: `${f.statement}, with 40 staff.`, fact_ids: [f.fact_id] }, brief),
    ).toMatch(/number "40"/);
    expect(checkSentence({ text: "Something.", fact_ids: ["nope"] }, brief)).toMatch(
      /isn't in the brief/,
    );
  });
});

describe("verify@1 catches what the text can't support", () => {
  const facts = [{ fact_id: "f1", statement: "was incorporated in 2012", key: "2012" }];
  it("passes a text whose only claim is backed", async () => {
    const r = await settle(() =>
      verifyNode({ text: "Acme was incorporated in 2012. Would a short call help?", facts }, env),
    );
    expect(r.status).toBe("done");
  });
  it("fails a planted false year and a planted award, even if the model missed them", async () => {
    const r = await settle(() =>
      verifyNode(
        { text: "Acme was incorporated in 2012. You won an award in 2019. Shall we talk?", facts },
        env,
      ),
    );
    expect(r.status).toBe("failed");
    expect(r.status === "failed" && r.failure).toBe("unsupported_claim");
    expect(r.status === "failed" && r.detail).toMatch(/2019/);
  });
});

describe("write_message@1", () => {
  it("drafts from the brief and passes the existing truth check and copy rules", async () => {
    const b = await settle(() =>
      briefNode({ business_id: BIZ, as_of: new Date().toISOString() }, env),
    );
    if (b.status !== "done") throw new Error("no brief");
    const r = await settle(() =>
      writeMessageNode(
        {
          company_brief: b.output.company_brief,
          offer: "a few ideas",
          template: "plain",
          arm: "A",
        },
        env,
      ),
    );
    expect(r.status, JSON.stringify(r)).toBe("done");
  });
});

describe("handle_reply@1: rules first, opt-outs never depend on the model", () => {
  const msg = (
    body: string,
    extra: Partial<{ from: string; headers: Record<string, string> }> = {},
  ) => ({
    message_id: crypto.randomUUID(),
    touch_id: null,
    from: extra.from ?? "info@acme.example",
    subject: "Re: a quick idea",
    body,
    headers: extra.headers ?? {},
    received_at: new Date().toISOString(),
  });
  it("opt-out, bounce, complaint and auto-reply are decided by rules", () => {
    expect(classifyByRules(msg("Please remove me from your list."))).toBe("opt_out");
    expect(classifyByRules(msg("Not interested, thanks"))).toBe("opt_out");
    expect(classifyByRules(msg("Delivery has failed", { from: "MAILER-DAEMON@x.example" }))).toBe(
      "bounce",
    );
    expect(classifyByRules(msg("I'm out of the office until Monday"))).toBe("auto_reply");
  });
  it("a reply no rule matches goes to the model as untrusted data; low confidence becomes a question", async () => {
    const rt = { ...env, model };
    const r = await handleReplyNode({ message: msg("Sounds good, can you call me Tuesday") }, rt);
    expect(r.status === "done" && r.output).toEqual({
      class: "positive",
      route: "hand_to_archie",
      method: "llm",
    });
    expect(model.calls[0]?.untrusted).toContain("Sounds good");
    const q = await handleReplyNode({ message: msg("hmm") }, rt);
    expect(q.status === "done" && q.output.class).toBe("question");
  });
});

describe("enrich@1: claims take their source's lane (Exa stays paid_own_use, never x402)", () => {
  const exaBody = {
    results: [
      { title: "Acme", url: "https://acme.example/", highlights: ["employees_average: 12"] },
    ],
  };
  it("an Exa enrichment in paid_own_use work writes paid_own_use claims; the x402 caller can't read them", async () => {
    const paid = {
      ...env,
      lane: "paid_own_use" as const,
      fetch: async () => ({ body: exaBody, url: "https://acme.example/" }),
    };
    const r = await settle(() =>
      enrichNode(
        {
          business_id: BIZ,
          source_id: "exa",
          request: { query: "acme" },
          fields: ["employees_average"],
        },
        paid,
      ),
    );
    expect(r.status, JSON.stringify(r)).toBe("done");
    expect(r.status === "done" && r.output.claims.map((c) => c.lane)).toEqual(["paid_own_use"]);
    // Our own outreach (paid_own_use) can read it…
    const own = await getVerifiedFacts(storage, defaultContext(), {
      entities: [ENTITY],
      fields: ["employees_average"],
      minConfidence: 0,
      asOf: new Date().toISOString(),
      lanes: ["open", "paid_own_use"],
      caller: "playbook",
    });
    expect(own.map((f) => f.lane)).toEqual(["paid_own_use"]);
    // …the x402 caller can't ask for it, and never sees it on the open lane.
    await expect(
      getVerifiedFacts(storage, defaultContext(), {
        entities: [ENTITY],
        fields: ["employees_average"],
        minConfidence: 0,
        asOf: new Date().toISOString(),
        lanes: ["open", "paid_own_use"],
        caller: "x402",
      }),
    ).rejects.toThrow(LaneRefusedError);
    const open = await getVerifiedFacts(storage, defaultContext(), {
      entities: [ENTITY],
      fields: ["employees_average"],
      minConfidence: 0,
      asOf: new Date().toISOString(),
      lanes: ["open"],
      caller: "x402",
    });
    expect(open).toEqual([]);
  });

  it("open work can't enrich from Exa at all (opportunity #1 stays open, no Exa)", async () => {
    const r = await enrichNode(
      { business_id: BIZ, source_id: "exa", request: {}, fields: ["employees_average"] },
      { ...env, fetch: async () => ({ body: exaBody }) },
    );
    expect(r.status === "failed" && r.detail).toMatch(/paid_own_use: it can't feed open work/);
  });

  it("a value whose evidence isn't in the fetched text is rejected by code", async () => {
    model = new FakeModel({
      enrich_extract: () =>
        JSON.stringify({
          facts: [{ field: "employees_average", value: 250, evidence: "employees_average: 250" }],
        }),
    });
    const r = await settle(() =>
      enrichNode(
        {
          business_id: BIZ,
          source_id: "company_website",
          request: { url: "https://acme.example/" },
          fields: ["employees_average"],
        },
        { ...env, fetch: async () => ({ body: "employees_average: 12" }) },
      ),
    );
    expect(r.status === "done" && r.output.claims).toEqual([]);
    expect(r.status === "done" && r.output.rejected[0]?.why).toMatch(
      /evidence isn't in the fetched text/,
    );
  });

  it("a source the market pack doesn't list is refused", async () => {
    const r = await enrichNode(
      { business_id: BIZ, source_id: "company_website", request: {}, fields: ["website_url"] },
      { ...env, allowed_sources: ["companies_house"], fetch: async () => ({ body: "" }) },
    );
    expect(r.status === "failed" && r.failure).toBe("source_not_in_pack");
  });
});

describe("send@1: re-checks suppression, never repeats, respects paused inboxes", () => {
  let task: StoredTask;
  let email: FakeEmailSender;
  let tools: ToolRegistry;
  const touch = (id = "t1") => ({
    touch_id: id,
    opportunity_id: "opp_test",
    version: 1,
    node_run_id: null,
    business_id: BIZ,
    contact_id: null,
    channel_id: "cold_email",
    inbox_id: null,
    market: "UK" as const,
    region: null,
    arm_id: null,
    price_arm: null,
    holdout: false,
    basis: "corporate_b2b" as const,
    compliance_pack: "uk@1",
  });
  const args = {
    thread_id: "opportunity:send-test",
    attempt: 1,
    entity_id: ENTITY,
    contact_source: "company_website",
    company_type: "ltd",
    company_domain: "acme.example",
    subject: "A quick idea",
    body: "Hello",
  };
  beforeEach(async () => {
    await seedTestOpportunity(storage);
    // Since outbound Phase 3 a send needs an approved campaign allocation (PLAN-outbound.md §7).
    if (!(await storage.campaignAllocations.forBusiness(`gb-ch:${ENTITY}`)).length)
      await allocateTestBusinesses(storage, [ENTITY]);
    const infra = loadInfraConfig();
    const SKILL = readFileSync(join(ROOT, "playbooks/sme_outreach/SKILL.md"), "utf8");
    task = (
      await createTask(
        storage,
        infra,
        new Map([["sme_outreach", await parsePlaybook(SKILL)]]),
        new InMemoryQueue(),
        {
          idempotency_key: "send-node",
          playbook: "sme_outreach",
          revenue_path: "sme_outreach",
          source_ref: "test:send",
          lane: "open",
        },
      )
    ).task;
    tools = new ToolRegistry(storage, infra);
    const store = new FakeKeyStore();
    await store.put("SMARTLEAD_API_KEY", "smartlead-test-key-0123456789");
    tools.keys = new KeyRing(store, storage);
    email = new FakeEmailSender();
    registerOutreachTools(tools, { storage, cfg: infra, email });
  });

  it("sends once (dry run under the kill switch) and a retry never sends again", async () => {
    const senv = { ...env, tools, task };
    const a = await sendNode(
      { touch: touch(), recipient: "info@acme.example", send_args: args },
      senv,
    );
    const b = await sendNode(
      { touch: touch(), recipient: "info@acme.example", send_args: args },
      senv,
    );
    expect(a.status, JSON.stringify(a)).toBe("done");
    expect(b.status).toBe("done");
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]?.dryRun).toBe(true);
    expect((await storage.touches.get("t1"))?.status).toBe("sent");
  });

  it("an address suppressed after comply ran is refused at send time", async () => {
    await storage.guardrails.suppression.add({
      key: "info@acme.example",
      scope: "address",
      source: "opt_out",
      market: "UK",
      reason: "late opt-out",
    } as never);
    const r = await sendNode(
      { touch: touch("t2"), recipient: "info@acme.example", send_args: args },
      { ...env, tools, task },
    );
    expect(r.status === "failed" && r.failure).toBe("suppressed_at_send");
    expect(email.sent).toHaveLength(0);
    expect((await storage.touches.get("t2"))?.status).toBe("suppressed");
  });
});

describe("measure@1", () => {
  it("Wilson intervals behave", () => {
    expect(wilson(0, 0).rate).toBeNull();
    const w = wilson(2, 50);
    expect(w.rate).toBeCloseTo(0.04, 10);
    expect((w.low ?? 1) < 0.04 && (w.high ?? 0) > 0.04).toBe(true);
  });
});

describe("detect_signal@1 reads facts as they stood (point in time)", () => {
  it("a fact published after as_of is not used", async () => {
    const past = await detectSignal(
      { signal_id: "filing_health", entities: [ENTITY], as_of: "2001-01-01" },
      env as NodeEnv,
    );
    expect(past.status === "done" && past.output.signals).toEqual([]);
  });
});
