import { useMemo, useState } from "react";
import { useShowSimulated } from "../os/useLive.ts";
import { Failed, money, money2, ORIGIN_LABEL, useData } from "./Hub.tsx";

/**
 * CRM (docs/design/mockup/Pipeline.dc.html, CRM.dc.html, Ideas.dc.html; PLAN-ui.md Phases 2–3).
 * Three views under one tab: Health (GET /api/pipeline/health), Companies (GET /api/crm, /api/crm/:id
 * and /api/trace/:id for verified facts) and Ideas (GET /api/vault/ideas, /api/vault/ideas/matrix).
 * Read-only. On a wide screen a company opens in a right-hand panel; on a phone, below the list.
 * Every number is counted on the server (rule 4); the holdout never appears (rule 22).
 */

type View = "health" | "companies" | "ideas";

function CrmTabs({ view }: { view: View }) {
  const tabs: [View, string, string][] = [
    ["health", "Health", "#/crm"],
    ["companies", "Companies", "#/crm/companies"],
    ["ideas", "Ideas", "#/crm/ideas"],
  ];
  return (
    <nav className="pg-seg" aria-label="CRM views">
      {tabs.map(([v, label, href]) => (
        <a key={v} href={href} aria-current={v === view ? "page" : undefined}>
          {label}
        </a>
      ))}
    </nav>
  );
}

// ---- Health -------------------------------------------------------------------------------------

type Stage = "allocated" | "sent" | "replied" | "customer" | "held";
interface StageRow {
  business_id: string;
  name: string;
  market: string;
  origin: string;
  meta: string;
  next: string;
}
interface Health {
  thresholds_assumed: boolean;
  kpis: {
    sends: number;
    simulated_sends: number;
    replies: number;
    reply_rate: number | null;
    reply_rate_min_sends: number;
    cost_per_reply_gbp: number | null;
    cost_per_reply_target_gbp: number;
    positive_this_week: number;
    waiting_on_you: number;
    pipeline_value_gbp: number | null;
    price_assumed: boolean;
  };
  checks: { key: string; name: string; state: string; detail: string }[];
  stages: Record<Stage, { count: number; rows: StageRow[] }>;
}

const HEALTH_WORD: Record<string, string> = {
  healthy: "Healthy",
  at_risk: "At risk",
  too_early: "Too early",
  ready: "Ready",
};
const STAGES: [Stage, string][] = [
  ["allocated", "Allocated"],
  ["sent", "Sent"],
  ["replied", "Replied"],
  ["customer", "Customer"],
  ["held", "Held"],
];

function HealthView() {
  const sim = useShowSimulated();
  const v = useData<Health>(`/api/pipeline/health${sim ? "?synthetic=1" : ""}`);
  const [stage, setStage] = useState<Stage>("replied");
  const h = v.data;
  if (v.err) return <Failed what="pipeline health" err={v.err} retry={v.load} />;
  if (!h) return <p className="muted">Loading health…</p>;
  const k = h.kpis;
  const rows = h.stages[stage].rows;
  return (
    <>
      <section className="pg-grid2" data-testid="health-kpis">
        <div className="hub-source">
          <div className="hub-label">Reply rate</div>
          <div className="num hub-tile">
            {k.reply_rate === null ? "–" : `${Math.round(k.reply_rate * 1000) / 10}%`}
          </div>
          <div className="hub-label num">
            {k.replies} of {k.sends}
            {k.reply_rate === null ? ` · shown from ${k.reply_rate_min_sends} sends` : ""}
          </div>
        </div>
        <div className="hub-source">
          <div className="hub-label">Cost per reply</div>
          <div className="num hub-tile">
            {k.cost_per_reply_gbp === null ? "–" : money2(k.cost_per_reply_gbp)}
          </div>
          <div className="hub-label num">target {money(k.cost_per_reply_target_gbp)} · assumed</div>
        </div>
        <div className="hub-source">
          <div className="hub-label">Positive this week</div>
          <div className="num hub-tile">{k.positive_this_week}</div>
          <div className="hub-label num">{k.waiting_on_you} waiting on you</div>
        </div>
        <div className="hub-source">
          <div className="hub-label">Pipeline value</div>
          <div className="num hub-tile">
            {k.pipeline_value_gbp === null ? "–" : money(k.pipeline_value_gbp)}
          </div>
          <div className="hub-label">estimated{k.price_assumed ? " · price assumed" : ""}</div>
        </div>
      </section>
      {k.simulated_sends > 0 && (
        <p className="muted small">{k.simulated_sends} of the sends were simulated (dry run).</p>
      )}

      <section data-testid="health-checks">
        <div className="hub-row">
          <h2 className="hub-h">Health</h2>
          {h.thresholds_assumed && <span className="muted small">Thresholds assumed</span>}
        </div>
        <div className="hub-list">
          {h.checks.map((c) => (
            <div key={c.key} className="pg-check">
              <span className="pg-state small strong" data-health={c.state}>
                {HEALTH_WORD[c.state] ?? c.state}
              </span>
              <div>
                <div className="strong">{c.name}</div>
                <div className="muted small">{c.detail}</div>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section data-testid="health-stages">
        <h2 className="hub-h">Companies by stage</h2>
        <div className="pg-pills" role="tablist" aria-label="Stage">
          {STAGES.map(([s, label]) => (
            <button
              key={s}
              type="button"
              role="tab"
              aria-selected={s === stage}
              onClick={() => setStage(s)}
            >
              {label} <span className="num">{h.stages[s].count.toLocaleString("en-GB")}</span>
            </button>
          ))}
        </div>
        {rows.length === 0 ? (
          <p className="muted small hub-empty">
            {stage === "customer"
              ? "No customers yet. The first approved hot reply becomes one at checkout."
              : "No companies at this stage."}
          </p>
        ) : (
          <div className="hub-stack">
            {rows.map((r) => (
              <article key={r.business_id} className="hub-card pg-company">
                <div className="hub-agent-head">
                  <a className="strong" href={`#/crm/${encodeURIComponent(r.business_id)}`}>
                    {r.name}
                  </a>
                  <span className="pg-chip small">
                    {r.market} · {ORIGIN_LABEL[r.origin] ?? r.origin}
                  </span>
                </div>
                <div className="muted small">{r.meta}</div>
                <div className="small">Next: {r.next}</div>
                <a
                  className="small strong"
                  href={`#/sources/why/${encodeURIComponent(r.business_id)}`}
                >
                  Why this lead?
                </a>
              </article>
            ))}
            {h.stages[stage].count > rows.length && (
              <p className="muted small">
                Showing {rows.length} of {h.stages[stage].count}.
              </p>
            )}
          </div>
        )}
      </section>
    </>
  );
}

// ---- Companies ----------------------------------------------------------------------------------

interface CrmRow {
  business_id: string;
  market: string;
  origins: string;
  name: string;
  stage: string;
  expected_value_gbp: number | null;
  value_kind: "real" | "estimated" | null;
  last_contact: string | null;
  next_step: string;
}
interface CrmList {
  total: number;
  counts: Record<string, number>;
  rows: CrmRow[];
}
interface CrmCompany {
  row: CrmRow | null;
  business_id: string;
  opted_out: boolean;
  contacts: {
    id: string;
    channel: string;
    to: string;
    subject: string;
    status: string;
    at: string;
  }[];
  ledger: { event?: string; at?: string; observed_at?: string }[];
}
interface Trace {
  facts: { field: string; value: unknown; confidence: number; status: string }[];
  note: string | null;
}

const CRM_STAGE_TABS: [string, string][] = [
  ["", "All"],
  ["contacted", "Sent"],
  ["replied", "Replied"],
  ["customer", "Customer"],
  ["new", "New"],
  ["mapped", "Mapped"],
];
const STAGE_WORD: Record<string, string> = {
  mapped: "Mapped",
  new: "New",
  contacted: "Sent",
  engaged: "Engaged",
  replied: "Replied",
  claimed: "Checkout",
  customer: "Customer",
  lost: "Lost",
  opted_out: "Opted out",
};
const when = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  });
const show = (v: unknown) =>
  v === null || v === undefined ? "–" : typeof v === "object" ? JSON.stringify(v) : String(v);

function CompanyDetail({ id }: { id: string }) {
  const sim = useShowSimulated();
  const q = sim ? "?synthetic=1" : "";
  const c = useData<CrmCompany>(`/api/crm/${encodeURIComponent(id)}${q}`);
  const t = useData<Trace>(`/api/trace/${encodeURIComponent(id)}`);
  if (c.err) return <Failed what="this company" err={c.err} retry={c.load} />;
  if (!c.data) return <p className="muted">Loading the company…</p>;
  const d = c.data;
  return (
    <section className="hub-card pg-detail" data-testid="company-detail" aria-label="Company">
      <div className="muted small">Company</div>
      <h2 className="hub-h" style={{ margin: "2px 0" }}>
        {d.row?.name ?? d.business_id}
      </h2>
      <div className="muted small num">
        {d.business_id}
        {d.row?.origins
          ? ` · found by ${d.row.origins
              .split(" ")
              .map((o) => ORIGIN_LABEL[o] ?? o)
              .join(", ")}`
          : ""}
        {d.opted_out ? " · never contact" : ""}
      </div>

      <h3 className="pg-h3">Timeline</h3>
      {d.contacts.length === 0 ? (
        <p className="muted small">Nothing sent or received yet.</p>
      ) : (
        <ul className="pg-timeline">
          {d.contacts.slice(0, 8).map((x) => (
            <li key={`${x.channel}${x.id}`} className="small">
              <span className="num muted">{when(x.at)}</span> · {x.channel} {x.status} · {x.subject}
            </li>
          ))}
        </ul>
      )}

      <h3 className="pg-h3">Verified facts</h3>
      {t.err && <Failed what="the facts" err={t.err} retry={t.load} />}
      {t.data && t.data.facts.length === 0 && (
        <p className="muted small">{t.data.note ?? "No verified facts yet."}</p>
      )}
      {t.data?.facts.slice(0, 8).map((f) => (
        <div key={f.field} className="pg-kv small">
          <span>{f.field.replace(/_/g, " ")}</span>
          <span className="num">
            {show(f.value)} · {f.confidence.toFixed(2)}
          </span>
        </div>
      ))}
      <p style={{ margin: "10px 0 0" }}>
        <a className="small strong" href={`#/sources/why/${encodeURIComponent(d.business_id)}`}>
          Why this lead?
        </a>
        {" · "}
        <a className="small" href={`#/crm/${encodeURIComponent(d.business_id)}/old`}>
          Notes and never-contact (old page)
        </a>
      </p>
    </section>
  );
}

function CompaniesView({ selected }: { selected: string | null }) {
  const sim = useShowSimulated();
  const [search, setSearch] = useState("");
  const [stage, setStage] = useState("");
  const params = new URLSearchParams({ limit: "100" });
  if (search.trim()) params.set("search", search.trim());
  if (stage) params.set("stage", stage);
  if (sim) params.set("synthetic", "1");
  const v = useData<CrmList>(`/api/crm?${params.toString()}`);
  return (
    <div className="pg-split" data-has-detail={selected ? "1" : "0"}>
      <div className="pg-split-main">
        <label className="pg-search">
          <span className="sr-only">Search companies</span>
          <input
            type="search"
            placeholder="Search name or company number"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <div className="pg-pills" role="tablist" aria-label="Stage">
          {CRM_STAGE_TABS.map(([s, label]) => (
            <button
              key={s || "all"}
              type="button"
              role="tab"
              aria-selected={s === stage}
              onClick={() => setStage(s)}
            >
              {label}
              {v.data ? (
                <span className="num">
                  {" "}
                  {s
                    ? (v.data.counts[s] ?? 0)
                    : Object.values(v.data.counts).reduce((a, b) => a + b, 0)}
                </span>
              ) : null}
            </button>
          ))}
        </div>
        {v.err && <Failed what="the companies" err={v.err} retry={v.load} />}
        {v.data && v.data.rows.length === 0 && (
          <p className="muted small hub-empty">
            {stage === "customer"
              ? "No customers yet. The first approved hot reply becomes one at checkout."
              : "No companies match."}
          </p>
        )}
        <div className="hub-stack" data-testid="company-list">
          {v.data?.rows.map((r) => (
            <a
              key={r.business_id}
              className="hub-card pg-company"
              href={`#/crm/${encodeURIComponent(r.business_id)}`}
              aria-current={selected === r.business_id ? "true" : undefined}
            >
              <div className="hub-agent-head">
                <span className="strong">{r.name}</span>
                <span className="pg-chip small">{STAGE_WORD[r.stage] ?? r.stage}</span>
              </div>
              <div className="muted small">
                {r.market} ·{" "}
                {r.origins
                  .split(" ")
                  .filter(Boolean)
                  .map((o) => ORIGIN_LABEL[o] ?? o)
                  .join(", ") || "no origin"}
              </div>
              <div className="small">
                {r.last_contact ? `${when(r.last_contact)} · ` : ""}
                {r.next_step}
              </div>
              {r.expected_value_gbp !== null && (
                <div className="small num">
                  {money(r.expected_value_gbp)} {r.value_kind === "real" ? "" : "estimated"}
                </div>
              )}
            </a>
          ))}
        </div>
      </div>
      {selected && (
        <aside className="pg-split-side">
          <CompanyDetail id={selected} />
        </aside>
      )}
    </div>
  );
}

// ---- Ideas --------------------------------------------------------------------------------------

interface IdeaRow {
  id: string;
  rank: number;
  idea: string;
  category: string;
  revenue_model: string;
  status: string;
  score: number;
  matrix: string;
  rag: "green" | "amber" | "red";
  rag_basis: string;
}
interface IdeasSheet {
  present: boolean;
  rows?: IdeaRow[];
}
interface MatrixSheet {
  present: boolean;
  rows?: { id: string; rank: number; idea: string; build_angle: string; score: number }[];
}

const RAG_WORD = { green: "Green", amber: "Amber", red: "Red" } as const;
const RAG_RULE = {
  green: "Do first",
  amber: "Big bet or Quick win",
  red: "Park",
} as const;
const BANDS = ["Big bet", "Do first", "Park", "Quick win"] as const;

function IdeasView() {
  const s = useData<IdeasSheet>("/api/vault/ideas");
  const m = useData<MatrixSheet>("/api/vault/ideas/matrix");
  const [rag, setRag] = useState<"all" | "green" | "amber" | "red">("all");
  const [more, setMore] = useState(50);
  const rows = s.data?.rows ?? [];
  const counts = useMemo(
    () => ({
      green: rows.filter((r) => r.rag === "green").length,
      amber: rows.filter((r) => r.rag === "amber").length,
      red: rows.filter((r) => r.rag === "red").length,
    }),
    [rows],
  );
  const shown = rows
    .filter((r) => rag === "all" || r.rag === rag)
    .sort((a, b) => b.score - a.score);
  if (s.err) return <Failed what="the ideas" err={s.err} retry={s.load} />;
  if (!s.data) return <p className="muted">Loading ideas…</p>;
  if (!s.data.present) return <p className="muted">No ideas sheet in the Vault yet.</p>;
  return (
    <>
      <section data-testid="idea-rag">
        <div className="hub-row">
          <h2 className="hub-h">RAG rating</h2>
          <span className="muted small">Estimated until tested</span>
        </div>
        <div className="hub-tiles3">
          {(["green", "amber", "red"] as const).map((k) => (
            <button
              key={k}
              type="button"
              className="hub-source pg-rag-tile"
              data-rag={k}
              aria-pressed={rag === k}
              onClick={() => setRag(rag === k ? "all" : k)}
            >
              <div className="small strong">{RAG_WORD[k]}</div>
              <div className="num hub-tile">{counts[k]}</div>
              <div className="hub-label">{RAG_RULE[k]}</div>
            </button>
          ))}
        </div>
      </section>

      <section className="hub-card" data-testid="idea-bands">
        <h2 className="hub-h">Value × how easy for agents</h2>
        <div className="pg-grid2">
          {BANDS.map((b) => (
            <div key={b} className="hub-source">
              <div className="small strong">{b}</div>
              <div className="num hub-tile">{rows.filter((r) => r.matrix === b).length}</div>
              <div className="hub-label">
                {b === "Do first" ? "Green" : b === "Park" ? "Red" : "Amber"}
              </div>
            </div>
          ))}
        </div>
        <p className="muted small" style={{ margin: "8px 0 0" }}>
          Value: demand + margin. How easy for agents: autonomy, speed to £, build, low risk.
        </p>
      </section>

      <section data-testid="idea-list">
        <div className="hub-row">
          <h2 className="hub-h">{rag === "all" ? "All ideas" : `${RAG_WORD[rag]} ideas`}</h2>
          <span className="muted small num">{shown.length}</span>
        </div>
        <div className="hub-stack">
          {shown.slice(0, more).map((r) => (
            <article key={r.id} className="hub-card pg-idea">
              <div className="hub-agent-head">
                <span className="strong">{r.idea}</span>
                <span className="num strong">{r.score}</span>
              </div>
              <div className="muted small">
                {r.category} · {r.revenue_model}
              </div>
              <div className="small pg-idea-tags">
                <span className="pg-rag" data-rag={r.rag}>
                  {RAG_WORD[r.rag]} · {r.rag_basis}
                </span>
                <span className="pg-chip">{r.matrix}</span>
                <span className="pg-chip">Not tested{r.status === "Built" ? " · built" : ""}</span>
              </div>
            </article>
          ))}
        </div>
        {shown.length > more && (
          <button type="button" className="btn" onClick={() => setMore(more + 50)}>
            Show 50 more
          </button>
        )}
        <p className="muted small">
          Score = autonomy 25% + speed to £ 20% + demand 20% + margin 15% + ease 10% + low risk 10%,
          computed in code. Every score is an estimate (rule 23). A tested idea's RAG will come from
          its results in the outcome ledger, labelled measured. Adding ideas and sending them to
          test arrive in Phase 6.
        </p>
      </section>

      <section data-testid="idea-matrix-old">
        <div className="hub-row">
          <h2 className="hub-h">4-factor (old scale)</h2>
          <span className="muted small num">{m.data?.rows?.length ?? 0}</span>
        </div>
        {m.err && <Failed what="the old matrix" err={m.err} retry={m.load} />}
        {m.data && !m.data.present && <p className="muted small">No old matrix in the Vault.</p>}
        <div className="hub-list">
          {m.data?.rows?.slice(0, 20).map((r) => (
            <div key={r.id} className="pg-kv">
              <span>
                {r.rank}. {r.idea}
              </span>
              <span className="num">{r.score}</span>
            </div>
          ))}
        </div>
        <p className="muted small">
          Archie's ranked list on its own four scores. Kept apart: it isn't on the 6-factor scale
          and gets no RAG. <a href="#/more/vault">Full list in the Vault</a>
        </p>
      </section>
    </>
  );
}

// ---- Page ---------------------------------------------------------------------------------------

export function CrmPage({ path }: { path: string }) {
  const rest = path.replace(/^\/crm\/?/, "");
  const view: View = rest === "ideas" ? "ideas" : rest === "" ? "health" : "companies";
  const selected =
    rest && rest !== "companies" && rest !== "ideas" ? decodeURIComponent(rest) : null;
  return (
    <div className="hub" data-testid="crm-page" data-view={view}>
      <h1 className="hub-h pg-title">CRM</h1>
      <CrmTabs view={view} />
      {view === "health" && <HealthView />}
      {view === "companies" && <CompaniesView selected={selected} />}
      {view === "ideas" && <IdeasView />}
    </div>
  );
}
