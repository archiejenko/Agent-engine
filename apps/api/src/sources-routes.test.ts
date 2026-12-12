import { configVersion, loadSourcesConfig } from "@ae/config";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";

/**
 * Controls → Sources (go-live, Archie 2026-12-12). A fresh deployment has the treg Maps source row
 * (migration facts 0010), not connected; Archie connects it with a typed confirmation; the Map
 * preflight's "source connected" check reads that same row. Nothing here approves spend (rule 18).
 */
async function world() {
  const storage = await openSqliteStorage(":memory:");
  return { storage, app: createApp({ runtime: "node", storage: () => storage }) };
}
const post = (app: ReturnType<typeof createApp>, path: string, body: unknown) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const sourceCheck = async (app: ReturnType<typeof createApp>) => {
  const p = (await (await app.request("/api/map/preflight")).json()) as {
    checks: { id: string; pass: boolean }[];
  };
  return p.checks.find((c) => c.id === "source:treg_local_business")?.pass;
};

describe("the treg source row (migration facts 0010)", () => {
  it("passes: it is sources.json's entry exactly, with the registry's own config hash", async () => {
    const { storage } = await world();
    const row = await storage.vault.sources.get("treg_local_business");
    const def = loadSourcesConfig().sources.find((s) => s.source_id === "treg_local_business");
    expect(def).toBeDefined();
    if (!row || !def) return;
    expect(row).toMatchObject({
      name: def.name,
      market: def.market,
      region: def.region,
      kind: def.kind,
      tier: def.tier,
      lane: def.lane,
      retention: def.retention,
      cost_model: def.cost_model,
      freshness_target_h: def.freshness_target_h,
      terms_url: def.terms_url,
      terms_checked_at: def.terms_checked_at,
      connected: false,
      config_hash: await configVersion(def),
    });
  });
});

describe("Controls → Sources", () => {
  it("passes: lists the row as not connected; the preflight's source check fails closed", async () => {
    const { app } = await world();
    const r = (await (await app.request("/api/sources")).json()) as {
      sources: { source_id: string; connected: boolean; lane: string }[];
    };
    expect(r.sources).toContainEqual(
      expect.objectContaining({
        source_id: "treg_local_business",
        connected: false,
        lane: "paid_own_use",
      }),
    );
    expect(await sourceCheck(app)).toBe(false);
  });

  it("fails: a missing or wrong typed confirmation changes nothing", async () => {
    const { app, storage } = await world();
    const path = "/api/sources/treg_local_business/connect";
    expect((await post(app, path, {})).status).toBe(400);
    expect((await post(app, path, { confirm: "treg" })).status).toBe(400);
    expect((await post(app, path, { confirm: "TREG_LOCAL_BUSINESS" })).status).toBe(400);
    expect((await post(app, path, { confirm: "treg_local_business", approve: true })).status).toBe(
      400,
    );
    expect((await storage.vault.sources.get("treg_local_business"))?.connected).toBe(false);
    expect(await sourceCheck(app)).toBe(false);
  });

  it("fails: an unknown or malformed source is refused", async () => {
    const { app } = await world();
    expect((await post(app, "/api/sources/nope/connect", { confirm: "nope" })).status).toBe(404);
    expect((await post(app, "/api/sources/Bad-Id!/connect", { confirm: "Bad-Id!" })).status).toBe(
      400,
    );
  });

  it("passes: connect with the id typed back; the preflight reads it; disconnect turns it off again", async () => {
    const { app, storage } = await world();
    const c = await post(app, "/api/sources/treg_local_business/connect", {
      confirm: "treg_local_business",
    });
    expect(c.status).toBe(200);
    expect(await c.json()).toEqual({ source_id: "treg_local_business", connected: true });
    const row = await storage.vault.sources.get("treg_local_business");
    expect(row?.connected_for).toMatch(/^dashboard: /);
    expect(await sourceCheck(app)).toBe(true);
    const alerts = await storage.alerts.list({ limit: 20 });
    expect(JSON.stringify(alerts)).toMatch(/treg_local_business connected by/);
    const d = await post(app, "/api/sources/treg_local_business/disconnect", {
      confirm: "treg_local_business",
    });
    expect(await d.json()).toEqual({ source_id: "treg_local_business", connected: false });
    expect(await sourceCheck(app)).toBe(false);
    // History is kept.
    expect((await storage.vault.sources.get("treg_local_business"))?.connected_at).not.toBeNull();
  });

  it("passes: connecting approves no spend: with everything else unset the preflight still fails", async () => {
    const { app } = await world();
    await post(app, "/api/sources/treg_local_business/connect", { confirm: "treg_local_business" });
    const p = (await (await app.request("/api/map/preflight")).json()) as { pass: boolean };
    expect(p.pass).toBe(false);
  });
});
