import { effectKeyFor, K } from "@ae/infra";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.ts";

// The real policy (tests/setup/departments.ts gives older tests a neutral one).
vi.unmock("@ae/guardrails");

/**
 * Departments step 2 go-live prerequisite (Archie, 2026-12-16; outbound-go-live.md D4): the dashboard
 * can't switch the global kill switch OFF until PR #8 is deployed and a dry run has recorded a policy
 * verdict in the run log. Stopping is never refused.
 */
let storage: Storage;
beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
});
afterEach(async () => {
  await storage.close();
});
const post = (body: unknown) =>
  createApp({ runtime: "node", storage: () => storage } as never).request(
    "/api/controls/kill",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    {},
  );

describe("go-live prerequisite: policy verdicts in the run log", () => {
  it("refuses Go live before any dry-run verdict, and the switch stays ON", async () => {
    const r = await post({ scope: "global", on: false });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { reason: string }).reason).toMatch(/PR #8/);
    expect(await storage.controls.get(K.global)).not.toBe(false);
  });

  it("allows Go live once a dry run has recorded a verdict", async () => {
    await storage.controls.set(K.policyVerdictSeen, { at: "2026-12-16T00:00:00Z" }, "test");
    const r = await post({ scope: "global", on: false });
    expect(r.status).toBe(200);
    expect(await storage.controls.get(K.global)).toBe(false);
  });

  it("never refuses stopping (switching the global switch ON)", async () => {
    const r = await post({ scope: "global", on: true });
    expect(r.status).toBe(200);
    expect(await storage.controls.get(K.global)).toBe(true);
  });
});

describe("the policy probe: the dry run the prerequisite asks for", () => {
  const probe = () =>
    createApp({ runtime: "node", storage: () => storage } as never).request(
      "/api/controls/policy-probe",
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      {},
    );

  it("with the global switch ON: one dry-run call, its verdict in the run log, then Go live is allowed", async () => {
    expect((await post({ scope: "global", on: false })).status).toBe(409);
    const r = await probe();
    expect(r.status).toBe(200);
    const body = (await r.json()) as { task_id: string; verdict: string; dry_run: boolean };
    expect(body).toMatchObject({ verdict: "defer", dry_run: true });
    const log = await storage.runLog.forTask(body.task_id);
    expect(log).toHaveLength(1);
    expect(log[0]?.tool_calls[0]?.policy).toMatchObject({
      verdict: "defer",
      dry_run_continued: true,
    });
    // The probe's task is synthetic and already cancelled: no runner picks it up.
    expect(await storage.tasks.get(body.task_id)).toMatchObject({
      status: "cancelled",
      synthetic: true,
    });
    // Nothing live: the one effect recorded is a dry run (rule 17 records dry runs too).
    const key = await effectKeyFor(body.task_id, "policy_probe", {}, true);
    expect(await storage.effects.get(key)).toMatchObject({ dry_run: true, status: "done" });
    expect(
      await storage.effects.get(await effectKeyFor(body.task_id, "policy_probe", {}, false)),
    ).toBeNull();
    expect((await post({ scope: "global", on: false })).status).toBe(200);
  });

  it("refuses with the global switch OFF (it may only ever be a dry run)", async () => {
    await storage.controls.set(K.global, false, "test");
    const r = await probe();
    expect(r.status).toBe(409);
  });
});
