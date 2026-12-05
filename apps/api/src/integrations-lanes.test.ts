import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type InfraConfig,
  type IntegrationsConfig,
  loadGraphPolicy,
  loadInfraConfig,
  loadIntegrationsConfig,
  loadModelsConfig,
  loadProductsConfig,
  rawConfig,
} from "@ae/config";
import { LaneRefusedError } from "@ae/contracts";
import { baseContext, baseSpec, compile, exportNodeLibrary, fixtureLibrary } from "@ae/graph";
import {
  allocateForTest,
  BudgetBook,
  checkSend,
  clearSchemaCache,
  createTask,
  KeyRing,
  LocalBudgetPort,
  MapKv,
  parsePlaybook,
  pinHash,
  registerIntegrationTools,
  registerOutreachTools,
  setKillSwitch,
  ToolBlockedError,
  ToolRegistry,
} from "@ae/infra";
import {
  FakeAlertChannel,
  FakeEmailSender,
  FakeKeyStore,
  FakeMcpToolClient,
  InMemoryQueue,
} from "@ae/ports";
import { registerProductTools } from "@ae/products";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { defaultContext, getVerifiedFacts, SourceRegistry } from "@ae/verification";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ACME_PAGE,
  ACME_SEARCH,
  EXA_FETCH_SCHEMA,
  EXA_SEARCH_SCHEMA,
} from "../../../packages/infra/src/__tests__/fixtures/exa.ts";

/**
 * Integrations I2 fix 1 (Archie, 2026-12-01): research done with Exa (paid_own_use) can lead to our own
 * outreach. `send_email` (and so the graph's send step, which uses its registration) accepts
 * paid_own_use; every customer path (x402, customer reports) still refuses it.
 */
const ROOT = join(import.meta.dirname, "../../..");
const SKILL = readFileSync(join(ROOT, "playbooks/sme_outreach/SKILL.md"), "utf8");
const SEARCH_SCHEMA = EXA_SEARCH_SCHEMA;

/** Real sender details (a live send refuses placeholders); nothing leaves: the email sender is a fake. */
const liveCfg = (): InfraConfig => {
  const c = structuredClone(loadInfraConfig());
  c.sender.from_email = "hello@sender.example";
  c.sender.legal.company_number = "12345678";
  c.sender.legal.registered_office = "1 Test Street, Manchester";
  return c;
};

let storage: Storage;
let tools: ToolRegistry;
let email: FakeEmailSender;

async function setup() {
  clearSchemaCache();
  storage = await openSqliteStorage(":memory:");
  const cfg = liveCfg();
  const raw = structuredClone(rawConfig.integrations) as IntegrationsConfig;
  // Exa only: the outbound servers (treg, NeverBounce) are pinned in their own tests.
  for (const sv of raw.servers.filter((x) => x.server === "exa"))
    for (const t of sv.tools)
      t.schema_sha256 = await pinHash(
        t.remote_tool === "web_search_exa" ? SEARCH_SCHEMA : EXA_FETCH_SCHEMA,
      );
  const mcp = new FakeMcpToolClient({
    exa: {
      web_search_exa: {
        inputSchema: SEARCH_SCHEMA,
        result: ACME_SEARCH,
      },
      web_fetch_exa: { inputSchema: EXA_FETCH_SCHEMA, result: ACME_PAGE },
    },
  });
  const sources = new SourceRegistry({ storage, fetchers: {} });
  await sources.sync();
  await sources.connect("exa", "fix-1 test");
  tools = new ToolRegistry(storage, cfg);
  const store = new FakeKeyStore();
  await store.put("EXA_API_KEY", "exa-test-key-0123456789");
  await store.put("SMARTLEAD_API_KEY", "smartlead-test-key-0123456789");
  tools.keys = new KeyRing(store, storage);
  tools.budget = new LocalBudgetPort(new BudgetBook(new MapKv()));
  email = new FakeEmailSender();
  registerOutreachTools(tools, { storage, cfg, email });
  registerIntegrationTools(tools, { storage, mcp, sources, config: loadIntegrationsConfig(raw) });
  registerProductTools(tools, {
    storage,
    ctx: defaultContext(),
    email,
    alerts: new FakeAlertChannel(),
    infra: cfg,
    products: loadProductsConfig(),
  });
  const playbooks = new Map([["sme_outreach", await parsePlaybook(SKILL)]]);
  const { task } = await createTask(storage, cfg, playbooks, new InMemoryQueue(), {
    idempotency_key: "fix1",
    playbook: "sme_outreach",
    revenue_path: "sme_outreach",
    source_ref: "test:fix1",
    lane: "paid_own_use",
  });
  await setKillSwitch(storage, "global", false, "test");
  // Since outbound Phase 3 a send needs an approved campaign allocation (PLAN-outbound.md §7).
  await allocateForTest(storage, cfg, ["01234567"]);
  return { task, cfg };
}

describe("paid_own_use research can feed our own outreach (I2 fix 1)", () => {
  let s: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    s = await setup();
  });

  it("a paid_own_use outreach task that used exa_search sends through checkSend", async () => {
    const found = await tools.call(
      "exa_search",
      { query: "Acme Widgets Ltd Manchester" },
      { task: s.task, role: "researcher", step_tools: ["exa_search"] },
    );
    expect(found.untrusted).toBe(true);
    const site = new URL(
      (found.result as { body: { results: { url: string }[] } }).body.results[0]?.url ?? "",
    );
    const args = {
      thread_id: "opportunity:fix1",
      attempt: 1,
      entity_id: "01234567",
      recipients: [`info@${site.hostname}`],
      contact_source: "company_website",
      company_type: "ltd",
      company_domain: site.hostname,
      subject: "Your website",
      body: "Hello",
    };
    expect(await checkSend(storage, s.cfg, args)).toBeNull();
    const sent = await tools.call("send_email", args, {
      task: s.task,
      role: "operator",
      step_tools: ["send_email"],
    });
    expect(sent.result).toEqual(expect.objectContaining({ sent: true }));
    expect(email.sent).toHaveLength(1);
  });

  it("the same send still refuses a suppressed address (every check still runs)", async () => {
    await storage.suppressions.add("info@acme.example", "opt-out");
    const r = await tools.call(
      "send_email",
      {
        thread_id: "opportunity:fix1b",
        attempt: 1,
        entity_id: "01234567",
        recipients: ["info@acme.example"],
        contact_source: "company_website",
        company_type: "ltd",
        company_domain: "acme.example",
        subject: "Your website",
        body: "Hello",
      },
      { task: s.task, role: "operator", step_tools: ["send_email"] },
    );
    expect(r.result).toEqual(
      expect.objectContaining({ sent: false, blocked: expect.stringMatching(/suppression/) }),
    );
    expect(email.sent).toHaveLength(0);
  });

  it("a customer report still refuses a paid_own_use task", async () => {
    await expect(
      tools.call(
        "send_report",
        { to: "buyer@customer.example", subject: "Report", html: "<p>r</p>" },
        { task: s.task, role: "operator", step_tools: ["send_report"] },
      ),
    ).rejects.toThrow(ToolBlockedError);
    expect(email.sent).toHaveLength(0);
  });

  it("the x402 and human-check callers still can't read paid_own_use data", async () => {
    for (const caller of ["x402", "human_check"] as const)
      await expect(
        getVerifiedFacts(storage, defaultContext(), {
          entities: ["01234567"],
          fields: ["contact_email"],
          minConfidence: 0,
          asOf: new Date().toISOString(),
          lanes: ["open", "paid_own_use"],
          caller,
        }),
      ).rejects.toThrow(LaneRefusedError);
  });

  it("the graph's send step (send_email from the live registry) compiles for paid_own_use; it didn't before", async () => {
    const policy = loadGraphPolicy();
    const live = await exportNodeLibrary({
      tools: tools.list(),
      models: loadModelsConfig(),
      playbooks: [],
      policy,
    });
    const send = live.tools.find((t) => t.ref === "send_email");
    expect(send?.allowed_lanes).toEqual(["open", "paid_own_use"]);
    expect(send?.serves_customer).toBe(false);
    const lib = fixtureLibrary(policy);
    const withSend = (lanes: string[]) => ({
      ...lib,
      tools: lib.tools.map((t) =>
        t.ref === "send_email"
          ? { ...t, allowed_lanes: lanes }
          : { ...t, allowed_lanes: ["open", "paid_own_use", "licensed"] },
      ),
    });
    const ctx = { ...baseContext(), taskLane: "paid_own_use" as const };
    const now = await compile(
      baseSpec(),
      withSend(send?.allowed_lanes ?? []) as never,
      policy,
      ctx,
    );
    const before = await compile(baseSpec(), withSend(["open"]) as never, policy, ctx);
    expect(now.ok).toBe(true);
    expect(before.ok).toBe(false);
  });
});
