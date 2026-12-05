import {
  loadGraphPolicy,
  loadInfraConfig,
  loadMarketPacksConfig,
  loadModelsConfig,
  rawOpportunity1,
} from "@ae/config";
import type { GraphSpec } from "@ae/contracts";
import { compile, exportNodeLibrary, fixtureLibrary, type NodeLibrary } from "@ae/graph";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type CompileOpportunityOptions,
  compileOpportunity,
  configHash,
} from "../compile-config.ts";
import { parseExpr } from "../expr.ts";

/** v4 Phase 4 gate check 1 and 3: the config schema, the opportunity compiler and opportunity #1. */
const policy = loadGraphPolicy();
let library: NodeLibrary;
beforeAll(async () => {
  const live = await exportNodeLibrary({
    tools: [],
    models: loadModelsConfig(),
    playbooks: [],
    policy,
  });
  library = { ...fixtureLibrary(policy), nodes: live.nodes };
});
const opts = (o: Partial<CompileOpportunityOptions> = {}): CompileOpportunityOptions => ({
  library,
  policy,
  infra: loadInfraConfig(),
  packs: loadMarketPacksConfig(),
  purpose: "dry_run",
  ...o,
});
const cfg = () => structuredClone(rawOpportunity1()) as Record<string, any>;

describe("opportunity #1 compiles (gate check 3)", () => {
  it("compiles to a graph that passes every graph compiler rule, at L1 in the open lane", async () => {
    const r = await compileOpportunity(cfg(), opts());
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.compiled?.lane).toBe("open");
    expect(r.compiled?.autonomy).toBe("L1");
    expect(r.compiled?.approvalPoints).toEqual(["approve"]);
    const refs = r.spec?.nodes.map((n) => n.ref);
    expect(refs).toEqual([
      "allocation_gate",
      "detect_signal@1",
      "signal_hit",
      "brief@1",
      "write_message@1",
      "verify@1",
      "comply@1",
      "archie",
      "suppression_check",
      "contact_cooldown",
      "send@1",
    ]);
    // No Exa (Archie, 2026-12-01): the graph names no paid research tool at all.
    expect(JSON.stringify(r.spec)).not.toMatch(/exa_/);
    // Prices aren't set yet: distribute and serve are blocked; the smoke test isn't.
    expect(Object.keys(r.blocked_stages).sort()).toEqual(["distribute", "serve"]);
  });
  it("is deterministic: the same config gives the same config hash and graph hash, key order aside", async () => {
    const a = await compileOpportunity(cfg(), opts());
    const shuffled = Object.fromEntries(Object.entries(cfg()).reverse());
    const b = await compileOpportunity(shuffled, opts());
    expect(b.config_hash).toBe(a.config_hash);
    expect(b.compiled?.contentHash).toBe(a.compiled?.contentHash);
    const c = cfg();
    c.budget.daily_max_gbp = 9;
    expect((await compileOpportunity(c, opts())).config_hash).not.toBe(a.config_hash);
  });
});

describe("the compiler refuses bad configs (gate check 1)", () => {
  const refused = async (mutate: (c: Record<string, any>) => void, rule: string, o = opts()) => {
    const c = cfg();
    mutate(c);
    const r = await compileOpportunity(c, o);
    expect(r.ok).toBe(false);
    expect(r.errors.map((e) => e.rule)).toContain(rule);
    return r;
  };
  it("schema: unknown keys, sole traders (no CH match), duplicate price arms, staff range, region", async () => {
    await refused((c) => {
      c.surprise = 1;
    }, "schema");
    await refused((c) => {
      c.segment.filters.require_ch_match = false;
    }, "schema");
    await refused((c) => {
      c.arms.price[1].arm = "P1";
    }, "schema");
    await refused((c) => {
      c.segment.filters.staff_min = 200;
    }, "schema");
    await refused((c) => {
      c.segment.region = "CA";
    }, "schema");
  });
  it("caps: stage caps over the budget, and a daily max over the global daily cap", async () => {
    await refused((c) => {
      c.stages.distribute.cap_gbp = 100;
    }, "caps");
    await refused((c) => {
      c.budget.daily_max_gbp = 25;
    }, "daily_cap");
  });
  it("rules: one that doesn't parse, and one naming a metric we don't compute", async () => {
    await refused((c) => {
      c.kill_rules.push("sends >= ");
    }, "rules");
    const r = await refused((c) => {
      c.stages.smoke_test.exit.pass = "positve_replies >= 2";
    }, "rules");
    expect(r.errors[0]?.message).toMatch(/unknown metric positve_replies/);
  });
  it("no template for the route × channel, a missing or wrong-market pack, an unknown tool", async () => {
    await refused((c) => {
      c.channel.channel_id = "seo_pages";
    }, "template");
    await refused((c) => {
      c.channel.market_pack = "uk@9";
    }, "market_pack");
    await refused((c) => {
      c.channel.market_pack = "us@1";
    }, "market_pack");
    await refused((c) => {
      c.extra_tools = ["exa_search"];
    }, "tools");
  });
  it("prices null or assumed block distribute only", async () => {
    expect((await compileOpportunity(cfg(), opts({ stage: "smoke_test" }))).ok).toBe(true);
    await refused(() => {}, "prices", opts({ stage: "distribute" }));
    const set = cfg();
    set.arms.price = [
      { arm: "P1", monthly_gbp: 49, assumed: false },
      { arm: "P2", monthly_gbp: 99, assumed: true },
    ];
    set.route.offer.setup_gbp = 0;
    const r = await compileOpportunity(set, opts({ stage: "distribute" }));
    expect(r.errors.map((e) => e.message).join()).toMatch(/P2/);
    set.arms.price[1].assumed = false;
    // Prices set: the only thing left is Archie's hard precondition, linked sales.
    const priced = await compileOpportunity(set, opts({ stage: "distribute" }));
    expect(priced.errors.map((e) => e.rule)).toEqual(["sales_unlinked"]);
    expect((await compileOpportunity(set, opts({ stage: "smoke_test" }))).ok).toBe(true);
  });
  it("sales not linked blocks distribute and serve, with or without prices; linked, it compiles", async () => {
    const r = await compileOpportunity(cfg(), opts({ stage: "smoke_test" }));
    expect(r.blocked_stages.distribute).toMatch(/sales aren't linked/);
    expect(r.blocked_stages.serve).toMatch(/sales aren't linked/);
    for (const stage of ["distribute", "serve"] as const)
      expect(
        (await compileOpportunity(cfg(), opts({ stage }))).errors.map((e) => e.rule),
      ).toContain("sales_unlinked");
    const set = cfg();
    set.arms.price = [
      { arm: "P1", monthly_gbp: 49, assumed: false },
      { arm: "P2", monthly_gbp: 99, assumed: false },
    ];
    set.route.offer.setup_gbp = 0;
    const linked = await compileOpportunity(
      set,
      opts({ stage: "distribute", sales: { linked: true, why: "" } }),
    );
    expect(linked.ok).toBe(true);
    expect(linked.blocked_stages).toEqual({});
  });
  it("an unsigned config is refused for live work; a signature for another version doesn't count", async () => {
    await refused(() => {}, "unsigned", opts({ purpose: "live" }));
    await refused(
      () => {},
      "unsigned",
      opts({
        purpose: "live",
        signature: { approval_id: "a1", config_hash: "0".repeat(64) },
      }),
    );
    const r0 = await compileOpportunity(cfg(), opts());
    const hash = r0.config_hash as string;
    expect(hash).toBe(await configHash(r0.config as never));
    const ok = await compileOpportunity(
      cfg(),
      opts({ purpose: "live", signature: { approval_id: "a1", config_hash: hash } }),
    );
    expect(ok.ok).toBe(true);
  });
  it("the graph rules still apply: a licensed opportunity can't send", async () => {
    await refused((c) => {
      c.lane = "licensed";
    }, "graph:lane");
  });
  it("the graph compiler treats write_message as a writer and verify as its checker", async () => {
    const r = await compileOpportunity(cfg(), opts());
    const spec = structuredClone(r.spec) as GraphSpec;
    // Without verify, the draft reaches send unchecked.
    spec.nodes = spec.nodes.filter((n) => n.id !== "check");
    spec.edges = spec.edges
      .filter((e) => e.from !== "check")
      .map((e) => (e.to === "check" ? { ...e, to: "comply" } : e));
    const g = await compile(spec, library, policy, {
      taskLane: "open",
      perTaskCapGbp: 10,
      earnedAutonomy: "L1",
    });
    expect(g.errors.map((e) => e.rule)).toContain("checker_before_outbound");
    // Without suppression_check, rule 12 refuses the send.
    const spec2 = structuredClone(r.spec) as GraphSpec;
    spec2.nodes = spec2.nodes.filter((n) => n.id !== "suppression");
    spec2.edges = spec2.edges
      .filter((e) => e.from !== "suppression")
      .map((e) => (e.to === "suppression" ? { ...e, to: "cooldown" } : e));
    const g2 = await compile(spec2, library, policy, {
      taskLane: "open",
      perTaskCapGbp: 10,
      earnedAutonomy: "L1",
    });
    expect(g2.errors.map((e) => e.rule)).toContain("outreach");
  });
});

describe("the rule grammar", () => {
  it("parses the plan's rules and refuses code", () => {
    for (const r of cfg().kill_rules) expect(() => parseExpr(r)).not.toThrow();
    for (const bad of ["process.exit()", "a; b", "x = 1", "`x`", "a[0]", "f(x)"])
      expect(() => parseExpr(bad)).toThrow();
  });
});
