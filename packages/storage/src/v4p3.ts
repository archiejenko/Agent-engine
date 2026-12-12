import type { Market } from "@ae/contracts";
import type { SqlDriver } from "./driver.ts";

/**
 * v4 Phase 3 stores (core database, migration 0036): touches (the send node's record of one approach),
 * model jobs (batched model calls), provider leads (what the email provider holds, so a late suppression
 * can pull it) and provider webhook ids (replays ignored).
 */
export type TouchStatus = "queued" | "sent" | "bounced" | "complained" | "suppressed" | "blocked";
export interface TouchRow {
  touch_id: string;
  opportunity_id: string;
  version: number;
  node_run_id: string | null;
  business_id: string;
  contact_id: string | null;
  channel_id: string;
  inbox_id: string | null;
  market: Market;
  region: string | null;
  arm_id: string | null;
  price_arm: string | null;
  /** v4 Phase 5: how the price arm was chosen ('hash', 'bandit' or 'holdout'); null before Phase 5. */
  arm_policy?: "hash" | "bandit" | "holdout" | null;
  holdout: boolean;
  basis: "corporate_b2b" | "consent" | "existing_customer";
  compliance_pack: string;
  status: TouchStatus;
  effect_key: string | null;
  dry_run: boolean;
  synthetic: boolean;
  sent_at: string | null;
  created_at: string;
  /**
   * Outbound Phase 6 (columns from migration 0043): which origin, which contact (and what kind), which
   * offer, the signals and sources behind it, and for a named-person send the LIA reference. Optional:
   * older touches carry none.
   */
  origin?: "icp" | "signal" | "local" | null;
  contact_kind?: "role_address" | "named_person" | null;
  offer_id?: string | null;
  signal_ids?: string[];
  source_ids?: string[];
  lia_ref?: string | null;
  /** Decision D10 (migration 0046): why the address may be written to, and the domain's provenance. */
  address_basis?: "business_controlled_domain" | "business_published_address" | null;
  domain_provenance?: { domain: string; source: string; field: string; fetched_at: string } | null;
}

export type ReplyClass =
  | "positive"
  | "question"
  | "not_now"
  | "opt_out"
  | "bounce"
  | "auto_reply"
  | "complaint";

export type ModelJobStatus = "pending" | "submitted" | "done" | "failed";
export interface ModelJobRow {
  custom_id: string;
  run_id: string | null;
  node_ref: string;
  attempt: number;
  request: unknown;
  request_hash: string;
  status: ModelJobStatus;
  batch_id: string | null;
  result: unknown;
  error: string | null;
  cost_gbp: number;
  synthetic: boolean;
}

export type ProviderLeadStatus = "queued" | "sent" | "withdrawn" | "unknown";
export interface ProviderLeadRow {
  provider: string;
  touch_id: string;
  campaign_id: string;
  lead_id: string | null;
  inbox_id: string | null;
  recipient: string;
  recipient_hash: string;
  recipient_domain: string;
  business_id: string | null;
  status: ProviderLeadStatus;
  email_stats_id: string | null;
  synthetic: boolean;
}

const b = (v: unknown) => Number(v) === 1;
const j = (v: unknown) => (v === null || v === undefined ? null : JSON.parse(v as string));

export function v4p3Storage(db: SqlDriver) {
  const now = () => new Date().toISOString();
  const toTouch = (r: Record<string, unknown>): TouchRow => ({
    touch_id: r.touch_id as string,
    opportunity_id: r.opportunity_id as string,
    version: Number(r.version),
    node_run_id: (r.node_run_id as string | null) ?? null,
    business_id: r.business_id as string,
    contact_id: (r.contact_id as string | null) ?? null,
    channel_id: r.channel_id as string,
    inbox_id: (r.inbox_id as string | null) ?? null,
    market: r.market as Market,
    region: (r.region as string | null) ?? null,
    arm_id: (r.arm_id as string | null) ?? null,
    price_arm: (r.price_arm as string | null) ?? null,
    arm_policy: (r.arm_policy as TouchRow["arm_policy"]) ?? null,
    holdout: b(r.holdout),
    basis: r.basis as TouchRow["basis"],
    compliance_pack: r.compliance_pack as string,
    status: r.status as TouchStatus,
    effect_key: (r.effect_key as string | null) ?? null,
    dry_run: b(r.dry_run),
    synthetic: b(r.synthetic),
    sent_at: (r.sent_at as string | null) ?? null,
    created_at: r.created_at as string,
    origin: (r.origin as TouchRow["origin"]) ?? null,
    contact_kind: (r.contact_kind as TouchRow["contact_kind"]) ?? null,
    offer_id: (r.offer_id as string | null) ?? null,
    signal_ids: j(r.signal_ids) ?? [],
    source_ids: j(r.source_ids) ?? [],
    lia_ref: (r.lia_ref as string | null) ?? null,
    address_basis: (r.address_basis as TouchRow["address_basis"]) ?? null,
    domain_provenance: j(r.domain_provenance) ?? null,
  });
  const toJob = (r: Record<string, unknown>): ModelJobRow => ({
    custom_id: r.custom_id as string,
    run_id: (r.run_id as string | null) ?? null,
    node_ref: r.node_ref as string,
    attempt: Number(r.attempt),
    request: j(r.request),
    request_hash: r.request_hash as string,
    status: r.status as ModelJobStatus,
    batch_id: (r.batch_id as string | null) ?? null,
    result: j(r.result),
    error: (r.error as string | null) ?? null,
    cost_gbp: Number(r.cost_gbp),
    synthetic: b(r.synthetic),
  });
  const toLead = (r: Record<string, unknown>): ProviderLeadRow => ({
    provider: r.provider as string,
    touch_id: r.touch_id as string,
    campaign_id: r.campaign_id as string,
    lead_id: (r.lead_id as string | null) ?? null,
    inbox_id: (r.inbox_id as string | null) ?? null,
    recipient: r.recipient as string,
    recipient_hash: r.recipient_hash as string,
    recipient_domain: r.recipient_domain as string,
    business_id: (r.business_id as string | null) ?? null,
    status: r.status as ProviderLeadStatus,
    email_stats_id: (r.email_stats_id as string | null) ?? null,
    synthetic: b(r.synthetic),
  });

  return {
    touches: {
      /** Insert once (the touch id is the key); a second add of the same touch changes nothing. */
      add: async (t: Omit<TouchRow, "created_at" | "sent_at">) => {
        const r = await db.run(
          `INSERT INTO touches (touch_id, opportunity_id, version, node_run_id, business_id, contact_id,
             channel_id, inbox_id, market, region, arm_id, price_arm, holdout, basis, compliance_pack,
             status, effect_key, dry_run, synthetic, sent_at, created_at, arm_policy,
             origin, contact_kind, offer_id, signal_ids, source_ids, lia_ref, address_basis,
             domain_provenance)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (touch_id) DO NOTHING`,
          [
            t.touch_id,
            t.opportunity_id,
            t.version,
            t.node_run_id,
            t.business_id,
            t.contact_id,
            t.channel_id,
            t.inbox_id,
            t.market,
            t.region,
            t.arm_id,
            t.price_arm,
            t.holdout ? 1 : 0,
            t.basis,
            t.compliance_pack,
            t.status,
            t.effect_key,
            t.dry_run ? 1 : 0,
            t.synthetic ? 1 : 0,
            now(),
            t.arm_policy ?? null,
            t.origin ?? null,
            t.contact_kind ?? null,
            t.offer_id ?? null,
            JSON.stringify(t.signal_ids ?? []),
            JSON.stringify(t.source_ids ?? []),
            t.lia_ref ?? null,
            t.address_basis ?? null,
            t.domain_provenance ? JSON.stringify(t.domain_provenance) : null,
          ],
        );
        return r.changes > 0;
      },
      get: async (touchId: string) => {
        const rows = await db.all("SELECT * FROM touches WHERE touch_id = ?", [touchId]);
        return rows[0] ? toTouch(rows[0]) : null;
      },
      setStatus: async (
        touchId: string,
        status: TouchStatus,
        o: { effect_key?: string | null; sent_at?: string | null } = {},
      ) => {
        await db.run(
          `UPDATE touches SET status = ?, effect_key = COALESCE(?, effect_key), sent_at = COALESCE(?, sent_at)
           WHERE touch_id = ?`,
          [status, o.effect_key ?? null, o.sent_at ?? null, touchId],
        );
      },
      forOpportunity: async (opportunityId: string) =>
        (
          await db.all("SELECT * FROM touches WHERE opportunity_id = ? ORDER BY created_at", [
            opportunityId,
          ])
        ).map(toTouch),
      /** Every touch to one business (the CRM's history; callers strip holdout fields, rule 22). */
      forBusiness: async (businessId: string) =>
        (
          await db.all("SELECT * FROM touches WHERE business_id = ? ORDER BY created_at", [
            businessId,
          ])
        ).map(toTouch),
    },

    modelJobs: {
      /** Queue a batched call once per custom id (a node re-run with the same attempt changes nothing). */
      add: async (x: {
        custom_id: string;
        run_id: string | null;
        node_ref: string;
        attempt: number;
        request: unknown;
        request_hash: string;
        synthetic: boolean;
      }) => {
        await db.run(
          `INSERT INTO model_jobs (custom_id, run_id, node_ref, attempt, request, request_hash, status,
             synthetic, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?) ON CONFLICT (custom_id) DO NOTHING`,
          [
            x.custom_id,
            x.run_id,
            x.node_ref,
            x.attempt,
            JSON.stringify(x.request),
            x.request_hash,
            x.synthetic ? 1 : 0,
            now(),
            now(),
          ],
        );
      },
      get: async (customId: string) => {
        const rows = await db.all("SELECT * FROM model_jobs WHERE custom_id = ?", [customId]);
        return rows[0] ? toJob(rows[0]) : null;
      },
      pending: async (limit = 1000) =>
        (
          await db.all(
            "SELECT * FROM model_jobs WHERE status = 'pending' ORDER BY created_at LIMIT ?",
            [limit],
          )
        ).map(toJob),
      submitted: async () =>
        (
          await db.all("SELECT * FROM model_jobs WHERE status = 'submitted' ORDER BY created_at")
        ).map(toJob),
      markSubmitted: async (customIds: string[], batchId: string) => {
        await db.batch(
          customIds.map((id) => ({
            sql: "UPDATE model_jobs SET status = 'submitted', batch_id = ?, updated_at = ? WHERE custom_id = ? AND status = 'pending'",
            params: [batchId, now(), id],
          })),
        );
      },
      finish: async (
        customId: string,
        o: { status: "done" | "failed"; result: unknown; error: string | null; cost_gbp: number },
      ) => {
        await db.run(
          `UPDATE model_jobs SET status = ?, result = ?, error = ?, cost_gbp = ?, updated_at = ?
           WHERE custom_id = ? AND status IN ('pending', 'submitted')`,
          [o.status, JSON.stringify(o.result ?? null), o.error, o.cost_gbp, now(), customId],
        );
      },
    },

    providerLeads: {
      add: async (x: Omit<ProviderLeadRow, "email_stats_id">) => {
        await db.run(
          `INSERT INTO provider_leads (provider, touch_id, campaign_id, lead_id, inbox_id, recipient,
             recipient_hash, recipient_domain, business_id, status, synthetic, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (provider, touch_id) DO NOTHING`,
          [
            x.provider,
            x.touch_id,
            x.campaign_id,
            x.lead_id,
            x.inbox_id,
            x.recipient.toLowerCase(),
            x.recipient_hash,
            x.recipient_domain.toLowerCase(),
            x.business_id,
            x.status,
            x.synthetic ? 1 : 0,
            now(),
            now(),
          ],
        );
      },
      get: async (provider: string, touchId: string) => {
        const rows = await db.all(
          "SELECT * FROM provider_leads WHERE provider = ? AND touch_id = ?",
          [provider, touchId],
        );
        return rows[0] ? toLead(rows[0]) : null;
      },
      byRecipient: async (provider: string, recipientHash: string) =>
        (
          await db.all(
            "SELECT * FROM provider_leads WHERE provider = ? AND recipient_hash = ? ORDER BY created_at",
            [provider, recipientHash],
          )
        ).map(toLead),
      /** Leads still queued at the provider that a suppression covers (any of the given scopes). */
      queuedFor: async (s: {
        recipient_hash?: string | null;
        domain?: string | null;
        business_id?: string | null;
      }) => {
        const where: string[] = [];
        const params: string[] = [];
        if (s.recipient_hash) {
          where.push("recipient_hash = ?");
          params.push(s.recipient_hash);
        }
        if (s.domain) {
          where.push("recipient_domain = ?");
          params.push(s.domain.toLowerCase());
        }
        if (s.business_id) {
          where.push("business_id = ?");
          params.push(s.business_id);
        }
        if (!where.length) return [];
        return (
          await db.all(
            `SELECT * FROM provider_leads WHERE status = 'queued' AND (${where.join(" OR ")})`,
            params,
          )
        ).map(toLead);
      },
      /** Every lead still queued at the provider (the suppression sweep). */
      queued: async (provider: string) =>
        (
          await db.all(
            "SELECT * FROM provider_leads WHERE provider = ? AND status = 'queued' ORDER BY created_at",
            [provider],
          )
        ).map(toLead),
      /** Leads handed to one inbox since a time (its daily count; withdrawn ones don't count). */
      countForInboxSince: async (inboxId: string, since: string) =>
        Number(
          (
            await db.all(
              "SELECT COUNT(*) AS n FROM provider_leads WHERE inbox_id = ? AND created_at >= ? AND status <> 'withdrawn'",
              [inboxId, since],
            )
          )[0]?.n ?? 0,
        ),
      setStatus: async (
        provider: string,
        touchId: string,
        status: ProviderLeadStatus,
        o: { email_stats_id?: string | null; lead_id?: string | null } = {},
      ) => {
        await db.run(
          `UPDATE provider_leads SET status = ?, email_stats_id = COALESCE(?, email_stats_id),
             lead_id = COALESCE(?, lead_id), updated_at = ? WHERE provider = ? AND touch_id = ?`,
          [status, o.email_stats_id ?? null, o.lead_id ?? null, now(), provider, touchId],
        );
      },
    },

    replies: {
      /** One classified reply (the reply id is the key: classifying the same message twice stores it once). */
      add: async (x: {
        reply_id: string;
        touch_id: string | null;
        mail_message_id: string | null;
        class: ReplyClass;
        class_method: "rule" | "llm";
        routed_to: string | null;
        synthetic: boolean;
        received_at: string;
      }) => {
        await db.run(
          `INSERT INTO replies (reply_id, touch_id, mail_message_id, class, class_method, routed_to,
             synthetic, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (reply_id) DO NOTHING`,
          [
            x.reply_id,
            x.touch_id,
            x.mail_message_id,
            x.class,
            x.class_method,
            x.routed_to,
            x.synthetic ? 1 : 0,
            x.received_at,
          ],
        );
      },
      /** Which of these reply ids are already classified (outbound Phase 6: classify each once). */
      known: async (replyIds: string[]): Promise<Set<string>> => {
        const out = new Set<string>();
        for (let i = 0; i < replyIds.length; i += 90) {
          const chunk = replyIds.slice(i, i + 90);
          for (const r of await db.all(
            `SELECT reply_id FROM replies WHERE reply_id IN (${chunk.map(() => "?").join(", ")})`,
            chunk,
          ))
            out.add(r.reply_id as string);
        }
        return out;
      },
      forTouches: async (touchIds: string[]) => {
        if (!touchIds.length) return [];
        const out: {
          touch_id: string;
          class: ReplyClass;
          synthetic: boolean;
          received_at: string;
        }[] = [];
        for (let i = 0; i < touchIds.length; i += 90) {
          const chunk = touchIds.slice(i, i + 90);
          const rows = await db.all(
            `SELECT touch_id, class, synthetic, received_at FROM replies WHERE touch_id IN (${chunk.map(() => "?").join(", ")})`,
            chunk,
          );
          for (const r of rows)
            out.push({
              touch_id: r.touch_id as string,
              class: r.class as ReplyClass,
              synthetic: b(r.synthetic),
              received_at: r.received_at as string,
            });
        }
        return out;
      },
    },

    webhookEvents: {
      /** True the first time this provider event id is seen; false for a replay. */
      firstSeen: async (
        provider: string,
        eventId: string,
        kind: string,
        payload: unknown = null,
      ) => {
        const r = await db.run(
          `INSERT INTO webhook_events (provider, event_id, kind, received_at, payload) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (provider, event_id) DO NOTHING`,
          [provider, eventId, kind, now(), payload === null ? null : JSON.stringify(payload)],
        );
        return r.changes > 0;
      },
      /** Stored events of one kind received after `since` (oldest first). */
      since: async (provider: string, kind: string, since: string) =>
        (
          await db.all(
            `SELECT event_id, received_at, payload FROM webhook_events
             WHERE provider = ? AND kind = ? AND received_at > ? ORDER BY received_at`,
            [provider, kind, since],
          )
        ).map((r) => ({
          event_id: r.event_id as string,
          received_at: r.received_at as string,
          payload: j(r.payload),
        })),
    },

    inboxProviders: {
      set: async (
        inboxId: string,
        p: { account_id: string; campaign_id: string | null; daily_limit: number | null },
      ) => {
        await db.run(
          `UPDATE inboxes SET provider_account_id = ?, provider_campaign_id = ?, provider_daily_limit = ?
           WHERE inbox_id = ?`,
          [p.account_id, p.campaign_id, p.daily_limit, inboxId],
        );
      },
      /** Every inbox linked to a provider account (the sweep re-reads each one's campaign). */
      list: async () =>
        (
          await db.all(
            `SELECT inbox_id, provider_account_id, provider_campaign_id, provider_daily_limit FROM inboxes
             WHERE provider_account_id IS NOT NULL ORDER BY inbox_id`,
          )
        ).map((r) => ({
          inbox_id: r.inbox_id as string,
          account_id: r.provider_account_id as string,
          campaign_id: (r.provider_campaign_id as string | null) ?? null,
          daily_limit:
            r.provider_daily_limit === null || r.provider_daily_limit === undefined
              ? null
              : Number(r.provider_daily_limit),
        })),
      get: async (inboxId: string) => {
        const rows = await db.all(
          "SELECT inbox_id, provider_account_id, provider_campaign_id, provider_daily_limit FROM inboxes WHERE inbox_id = ?",
          [inboxId],
        );
        const r = rows[0];
        if (!r) return null;
        return {
          inbox_id: r.inbox_id as string,
          account_id: (r.provider_account_id as string | null) ?? null,
          campaign_id: (r.provider_campaign_id as string | null) ?? null,
          daily_limit:
            r.provider_daily_limit === null || r.provider_daily_limit === undefined
              ? null
              : Number(r.provider_daily_limit),
        };
      },
    },
  };
}
export type V4P3Storage = ReturnType<typeof v4p3Storage>;
