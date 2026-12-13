import type { SqlDriver } from "./driver.ts";

/**
 * Archie's decision 2 (2026-12-13), core database, migration 0053: the engine's own record of each
 * provider (Smartlead) campaign, so it can be compared with what Smartlead reports.
 *
 * This file only stores and reads. The rules (created paused; only a dashboard launch approval starts a
 * campaign; any mismatch is corrected towards "not sending" and raised) live in
 * packages/nodes/src/email-provider.ts.
 */

export type EngineCampaignStatus = "awaiting_launch" | "launch_approved" | "active" | "paused";

export interface ProviderCampaignRow {
  campaign_id: string;
  provider: string;
  inbox_id: string;
  engine_status: EngineCampaignStatus;
  launch_decision_id: string | null;
  approval_id: string | null;
  checks: unknown;
  observed_status: string | null;
  observed_at: string | null;
  reason: string | null;
  synthetic: boolean;
  created_at: string;
  updated_at: string;
}

export interface ProviderCampaignEventRow {
  seq: number;
  campaign_id: string;
  at: string;
  kind: "status" | "observed" | "mismatch" | "start" | "pause" | "check_failed";
  from_status: string | null;
  to_status: string | null;
  observed_status: string | null;
  actor: string;
  detail: Record<string, unknown>;
}

const toRow = (r: Record<string, unknown>): ProviderCampaignRow => ({
  campaign_id: r.campaign_id as string,
  provider: r.provider as string,
  inbox_id: r.inbox_id as string,
  engine_status: r.engine_status as EngineCampaignStatus,
  launch_decision_id: (r.launch_decision_id as string | null) ?? null,
  approval_id: (r.approval_id as string | null) ?? null,
  checks: r.checks ? JSON.parse(r.checks as string) : null,
  observed_status: (r.observed_status as string | null) ?? null,
  observed_at: (r.observed_at as string | null) ?? null,
  reason: (r.reason as string | null) ?? null,
  synthetic: Number(r.synthetic) === 1,
  created_at: r.created_at as string,
  updated_at: r.updated_at as string,
});

export function providerCampaignStorage(db: SqlDriver) {
  const get = async (id: string): Promise<ProviderCampaignRow | null> => {
    const [r] = await db.all("SELECT * FROM provider_campaigns WHERE campaign_id = ?", [id]);
    return r ? toRow(r) : null;
  };
  const event = (e: Omit<ProviderCampaignEventRow, "seq">) => ({
    sql: `INSERT INTO provider_campaign_events (campaign_id, at, kind, from_status, to_status,
            observed_status, actor, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [
      e.campaign_id,
      e.at,
      e.kind,
      e.from_status,
      e.to_status,
      e.observed_status,
      e.actor,
      JSON.stringify(e.detail ?? {}),
    ],
  });
  return {
    providerCampaigns: {
      get,
      list: async (): Promise<ProviderCampaignRow[]> =>
        (await db.all("SELECT * FROM provider_campaigns ORDER BY created_at, campaign_id")).map(
          toRow,
        ),
      /** Records a new campaign (idempotent: a second call leaves the first row as it is). */
      create: async (x: {
        campaign_id: string;
        provider: string;
        inbox_id: string;
        engine_status: EngineCampaignStatus;
        observed_status: string | null;
        reason: string;
        synthetic: boolean;
        at: string;
      }): Promise<ProviderCampaignRow> => {
        const r = await db.run(
          `INSERT OR IGNORE INTO provider_campaigns (campaign_id, provider, inbox_id, engine_status,
             observed_status, observed_at, reason, synthetic, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            x.campaign_id,
            x.provider,
            x.inbox_id,
            x.engine_status,
            x.observed_status,
            x.observed_status ? x.at : null,
            x.reason,
            x.synthetic ? 1 : 0,
            x.at,
            x.at,
          ],
        );
        if (r.changes > 0)
          await db.batch([
            event({
              campaign_id: x.campaign_id,
              at: x.at,
              kind: "status",
              from_status: null,
              to_status: x.engine_status,
              observed_status: x.observed_status,
              actor: "system",
              detail: { reason: x.reason },
            }),
          ]);
        return (await get(x.campaign_id)) as ProviderCampaignRow;
      },
      /**
       * Moves the engine status, compare-and-set on the old one (so two sweeps can't both move it), with
       * its event in the same batch. Returns false if the status had already changed.
       */
      setStatus: async (x: {
        campaign_id: string;
        from: EngineCampaignStatus;
        to: EngineCampaignStatus;
        actor: string;
        reason: string;
        at: string;
        launch?: { decision_id: string | null; approval_id: string | null };
        checks?: unknown;
      }): Promise<boolean> => {
        const before = await get(x.campaign_id);
        if (!before || before.engine_status !== x.from) return false;
        const sets = ["engine_status = ?", "reason = ?", "updated_at = ?"];
        const params: (string | null)[] = [x.to, x.reason, x.at];
        if (x.launch) {
          sets.push("launch_decision_id = ?", "approval_id = ?");
          params.push(x.launch.decision_id, x.launch.approval_id);
        }
        if (x.checks !== undefined) {
          sets.push("checks = ?");
          params.push(JSON.stringify(x.checks));
        }
        const r = await db.run(
          `UPDATE provider_campaigns SET ${sets.join(", ")}
            WHERE campaign_id = ? AND engine_status = ?`,
          [...params, x.campaign_id, x.from],
        );
        if (r.changes === 0) return false;
        await db.batch([
          event({
            campaign_id: x.campaign_id,
            at: x.at,
            kind: x.to === "active" ? "start" : x.to === "paused" ? "pause" : "status",
            from_status: x.from,
            to_status: x.to,
            observed_status: before.observed_status,
            actor: x.actor,
            detail: { reason: x.reason },
          }),
        ]);
        return true;
      },
      /** The launch-check snapshot shown on the card (no status change). */
      setChecks: async (id: string, checks: unknown, at: string) => {
        await db.run(
          "UPDATE provider_campaigns SET checks = ?, updated_at = ? WHERE campaign_id = ?",
          [JSON.stringify(checks), at, id],
        );
      },
      /** What Smartlead reported. An event is written only when it changed (the sweep runs every 5 min). */
      observe: async (id: string, status: string, at: string) => {
        const before = await get(id);
        if (!before) return;
        await db.run(
          "UPDATE provider_campaigns SET observed_status = ?, observed_at = ? WHERE campaign_id = ?",
          [status, at, id],
        );
        if (before.observed_status !== status)
          await db.batch([
            event({
              campaign_id: id,
              at,
              kind: "observed",
              from_status: before.observed_status,
              to_status: status,
              observed_status: status,
              actor: "provider_sweep",
              detail: {},
            }),
          ]);
      },
      addEvent: async (e: Omit<ProviderCampaignEventRow, "seq">) => {
        await db.batch([event(e)]);
      },
      events: async (
        o: { campaign_id?: string; kind?: ProviderCampaignEventRow["kind"]; since?: string } = {},
      ): Promise<ProviderCampaignEventRow[]> =>
        (
          await db.all(
            `SELECT * FROM provider_campaign_events
              WHERE (? IS NULL OR campaign_id = ?) AND (? IS NULL OR kind = ?) AND at >= ?
              ORDER BY seq`,
            [
              o.campaign_id ?? null,
              o.campaign_id ?? null,
              o.kind ?? null,
              o.kind ?? null,
              o.since ?? "",
            ],
          )
        ).map((r) => ({
          seq: Number(r.seq),
          campaign_id: r.campaign_id as string,
          at: r.at as string,
          kind: r.kind as ProviderCampaignEventRow["kind"],
          from_status: (r.from_status as string | null) ?? null,
          to_status: (r.to_status as string | null) ?? null,
          observed_status: (r.observed_status as string | null) ?? null,
          actor: r.actor as string,
          detail: JSON.parse((r.detail as string) || "{}"),
        })),
    },
  };
}

export type ProviderCampaignStorage = ReturnType<typeof providerCampaignStorage>;
