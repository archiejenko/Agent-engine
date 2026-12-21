import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  loadGoLiveConfig,
  loadGoLiveConfirmed,
  loadInfraConfig,
  loadOpportunity1,
  loadSendRulesConfig,
} from "@ae/config";
import type { OpportunityConfig } from "@ae/contracts";
import { allocateForTest, K, type KeyView } from "@ae/infra";
import { envKeyStore } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { sendAndReply } from "./gates/ui-hub-fixtures.ts";
import { type GoLiveDeps, goLiveView, varsFrom } from "./golive.ts";
import { goLiveBlockers } from "./hub.ts";

/**
 * The go-live checklist on the Hub (Archie, 2026-12-21): every step of docs/live-cutover.md in order,
 * each read from its record, or grey "you confirm" unless Archie listed it in golive-confirmed.json.
 */
const ROOT = join(import.meta.dirname, "../../..");
const NOW = new Date("2026-12-21T10:00:00.000Z");
const cfg = loadGoLiveConfig();
let storage: Storage;

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
});

const view = async (o: Partial<GoLiveDeps> = {}) =>
  goLiveView({
    storage,
    now: NOW,
    blockers: await goLiveBlockers(storage),
    vars: () => "",
    keys: async () => [],
    evalProblem: () => "missing",
    ...o,
  });
const step = (v: Awaited<ReturnType<typeof view>>, id: string) => {
  const s = v.stages.flatMap((g) => g.steps).find((x) => x.id === id);
  if (!s) throw new Error(`no step ${id}`);
  return s;
};
const keyView = (name: string, saved: boolean): KeyView => ({
  name,
  label: name,
  host: "",
  purpose: "",
  status: saved ? "set" : "unset",
  saved,
  last_used_at: null,
  last_ok_at: null,
  last_error: null,
  playbooks: [],
  tools: [],
  store: "fake",
});

// ---- The cutover doc, parsed: each tick box (or numbered item of a group) with its stage. ----
interface DocItem {
  stage: string;
  line: string;
}
function docItems(): { items: DocItem[]; sections: Map<string, string> } {
  const lines = readFileSync(join(ROOT, cfg.doc_path), "utf8").split("\n");
  const items: DocItem[] = [];
  const sections = new Map<string, string>();
  let stage: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] as string;
    const h = /^#{2,3} (?:Stage (\w+)|(Ongoing))/.exec(l);
    if (h) stage = h[1] ?? "ongoing";
    if (stage) sections.set(stage, `${sections.get(stage) ?? ""}${l}\n`);
    if (!stage) continue;
    const box = /^- \[[ x]\] (.*)$/.exec(l);
    // A tick box whose next line starts a numbered list is a group: its numbered items are the steps.
    if (box && /^ {2}1\. /.test(lines[i + 1] ?? "")) continue;
    if (box) items.push({ stage, line: box[1] as string });
    const num = /^ {2}\d+\. (.*)$/.exec(l);
    if (num) items.push({ stage, line: num[1] as string });
  }
  return { items, sections };
}

describe("golive.json follows docs/live-cutover.md (drift test)", () => {
  const { items, sections } = docItems();

  it("every tick box in an unfolded stage maps to exactly one step, and each step to one tick box", () => {
    const folded = new Set(cfg.stages.filter((s) => s.folded).map((s) => s.id));
    const problems: string[] = [];
    for (const it of items.filter((x) => !folded.has(x.stage))) {
      const hits = cfg.steps.filter((s) => s.stage === it.stage && it.line.startsWith(s.doc));
      if (hits.length !== 1)
        problems.push(`${it.stage}: "${it.line.slice(0, 60)}" → ${hits.length} steps`);
    }
    for (const s of cfg.steps) {
      const hits = items.filter((x) => x.stage === s.stage && x.line.startsWith(s.doc));
      if (hits.length !== 1) problems.push(`${s.id}: matches ${hits.length} tick boxes`);
    }
    expect(problems).toEqual([]);
  });

  it("covers the notice page and the booking link (added to the doc with this checklist)", () => {
    expect(cfg.steps.find((s) => s.id === "s0.notice_page")?.check).toBe("notice_url");
    expect(cfg.steps.find((s) => s.id === "s6.booking_link")?.check).toBe("booking_url");
  });

  it("every stage in the doc is listed, in the doc's table order, and folded stages count their tick boxes", () => {
    expect(new Set(cfg.stages.map((s) => s.id))).toEqual(new Set(sections.keys()));
    expect(cfg.stages.map((s) => s.id)).toEqual([
      "1",
      "1b",
      "1c",
      "1d",
      "2",
      "3",
      "4",
      "5",
      "0",
      "6",
      "6b",
      "7",
      "8",
      "ongoing",
    ]);
    for (const s of cfg.stages.filter((x) => x.folded))
      expect(items.filter((x) => x.stage === s.id).length, s.id).toBe(s.folded?.steps_in_doc);
    expect(cfg.stages.filter((s) => s.folded).map((s) => s.id)).toEqual(["7", "8", "ongoing"]);
  });

  it("a lead time is never invented: each one quotes the doc, in the step's own stage", () => {
    const timed = cfg.steps.filter((s) => s.lead_time);
    expect(timed.length).toBeGreaterThan(0);
    for (const s of timed)
      expect(sections.get(s.stage), s.id).toContain(s.lead_time?.doc as string);
  });
});

describe("golive-confirmed.json", () => {
  it("every step_id it lists exists in golive.json (and the file loads)", () => {
    const c = loadGoLiveConfirmed();
    const ids = new Set(cfg.steps.map((s) => s.id));
    for (const e of c.confirmed) expect(ids.has(e.step_id), e.step_id).toBe(true);
  });

  it("refuses an unknown step, a step read from its record, a step twice and a bad date", () => {
    const one = (step_id: string, confirmed_on = "2026-12-21") => ({
      confirmed: [{ step_id, confirmed_on, note: "" }],
    });
    expect(() => loadGoLiveConfirmed(one("s9.nope"))).toThrow(/unknown step_id s9\.nope/);
    expect(() => loadGoLiveConfirmed(one("s0.lia"))).toThrow(/can't be confirmed by hand/);
    expect(() =>
      loadGoLiveConfirmed({
        confirmed: [
          { step_id: "s0.ico", confirmed_on: "2026-12-21", note: "" },
          { step_id: "s0.ico", confirmed_on: "2026-12-21", note: "" },
        ],
      }),
    ).toThrow(/listed twice/);
    expect(() => loadGoLiveConfirmed(one("s0.ico", "21/12/2026"))).toThrow();
  });
});

describe("goLiveView", () => {
  it("an empty database and today's config: nothing unrecorded counts as done", async () => {
    const v = await view({ confirmed: { confirmed: [] } });
    const all = v.stages.flatMap((g) => g.steps);
    expect(all).toHaveLength(cfg.steps.length);
    expect(v.totals.total).toBe(cfg.steps.length);
    for (const s of all.filter((x) => x.source === "none")) {
      expect(s.status).toBe("confirm");
      expect(s.confirmed_on).toBeNull();
    }
    expect(v.totals.done).toBe(all.filter((x) => x.status === "done").length);
    // Today's config: the opt-out footer is settled, the LIA and prices aren't.
    expect(step(v, "s6.footer").status).toBe("done");
    expect(step(v, "s0.lia").status).toBe("not_done");
    expect(step(v, "s6.trading").status).toBe("not_done");
    expect(step(v, "s6.first_5").status).toBe("not_done");
    expect(step(v, "s6.first_5").detail).toBe("global kill switch on (dry run)");
    expect(v.role_only_line).toBe(
      "First sends go to role addresses only until the LIA and notice page are set.",
    );
    // Folded stages carry one line and no steps.
    const x402 = v.stages.find((g) => g.id === "7");
    expect(x402?.folded?.line).toMatch(/first-send path/);
    expect(x402?.steps).toEqual([]);
  });

  it("orders 'before the first real send' by lead time first, then cutover order", async () => {
    const v = await view({ confirmed: { confirmed: [] } });
    const ids = v.first_send.steps.map((s) => s.id);
    expect(ids.slice(0, 2)).toEqual(["s6.domains", "s6.warmup"]);
    expect(v.first_send.steps[0]?.lead_time?.text).toBe("4–6 weeks");
    const order = cfg.steps.map((s) => s.id);
    const rest = ids.slice(2);
    expect(rest).toEqual([...rest].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
    expect(v.first_send.steps.every((s) => s.blocks === "first_send" && s.status !== "done")).toBe(
      true,
    );
    expect(v.first_send.left).toBe(ids.length);
    // The LIA and notice page don't block the first send: role addresses still go.
    expect(ids).not.toContain("s0.lia");
    expect(ids).not.toContain("s0.notice_page");
  });

  it("a step Archie confirmed shows done, with the date and his note", async () => {
    const v = await view({
      confirmed: {
        confirmed: [{ step_id: "s6.domains", confirmed_on: "2026-12-02", note: "2 UK domains" }],
      },
    });
    const s = step(v, "s6.domains");
    expect(s).toMatchObject({
      status: "done",
      source: "you",
      confirmed_on: "2026-12-02",
      detail: "2 UK domains",
    });
    expect(v.first_send.steps.map((x) => x.id)).not.toContain("s6.domains");
  });

  it("each check flips from not done to done on its record", async () => {
    const before = await view({ confirmed: { confirmed: [] } });
    const ids = [
      "s1.access_app",
      "s1b.store",
      "s1b.first_key",
      "s3.model_live",
      "s6.inboxes",
      "s6.inboxes_linked",
      "s6.real_evals",
      "s6.graph",
      "s6.smartlead_keys",
      "s6.sender",
      "s6.demo_host",
      "s6.first_5",
      "s6b.stripe_keys",
      "s2.ch_key",
    ];
    for (const id of ids) expect(step(before, id).status, id).toBe("not_done");

    // Records filled in.
    await storage.guardrails.inboxes.add({
      inbox_id: "inbox-1",
      domain: "mail.example.co.uk",
      market: "UK",
      warmup_started_at: "2026-12-01T00:00:00.000Z",
    });
    await storage.inboxProviders.set("inbox-1", {
      account_id: "acct-1",
      campaign_id: null,
      daily_limit: 20,
    });
    await storage.controls.set(K.global, false, "test");
    const infra = loadInfraConfig();
    const vars: Record<string, string> = {
      ACCESS_POLICY_AUD: "aud",
      ACCESS_TEAM_DOMAIN: "https://team.example",
      MODEL_LIVE: "1",
      GRAPH_ENGINE_ENABLED: "1",
      OPPORTUNITY_GRAPH_ENABLED: "1",
      CF_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      SECRETS_STORE_ID: "fedcba9876543210fedcba9876543210",
    };
    const saved = [
      "ANTHROPIC_API_KEY",
      "SMARTLEAD_API_KEY",
      "SMARTLEAD_WEBHOOK_SECRET",
      "STRIPE_SECRET_KEY",
      "STRIPE_WEBHOOK_SECRET",
      "CH_API_KEY",
    ];
    const after = await view({
      confirmed: { confirmed: [] },
      vars: (n) => vars[n] ?? "",
      keys: async () => saved.map((n) => keyView(n, true)),
      evalProblem: () => null,
      infra: {
        ...infra,
        sender: {
          ...infra.sender,
          from_email: "archie@mail.example.co.uk",
          address: "1 Example Street, Manchester M1 1AA",
        },
        letters: { ...infra.letters, demo_base_url: "https://demo.example.co.uk" },
      },
    });
    for (const id of ids) expect(step(after, id).status, id).toBe("done");
    // Unpaused heartbeats aren't faked: still not done, and the detail says which.
    expect(step(after, "s1.runtime_health").status).toBe("not_done");
  });

  it("opportunity #1: done for the first send once signed; until priced it still blocks the first sale", async () => {
    const opp = loadOpportunity1();
    const priced: OpportunityConfig = {
      ...opp,
      route: { ...opp.route, offer: { ...opp.route.offer, setup_gbp: 149 } },
      arms: {
        ...opp.arms,
        price: opp.arms.price.map((a, i) => ({ ...a, monthly_gbp: 30 + i * 10 })),
      },
    };
    // Unsigned: not done, on the first-send list, and the missing price counts for the first sale.
    const unsigned = await view({ confirmed: { confirmed: [] } });
    const u = step(unsigned, "s6.opportunity_1");
    expect([u.status, u.detail, u.sale_open]).toEqual([
      "not_done",
      "v1 not signed",
      "Price not set · blocks first sale",
    ]);
    expect(unsigned.first_send.steps.map((x) => x.id)).toContain("s6.opportunity_1");

    // Signed (Archie's approval on record), no prices: done for the first send, open for the sale.
    // A signed version on record (the test allocation signs one); the config points at it.
    const a = await allocateForTest(storage, loadInfraConfig(), ["10000009"], { synthetic: false });
    const row = await storage.portfolio.opportunities.get(a.opportunity_id, a.version);
    expect(row?.approval_id).toBe(a.approval_id);
    const on = { opportunity_id: a.opportunity_id, version: a.version };
    const signed = await view({ confirmed: { confirmed: [] }, opportunity: { ...opp, ...on } });
    const sg = step(signed, "s6.opportunity_1");
    expect([sg.status, sg.detail, sg.sale_open]).toEqual([
      "done",
      `v${a.version} signed`,
      "Price not set · blocks first sale",
    ]);
    expect(signed.first_send.steps.map((x) => x.id)).not.toContain("s6.opportunity_1");
    expect(signed.first_sale_left).toBe(unsigned.first_sale_left);

    // Signed and priced: done, no second line, out of the first-sale total.
    const done = await view({ confirmed: { confirmed: [] }, opportunity: { ...priced, ...on } });
    const d = step(done, "s6.opportunity_1");
    expect([d.status, d.sale_open]).toEqual(["done", null]);
    expect(done.first_sale_left).toBe(signed.first_sale_left - 1);
  });

  it("the runtime-health step says when the engine is paused by you", async () => {
    await storage.controls.set(K.queuePaused, true, "test");
    const v = await view({ confirmed: { confirmed: [] } });
    expect(step(v, "s1.runtime_health").detail).toMatch(/paused by you/);
  });

  it("the five original settings keep their leads; holdout replies never count", async () => {
    const ids = ["10000001", "10000002"];
    const opp = await allocateForTest(storage, loadInfraConfig(), ids, { state: "queued" });
    const at = "2026-12-19T10:00:00.000Z";
    await sendAndReply(storage, opp, ids[0] as string, { at, reply: "positive" });
    await sendAndReply(storage, opp, ids[1] as string, { at, reply: "positive", holdout: true });
    const v = await view({ confirmed: { confirmed: [] } });
    const booking = step(v, "s6.booking_link");
    expect(booking.leads).toBe(1);
    expect(booking.leads_note).toBe("real positive replies not yet paid");
    expect(step(v, "s0.lia").leads).toBe(0);
  });

  it("reads config, not hardcoded values: a booking URL in send-rules flips its step", async () => {
    const rules = loadSendRulesConfig();
    const set = { ...rules, reply: { ...rules.reply, booking_url: "https://cal.example/x" } };
    const v = await view({
      confirmed: { confirmed: [] },
      blockers: await goLiveBlockers(storage, { cfg: set }),
    });
    expect(step(v, "s6.booking_link").status).toBe("done");
  });

  it("varsFrom answers only the listed non-secret names", () => {
    const env = { MODEL_LIVE: "1", SMARTLEAD_API_KEY: "sk-should-never-be-read" };
    const v = varsFrom(env);
    expect(v("MODEL_LIVE")).toBe("1");
    expect(v("SMARTLEAD_API_KEY" as never)).toBe("");
  });
});

describe("GET /api/hub › golive", () => {
  it("no key value ever reaches the payload; saved keys show as saved", async () => {
    const SECRET = "sk-live-golive-test-0123456789";
    const app = createApp({
      runtime: "node",
      storage: () => storage,
      keys: () => envKeyStore({ SMARTLEAD_API_KEY: SECRET, SMARTLEAD_WEBHOOK_SECRET: SECRET }),
    });
    const res = await app.request("/api/hub");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    const body = JSON.parse(text) as { golive: Awaited<ReturnType<typeof view>> };
    expect(step(body.golive, "s6.smartlead_keys").status).toBe("done");
    expect(body.golive.stages.map((s) => s.id)).toEqual(cfg.stages.map((s) => s.id));
  });
});
