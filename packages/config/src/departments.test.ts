import { describe, expect, it } from "vitest";
import { BUNDLED_DEPARTMENTS } from "./departments.generated.ts";
import {
  departmentForKind,
  departmentForLessons,
  departmentOfAgent,
  InvalidDepartmentSpecError,
  loadDepartments,
  parseDepartmentSpec,
  SPEC_SECTIONS,
} from "./departments.ts";

const OUTBOUND = BUNDLED_DEPARTMENTS.outbound as string;
const swap = (from: string, to: string) => {
  if (!OUTBOUND.includes(from)) throw new Error(`fixture: ${from} not in spec`);
  return OUTBOUND.replace(from, to);
};
const refused = (text: string, name = "outbound") =>
  expect(parseDepartmentSpec(name, text)).rejects.toBeInstanceOf(InvalidDepartmentSpecError);

describe("department spec (departments plan PR 1)", () => {
  it("the outbound spec loads, starts at autonomy 0 and runs the five non-system agents", async () => {
    const depts = await loadDepartments();
    const d = depts.get("outbound");
    expect(d?.spec.autonomy_level).toBe(0);
    expect(d?.spec.inbox.mid_run).toBe("queue");
    expect(d?.spec.spend).toEqual({ daily_spend_gbp: 5, approval_threshold_gbp: 0, assumed: true });
    expect(d?.spec_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.keys(d?.sections ?? {})).toEqual([...SPEC_SECTIONS]);
    expect(departmentOfAgent(depts, "campaign_manager")).toBe("outbound");
    expect(departmentOfAgent(depts, "watcher")).toBeNull();
  });

  it("the hash changes when the spec changes", async () => {
    const a = await parseDepartmentSpec("outbound", OUTBOUND);
    const b = await parseDepartmentSpec("outbound", `${OUTBOUND}\nmore prose\n`);
    expect(a.spec_hash).not.toBe(b.spec_hash);
  });

  it("refuses a spec with no front matter, bad YAML or an unknown key", async () => {
    await refused("# no front matter");
    await refused("---\n: : :\n---\n");
    await refused(swap("version: 1", "version: 1\nsurprise: true"));
  });

  it("refuses an autonomy level outside 0-3 and an unbuilt mid-run policy", async () => {
    await refused(swap("autonomy_level: 0", "autonomy_level: 4"));
    await refused(swap("mid_run: queue", "mid_run: interrupt"));
    await refused(swap("mid_run: queue", "mid_run: fold"));
  });

  it("refuses an unpriced model, a provider mismatch and a cap above the global cap", async () => {
    await refused(swap("model: claude-opus-5-5 }", "model: claude-made-up }"));
    await refused(swap("provider: anthropic", "provider: gemini"));
    await refused(swap("daily_spend_gbp: 5", "daily_spend_gbp: 5000"));
  });

  it("refuses a system agent, an unknown agent and a folder/name mismatch", async () => {
    await refused(swap("campaign_manager]", "campaign_manager, watcher]"));
    await refused(swap("campaign_manager]", "campaign_manager, made_up]"));
    await refused(OUTBOUND, "sales");
  });

  it("refuses missing or reordered sections", async () => {
    await refused(swap("## Self-improvement", "## Something else"));
    await refused(swap("## Guardrails", "## Task scope2"));
  });

  it("every non-system agent belongs to exactly one department", async () => {
    const second = OUTBOUND.replace("department: outbound", "department: sales").replace(
      "agents: [researcher, market_mapper, list_builder, enricher, campaign_manager]",
      "agents: [researcher]",
    );
    await expect(loadDepartments({ outbound: OUTBOUND, sales: second })).rejects.toThrow(
      /also belongs/,
    );
    const short = swap(", campaign_manager]", "]");
    await expect(loadDepartments({ outbound: short })).rejects.toThrow(/in no department/);
  });

  it("each event kind is handled by one department", async () => {
    const depts = await loadDepartments();
    expect(departmentForKind(depts, "reply_received")).toBe("outbound");
    expect(departmentForKind(depts, "unknown_kind")).toBeNull();
    const other = OUTBOUND.replace("department: outbound", "department: sales").replace(
      "agents: [researcher, market_mapper, list_builder, enricher, campaign_manager]",
      "agents: [researcher]",
    );
    const mine = OUTBOUND.replace("researcher, market_mapper", "market_mapper");
    await expect(loadDepartments({ outbound: mine, sales: other })).rejects.toThrow(
      /also handled by/,
    );
  });

  it("schedules take only the two recurrence shapes", async () => {
    const ok = swap(
      "schedules: []",
      'schedules:\n  - { id: digest, reason: "daily", recurrence: { every: day, at: "08:00", tz: Europe/London } }',
    );
    expect((await parseDepartmentSpec("outbound", ok)).spec.schedules).toHaveLength(1);
    await refused(
      swap(
        "schedules: []",
        'schedules:\n  - { id: x, reason: y, recurrence: { rrule: "FREQ=DAILY" } }',
      ),
    );
    await refused(
      swap(
        "schedules: []",
        "schedules:\n  - { id: x, reason: y, recurrence: { every_minutes: 1 } }",
      ),
    );
  });

  it("step 3: the prose is a draft until Archie signs it, with a date", async () => {
    const d = await parseDepartmentSpec("outbound", OUTBOUND);
    expect(d.spec.prose).toEqual({ status: "draft" });
    const signed = swap(
      "prose: { status: draft }",
      'prose: { status: signed, signed_by: archie, signed_at: "2026-12-20" }',
    );
    expect((await parseDepartmentSpec("outbound", signed)).spec.prose).toMatchObject({
      status: "signed",
    });
    await refused(swap("prose: { status: draft }", "prose: { status: signed, signed_by: archie }"));
    await refused(
      swap(
        "prose: { status: draft }",
        'prose: { status: signed, signed_by: agent, signed_at: "2026-12-20" }',
      ),
    );
  });

  it("step 3: memory numbers are checked, and each decision type teaches one department", async () => {
    await refused(swap("facts_max_tokens: 2000", "facts_max_tokens: 6000"));
    const depts = await loadDepartments();
    expect(departmentForLessons(depts, "tool_send")).toBe("outbound");
    expect(departmentForLessons(depts, "ticket")).toBeNull();
    // Two departments that split the agents and events cleanly but both learn from the same cards.
    const first = swap(
      "agents: [researcher, market_mapper, list_builder, enricher, campaign_manager]",
      "agents: [researcher, market_mapper, list_builder, enricher]",
    ).replace("handles: [reply_received, timer_due]", "handles: [reply_received]");
    const second = OUTBOUND.replace("department: outbound", "department: second")
      .replace(
        "agents: [researcher, market_mapper, list_builder, enricher, campaign_manager]",
        "agents: [campaign_manager]",
      )
      .replace("handles: [reply_received, timer_due]", "handles: [timer_due]");
    await expect(loadDepartments({ outbound: first, second })).rejects.toThrow(
      /lessons from tool_send decisions also go to/,
    );
  });
});
