import { useCallback, useEffect, useState } from "react";
import { decideDecision } from "../decide.ts";
import { useShowSimulated } from "../os/useLive.ts";

/**
 * Hub, copied from Archie's mockup (docs/design/mockup/Main.dc.html; PLAN-ui.md Phase 1). Every figure
 * comes from GET /api/hub or /api/decisions and is counted in code on the server (rule 4); this page
 * only lays them out. Every answer goes through POST /api/decisions/:id/decide (rule 18).
 */

interface Blocker {
  key: string;
  title: string;
  setting: string;
  status: "blocked" | "set";
  leads: number;
  leads_note: string;
}
export interface GoLiveStep {
  id: string;
  stage: string;
  title: string;
  ask: string;
  blocks: "first_send" | "first_sale" | null;
  lead_time: { text: string; min_weeks: number; max_weeks: number } | null;
  status: "done" | "not_done" | "confirm";
  source: "record" | "you" | "none";
  detail: string | null;
  confirmed_on: string | null;
  leads: number | null;
  leads_note: string | null;
  sale_open: string | null;
}
export interface GoLive {
  /** Open erasure requests and their legal due dates (absent on an older API). */
  privacy?: {
    request_id: string;
    status: string;
    received_at: string;
    due_at: string;
    days_left: number;
  }[];
  first_send: { left: number; steps: GoLiveStep[] };
  first_sale_left: number;
  role_only_line: string;
  totals: { done: number; total: number; confirm: number };
  stages: {
    id: string;
    title: string;
    done: number;
    total: number;
    folded: { line: string; steps_in_doc: number } | null;
    steps: GoLiveStep[];
  }[];
}
export interface HubAgent {
  id: string;
  title: string;
  model: string | null;
  daily_cap_gbp: number;
  cap_assumed: boolean;
  spent_today_gbp: number;
  state: "acting" | "capped" | "idle";
  line: string;
}
export interface Hub {
  synthetic_included: boolean;
  engine: { dry_run: boolean; queue_paused: boolean; incidents_open: number };
  blocked: { open: number; leads_held: number; items: Blocker[] };
  golive: GoLive;
  money: {
    binding_cap: string;
    cap_gbp: number;
    spent_today_gbp: number;
    held_gbp: number | null;
    runway_days: number | null;
    runway_recorded: boolean;
    spend_7d_gbp: number;
    revenue_30d_gbp: number;
    revenue_includes_manual: boolean;
  };
  agents: HubAgent[];
  pipeline: {
    funnel: { step: string; label: string; n: number }[];
    sends: number;
    reply_rate: number | null;
    reply_rate_min_sends: number;
  };
  lead_sources: {
    mode: string;
    why: string;
    target_sends: number;
    rows: { origin: string; share: number; sends: number }[];
  };
}
interface Option {
  key: string;
  label: string;
  effect: string;
}
export interface OpenDecision {
  id: string;
  type: string;
  summary: string;
  money_at_stake_gbp: number;
  money_kind: "real" | "estimated" | "assumed" | "none";
  options: Option[];
  recommended: string;
  safe_default: string;
  deadline: string;
  synthetic: boolean;
}

/** GET /api/needs-you: ranked on the server (revenue impact, money at stake, deadline), data checks grouped. */
export type NeedsYouItem =
  | { kind: "decision"; hot: boolean; decision: OpenDecision }
  | {
      kind: "group";
      key: string;
      label: string;
      count: number;
      ids: string[];
      types: string[];
      deadline: string;
    };
export interface NeedsYouView {
  waiting: number;
  stake_gbp: number;
  some_estimated: boolean;
  shown: number;
  group: { key: string; many: string } | null;
  items: NeedsYouItem[];
}

/** Decisions to read in full before choosing: the card opens them instead of answering inline. */
export const READ_FIRST = new Set([
  "draft",
  "opportunity_draft",
  "print_batch",
  "graph_plan",
  "claim_publish",
]);

const TYPE_LABEL: Record<string, string> = {
  reply: "Hot reply",
  hot_reply: "Hot reply",
  campaign_launch: "Campaign launch",
  icp_research: "ICP research",
  outbound_plan: "Campaign plan",
  ticket_budget: "Budget",
  low_runway: "Runway",
  model_switch: "Model switch",
};
export const typeLabel = (t: string) =>
  TYPE_LABEL[t] ?? t.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

export const money = (n: number) =>
  `£${n.toLocaleString("en-GB", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
export const money2 = (n: number) => `£${n.toFixed(2)}`;

/** "Due in 58 min", "Due in 2 days", or "Overdue". */
export function dueIn(deadline: string, now = Date.now()): string {
  const ms = Date.parse(deadline) - now;
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return "Overdue";
  const min = Math.round(ms / 60_000);
  if (min < 60) return `Due in ${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `Due in ${h} h`;
  return `Due in ${Math.round(h / 24)} days`;
}

export function useData<T>(path: string) {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const r = await fetch(path);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setData((await r.json()) as T);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [path]);
  useEffect(() => {
    void load();
  }, [load]);
  return { data, err, load };
}

export function Failed({ what, err, retry }: { what: string; err: string; retry: () => void }) {
  return (
    <p role="alert" className="hub-failed">
      Couldn't load {what} ({err}).{" "}
      <button type="button" className="btn" onClick={retry}>
        Try again
      </button>
    </p>
  );
}

const STATUS_WORD: Record<GoLiveStep["status"], string> = {
  done: "Done",
  not_done: "Not done",
  confirm: "You confirm",
};
const BLOCKS_WORD = { first_send: "Blocks first send", first_sale: "Blocks first sale" } as const;

function stepStatus(x: GoLiveStep) {
  return x.status === "done" && x.source === "you"
    ? `Done · you confirmed on ${x.confirmed_on}`
    : STATUS_WORD[x.status];
}

/** One go-live step: status, title, what it needs from Archie, and what the record says. */
function GoLiveRow({ x, showBlocks }: { x: GoLiveStep; showBlocks: boolean }) {
  return (
    <li className="gl-step" data-step={x.id} data-status={x.status}>
      <span className="gl-main">
        <span className="gl-title">{x.title}</span>
        {x.lead_time && x.status !== "done" && (
          <span className="gl-lead">takes ~{x.lead_time.text}, start first</span>
        )}
        <span className="gl-ask">{x.ask}</span>
        {x.detail && <span className="gl-detail">{x.detail}</span>}
        {x.sale_open && (
          <span className="gl-sale-open" data-testid="sale-open">
            {x.sale_open}
          </span>
        )}
        {x.leads !== null && x.leads_note && (
          <span className="gl-detail">
            {x.leads} lead{x.leads === 1 ? "" : "s"} held · {x.leads_note}
          </span>
        )}
      </span>
      <span className="gl-tags">
        <span className="gl-status" data-status={x.status}>
          {stepStatus(x)}
        </span>
        {showBlocks && x.blocks && (
          <span className="gl-blocks" data-blocks={x.blocks}>
            {BLOCKS_WORD[x.blocks]}
          </span>
        )}
      </span>
    </li>
  );
}

/**
 * "Blocked by you", extended into the go-live checklist (Archie, 2026-12-21): the steps that block the
 * first real send (longest lead time first), then every stage of docs/live-cutover.md in order. Every
 * status is read on the server; a step nothing records stays grey ("You confirm") and never counts as
 * done unless Archie listed it in golive-confirmed.json. Read-only: nothing here changes anything.
 */
function GoLiveCard({ g, leadsHeld }: { g: GoLive; leadsHeld: number }) {
  const left = g.first_send.left;
  return (
    <section
      className={left ? "hub-blocked gl" : "hub-card gl"}
      data-testid="blocked-by-you"
      data-open={left}
    >
      <div className="hub-row">
        <h2>
          Blocked by you ·{" "}
          {left
            ? `${left} step${left === 1 ? "" : "s"} before the first real send`
            : "nothing blocks the first real send"}
        </h2>
        <span className="num small">
          {leadsHeld} lead{leadsHeld === 1 ? "" : "s"} held
        </span>
      </div>
      {(g.privacy ?? []).length > 0 && (
        <>
          <h3 className="gl-h">Erasure requests due</h3>
          <ol className="gl-list" data-testid="golive-privacy">
            {(g.privacy ?? []).map((r) => (
              <li key={r.request_id} className="gl-step" data-status="not_done">
                <span className="gl-main">
                  <a className="gl-title" href="#/controls/privacy">
                    {r.request_id} · due {r.due_at.slice(0, 10)}
                  </a>
                  <span className="gl-detail">
                    {r.days_left < 0
                      ? `${-r.days_left} day${r.days_left === -1 ? "" : "s"} overdue`
                      : `${r.days_left} day${r.days_left === 1 ? "" : "s"} left`}{" "}
                    · {r.status === "approved" ? "approved, not finished" : "waiting for you"}
                  </span>
                </span>
              </li>
            ))}
          </ol>
        </>
      )}
      {left > 0 && (
        <>
          <h3 className="gl-h">Before the first real send</h3>
          <ol className="gl-list" data-testid="golive-first-send">
            {g.first_send.steps.map((x) => (
              <GoLiveRow key={x.id} x={x} showBlocks={false} />
            ))}
          </ol>
        </>
      )}
      <p className="gl-note" data-testid="golive-role-only">
        {g.role_only_line}
      </p>
      <p className="gl-sum small">
        {g.totals.done} of {g.totals.total} cutover steps done · {g.totals.confirm} for you to
        confirm · {g.first_sale_left} block the first sale
      </p>
      <div className="gl-stages" data-testid="golive-stages">
        {g.stages.map((st) =>
          st.folded ? (
            <p key={st.id} className="gl-folded" data-stage={st.id}>
              <span className="gl-title">
                {st.id === "ongoing" ? st.title : `Stage ${st.id} · ${st.title}`}
              </span>
              <span className="gl-detail">
                {st.folded.line} {st.folded.steps_in_doc} steps in the cutover doc.
              </span>
            </p>
          ) : (
            <details key={st.id} className="gl-stage" data-stage={st.id}>
              <summary>
                <span>
                  Stage {st.id} · {st.title}
                </span>
                <span className="num small">
                  {st.done} of {st.total} done
                </span>
              </summary>
              <ul className="gl-list">
                {st.steps.map((x) => (
                  <GoLiveRow key={x.id} x={x} showBlocks />
                ))}
              </ul>
            </details>
          ),
        )}
      </div>
    </section>
  );
}

export function DecisionCardHub({
  d,
  first,
  hot,
  onDone,
}: {
  d: OpenDecision;
  first: boolean;
  /** Only a hot reply gets the hot-reply card style (gate review, 2026-12-20). */
  hot: boolean;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const rec = d.options.find((o) => o.key === d.recommended);
  const safe = d.options.find((o) => o.key === d.safe_default);
  const other =
    safe && safe.key !== rec?.key ? safe : (d.options.find((o) => o.key !== rec?.key) ?? null);
  const choose = async (o: Option) => {
    setBusy(true);
    const err = await decideDecision(d.id, o.key);
    setBusy(false);
    if (err) setMsg(`Didn't work: ${err}. Nothing changed.`);
    else onDone();
  };
  const stake =
    d.money_kind === "none" || d.money_at_stake_gbp === 0
      ? null
      : `${money(d.money_at_stake_gbp)}${d.money_kind === "real" ? "" : ` ${d.money_kind}`}`;
  return (
    <article
      className="hub-decision"
      data-first={first ? "1" : "0"}
      data-hot={hot ? "1" : "0"}
      data-type={d.type}
    >
      <div className="hub-kicker">
        <span data-kind="type">{typeLabel(d.type)}</span>
        <span data-kind="due">{dueIn(d.deadline)}</span>
      </div>
      <p className="hub-title">{d.summary}</p>
      <p className="muted small hub-meta">
        {[stake && `${stake} at stake`, safe && `if ignored: ${safe.effect}`]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {msg && (
        <p role="alert" className="small" style={{ color: "var(--broken)" }}>
          {msg}
        </p>
      )}
      <div className="hub-actions">
        {READ_FIRST.has(d.type) || !rec ? (
          <a className="btn primary" href="#/more/home?tab=queue">
            Read it, then decide
          </a>
        ) : (
          <>
            <button
              type="button"
              className="btn primary"
              disabled={busy}
              onClick={() => void choose(rec)}
            >
              {rec.label}
              {first ? "" : " · recommended"}
            </button>
            {other && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void choose(other)}
              >
                {other.label}
              </button>
            )}
          </>
        )}
      </div>
    </article>
  );
}

/** Low-stakes decisions of one kind, collapsed: "3 data checks · review". */
export function GroupCard({ g }: { g: Extract<NeedsYouItem, { kind: "group" }> }) {
  return (
    <a
      className="hub-decision hub-group"
      data-group={g.key}
      href={`#/decisions?only=${encodeURIComponent(g.key)}`}
    >
      <div className="hub-kicker">
        <span data-kind="type">Low stakes</span>
        <span data-kind="due">{dueIn(g.deadline)}</span>
      </div>
      <p className="hub-title">
        {g.label} · <span className="hub-review">review</span>
      </p>
      <p className="muted small hub-meta">Nothing at stake · one list, answered one by one</p>
    </a>
  );
}

function NeedsYou({ v, reload }: { v: NeedsYouView; reload: () => void }) {
  const shown = v.items.slice(0, v.shown);
  return (
    <section data-testid="needs-you">
      <div className="hub-row">
        <h2 className="hub-h">Needs you</h2>
        <a className="small strong" href="#/decisions">
          {v.waiting} waiting
          {v.stake_gbp > 0
            ? ` · ${money(v.stake_gbp)} at stake${v.some_estimated ? " (some estimated)" : ""}`
            : ""}
        </a>
      </div>
      {v.items.length === 0 ? (
        <p className="muted small hub-empty">Nothing needs you. New decisions land here.</p>
      ) : (
        <div className="hub-stack">
          {shown.map((x, i) =>
            x.kind === "group" ? (
              <GroupCard key={`group:${x.key}`} g={x} />
            ) : (
              <DecisionCardHub
                key={x.decision.id}
                d={x.decision}
                first={i === 0}
                hot={x.hot}
                onDone={reload}
              />
            ),
          )}
        </div>
      )}
    </section>
  );
}

function MoneyToday({ m }: { m: Hub["money"] }) {
  const pct = (x: number) => `${Math.min(100, Math.max(0, (x / (m.cap_gbp || 1)) * 100))}%`;
  // Gate review: at or over the cap, the bar turns amber and says "Capped" (colour never alone).
  const capped = m.cap_gbp > 0 && m.spent_today_gbp + (m.held_gbp ?? 0) >= m.cap_gbp;
  return (
    <a className="hub-card hub-link" href="#/money" data-testid="money-today">
      <div className="hub-row">
        <h2 className="hub-h">Money today</h2>
        <span className="muted small">Binding cap: {m.binding_cap}</span>
      </div>
      <div className="hub-big">
        <span className="num hub-figure">{money2(m.spent_today_gbp)}</span>
        <span className="num muted">of {money(m.cap_gbp)} cap</span>
        {capped && <span className="pg-capped">Capped</span>}
      </div>
      <div className="hub-bar" aria-hidden="true" data-capped={capped ? "1" : "0"}>
        <div
          style={{
            width: pct(m.spent_today_gbp),
            background: capped ? "var(--needs-you)" : "var(--action)",
          }}
        />
        {m.held_gbp !== null && (
          <div style={{ width: pct(m.held_gbp), background: "var(--held)" }} />
        )}
      </div>
      <div className="hub-legend">
        <span>■ spent</span>
        <span className="hub-held">
          ■ held for running calls{m.held_gbp === null ? ": shown from Phase 3" : ""}
        </span>
      </div>
      <div className="hub-tiles3">
        <div>
          <div className="hub-label">Runway</div>
          <div className="num hub-tile">
            {m.runway_days === null ? "–" : `${m.runway_days} days`}
          </div>
          {!m.runway_recorded && <div className="hub-label">record a top-up first</div>}
        </div>
        <div>
          <div className="hub-label">7-day spend</div>
          <div className="num hub-tile">{money2(m.spend_7d_gbp)}</div>
        </div>
        <div>
          <div className="hub-label">30-day revenue</div>
          <div className="num hub-tile">{money(m.revenue_30d_gbp)}</div>
          {m.revenue_includes_manual && <div className="hub-label">includes manual</div>}
        </div>
      </div>
    </a>
  );
}

/** "claude-opus-5-5" → "Opus 5.5"; other ids are shown as they are. */
export function modelName(id: string): string {
  const m = id.match(/^claude-([a-z]+)-(\d+)-(\d+)$/);
  return m
    ? `${(m[1] as string)[0]?.toUpperCase()}${(m[1] as string).slice(1)} ${m[2]}.${m[3]}`
    : id;
}

export const STATE_WORD = { acting: "Acting", idle: "Idle", capped: "Capped" } as const;

function Agents({ agents }: { agents: HubAgent[] }) {
  const acting = agents.filter((a) => a.state === "acting").length;
  return (
    <section data-testid="hub-agents">
      <div className="hub-row">
        <h2 className="hub-h">Agents</h2>
        <a className="small strong" href="#/agents">
          {acting} acting now
        </a>
      </div>
      <div className="hub-list">
        {agents.map((a) => (
          <div key={a.id} className="hub-agent" data-state={a.state}>
            <span className="hub-agent-dot" aria-hidden="true" />
            <div className="hub-agent-body">
              <div className="hub-agent-head">
                <span className="strong">{a.title}</span>
                <span className="small strong hub-agent-state">{STATE_WORD[a.state]}</span>
              </div>
              <div className="muted small">
                {a.line}
                {a.model ? ` · ${modelName(a.model)}` : ""}
                {a.state === "capped" && a.cap_assumed ? " · cap assumed" : ""}
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function Pipeline({ p }: { p: Hub["pipeline"] }) {
  const max = Math.max(1, ...p.funnel.map((f) => f.n));
  return (
    <a className="hub-card hub-link" href="#/crm" data-testid="hub-pipeline">
      <div className="hub-row">
        <h2 className="hub-h">Pipeline</h2>
        <span className="muted small">All campaigns, all time</span>
      </div>
      {p.funnel.map((f) => (
        <div key={f.step} className="hub-funnel">
          <span className="hub-stage">{f.label}</span>
          <div className="hub-track">
            <div style={{ width: `${(f.n / max) * 100}%` }} />
          </div>
          <span className="num hub-count">{f.n.toLocaleString("en-GB")}</span>
        </div>
      ))}
      <p className="muted small" style={{ margin: "8px 0 0" }}>
        {p.reply_rate === null
          ? `Reply rate hidden until ${p.reply_rate_min_sends} sends: ${p.sends} so far.`
          : `Reply rate ${(p.reply_rate * 100).toFixed(1)}% over ${p.sends} sends.`}
      </p>
    </a>
  );
}

export const ORIGIN_LABEL: Record<string, string> = {
  icp: "ICP",
  signal: "Signal",
  local: "Local",
};

function LeadSources({ l }: { l: Hub["lead_sources"] }) {
  const split = l.rows.map((r) => Math.round(r.share * 100)).join(" / ");
  return (
    <section className="hub-card" data-testid="lead-sources">
      <h2 className="hub-h" style={{ marginBottom: 4 }}>
        Lead sources
      </h2>
      <p className="muted small" style={{ margin: "0 0 12px" }}>
        {l.mode === "configured"
          ? `Split fixed at ${split} until each has ${l.target_sends} real sends`
          : `Split ${split}: ${l.why}`}
      </p>
      <div className="hub-tiles3">
        {l.rows.map((r) => (
          <div key={r.origin} className="hub-source">
            <div className="small strong hub-source-name">{ORIGIN_LABEL[r.origin] ?? r.origin}</div>
            <div className="num hub-tile">{Math.round(r.share * 100)}%</div>
            <div className="num hub-label">
              {r.sends} / {l.target_sends} sends
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

export function HubPage() {
  const simulated = useShowSimulated();
  const q = simulated ? "?synthetic=1" : "";
  const hub = useData<Hub>(`/api/hub${q}`);
  const dec = useData<NeedsYouView>(`/api/needs-you${q}`);
  const reload = () => {
    void hub.load();
    void dec.load();
  };
  return (
    <div className="hub" data-testid="hub">
      {hub.err && <Failed what="the Hub" err={hub.err} retry={hub.load} />}
      {hub.data && <GoLiveCard g={hub.data.golive} leadsHeld={hub.data.blocked.leads_held} />}
      {dec.err && <Failed what="Needs you" err={dec.err} retry={dec.load} />}
      {dec.data && <NeedsYou v={dec.data} reload={reload} />}
      {hub.data && (
        <>
          <MoneyToday m={hub.data.money} />
          <Agents agents={hub.data.agents} />
          <Pipeline p={hub.data.pipeline} />
          <LeadSources l={hub.data.lead_sources} />
        </>
      )}
      {!hub.data && !hub.err && <p className="muted">Loading the Hub…</p>}
    </div>
  );
}
