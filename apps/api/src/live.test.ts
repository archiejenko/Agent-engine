import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAction } from "@ae/contracts";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { mountLive } from "./live-routes.ts";

const NOW = new Date("2026-11-27T12:00:00.000Z");
const action = (over: Partial<AgentAction>): AgentAction => ({
  action_id: "a",
  at: "2026-11-27T11:59:30.000Z",
  run_id: "r1",
  graph_id: "pb-sme-outreach",
  node_id: "research",
  task_id: null,
  mission_id: null,
  mission_kind: null,
  entity_id: "00000001",
  step: "read",
  agent: "Reader",
  phase: "start",
  action: "Reading Acme's website and filings",
  reasons: [],
  quote_ref: null,
  cost_gbp: 0,
  synthetic: false,
  dry_run: true,
  ...over,
});

async function world() {
  const s = await openSqliteStorage(":memory:");
  await s.agentActions.append(action({ action_id: "a1" }));
  await s.agentActions.append(action({ action_id: "a2", run_id: "r2", node_id: "draft" }));
  await s.agentActions.append(action({ action_id: "sim", run_id: "r3", synthetic: true }));
  await s.agentActions.append(
    action({
      action_id: "a1-end",
      phase: "end",
      at: "2026-11-27T11:59:50.000Z",
      reasons: [
        { code: "wrote", text: "Produced company brief" },
        { code: "cost", text: "Cost £0 (dry run)" },
      ],
    }),
  );
  return s;
}

describe("GET /api/live/recent (the polling fallback)", () => {
  it("returns the newest rows oldest first, then only what's new after the cursor", async () => {
    const s = await world();
    const app = new Hono();
    mountLive(app, { storage: () => s, now: () => NOW });
    const first = (await (await app.request("/api/live/recent")).json()) as {
      cursor: number;
      actions: { action_id: string }[];
      status: { agents_working: number };
    };
    expect(first.actions.map((a) => a.action_id)).toEqual(["a1", "a2", "a1-end"]);
    expect(first.status.agents_working).toBe(1); // a1 ended; a2 still going; sim hidden
    await s.agentActions.append(action({ action_id: "a3", run_id: "r4" }));
    const next = (await (await app.request(`/api/live/recent?after=${first.cursor}`)).json()) as {
      actions: { action_id: string }[];
      status: { agents_working: number };
    };
    expect(next.actions.map((a) => a.action_id)).toEqual(["a3"]);
    expect(next.status.agents_working).toBe(2);
  });

  it("shows simulated rows only when asked (rule 10) and is never cached", async () => {
    const s = await world();
    const app = new Hono();
    mountLive(app, { storage: () => s, now: () => NOW });
    const res = await app.request("/api/live/recent?synthetic=1");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { actions: { action_id: string }[] };
    expect(body.actions.map((a) => a.action_id)).toContain("sim");
  });
});

describe("GET /api/live (server-sent events)", () => {
  it("streams new actions with ids, a status line, then closes with a retry hint", async () => {
    const s = await world();
    const app = new Hono();
    mountLive(app, { storage: () => s, now: () => NOW, timing: { windowS: 0.6, pollS: 0.1 } });
    setTimeout(() => {
      void s.agentActions.append(action({ action_id: "late", run_id: "r9" }));
    }, 200);
    const res = await app.request("/api/live?after=1");
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const text = await res.text();
    const events = text
      .trim()
      .split("\n\n")
      .map((block) =>
        Object.fromEntries(
          block.split("\n").map((l) => [l.split(": ")[0], l.slice(l.indexOf(": ") + 2)]),
        ),
      );
    const actions = events
      .filter((e) => e.event === "action")
      .map((e) => JSON.parse(e.data).action_id);
    expect(actions).toEqual(["a2", "a1-end", "late"]); // after seq 1; sim hidden; the late one arrives
    expect(events.filter((e) => e.event === "action").every((e) => /^\d+$/.test(e.id))).toBe(true);
    expect(events.some((e) => e.event === "status")).toBe(true);
    const bye = events[events.length - 1];
    expect(bye?.event).toBe("bye");
    expect(bye?.retry).toBe("1000");
  });

  it("resumes from Last-Event-ID", async () => {
    const s = await world();
    const app = new Hono();
    mountLive(app, { storage: () => s, now: () => NOW, timing: { windowS: 0.2, pollS: 0.1 } });
    const text = await (
      await app.request("/api/live", { headers: { "last-event-id": "2" } })
    ).text();
    expect(text).toContain('"action_id":"a1-end"');
    expect(text).not.toContain('"action_id":"a2"');
  });
});

describe("forced-failure hook (local test only)", () => {
  it("fails only the named panel", async () => {
    const s = await openSqliteStorage(":memory:");
    const app = createApp({ runtime: "node", storage: () => s, failPanels: ["brief"] });
    expect((await app.request("/api/panels/brief")).status).toBe(500);
    expect((await app.request("/api/panels/health")).status).toBe(200);
  });

  it("the Worker never turns it on", () => {
    for (const f of ["worker.ts", "runtime-worker.ts"]) {
      const src = readFileSync(join(import.meta.dirname, f), "utf8");
      expect(src).not.toMatch(/failPanels|AE_FAIL_PANEL/);
    }
  });
});
