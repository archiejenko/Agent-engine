import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { engineState, pillText } from "../apps/dashboard/src/os/engine.ts";
import { legacyRoute, MORE, redirectOf, TABS, tabOf } from "../apps/dashboard/src/os/routes.ts";
import { closedWord } from "../apps/dashboard/src/pages/decision-words.ts";
import { sourceFiles, writeUrls } from "./cockpit-static.helpers.ts";

/**
 * Agent Engine OS approvals (missions plan §9). The browser half (a click records an owner approval
 * through /api/decisions/:id/decide and nothing else) is in tests/os-shell.test.ts.
 */
const OS = join(import.meta.dirname, "../apps/dashboard/src/os");
const DECIDE = "/api/decisions/:x/decide";
// The engine sheet's controls: switches, not approvals (also allowed by tests/cockpit-static.test.ts).
const ENGINE = new Set(["/api/controls/kill", "/api/controls/queue"]);

describe("the new screens resolve decisions one way only (rule 18)", () => {
  const writes = sourceFiles(OS).flatMap((f) =>
    writeUrls(readFileSync(f, "utf8")).map((url) => ({ file: relative(OS, f), url })),
  );

  it("the scan sees the engine sheet's writes (positive control)", () => {
    expect(writes.map((w) => w.url).sort()).toEqual(
      expect.arrayContaining(["/api/controls/kill", "/api/controls/queue"]),
    );
  });

  it("os/ writes only to the decide endpoint or the engine switches", () => {
    expect(writes.filter((w) => w.url !== DECIDE && !ENGINE.has(w.url))).toEqual([]);
  });

  it("nothing in os/ can switch live on: Go live has no endpoint in M0 (rule 9)", () => {
    for (const f of sourceFiles(OS)) {
      const src = readFileSync(f, "utf8");
      expect(src, f).not.toMatch(/on:\s*false/);
      expect(src, f).not.toMatch(/kind:\s*["']go_live["']/);
    }
  });
});

describe("the engine pill", () => {
  const ok = { status: "ok" };
  it("says broken first, then paused, then dry run or live, with the agent count", () => {
    expect(
      engineState({
        controls: { kill_global: true, queue_paused: true },
        health: ok,
        healthFailed: true,
      }),
    ).toBe("broken");
    expect(
      engineState({
        controls: { kill_global: false, queue_paused: true },
        health: ok,
        healthFailed: false,
      }),
    ).toBe("paused");
    expect(
      engineState({
        controls: { kill_global: true, queue_paused: false },
        health: ok,
        healthFailed: false,
      }),
    ).toBe("dry_run");
    expect(
      engineState({
        controls: { kill_global: false, queue_paused: false },
        health: ok,
        healthFailed: false,
      }),
    ).toBe("live");
    expect(
      engineState({ controls: null, health: { status: "degraded" }, healthFailed: false }),
    ).toBe("broken");
    expect(pillText("live", 6)).toBe("Live, 6 agents working");
    expect(pillText("dry_run", 1)).toBe("Dry run, 1 agent working");
    expect(pillText("dry_run", 0)).toBe("Dry run, no agents working");
  });
});

describe("routing (old panel → new home, missions plan §5)", () => {
  it("every old route redirects once, to a current route", () => {
    const cases: [string, string | null][] = [
      ["/", null],
      ["/?tab=queue", "/more/home?tab=queue"],
      ["/?tab=quality", "/more/home?tab=quality"],
      ["/ideas", "/more/ideas"],
      ["/ideas/card-x", "/more/ideas/card-x"],
      ["/board", "/more/board"],
      ["/vault/ideas", "/more/vault/ideas"],
      ["/crm/01234567", null],
      ["/more/crm/01234567", "/crm/01234567"],
      ["/more/crm", "/crm"],
      ["/inbox/letters", "/more/inbox/letters"],
      ["/controls", "/more/controls?engine=open"],
      ["/controls/keys", "/more/keys"],
      ["/company/01234567", "/crm/01234567"],
      ["/metrics", "/more/home?tab=quality"],
      ["/facts", "/crm/facts"],
      ["/golden", "/crm/verify"],
      ["/money", null],
      ["/sources", null],
      ["/control", null],
      ["/dictation", null],
      ["/more/analytics", null],
      ["/plans/g-1", null],
      ["/kit", null],
      ["/missions", null],
    ];
    for (const [from, to] of cases) {
      expect(redirectOf(from), from).toBe(to);
      if (to) expect(redirectOf(to), `${to} again`).toBeNull();
    }
  });

  it("hands each old page the route it understands", () => {
    expect(legacyRoute("/more/inbox/sent")).toBe("/inbox/sent");
    expect(legacyRoute("/more/controls/inboxes")).toBe("/controls/inboxes");
    expect(legacyRoute("/more/home")).toBe("/");
    expect(legacyRoute("/more/home?tab=quality")).toBe("/?tab=quality");
    expect(legacyRoute("/more/keys")).toBe("/controls/keys");
    expect(legacyRoute("/missions")).toBeNull();
  });

  it("knows which bottom tab is on (UI Phase 1: Hub, Agents, CRM, Money, Sources)", () => {
    expect(tabOf("/")).toBe("hub");
    expect(tabOf("/agents")).toBe("agents");
    expect(tabOf("/crm/facts")).toBe("crm");
    expect(tabOf("/more/ideas")).toBe("crm");
    expect(tabOf("/money")).toBe("money");
    expect(tabOf("/more/analytics")).toBe("money");
    expect(tabOf("/sources")).toBe("sources");
    expect(tabOf("/more/vault/ideas")).toBe("sources");
    // Control, Old pages and the old Missions and Map pages light no tab.
    expect(tabOf("/control")).toBeNull();
    expect(tabOf("/more")).toBeNull();
    expect(tabOf("/missions/opp_x")).toBeNull();
    expect(tabOf("/map")).toBeNull();
  });

  it("UI Phase 2 pages light their tab; Decisions (from the bell) lights none", () => {
    expect(tabOf("/agents/researcher")).toBe("agents");
    expect(tabOf("/crm/companies")).toBe("crm");
    expect(tabOf("/crm/ideas")).toBe("crm");
    expect(tabOf("/sources/why/gb-ch:01234567")).toBe("sources");
    expect(tabOf("/decisions")).toBeNull();
    for (const p of ["/decisions", "/crm/companies", "/crm/ideas", "/agents/researcher"])
      expect(redirectOf(p), p).toBeNull();
  });

  it("a defaulted decision says defaulted, never that Archie chose it (rule 19)", () => {
    const options = [
      { key: "keep", label: "Keep as it is" },
      { key: "go", label: "Launch" },
    ];
    const d = closedWord({ status: "defaulted", chosen_option: "keep", options, channel: null });
    expect(d).toMatch(/^Defaulted/);
    expect(d).not.toMatch(/you chose|approved/i);
    expect(
      closedWord({ status: "decided", chosen_option: "go", options, channel: "telegram" }),
    ).toBe("You chose Launch on Telegram");
  });

  it("the bottom bar copies the mockup: five tabs in its order", () => {
    expect(TABS.map((t) => t.label)).toEqual(["Hub", "Agents", "CRM", "Money", "Sources"]);
  });

  it("Missions, Map and Analytics stay under Control › Old pages for one phase", () => {
    const old = MORE.map((m) => m.label);
    for (const l of ["Missions", "Map", "Analytics"]) expect(old).toContain(l);
  });
});
