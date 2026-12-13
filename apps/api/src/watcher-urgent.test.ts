import { join } from "node:path";
import { AgentService, fakeModel, handleJob, loadPlaybooks } from "@ae/agent-runner";
import { FIXES } from "@ae/guardrails";
import { K } from "@ae/infra";
import { FakeTelegramApi } from "@ae/ports";
import type { CostEventRow } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Archie (2026-12-13, Phase 5 approval): when the fixer pauses the WHOLE queue or EVERY inbox on a
 * domain, he gets an urgent Telegram alert straight away. Not only after 2 failed attempts, and not
 * held back by a new check's record-only week. This runs the real "watcher" job with a fake bot.
 */

// Inside the record-only week (from 2026-12-13 for 7 days), in the daytime (outside quiet hours).
const NOW = new Date("2026-12-15T12:00:00.000Z");
const HOUR = 3_600_000;

const cost = (id: string, at: Date, gbp: number): CostEventRow => ({
  event_id: id,
  at: at.toISOString(),
  run_id: null,
  graph_id: null,
  graph_version: null,
  node_id: null,
  task_id: null,
  opportunity_id: null,
  revenue_path: null,
  shape_fingerprint: null,
  mode: "live",
  category: "tool",
  unit: "call",
  quantity: 1,
  unit_price_gbp: gbp,
  amount_gbp: gbp,
  price_table_version: "test",
  synthetic: false,
  dry_run: false,
});

async function setup() {
  const storage = await openSqliteStorage(":memory:");
  const api = new FakeTelegramApi();
  const rt = {
    service: new AgentService({
      storage,
      playbooks: await loadPlaybooks(join(import.meta.dirname, "../../../playbooks")),
      model: fakeModel(),
    }),
    send: async () => {},
    refresh: async () => false,
    now: () => NOW,
    telegram: { api, chatId: "42", userId: "7", dashboardUrl: "https://dash.example" },
  };
  await storage.controls.set(K.telegram, true, "archie");
  return { storage, api, rt };
}

describe("a wide fix messages Archie on Telegram at once (Archie, 2026-12-13)", () => {
  // Alerts are stamped with the real clock, so the test pins it to NOW (Date only; timers stay real).
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("only the two wide fixes are marked wide: pause the queue, pause a domain's inboxes", () => {
    expect(
      Object.values(FIXES)
        .filter((f) => f.wide)
        .map((f) => f.id)
        .sort(),
    ).toEqual(["pause_domain_inboxes", "pause_queue"]);
  });

  it("spending runs away in the record-only week: the queue is paused and Telegram gets an urgent alert in the same run", async () => {
    const { storage, api, rt } = await setup();
    // A quiet week (£0.10 a day), then £6 in the last hour: far above 2.5× the norm and the £2 floor.
    for (let d = 1; d <= 7; d++)
      await storage.costEvents.add(
        cost(`c_old_${d}`, new Date(NOW.getTime() - d * 24 * HOUR), 0.1),
      );
    await storage.costEvents.add(cost("c_now", new Date(NOW.getTime() - 0.5 * HOUR), 6));

    const r = (await handleJob(rt, { kind: "watcher" })) as {
      fixes: { action: string; ok: boolean }[];
      urgent_alerts: number;
    };
    expect(r.fixes).toEqual([expect.objectContaining({ action: "pause_queue", ok: true })]);
    expect(r.urgent_alerts).toBe(1);
    expect(await storage.controls.get("queue:paused")).toBe(true);

    // Sent by the watcher job itself, with no separate Telegram tick: first attempt, not after 2 failures.
    const urgent = api.sent.filter((m) => m.text.includes("URGENT, fixer acted"));
    expect(urgent).toHaveLength(1);
    expect(urgent[0]?.text).toContain("Pause the task queue");
    expect(urgent[0]?.disable_notification ?? false).toBe(false); // a sound, even if it were night

    // A later Telegram tick doesn't send it again.
    await handleJob(rt, { kind: "telegram" });
    expect(api.sent.filter((m) => m.text.includes("URGENT, fixer acted"))).toHaveLength(1);
  });

  it("a narrow fix in the record-only week still sends nothing (unchanged)", async () => {
    const { storage, api, rt } = await setup();
    await storage.costEvents.add(cost("c_small", new Date(NOW.getTime() - 0.5 * HOUR), 0.5));
    const r = (await handleJob(rt, { kind: "watcher" })) as { urgent_alerts: number };
    expect(r.urgent_alerts).toBe(0);
    expect(api.sent).toEqual([]);
  });
});
