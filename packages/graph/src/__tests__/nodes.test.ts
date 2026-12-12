import { loadGraphPolicy, loadIntegrationsConfig, loadModelsConfig } from "@ae/config";
import { describe, expect, it } from "vitest";
import { compile } from "../compiler.ts";
import { DETERMINISTIC_NODES, NODE_CATALOGUE, nodeByRef } from "../nodes.ts";
import { exportNodeLibrary, type NodeLibrary } from "../registry-export.ts";
import { baseContext, baseSpec, fixtureLibrary } from "../rule-fixtures.ts";

const policy = loadGraphPolicy();

async function libWithNodes(): Promise<NodeLibrary> {
  const live = await exportNodeLibrary({
    tools: [],
    models: loadModelsConfig(),
    playbooks: [],
    policy,
  });
  return { ...fixtureLibrary(policy), nodes: live.nodes };
}

/** The fixture graph with its research step swapped for a v4 core node. */
function specWithNode(ref: string) {
  const s = baseSpec();
  const i = s.nodes.findIndex((n) => n.id === "research");
  s.nodes[i] = {
    id: "research",
    kind: "subgraph",
    ref,
    reads: ["entity_ref"],
    writes: ["brief"],
    budget: { maxCostGbp: 0.1, maxDurationS: 86_400 },
  };
  return s;
}

describe("v4 core node catalogue (Phase 3)", () => {
  it("has the plan's nodes, each with a contract, a cost and an eval set", () => {
    expect(NODE_CATALOGUE.map((c) => `${c.node_id}@${c.version}`).sort()).toEqual([
      "answer_reply@1",
      "brief@1",
      "comply@1",
      "contacts_find@1",
      "detect_signal@1",
      "enrich@1",
      "handle_reply@1",
      "icp_research@1",
      "list_build@1",
      "map_cell@1",
      "measure@1",
      "next_best_offer@1",
      "plan_generate@1",
      "report@1",
      "resolve_adjudicate@1",
      "resolve_entity@1",
      "send@1",
      "verify@1",
      "verify_email@1",
      "write_message@1",
    ]);
    for (const c of NODE_CATALOGUE) expect(c.eval_set.length).toBeGreaterThan(1);
  });

  it("the deterministic nodes are exactly detect, resolve (outside adjudication), comply, send, measure, map_cell, plan_generate and the Phase 5 send-rule nodes", () => {
    expect([...DETERMINISTIC_NODES].sort()).toEqual([
      "comply",
      "contacts_find",
      "detect_signal",
      "map_cell",
      "measure",
      "next_best_offer",
      "plan_generate",
      "report",
      "resolve_entity",
      "send",
      "verify_email",
    ]);
    expect(NODE_CATALOGUE.filter((c) => c.external).map((c) => c.node_id)).toEqual(["send"]);
  });

  it("only handle_reply, answer_reply (a person waits for both) and icp_research (Archie waits for it) are real-time; every other model node is batched", () => {
    const llm = NODE_CATALOGUE.filter((c) => c.uses_llm);
    expect(llm.filter((c) => c.urgency === "realtime").map((c) => c.node_id)).toEqual([
      "handle_reply",
      "answer_reply",
      "icp_research",
    ]);
    expect(llm.filter((c) => c.urgency !== "realtime").every((c) => c.urgency === "batch")).toBe(
      true,
    );
  });

  it("the node library lists every node", async () => {
    const lib = await libWithNodes();
    expect(lib.nodes?.map((n) => n.ref)).toContain("send@1");
    expect(nodeByRef("brief@1")?.uses_llm).toBe(true);
  });
});

describe("the compiler and core nodes (Phase 3)", () => {
  it("a graph naming a catalogued node compiles", async () => {
    const r = await compile(specWithNode("brief@1"), await libWithNodes(), policy, baseContext());
    expect(r.ok, JSON.stringify(r.errors)).toBe(true);
  });

  it("a graph naming an unknown node is refused", async () => {
    const r = await compile(specWithNode("brief@9"), await libWithNodes(), policy, baseContext());
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => /no promoted playbook or core node brief@9/.test(e.message))).toBe(
      true,
    );
  });

  it("a node without an eval set is refused", async () => {
    const lib = await libWithNodes();
    lib.nodes = lib.nodes?.map((n) => (n.ref === "brief@1" ? { ...n, eval_set: null } : n));
    const r = await compile(specWithNode("brief@1"), lib, policy, baseContext());
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => /has no eval set/.test(e.message))).toBe(true);
  });

  it("an open-lane graph that names an Exa tool is refused (opportunity #1 stays open, no Exa)", async () => {
    const exa = loadIntegrationsConfig().servers.find((s) => s.server === "exa");
    const search = exa?.tools.find((t) => t.name === "exa_search");
    const lib = await libWithNodes();
    lib.tools = [
      ...lib.tools,
      {
        ref: "exa_search",
        description: search?.description ?? "",
        acts_externally: false,
        serves_customer: false,
        allowed_lanes: search?.allowed_lanes ?? [],
        allowed_roles: search?.allowed_roles ?? [],
        rate_limit_per_min: 30,
        cost_gbp_per_call: search?.cost_gbp_per_call ?? 0,
        keys: ["EXA_API_KEY"],
        spends: true,
      },
    ];
    const s = baseSpec();
    s.nodes.splice(1, 0, {
      id: "search",
      kind: "tool",
      ref: "exa_search",
      reads: ["entity_ref"],
      writes: ["brief"],
      budget: { maxCostGbp: 0.01, maxDurationS: 60 },
    });
    s.edges = [
      { from: "research", to: "search" },
      { from: "search", to: "draft" },
      ...s.edges.slice(1),
    ];
    const open = await compile(s, lib, policy, { ...baseContext(), taskLane: "open" });
    expect(open.ok).toBe(false);
    expect(open.errors.some((e) => e.rule === "lane" && /exa_search/.test(e.message))).toBe(true);
  });
});
