import type {
  AuditEntry,
  Business,
  BusinessOrigin,
  Channel,
  ExternalId,
  Market,
  OpportunityRow,
  Problem,
  Route,
  Segment,
  SignalRow,
  SourceCostModel,
  SourceDefinition,
  SourceHealth,
  SourceRow,
} from "@ae/contracts";
import { type Bodies, bodyOf } from "./bodies.ts";
import type { SqlDriver, SqlStatement, SqlValue } from "./driver.ts";
import {
  ERASURE_KEY_MISSING,
  type ErasureHashSlot,
  erasureCheckKeys,
  erasureHashSlot,
} from "./erasure-hash.ts";

/**
 * v4 Phase 1 (PLAN.md §2): the vault (businesses, external IDs, contacts, signals, the source registry
 * and its fetch cache), the portfolio (problems, segments, routes, channels, opportunities) and the
 * audit log. Each table lives in one store (placement.ts); IDs that cross stores are plain text.
 */

const b = (v: boolean) => (v ? 1 : 0);
const j = (v: unknown) => JSON.stringify(v);
const parse = <T>(v: unknown, fallback: T): T =>
  typeof v === "string" && v !== "" ? (JSON.parse(v) as T) : fallback;

function insert(table: string, row: Record<string, SqlValue>, conflict: string = ""): SqlStatement {
  const cols = Object.keys(row);
  return {
    sql: `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})${conflict ? ` ${conflict}` : ""}`,
    params: cols.map((c) => row[c] as SqlValue),
  };
}

export interface SourceFetchRow {
  fetch_key: string;
  source_id: string;
  request: unknown;
  fetched_at: string;
  expires_at: string;
  /** The stored response (JSON), or null: always null for an id_only source. */
  body: unknown | null;
  ids: string[];
  cost_gbp: number;
  status: "ok" | "error";
  schema_hash: string | null;
  hits: number;
  synthetic: boolean;
}

const sourceRow = (r: Record<string, unknown>): SourceRow => ({
  source_id: r.source_id as string,
  name: r.name as string,
  market: r.market as Market,
  region: (r.region as string | null) ?? null,
  kind: r.kind as SourceRow["kind"],
  tier: Number(r.tier),
  lane: r.lane as SourceRow["lane"],
  retention: r.retention as SourceRow["retention"],
  cost_model: parse<SourceCostModel>(r.cost_model, { kind: "free" }),
  freshness_target_h: Number(r.freshness_target_h),
  reliability: r.reliability == null ? null : Number(r.reliability),
  health: r.health as SourceHealth,
  schema_hash: (r.schema_hash as string | null) ?? null,
  connected: Number(r.connected) === 1,
  connected_at: (r.connected_at as string | null) ?? null,
  connected_for: (r.connected_for as string | null) ?? null,
  terms_url: (r.terms_url as string | null) ?? null,
  terms_checked_at: (r.terms_checked_at as string | null) ?? null,
  retain_days: (r.retain_days as number | null) ?? null,
  used_by: parse<string[]>(r.used_by, []),
  config_hash: r.config_hash as string,
  updated_at: r.updated_at as string,
});

const fetchRow = (r: Record<string, unknown>, body: unknown | null): SourceFetchRow => ({
  fetch_key: r.fetch_key as string,
  source_id: r.source_id as string,
  request: parse<unknown>(r.request, null),
  fetched_at: r.fetched_at as string,
  expires_at: r.expires_at as string,
  body,
  ids: parse<string[]>(r.ids, []),
  cost_gbp: Number(r.cost_gbp),
  status: r.status as "ok" | "error",
  schema_hash: (r.schema_hash as string | null) ?? null,
  hits: Number(r.hits),
  synthetic: Number(r.synthetic) === 1,
});

const businessRow = (r: Record<string, unknown>): Business => ({
  business_id: r.business_id as string,
  name: r.name as string,
  name_normalised: r.name_normalised as string,
  market: r.market as Market,
  region: (r.region as Business["region"]) ?? null,
  status: (r.status as string | null) ?? null,
  company_type: (r.company_type as string | null) ?? null,
  industry_code: (r.industry_code as string | null) ?? null,
  size_band: (r.size_band as string | null) ?? null,
  primary_domain: (r.primary_domain as string | null) ?? null,
  merged_into: (r.merged_into as string | null) ?? null,
  source_run_id: (r.source_run_id as string | null) ?? null,
});

export const opportunityRow = (r: Record<string, unknown>): OpportunityRow => ({
  opportunity_id: r.opportunity_id as string,
  version: Number(r.version),
  problem_id: r.problem_id as string,
  segment_id: r.segment_id as string,
  route_id: r.route_id as OpportunityRow["route_id"],
  channel_id: r.channel_id as OpportunityRow["channel_id"],
  market: r.market as Market,
  region: (r.region as OpportunityRow["region"]) ?? null,
  stage: r.stage as OpportunityRow["stage"],
  bucket: r.bucket as OpportunityRow["bucket"],
  config: parse<Record<string, unknown>>(r.config, {}),
  config_hash: r.config_hash as string,
  compiled_graph: (r.compiled_graph as string | null) ?? null,
  lane: r.lane as OpportunityRow["lane"],
  parent_opportunity_id: (r.parent_opportunity_id as string | null) ?? null,
  hypothesis_id: (r.hypothesis_id as string | null) ?? null,
  status: r.status as OpportunityRow["status"],
  approval_id: (r.approval_id as string | null) ?? null,
  spend_gbp: Number(r.spend_gbp),
  revenue_gbp: Number(r.revenue_gbp),
  observed_cac_gbp: r.observed_cac_gbp == null ? null : Number(r.observed_cac_gbp),
  observed_cost_to_serve_gbp:
    r.observed_cost_to_serve_gbp == null ? null : Number(r.observed_cost_to_serve_gbp),
  synthetic: Number(r.synthetic) === 1,
});

const count = async (db: SqlDriver, sql: string, params: SqlValue[] = []) =>
  Number((await db.all<{ n: number }>(sql, params))[0]?.n ?? 0);

export function v4Storage(
  db: SqlDriver,
  bodies: Bodies,
  erasure: ErasureHashSlot = erasureHashSlot(),
) {
  const now = () => new Date().toISOString();
  return {
    vault: {
      /**
       * Outbound overhaul: which origins (icp | signal | local) found each business. One row per
       * origin; the first sighting is kept (a later find by the same origin changes nothing).
       */
      origins: {
        addMany: async (rows: BusinessOrigin[]): Promise<void> => {
          if (!rows.length) return;
          await db.batch(
            rows.map((x) =>
              insert(
                "business_origins",
                {
                  business_id: x.business_id,
                  origin: x.origin,
                  source_id: x.source_id,
                  first_seen_at: x.first_seen_at,
                  run_id: x.run_id,
                  synthetic: b(x.synthetic),
                },
                "ON CONFLICT (business_id, origin) DO NOTHING",
              ),
            ),
          );
        },
        /** Businesses one origin found (outbound Phase 5: the signal campaign's candidates). */
        withOrigin: async (
          origin: BusinessOrigin["origin"],
          o: { includeSynthetic?: boolean; limit?: number } = {},
        ): Promise<string[]> =>
          (
            await db.all<{ business_id: string }>(
              `SELECT business_id FROM business_origins WHERE origin = ?${o.includeSynthetic ? "" : " AND synthetic = 0"}
               ORDER BY first_seen_at, business_id LIMIT ?`,
              [origin, o.limit ?? 5000],
            )
          ).map((r) => r.business_id),
        /**
         * Core build Phase 4: businesses one source found, e.g. "icp:<segment id>" for an ICP's list.
         * Paged in code by callers that need more than `limit`.
         */
        withSource: async (
          sourceId: string,
          o: { includeSynthetic?: boolean; limit?: number } = {},
        ): Promise<string[]> =>
          (
            await db.all<{ business_id: string }>(
              `SELECT DISTINCT business_id FROM business_origins WHERE source_id = ?${o.includeSynthetic ? "" : " AND synthetic = 0"}
               ORDER BY business_id LIMIT ?`,
              [sourceId, o.limit ?? 5000],
            )
          ).map((r) => r.business_id),
        forBusiness: async (id: string): Promise<BusinessOrigin[]> =>
          (
            await db.all("SELECT * FROM business_origins WHERE business_id = ? ORDER BY origin", [
              id,
            ])
          ).map((r) => ({
            business_id: r.business_id as string,
            origin: r.origin as BusinessOrigin["origin"],
            source_id: r.source_id as string,
            first_seen_at: r.first_seen_at as string,
            run_id: (r.run_id as string | null) ?? null,
            synthetic: Number(r.synthetic) === 1,
          })),
      },
      businesses: {
        /** Insert or refresh many at once (one batch). Merges and the creation time are kept. */
        putMany: async (rows: Business[]): Promise<void> => {
          if (!rows.length) return;
          const at = now();
          await db.batch(
            rows.map((x) =>
              insert(
                "businesses",
                {
                  ...x,
                  created_at: at,
                  updated_at: at,
                } as unknown as Record<string, SqlValue>,
                `ON CONFLICT (business_id) DO UPDATE SET name = excluded.name, name_normalised = excluded.name_normalised,
                   region = excluded.region, status = excluded.status, company_type = excluded.company_type,
                   industry_code = COALESCE(excluded.industry_code, businesses.industry_code),
                   size_band = COALESCE(excluded.size_band, businesses.size_band),
                   primary_domain = COALESCE(excluded.primary_domain, businesses.primary_domain),
                   source_run_id = excluded.source_run_id, updated_at = excluded.updated_at`,
              ),
            ),
          );
        },
        get: async (id: string): Promise<Business | null> => {
          const [r] = await db.all("SELECT * FROM businesses WHERE business_id = ?", [id]);
          return r ? businessRow(r) : null;
        },
        /** The market of each business id given (ids not found are left out). 90 ids per query. */
        marketsOf: async (ids: string[]): Promise<Map<string, Market>> => {
          const out = new Map<string, Market>();
          const unique = [...new Set(ids)];
          for (let i = 0; i < unique.length; i += 90) {
            const chunk = unique.slice(i, i + 90);
            const rows = await db.all<{ business_id: string; market: Market }>(
              `SELECT business_id, market FROM businesses WHERE business_id IN (${chunk.map(() => "?").join(", ")})`,
              chunk,
            );
            for (const r of rows) out.set(r.business_id, r.market);
          }
          return out;
        },
        count: (market?: Market) =>
          market
            ? count(db, "SELECT COUNT(*) AS n FROM businesses WHERE market = ?", [market])
            : count(db, "SELECT COUNT(*) AS n FROM businesses"),
        /** UK companies (entities) with no business row: should be none after the backfill. */
        unmappedEntities: async (): Promise<string[]> =>
          (
            await db.all<{ entity_id: string }>(
              `SELECT e.entity_id FROM entities e
               LEFT JOIN businesses bz ON bz.business_id = 'gb-ch:' || upper(e.entity_id)
               WHERE bz.business_id IS NULL ORDER BY e.entity_id`,
            )
          ).map((r) => r.entity_id),
        /** UK companies (entities) with no uk_ch external ID: should be none after the backfill. */
        entitiesWithoutExternalId: async (): Promise<string[]> =>
          (
            await db.all<{ entity_id: string }>(
              `SELECT e.entity_id FROM entities e
               LEFT JOIN external_ids x ON x.scheme = 'uk_ch' AND x.value = upper(e.entity_id)
               WHERE x.value IS NULL ORDER BY e.entity_id`,
            )
          ).map((r) => r.entity_id),
      },
      backfill: {
        /**
         * Every Companies House entity → a business row (same store, one statement). The industry comes
         * from the first SIC code's division via the industry list; the region from the LAD code.
         * Returns the number of businesses that exist for entities afterwards.
         */
        businessesFromEntities: async (
          at: string,
          industries: { industries: { code: string; sic_divisions: string[] }[] },
        ): Promise<number> => {
          const cases: string[] = [];
          const params: SqlValue[] = [];
          for (const i of industries.industries)
            if (i.sic_divisions.length) {
              cases.push(`WHEN div IN (${i.sic_divisions.map(() => "?").join(", ")}) THEN ?`);
              params.push(...i.sic_divisions, i.code);
            }
          const industryCase = cases.length ? `CASE ${cases.join(" ")} ELSE NULL END` : "NULL";
          await db.run(
            `WITH e AS (
               SELECT entity_id, name, name_normalised, lad_code, company_status, source_run_id,
                 substr(json_extract(sic_codes, '$[0]'), 1, 2) AS div FROM entities
             )
             INSERT INTO businesses (business_id, name, name_normalised, market, region, status, company_type,
               industry_code, size_band, primary_domain, merged_into, source_run_id, created_at, updated_at)
             SELECT 'gb-ch:' || upper(entity_id), name, name_normalised, 'UK',
               CASE substr(lad_code, 1, 1) WHEN 'E' THEN 'ENG' WHEN 'W' THEN 'WAL' WHEN 'S' THEN 'SCO' WHEN 'N' THEN 'NIR' END,
               company_status, NULL, ${industryCase}, NULL, NULL, NULL, source_run_id, ?, ?
             FROM e WHERE true
             ON CONFLICT (business_id) DO UPDATE SET name = excluded.name, name_normalised = excluded.name_normalised,
               region = excluded.region, status = excluded.status,
               industry_code = COALESCE(excluded.industry_code, businesses.industry_code),
               source_run_id = excluded.source_run_id, updated_at = excluded.updated_at`,
            [...params, at, at],
          );
          return count(
            db,
            "SELECT COUNT(*) AS n FROM businesses b JOIN entities e ON b.business_id = 'gb-ch:' || upper(e.entity_id)",
          );
        },
        /** Every entity → its uk_ch external ID (source: the bulk file it came from). */
        externalIdsFromEntities: async (): Promise<number> => {
          await db.run(
            `INSERT INTO external_ids (business_id, scheme, value, source_id, confidence, fetched_at)
             SELECT 'gb-ch:' || upper(entity_id), 'uk_ch', upper(entity_id), 'companies_house_bulk', 1.0, updated_at
             FROM entities WHERE true ON CONFLICT (scheme, value) DO NOTHING`,
          );
          return count(db, "SELECT COUNT(*) AS n FROM external_ids WHERE scheme = 'uk_ch'");
        },
      },
      externalIds: {
        putMany: async (rows: ExternalId[]): Promise<void> => {
          if (!rows.length) return;
          await db.batch(
            rows.map((x) =>
              insert(
                "external_ids",
                x as unknown as Record<string, SqlValue>,
                `ON CONFLICT (scheme, value) DO UPDATE SET business_id = excluded.business_id,
                   source_id = excluded.source_id, confidence = excluded.confidence, fetched_at = excluded.fetched_at`,
              ),
            ),
          );
        },
        /** The business an external ID belongs to, if any. */
        resolve: async (scheme: string, value: string): Promise<string | null> => {
          const [r] = await db.all<{ business_id: string }>(
            "SELECT business_id FROM external_ids WHERE scheme = ? AND value = ?",
            [scheme, value],
          );
          return r?.business_id ?? null;
        },
        forBusiness: async (businessId: string): Promise<ExternalId[]> =>
          (
            await db.all<Record<string, unknown>>(
              "SELECT * FROM external_ids WHERE business_id = ? ORDER BY scheme, value",
              [businessId],
            )
          ).map((r) => ({
            business_id: r.business_id as string,
            scheme: r.scheme as ExternalId["scheme"],
            value: r.value as string,
            source_id: r.source_id as string,
            confidence: Number(r.confidence),
            fetched_at: r.fetched_at as string,
          })),
      },
      signals: {
        putMany: async (rows: SignalRow[]): Promise<void> => {
          if (!rows.length) return;
          await db.batch(
            rows.map((s) =>
              insert(
                "signals",
                {
                  ...s,
                  fact_ids: j(s.fact_ids),
                  untrusted: b(s.untrusted),
                  synthetic: b(s.synthetic),
                } as unknown as Record<string, SqlValue>,
                "ON CONFLICT (signal_key) DO NOTHING",
              ),
            ),
          );
        },
        count: async (kind?: SignalRow["kind"]) =>
          kind
            ? count(db, "SELECT COUNT(*) AS n FROM signals WHERE kind = ?", [kind])
            : count(db, "SELECT COUNT(*) AS n FROM signals"),
        /** Old engine signal rows (signal_values) not yet copied: should be none after the backfill. */
        uncopiedEngineSignals: () =>
          count(
            db,
            `SELECT COUNT(*) AS n FROM signal_values v
             WHERE NOT EXISTS (SELECT 1 FROM signals s WHERE s.signal_key =
               'engine:' || v.signal_id || '@' || v.signal_version || ':' || v.entity_id || ':' || v.as_of)`,
          ),
        /** Copy every engine signal (signal_values) into signals. Same store, one statement. */
        copyEngineSignals: async (): Promise<number> =>
          (
            await db.run(
              `INSERT INTO signals (signal_key, kind, definition_id, definition_version, business_id, problem_id, value,
                 fact_ids, source_id, untrusted, market, region, observed_at, valid_from, lane, run_id, synthetic)
               SELECT 'engine:' || signal_id || '@' || signal_version || ':' || entity_id || ':' || as_of, 'engine',
                 signal_id, signal_version, 'gb-ch:' || upper(entity_id), NULL,
                 CASE WHEN value IS NULL THEN NULL ELSE CAST(value AS TEXT) END,
                 fact_ids, NULL, 0, 'UK', NULL, as_of, as_of, 'open', run_id, 0
               FROM signal_values WHERE true ON CONFLICT (signal_key) DO NOTHING`,
            )
          ).changes,
      },
      sources: {
        /**
         * Register sources from config. Definition fields follow the config; runtime state (connected,
         * health, schema hash, used_by) is kept.
         */
        sync: async (defs: (SourceDefinition & { config_hash: string })[]): Promise<void> => {
          if (!defs.length) return;
          const at = now();
          await db.batch(
            defs.map((d) =>
              insert(
                "sources",
                {
                  source_id: d.source_id,
                  name: d.name,
                  market: d.market,
                  region: d.region,
                  kind: d.kind,
                  tier: d.tier,
                  lane: d.lane,
                  retention: d.retention,
                  cost_model: j(d.cost_model),
                  freshness_target_h: d.freshness_target_h,
                  reliability: d.reliability,
                  connected: b(d.connected_by_default),
                  connected_at: d.connected_by_default ? at : null,
                  connected_for: d.connected_by_default ? "in use before v4" : null,
                  terms_url: d.terms_url,
                  terms_checked_at: d.terms_checked_at,
                  retain_days: d.retain_days ?? null,
                  config_hash: d.config_hash,
                  updated_at: at,
                },
                `ON CONFLICT (source_id) DO UPDATE SET name = excluded.name, market = excluded.market,
                   region = excluded.region, kind = excluded.kind, tier = excluded.tier, lane = excluded.lane,
                   retention = excluded.retention, cost_model = excluded.cost_model,
                   freshness_target_h = excluded.freshness_target_h,
                   reliability = COALESCE(sources.reliability, excluded.reliability),
                   terms_url = excluded.terms_url, terms_checked_at = excluded.terms_checked_at,
                   retain_days = excluded.retain_days,
                   config_hash = excluded.config_hash, updated_at = excluded.updated_at`,
              ),
            ),
          );
        },
        get: async (id: string): Promise<SourceRow | null> => {
          const [r] = await db.all("SELECT * FROM sources WHERE source_id = ?", [id]);
          return r ? sourceRow(r) : null;
        },
        list: async (market?: Market): Promise<SourceRow[]> =>
          (market
            ? await db.all("SELECT * FROM sources WHERE market = ? ORDER BY source_id", [market])
            : await db.all("SELECT * FROM sources ORDER BY source_id")
          ).map(sourceRow),
        /** Connect lazily, for one opportunity (or a named reason); records who uses it. */
        connect: async (id: string, forWhat: string): Promise<void> => {
          const s = await db.all<{ used_by: string; connected: number }>(
            "SELECT used_by, connected FROM sources WHERE source_id = ?",
            [id],
          );
          if (!s[0]) throw new Error(`source ${id} isn't registered`);
          const used = new Set(parse<string[]>(s[0].used_by, []));
          used.add(forWhat);
          const at = now();
          await db.run(
            `UPDATE sources SET connected = 1, connected_at = COALESCE(connected_at, ?),
               connected_for = COALESCE(connected_for, ?), used_by = ?, updated_at = ? WHERE source_id = ?`,
            [at, forWhat, j([...used].sort()), at, id],
          );
        },
        /**
         * Archie disconnects a source (Controls → Sources, go-live 2026-12-12): nothing new is fetched
         * from it. Its history (connected_at, connected_for, used_by) is kept.
         */
        disconnect: async (id: string): Promise<void> => {
          const s = await db.all<{ n: number }>(
            "SELECT COUNT(*) AS n FROM sources WHERE source_id = ?",
            [id],
          );
          if (!s[0]?.n) throw new Error(`source ${id} isn't registered`);
          await db.run("UPDATE sources SET connected = 0, updated_at = ? WHERE source_id = ?", [
            now(),
            id,
          ]);
        },
        setHealth: async (id: string, health: SourceHealth, schemaHash?: string | null) => {
          await db.run(
            `UPDATE sources SET health = ?, schema_hash = COALESCE(?, schema_hash), updated_at = ? WHERE source_id = ?`,
            [health, schemaHash ?? null, now(), id],
          );
        },
        setSchemaHash: async (id: string, schemaHash: string) => {
          await db.run("UPDATE sources SET schema_hash = ?, updated_at = ? WHERE source_id = ?", [
            schemaHash,
            now(),
            id,
          ]);
        },
      },
      fetches: {
        get: async (key: string): Promise<SourceFetchRow | null> => {
          const [r] = await db.all("SELECT * FROM source_fetches WHERE fetch_key = ?", [key]);
          if (!r) return null;
          const stored = r.body !== null || r.body_key !== null;
          return fetchRow(r, stored ? JSON.parse(await bodies.text(bodyOf(r, "body"))) : null);
        },
        put: async (f: Omit<SourceFetchRow, "hits">): Promise<void> => {
          const body =
            f.body === null ? null : await bodies.put("source_fetch", f.fetch_key, j(f.body));
          const { body: _, ...rest } = f;
          const st = insert(
            "source_fetches",
            {
              ...rest,
              request: j(f.request),
              ids: j(f.ids),
              synthetic: b(f.synthetic),
              hits: 0,
              body: body ? body.inline : null,
              body_key: body?.key ?? null,
              body_size: body?.size ?? null,
              body_sha256: body?.sha256 ?? null,
            } as unknown as Record<string, SqlValue>,
            `ON CONFLICT (fetch_key) DO UPDATE SET fetched_at = excluded.fetched_at, expires_at = excluded.expires_at,
               body = excluded.body, body_key = excluded.body_key, body_size = excluded.body_size,
               body_sha256 = excluded.body_sha256, ids = excluded.ids, cost_gbp = excluded.cost_gbp,
               status = excluded.status, schema_hash = excluded.schema_hash`,
          );
          await db.run(st.sql, st.params);
        },
        hit: async (key: string) => {
          await db.run("UPDATE source_fetches SET hits = hits + 1 WHERE fetch_key = ?", [key]);
        },
        stats: async (sourceId: string) => {
          const [r] = await db.all<{ fetches: number; hits: number; cost: number }>(
            `SELECT COUNT(*) AS fetches, COALESCE(SUM(hits), 0) AS hits, COALESCE(SUM(cost_gbp), 0) AS cost
             FROM source_fetches WHERE source_id = ?`,
            [sourceId],
          );
          return {
            fetches: Number(r?.fetches ?? 0),
            hits: Number(r?.hits ?? 0),
            cost_gbp: Number(r?.cost ?? 0),
          };
        },
      },
    },

    portfolio: {
      problems: {
        putMany: async (rows: Problem[]): Promise<void> => {
          if (!rows.length) return;
          const at = now();
          await db.batch(
            rows.map((p) =>
              insert(
                "problems",
                {
                  ...p,
                  evidence_fact_ids: j(p.evidence_fact_ids),
                  markets_seen: j(p.markets_seen),
                  seed_hypothesis_ids: j(p.seed_hypothesis_ids),
                  synthetic: b(p.synthetic),
                  first_seen_at: at,
                  updated_at: at,
                } as unknown as Record<string, SqlValue>,
                `ON CONFLICT (problem_id) DO UPDATE SET statement = excluded.statement,
                   seed_hypothesis_ids = excluded.seed_hypothesis_ids, updated_at = excluded.updated_at`,
              ),
            ),
          );
        },
        count: () => count(db, "SELECT COUNT(*) AS n FROM problems"),
        /**
         * Problems with any evidence or a status other than sensed (seeds must have none: rule 23).
         * `source` limits it to one source (the v4 gate checks seed problems only).
         */
        evidencedCount: (o: { source?: string } = {}) =>
          count(
            db,
            `SELECT COUNT(*) AS n FROM problems
             WHERE (status <> 'sensed' OR evidence_strength <> 0 OR evidence_fact_ids <> '[]')
               AND (? IS NULL OR source = ?)`,
            [o.source ?? null, o.source ?? null],
          ),
        /** Problems per industry × function: the mood board's cells. `source` limits it to one source. */
        map: async (
          o: { source?: string } = {},
        ): Promise<{ industry_code: string; function: string; problems: number }[]> =>
          (
            await db.all<{ industry_code: string; function: string; problems: number }>(
              `SELECT industry_code, function, COUNT(*) AS problems FROM problems
               WHERE status <> 'retired' AND (? IS NULL OR source = ?)
               GROUP BY industry_code, function ORDER BY industry_code, function`,
              [o.source ?? null, o.source ?? null],
            )
          ).map((r) => ({ ...r, problems: Number(r.problems) })),
      },
      segments: {
        put: async (s: Segment): Promise<void> => {
          await db.run(
            `INSERT INTO segments (segment_id, market, region, industry_code, size_band, filters, est_population, population_source, as_of, synthetic)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (segment_id) DO UPDATE SET filters = excluded.filters, est_population = excluded.est_population,
               population_source = excluded.population_source, as_of = excluded.as_of`,
            [
              s.segment_id,
              s.market,
              s.region,
              s.industry_code,
              s.size_band,
              j(s.filters),
              s.est_population,
              s.population_source,
              s.as_of,
              b(s.synthetic),
            ],
          );
        },
      },
      routes: {
        sync: async (rows: Route[]): Promise<void> => {
          await db.batch(
            rows.map((r) =>
              insert(
                "routes",
                {
                  ...r,
                  default_stage_caps: j(r.default_stage_caps),
                  cost_to_serve_model: j(r.cost_to_serve_model),
                } as unknown as Record<string, SqlValue>,
                `ON CONFLICT (route_id) DO UPDATE SET template_graph = excluded.template_graph,
                   default_stage_caps = excluded.default_stage_caps,
                   cost_to_serve_model = excluded.cost_to_serve_model, status = excluded.status`,
              ),
            ),
          );
        },
        count: () => count(db, "SELECT COUNT(*) AS n FROM routes"),
      },
      channels: {
        sync: async (rows: Channel[]): Promise<void> => {
          await db.batch(
            rows.map((c) =>
              insert(
                "channels",
                {
                  ...c,
                  allowed_markets: j(c.allowed_markets),
                  compliance_pack_ids: j(c.compliance_pack_ids),
                } as unknown as Record<string, SqlValue>,
                `ON CONFLICT (channel_id) DO UPDATE SET template_graph = excluded.template_graph,
                   allowed_markets = excluded.allowed_markets,
                   compliance_pack_ids = excluded.compliance_pack_ids, status = excluded.status`,
              ),
            ),
          );
        },
        count: () => count(db, "SELECT COUNT(*) AS n FROM channels"),
      },
      opportunities: {
        /** A new version of an opportunity. Versions are never edited (a changed config is a new contract). */
        add: async (o: OpportunityRow): Promise<void> => {
          const at = now();
          const st = insert("opportunities", {
            ...o,
            config: j(o.config),
            synthetic: b(o.synthetic),
            created_at: at,
            updated_at: at,
          } as unknown as Record<string, SqlValue>);
          await db.run(st.sql, st.params);
        },
        /** Status only (a breaker pausing it, Archie approving it). The config never changes in place. */
        setStatus: async (id: string, version: number, status: OpportunityRow["status"]) => {
          await db.run(
            "UPDATE opportunities SET status = ?, updated_at = ? WHERE opportunity_id = ? AND version = ?",
            [status, now(), id, version],
          );
        },
        /** The latest version of every opportunity, by id (v4 Phase 5: P&L and the allocators). */
        latest: async (): Promise<OpportunityRow[]> =>
          (
            await db.all(
              `SELECT o.* FROM opportunities o
               JOIN (SELECT opportunity_id, MAX(version) AS v FROM opportunities GROUP BY opportunity_id) m
                 ON m.opportunity_id = o.opportunity_id AND m.v = o.version
               ORDER BY o.opportunity_id`,
              [],
            )
          ).map(opportunityRow),
        get: async (id: string, version?: number): Promise<OpportunityRow | null> => {
          const [r] = version
            ? await db.all("SELECT * FROM opportunities WHERE opportunity_id = ? AND version = ?", [
                id,
                version,
              ])
            : await db.all(
                "SELECT * FROM opportunities WHERE opportunity_id = ? ORDER BY version DESC LIMIT 1",
                [id],
              );
          return r ? opportunityRow(r) : null;
        },
        /**
         * v4 Phase 4: Archie's signature. Only the signing card's apply() calls this, with the
         * `owner_approvals` row it just recorded; the config itself never changes in place.
         */
        approve: async (id: string, version: number, approvalId: string): Promise<void> => {
          await db.run(
            `UPDATE opportunities SET status = 'approved', approval_id = ?, updated_at = ?
             WHERE opportunity_id = ? AND version = ? AND status = 'proposed'`,
            [approvalId, now(), id, version],
          );
        },
        /**
         * v4 Phase 5: the money columns, recomputed in code from the cost and sales ledgers
         * (`opportunityPnl`). Real money only: synthetic, test-mode and dry-run rows never reach these.
         */
        setMoney: async (
          id: string,
          version: number,
          m: {
            spend_gbp: number;
            revenue_gbp: number;
            observed_cac_gbp: number | null;
            observed_cost_to_serve_gbp: number | null;
          },
        ): Promise<void> => {
          await db.run(
            `UPDATE opportunities SET spend_gbp = ?, revenue_gbp = ?, observed_cac_gbp = ?,
             observed_cost_to_serve_gbp = ?, updated_at = ? WHERE opportunity_id = ? AND version = ?`,
            [
              m.spend_gbp,
              m.revenue_gbp,
              m.observed_cac_gbp,
              m.observed_cost_to_serve_gbp,
              now(),
              id,
              version,
            ],
          );
        },
        /** The lifecycle's stage pointer (and status, e.g. killed). History lives in opportunity_stages. */
        setStage: async (
          id: string,
          version: number,
          stage: OpportunityRow["stage"],
          status?: OpportunityRow["status"],
        ): Promise<void> => {
          await db.run(
            `UPDATE opportunities SET stage = ?, status = COALESCE(?, status), updated_at = ?
             WHERE opportunity_id = ? AND version = ?`,
            [stage, status ?? null, now(), id, version],
          );
        },
      },
      /** v4 Phase 4: one row per stage visit (entered, exited, cap, spend, result, evidence). */
      stages: {
        enter: async (s: {
          opportunity_id: string;
          version: number;
          stage: string;
          entered_at: string;
          cap_gbp: number;
        }): Promise<void> => {
          await db.run(
            `INSERT INTO opportunity_stages (opportunity_id, version, stage, entered_at, cap_gbp)
             VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
            [s.opportunity_id, s.version, s.stage, s.entered_at, s.cap_gbp],
          );
        },
        exit: async (s: {
          opportunity_id: string;
          version: number;
          stage: string;
          entered_at: string;
          exited_at: string;
          spent_gbp: number;
          exit_result: "passed" | "failed" | "killed" | "breaker";
          evidence: Record<string, unknown>;
        }): Promise<void> => {
          await db.run(
            `UPDATE opportunity_stages SET exited_at = ?, spent_gbp = ?, exit_result = ?, evidence = ?
             WHERE opportunity_id = ? AND version = ? AND stage = ? AND entered_at = ? AND exited_at IS NULL`,
            [
              s.exited_at,
              s.spent_gbp,
              s.exit_result,
              j(s.evidence),
              s.opportunity_id,
              s.version,
              s.stage,
              s.entered_at,
            ],
          );
        },
        list: async (id: string, version: number) =>
          (
            await db.all(
              `SELECT * FROM opportunity_stages WHERE opportunity_id = ? AND version = ?
               ORDER BY entered_at, stage`,
              [id, version],
            )
          ).map((r) => ({
            opportunity_id: r.opportunity_id as string,
            version: Number(r.version),
            stage: r.stage as string,
            entered_at: r.entered_at as string,
            exited_at: (r.exited_at as string | null) ?? null,
            cap_gbp: Number(r.cap_gbp),
            spent_gbp: Number(r.spent_gbp),
            exit_result: (r.exit_result as string | null) ?? null,
            evidence: parse<Record<string, unknown>>(r.evidence, {}),
          })),
      },
      diagnoses: {
        add: async (d: {
          diagnosis_id: string;
          opportunity_id: string;
          version: number;
          stage: string;
          class:
            | "no_demand"
            | "wrong_channel"
            | "weak_offer"
            | "cost_to_serve_too_high"
            | "insufficient_data";
          rule_id: string;
          inputs: Record<string, unknown>;
          respawn_opportunity_id: string | null;
          synthetic: boolean;
          at: string;
        }): Promise<void> => {
          await db.run(
            `INSERT INTO diagnoses (diagnosis_id, opportunity_id, version, stage, class, rule_id, inputs,
               respawn_opportunity_id, synthetic, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (diagnosis_id) DO NOTHING`,
            [
              d.diagnosis_id,
              d.opportunity_id,
              d.version,
              d.stage,
              d.class,
              d.rule_id,
              j(d.inputs),
              d.respawn_opportunity_id,
              b(d.synthetic),
              d.at,
            ],
          );
        },
        list: async (id: string) =>
          (await db.all("SELECT * FROM diagnoses WHERE opportunity_id = ? ORDER BY at", [id])).map(
            (r) => ({
              diagnosis_id: r.diagnosis_id as string,
              stage: r.stage as string,
              class: r.class as string,
              rule_id: r.rule_id as string,
              inputs: parse<Record<string, unknown>>(r.inputs, {}),
              at: r.at as string,
            }),
          ),
      },
      /** Assets an opportunity leaves behind (PLAN.md §2). One row per kind + ref; reuse is appended. */
      assets: {
        record: async (a: {
          asset_id: string;
          kind:
            | "template"
            | "domain"
            | "inbox"
            | "endpoint"
            | "page"
            | "dataset"
            | "prompt"
            | "eval_set"
            | "brief"
            | "source_connector";
          ref: string;
          market: Market | null;
          region: string | null;
          opportunity_id: string;
          synthetic: boolean;
        }): Promise<void> => {
          const [prior] = await db.all<{
            created_by_opportunity_id: string | null;
            reused_by: string;
          }>("SELECT created_by_opportunity_id, reused_by FROM assets WHERE kind = ? AND ref = ?", [
            a.kind,
            a.ref,
          ]);
          if (!prior) {
            await db.run(
              `INSERT INTO assets (asset_id, kind, ref, market, region, created_by_opportunity_id, synthetic, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                a.asset_id,
                a.kind,
                a.ref,
                a.market,
                a.region,
                a.opportunity_id,
                b(a.synthetic),
                now(),
              ],
            );
            return;
          }
          if (prior.created_by_opportunity_id === a.opportunity_id) return;
          const reused = parse<string[]>(prior.reused_by, []);
          if (reused.includes(a.opportunity_id)) return;
          await db.run("UPDATE assets SET reused_by = ? WHERE kind = ? AND ref = ?", [
            j([...reused, a.opportunity_id]),
            a.kind,
            a.ref,
          ]);
        },
        forOpportunity: async (id: string) =>
          (
            await db.all(
              `SELECT kind, ref, created_by_opportunity_id, reused_by FROM assets
               WHERE created_by_opportunity_id = ? OR reused_by LIKE ? ORDER BY kind, ref`,
              [id, `%"${id}"%`],
            )
          ).map((r) => ({
            kind: r.kind as string,
            ref: r.ref as string,
            created_by_opportunity_id: (r.created_by_opportunity_id as string | null) ?? null,
            reused_by: parse<string[]>(r.reused_by, []),
          })),
      },
    },

    guardrails: {
      /**
       * Suppression, scoped (v4 Phase 2). It only grows: there is no remove here or anywhere else in the
       * API. Keys are an address, `@domain`, `entity:<company number>` (letters, existing) or
       * `business:<business_id>`. Expired entries (expires_at in the past) no longer block.
       */
      suppression: {
        add: async (s: {
          key: string;
          reason: string;
          scope: "address" | "domain" | "business";
          market: Market | null;
          source: "opt_out" | "complaint" | "bounce" | "manual" | "regulator";
          expires_at?: string | null;
        }): Promise<void> => {
          await db.run(
            `INSERT INTO suppressions (address, reason, added_at, scope, market, source, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (address) DO UPDATE SET
               expires_at = CASE WHEN suppressions.expires_at IS NULL OR excluded.expires_at IS NULL THEN NULL
                                 ELSE max(suppressions.expires_at, excluded.expires_at) END`,
            [
              s.key.toLowerCase(),
              s.reason,
              now(),
              s.scope,
              s.market,
              s.source,
              s.expires_at ?? null,
            ],
          );
        },
        /**
         * The first listed key, or null. Emails among the keys (and `people`, a name at a business) are
         * also checked against erasure entries (keyed hashes); if those exist but can't be checked, the
         * answer is "erasure:key_missing" (fail closed, erasure-hash.ts).
         */
        firstListed: async (
          keys: string[],
          at: string,
          people: { business_id: string; name: string }[] = [],
        ): Promise<string | null> => {
          const erased = await erasureCheckKeys(db, erasure, {
            emails: keys.filter((k) => k.includes("@") && !k.startsWith("@")),
            people,
          });
          if (erased.blocked) return ERASURE_KEY_MISSING;
          keys = [...keys, ...erased.keys];
          if (!keys.length) return null;
          const ks = keys.map((k) => k.toLowerCase());
          const [r] = await db.all<{ address: string }>(
            `SELECT address FROM suppressions WHERE address IN (${ks.map(() => "?").join(", ")})
             AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`,
            [...ks, at],
          );
          return r?.address ?? null;
        },
      },
      inboxes: {
        add: async (i: {
          inbox_id: string;
          domain: string;
          market: Market;
          warmup_started_at: string;
        }) => {
          await db.run(
            `INSERT INTO inboxes (inbox_id, domain, market, warmup_started_at, daily_limit, health, created_at)
             VALUES (?, ?, ?, ?, 0, 'warming', ?) ON CONFLICT (inbox_id) DO NOTHING`,
            [i.inbox_id, i.domain.toLowerCase(), i.market, i.warmup_started_at, now()],
          );
        },
        list: async (market?: Market) =>
          (market
            ? await db.all("SELECT * FROM inboxes WHERE market = ? ORDER BY inbox_id", [market])
            : await db.all("SELECT * FROM inboxes ORDER BY inbox_id")
          ).map((r) => ({
            inbox_id: r.inbox_id as string,
            domain: r.domain as string,
            market: r.market as Market,
            warmup_started_at: (r.warmup_started_at as string | null) ?? null,
            daily_limit: Number(r.daily_limit),
            health: r.health as "warming" | "ok" | "paused",
            // Outbound Phase 6 (columns from 0043): the sending provider and warm-up day.
            provider: (r.provider as string | null) ?? null,
            warmup_day: Number(r.warmup_day ?? 0),
            health_reason: (r.health_reason as string | null) ?? null,
          })),
        setHealth: async (
          inboxId: string,
          health: "warming" | "ok" | "paused",
          dailyLimit: number,
        ) => {
          await db.run("UPDATE inboxes SET health = ?, daily_limit = ? WHERE inbox_id = ?", [
            health,
            dailyLimit,
            inboxId,
          ]);
        },
      },
      /** Market packs and compliance rules, synced from config (the config file is the truth). */
      packs: {
        sync: async (
          packs: (Record<string, unknown> & {
            pack_id: string;
            version: number;
            config_hash: string;
          })[],
          rules: (Record<string, unknown> & { rule_id: string; version: number })[],
        ): Promise<void> => {
          const stmts: SqlStatement[] = [];
          for (const p of packs)
            stmts.push(
              insert(
                "market_packs",
                {
                  pack_id: p.pack_id,
                  version: p.version,
                  market: p.market as string,
                  region: (p.region as string | null) ?? null,
                  sources: j(p.sources),
                  compliance_rule_ids: j(p.compliance_rule_ids),
                  templates: j({}),
                  send_windows: j(p.send_windows),
                  sending_domains: j(p.sending_domains),
                  locale: p.locale as string,
                  currency: p.currency as string,
                  status: p.status as string,
                  config_hash: p.config_hash,
                },
                `ON CONFLICT (pack_id, version) DO UPDATE SET sources = excluded.sources,
                   compliance_rule_ids = excluded.compliance_rule_ids, send_windows = excluded.send_windows,
                   sending_domains = excluded.sending_domains, status = excluded.status, config_hash = excluded.config_hash`,
              ),
            );
          for (const r of rules)
            stmts.push(
              insert(
                "compliance_rules",
                {
                  rule_id: r.rule_id,
                  version: r.version,
                  market: r.market as string,
                  region: (r.region as string | null) ?? null,
                  channel_id: r.channel_id as string,
                  check_fn: r.check_fn as string,
                  params: j(r.params),
                  source_url: r.source_url as string,
                  checked_at: (r.checked_at as string | null) ?? "unchecked",
                  effective_from: r.effective_from as string,
                },
                `ON CONFLICT (rule_id, version) DO UPDATE SET params = excluded.params,
                   source_url = excluded.source_url, checked_at = excluded.checked_at`,
              ),
            );
          if (stmts.length) await db.batch(stmts);
        },
        count: async () => ({
          packs: await count(db, "SELECT COUNT(*) AS n FROM market_packs"),
          rules: await count(db, "SELECT COUNT(*) AS n FROM compliance_rules"),
        }),
      },
      breakers: {
        trip: async (t: {
          trip_id: string;
          kind: string;
          opportunity_id: string | null;
          inbox_id: string | null;
          source_id: string | null;
          domain: string | null;
          evidence: unknown;
          decision_id: string | null;
          synthetic: boolean;
          at: string;
        }) => {
          await db.run(
            `INSERT INTO breaker_trips (trip_id, kind, opportunity_id, inbox_id, source_id, domain, evidence, status,
               decision_id, synthetic, tripped_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
             ON CONFLICT (trip_id) DO NOTHING`,
            [
              t.trip_id,
              t.kind,
              t.opportunity_id,
              t.inbox_id,
              t.source_id,
              t.domain,
              j(t.evidence),
              t.decision_id,
              b(t.synthetic),
              t.at,
            ],
          );
        },
        /** Archie resumed it (a recorded approval; never a default). */
        resolve: async (tripId: string, at: string) =>
          (
            await db.run(
              "UPDATE breaker_trips SET status = 'resolved', resolved_at = ? WHERE trip_id = ? AND status = 'open'",
              [at, tripId],
            )
          ).changes === 1,
        get: async (tripId: string) => {
          const r = (await db.all("SELECT * FROM breaker_trips WHERE trip_id = ?", [tripId]))[0];
          if (!r) return null;
          return {
            trip_id: r.trip_id as string,
            kind: r.kind as string,
            status: r.status as "open" | "resolved",
            opportunity_id: (r.opportunity_id as string | null) ?? null,
            inbox_id: (r.inbox_id as string | null) ?? null,
            source_id: (r.source_id as string | null) ?? null,
            domain: (r.domain as string | null) ?? null,
          };
        },
        /** v4 Phase 4: trips since a time that touch an opportunity or one of its inboxes (real only). */
        countSince: async (o: { since: string; opportunity_id: string; inbox_ids: string[] }) =>
          count(
            db,
            `SELECT COUNT(*) AS n FROM breaker_trips WHERE tripped_at >= ? AND synthetic = 0
             AND (opportunity_id = ?${o.inbox_ids.length ? ` OR inbox_id IN (${o.inbox_ids.map(() => "?").join(", ")})` : ""})`,
            [o.since, o.opportunity_id, ...o.inbox_ids],
          ),
        open: async () =>
          (
            await db.all(
              "SELECT * FROM breaker_trips WHERE status = 'open' ORDER BY tripped_at, trip_id",
            )
          ).map((r) => ({
            trip_id: r.trip_id as string,
            kind: r.kind as string,
            opportunity_id: (r.opportunity_id as string | null) ?? null,
            inbox_id: (r.inbox_id as string | null) ?? null,
            source_id: (r.source_id as string | null) ?? null,
            domain: (r.domain as string | null) ?? null,
            evidence: parse<unknown>(r.evidence, null),
            decision_id: (r.decision_id as string | null) ?? null,
          })),
      },
    },

    auditLog: {
      /** Append only: there is no update or delete. */
      append: async (e: AuditEntry): Promise<void> => {
        const row = {
          ...e,
          source_ids: j(e.source_ids),
          fact_ids: j(e.fact_ids),
          dry_run: b(e.dry_run),
          synthetic: b(e.synthetic),
        } as unknown as Record<string, SqlValue>;
        const s = insert("audit_log", row);
        await db.run(s.sql, s.params);
      },
      count: () => count(db, "SELECT COUNT(*) AS n FROM audit_log"),
    },
  };
}

export type V4Storage = ReturnType<typeof v4Storage>;
