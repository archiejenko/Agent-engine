import {
  type GoLiveCheck,
  type GoLiveConfig,
  type GoLiveConfirmed,
  type GoLiveStep,
  type InfraConfig,
  legalDetailsArePlaceholders,
  loadGoLiveConfig,
  loadGoLiveConfirmed,
  loadInfraConfig,
  loadOfferCopyConfig,
  loadOpportunity1,
  loadProductsConfig,
  type OfferCopyConfig,
  type ProductsConfig,
} from "@ae/config";
import type { OpportunityConfig } from "@ae/contracts";
import { K, type KeyView, openErasureDeadlines, queuePaused, signatureFor } from "@ae/infra";
import { realEvalProblem } from "@ae/nodes";
import { salesLinkage } from "@ae/opportunity";
import type { Storage } from "@ae/storage";
import type { Blocker, Blockers } from "./hub.ts";

/**
 * The go-live checklist on the Hub (Archie, 2026-12-21; plan approved with changes). Every step of
 * docs/live-cutover.md, in order, from packages/config/src/golive.json. Each step's status is READ:
 *
 * - a step with a `check` is decided by its record (config, storage, a Worker var, a key's saved flag);
 * - a step with no check shows "you confirm" (grey) and never counts as done, unless Archie has listed
 *   it in golive-confirmed.json (by pull request), which shows "Done · you confirmed on <date>".
 *
 * Nothing here writes, sends, spends or changes anything. Keys are read through KeyRing.list(), which has
 * no value field (rule 20); Worker vars are read by a fixed list of non-secret names and only their
 * yes/no answer leaves this file.
 */

export type StepStatus = "done" | "not_done" | "confirm";

export interface GoLiveStepView {
  id: string;
  stage: string;
  title: string;
  ask: string;
  blocks: GoLiveStep["blocks"];
  lead_time: { text: string; min_weeks: number; max_weeks: number } | null;
  status: StepStatus;
  /** record: decided by a check; you: confirmed by Archie in golive-confirmed.json; none: no record. */
  source: "record" | "you" | "none";
  /** What the record says (what's missing, or what it found). Never a key value. */
  detail: string | null;
  confirmed_on: string | null;
  /** Leads this step holds back (the five original "Blocked by you" settings only). */
  leads: number | null;
  leads_note: string | null;
  /** A step done for the first send but still blocking the first sale: the second line to show. */
  sale_open: string | null;
}

export interface GoLiveStageView {
  id: string;
  title: string;
  done: number;
  total: number;
  /** Folded stages show one line; their steps aren't listed. */
  folded: { line: string; steps_in_doc: number } | null;
  steps: GoLiveStepView[];
}

export interface GoLiveView {
  /**
   * Open erasure requests (Archie, 2026-12-22): the legal one-month due date shows here until each is
   * done. Hashes only on the record, so nothing here names the person.
   */
  privacy: {
    request_id: string;
    status: string;
    received_at: string;
    due_at: string;
    days_left: number;
  }[];
  /** Open steps that block the first real send: longest lead time first, then cutover order. */
  first_send: { left: number; steps: GoLiveStepView[] };
  first_sale_left: number;
  role_only_line: string;
  totals: { done: number; total: number; confirm: number };
  stages: GoLiveStageView[];
}

/** The Worker vars the checklist may ask about: none of them is a secret. */
export const GOLIVE_VARS = [
  "ACCESS_POLICY_AUD",
  "ACCESS_TEAM_DOMAIN",
  "MODEL_LIVE",
  "GRAPH_ENGINE_ENABLED",
  "OPPORTUNITY_GRAPH_ENABLED",
  "CF_ACCOUNT_ID",
  "SECRETS_STORE_ID",
] as const;
export type GoLiveVar = (typeof GOLIVE_VARS)[number];

export interface GoLiveDeps {
  storage: Storage;
  now: Date;
  /** The original five settings (send-rules.json, offers.json), with the leads each holds. */
  blockers: Blockers;
  /** A Worker var by name (only the names in GOLIVE_VARS are ever asked for). */
  vars: (name: GoLiveVar) => string;
  /** The Keys page's view: name, status and a saved flag; no values. */
  keys: () => Promise<KeyView[]>;
  cfg?: GoLiveConfig;
  confirmed?: GoLiveConfirmed;
  infra?: InfraConfig;
  products?: ProductsConfig;
  offerCopy?: OfferCopyConfig;
  opportunity?: OpportunityConfig;
  /** Why a live send is refused for the real-model evals, or null (the sender's own check). */
  evalProblem?: () => string | null;
}

interface Result {
  done: boolean;
  detail: string | null;
  blocker?: Blocker;
  /** Done for the first send, but still open for the first sale (shown as a second line). */
  sale_open?: string;
}

const MIN = 60_000;
/** The beats Runtime health names: scheduled trigger, agent loop, job queue. */
const BEATS = ["cron", "tick", "queue_consumer"] as const;
/** A UK postcode somewhere in the postal address (letters must carry a real one). */
const UK_POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}\b/i;

export async function goLiveView(d: GoLiveDeps): Promise<GoLiveView> {
  const cfg = d.cfg ?? loadGoLiveConfig();
  const confirmed = d.confirmed ?? loadGoLiveConfirmed(undefined, cfg);
  const infra = d.infra ?? loadInfraConfig();
  const products = d.products ?? loadProductsConfig();
  const offerCopy = d.offerCopy ?? loadOfferCopyConfig();
  const opp = d.opportunity ?? loadOpportunity1();
  const evalProblem = d.evalProblem ?? (() => realEvalProblem());
  const s = d.storage;

  // Read once, used by several checks.
  let keyViews: KeyView[] | null = null;
  const keys = async () => {
    keyViews ??= await d.keys();
    return keyViews;
  };
  const saved = async (name: string) => {
    const k = (await keys()).find((x) => x.name === name);
    return !!k && (k.saved || k.status === "ok" || k.status === "set");
  };
  const keyLine = async (names: string[]) => {
    const missing: string[] = [];
    for (const n of names) if (!(await saved(n))) missing.push(n);
    return {
      done: missing.length === 0,
      detail: missing.length ? `not saved: ${missing.join(", ")}` : "saved (Keys page)",
    };
  };
  const on = (v: GoLiveVar) => d.vars(v) === "1";
  const has = (v: GoLiveVar) => d.vars(v).trim().length > 0;
  const blocker = (k: Blocker["key"]) => d.blockers.items.find((b) => b.key === k);
  const fromBlocker = (k: Blocker["key"]): Result => {
    const b = blocker(k);
    return {
      done: b?.status === "set",
      detail: b?.title ?? null,
      ...(b ? { blocker: b } : {}),
    };
  };

  const checks: Record<Exclude<GoLiveCheck, `key:${string}`>, () => Promise<Result>> = {
    access_vars: async () => {
      const ok = has("ACCESS_POLICY_AUD") && has("ACCESS_TEAM_DOMAIN");
      return { done: ok, detail: ok ? "AUD tag and team domain set" : "Access vars empty" };
    },
    migrations_core_24: async () => migrations(s, 24),
    migrations_core_19: async () => migrations(s, 19),
    heartbeats_10min: async () => {
      const beats = new Map((await s.runtimeStatus.all()).map((b) => [b.name, b.at]));
      const late = BEATS.filter((n) => {
        const at = beats.get(n);
        return !at || d.now.getTime() - Date.parse(at) > 10 * MIN;
      });
      const paused = await queuePaused(s);
      return {
        done: late.length === 0,
        detail: late.length
          ? `not run in the last 10 minutes: ${late.join(", ")}${paused ? " · paused by you (engine pause)" : ""}`
          : "all three ran in the last 10 minutes",
      };
    },
    secrets_store_vars: async () => {
      const ok =
        /^[0-9a-f]{32}$/.test(d.vars("CF_ACCOUNT_ID")) &&
        /^[0-9a-f]{32}$/.test(d.vars("SECRETS_STORE_ID"));
      return {
        done: ok,
        detail: ok ? "account and store IDs set" : "CF_ACCOUNT_ID or SECRETS_STORE_ID not set",
      };
    },
    any_key_saved: async () => {
      const n = (await keys()).filter(
        (k) => k.saved || k.status === "ok" || k.status === "set",
      ).length;
      return { done: n > 0, detail: `${n} key${n === 1 ? "" : "s"} saved` };
    },
    model_live: async () => {
      const key = await saved("ANTHROPIC_API_KEY");
      const live = on("MODEL_LIVE");
      const missing = [
        !key && "ANTHROPIC_API_KEY not saved",
        !live && 'MODEL_LIVE isn\'t "1"',
      ].filter(Boolean);
      return { done: key && live, detail: missing.length ? missing.join(" · ") : "real model on" };
    },
    lia_ref: async () => fromBlocker("lia"),
    notice_url: async () => fromBlocker("notice_url"),
    booking_url: async () => fromBlocker("booking_link"),
    letters_allowed: async () => fromBlocker("letters"),
    offer_price: async () => fromBlocker("price"),
    claim_terms: async () => {
      const v = products.claim_site.terms_version;
      const draft = /draft/i.test(v);
      return { done: !draft, detail: `terms_version ${v}` };
    },
    inboxes_exist: async () => {
      const n = (await s.guardrails.inboxes.list()).length;
      return { done: n > 0, detail: `${n} inbox${n === 1 ? "" : "es"} on Controls → Inboxes` };
    },
    inboxes_linked: async () => {
      const all = await s.guardrails.inboxes.list();
      const linked = new Set((await s.inboxProviders.list()).map((p) => p.inbox_id));
      const n = all.filter((i) => linked.has(i.inbox_id)).length;
      return {
        done: all.length > 0 && n === all.length,
        detail: all.length ? `${n} of ${all.length} inboxes linked to Smartlead` : "no inboxes yet",
      };
    },
    real_evals: async () => {
      const p = evalProblem();
      return {
        done: p === null,
        detail: p
          ? "no real-model pass at the current eval versions"
          : "every eval set passed on the real model",
      };
    },
    opportunity_signed: async () => {
      const sig = await signatureFor(s, opp.opportunity_id, opp.version);
      const prices =
        opp.arms.price.every((a) => a.monthly_gbp !== null) && opp.route.offer.setup_gbp !== null;
      // Archie's PR #16 review: the first send needs the signature only; until P1, P2 and the setup
      // fee are set, the step stays open for the first sale (a second line, and the first-sale total).
      return {
        done: !!sig,
        detail: sig ? `v${opp.version} signed` : `v${opp.version} not signed`,
        ...(prices ? {} : { sale_open: "Price not set · blocks first sale" }),
      };
    },
    footer_wording: async () => {
      const ok = /no thanks/i.test(infra.sender.opt_out_text);
      return {
        done: ok,
        detail: ok ? "settled wording in infra.json" : "footer wording not the settled one",
      };
    },
    sales_linked: async () => {
      const l = await salesLinkage(s, opp.opportunity_id, opp.version);
      return {
        done: l.linked,
        detail: l.linked ? "test payment linked" : "no test payment through the checkout link yet",
      };
    },
    graph_flags: async () => {
      const g = on("GRAPH_ENGINE_ENABLED");
      const o = on("OPPORTUNITY_GRAPH_ENABLED");
      const assumed = Object.values(offerCopy.offers).some((x) => x.assumed);
      const parts = [
        !g && "GRAPH_ENGINE_ENABLED off",
        !o && "OPPORTUNITY_GRAPH_ENABLED off",
        assumed && "offer-copy.json still marked assumed",
      ].filter(Boolean);
      return { done: g && o, detail: parts.length ? parts.join(" · ") : "both flags on" };
    },
    smartlead_keys: async () => keyLine(["SMARTLEAD_API_KEY", "SMARTLEAD_WEBHOOK_SECRET"]),
    stripe_keys: async () => keyLine(["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"]),
    sender_details: async () => {
      const from = !/\.invalid$/i.test(infra.sender.from_email);
      const post = UK_POSTCODE.test(infra.sender.address);
      const missing = [
        !from && "from address is a placeholder",
        !post && "postal address has no postcode",
      ].filter(Boolean);
      return {
        done: from && post,
        detail: missing.length ? missing.join(" · ") : "from and postal address set",
      };
    },
    trading_disclosures: async () => {
      const p = legalDetailsArePlaceholders(infra.sender);
      return {
        done: !p,
        detail: p ? "company number or registered office still a placeholder" : "set",
      };
    },
    demo_host: async () => {
      const p = /\.invalid\b/i.test(infra.letters.demo_base_url);
      return {
        done: !p,
        detail: p ? "demo_base_url is a placeholder" : infra.letters.demo_base_url,
      };
    },
    campaign_launched: async () => {
      const rows = await s.providerCampaigns.list();
      const n = rows.filter(
        (r) => r.engine_status === "active" || r.engine_status === "launch_approved",
      ).length;
      return {
        done: n > 0,
        detail: rows.length ? `${n} of ${rows.length} campaigns launched` : "no campaign yet",
      };
    },
    kill_switch_off: async () => {
      const killed = (await s.controls.get<boolean>(K.global)) ?? infra.kill_switch_default_on;
      return {
        done: !killed,
        detail: killed ? "global kill switch on (dry run)" : "global kill switch off",
      };
    },
  };

  const run = async (c: GoLiveCheck): Promise<Result> =>
    c.startsWith("key:")
      ? keyLine([c.slice(4)])
      : checks[c as Exclude<GoLiveCheck, `key:${string}`>]();

  const mine = new Map(confirmed.confirmed.map((e) => [e.step_id, e]));
  const views: GoLiveStepView[] = [];
  for (const st of cfg.steps) {
    const base = {
      id: st.id,
      stage: st.stage,
      title: st.title,
      ask: st.ask,
      blocks: st.blocks,
      lead_time: st.lead_time
        ? {
            text: st.lead_time.text,
            min_weeks: st.lead_time.min_weeks,
            max_weeks: st.lead_time.max_weeks,
          }
        : null,
      leads: null as number | null,
      leads_note: null as string | null,
      sale_open: null as string | null,
    };
    if (st.check) {
      const r = await run(st.check as GoLiveCheck);
      views.push({
        ...base,
        status: r.done ? "done" : "not_done",
        source: "record",
        detail: r.detail,
        confirmed_on: null,
        leads: r.blocker ? r.blocker.leads : null,
        leads_note: r.blocker ? r.blocker.leads_note : null,
        sale_open: r.sale_open ?? null,
      });
    } else {
      const c = mine.get(st.id);
      views.push({
        ...base,
        status: c ? "done" : "confirm",
        source: c ? "you" : "none",
        detail: c ? c.note || null : null,
        confirmed_on: c?.confirmed_on ?? null,
      });
    }
  }

  const index = new Map(views.map((v, i) => [v.id, i]));
  const firstSend = views
    .filter((v) => v.blocks === "first_send" && v.status !== "done")
    .sort(
      (a, b) =>
        (b.lead_time?.max_weeks ?? 0) - (a.lead_time?.max_weeks ?? 0) ||
        (index.get(a.id) ?? 0) - (index.get(b.id) ?? 0),
    );

  return {
    privacy: await openErasureDeadlines(d.storage, d.now),
    first_send: { left: firstSend.length, steps: firstSend },
    first_sale_left: views.filter(
      (v) => (v.blocks === "first_sale" && v.status !== "done") || v.sale_open !== null,
    ).length,
    role_only_line: cfg.role_only_line,
    totals: {
      done: views.filter((v) => v.status === "done").length,
      total: views.length,
      confirm: views.filter((v) => v.status === "confirm").length,
    },
    stages: cfg.stages.map((g) => {
      const steps = views.filter((v) => v.stage === g.id);
      return {
        id: g.id,
        title: g.title,
        done: steps.filter((v) => v.status === "done").length,
        total: steps.length,
        folded: g.folded ? { line: g.folded.line, steps_in_doc: g.folded.steps_in_doc } : null,
        steps,
      };
    }),
  };
}

async function migrations(s: Storage, min: number): Promise<Result> {
  const h = await s.health();
  const n = h.databases.core;
  return { done: h.ok && n >= min, detail: `${n} core migrations applied` };
}

/** A Worker var by name: the Worker's env, else the process env (local Node). Unknown names read "". */
export function varsFrom(env: unknown): (name: GoLiveVar) => string {
  return (name) => {
    if (!(GOLIVE_VARS as readonly string[]).includes(name)) return "";
    const v = (env as Record<string, unknown> | undefined)?.[name];
    if (typeof v === "string") return v;
    const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    return p?.env?.[name] ?? "";
  };
}
