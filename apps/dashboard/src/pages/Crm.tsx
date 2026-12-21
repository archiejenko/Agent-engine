import { useEffect, useMemo, useState } from "react";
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

// ---- Company actions: Add note and Never contact (gate review, 2026-12-20) -----------------------

/** The Vault note a company's notes live in: brain/companies/<id>.md (Archie's own, versioned). */
export const companyNotePath = (businessId: string) =>
  `brain/companies/${businessId.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.md`;

async function send(method: string, path: string, body: unknown) {
  const r = await fetch(path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new Error(String(j.error ?? `HTTP ${r.status}`));
  return j;
}

/** Notes: one dated line each, added to the company's Vault note through PUT /api/vault/note. */
function CompanyNotes({ id, name }: { id: string; name: string }) {
  const path = companyNotePath(id);
  const [body, setBody] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const load = async () => {
    const r = await fetch(`/api/vault/note?path=${encodeURIComponent(path)}`);
    if (r.status === 404) return setBody("");
    if (!r.ok) return setMsg(`Couldn't load the notes (HTTP ${r.status}).`);
    setBody(((await r.json()) as { body: string }).body);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload only when the company changes.
  useEffect(() => {
    setBody(null);
    setMsg(null);
    void load();
  }, [path]);
  const lines = (body ?? "").split("\n").filter((l) => l.startsWith("- "));
  const save = async () => {
    const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
    const line = `- ${stamp} UTC: ${text.trim().replace(/\s+/g, " ")}`;
    const next = body?.trim()
      ? `${body.trimEnd()}\n${line}\n`
      : `# Notes · ${name}\n\nCompany: ${id}\n\n${line}\n`;
    try {
      await send("PUT", "/api/vault/note", { path, body: next });
      setText("");
      setAdding(false);
      setMsg("Note saved.");
      await load();
    } catch (e) {
      setMsg(`Didn't save: ${(e as Error).message}. Nothing changed.`);
    }
  };
  return (
    <div data-testid="company-notes">
      <h3 className="pg-h3">Notes</h3>
      {body === null && !msg && <p className="muted small">Loading notes…</p>}
      {body !== null && lines.length === 0 && <p className="muted small">No notes yet.</p>}
      {lines.length > 0 && (
        <ul className="pg-timeline">
          {lines.slice(-5).map((l) => (
            <li key={l} className="small">
              {l.slice(2)}
            </li>
          ))}
        </ul>
      )}
      {adding && (
        <form
          className="pg-note-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label className="sr-only" htmlFor="company-note">
            Note
          </label>
          <textarea
            id="company-note"
            rows={3}
            maxLength={1000}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="What happened, or what to remember"
          />
          <div className="hub-actions">
            <button type="submit" className="btn primary" disabled={!text.trim()}>
              Save note
            </button>
            <button type="button" className="btn" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {msg && (
        <p role="status" className="small">
          {msg}
        </p>
      )}
      {!adding && (
        <button type="button" className="btn" onClick={() => setAdding(true)}>
          Add note
        </button>
      )}
    </div>
  );
}

/**
 * Never contact: POST /api/suppressions, the one suppression path (a lead already queued at Smartlead
 * is pulled at once). It asks first. Works by company number, so UK companies only; for others the
 * Controls › Suppress form takes an email or domain.
 */
function NeverContact({
  id,
  name,
  optedOut,
  onDone,
}: {
  id: string;
  name: string;
  optedOut: boolean;
  onDone: () => void;
}) {
  const number = id.match(/^gb-ch:([A-Z0-9]{8})$/i)?.[1] ?? null;
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  if (optedOut)
    return (
      <p className="small strong pg-never" data-testid="never-contact-on">
        Never contact: on. Nothing will be sent to this company.
      </p>
    );
  if (!number)
    return (
      <p className="muted small" data-testid="never-contact-none">
        Never contact works by UK company number. For this company, add its email or domain in
        Control › Suppress.
      </p>
    );
  const go = async () => {
    setBusy(true);
    try {
      await send("POST", "/api/suppressions", {
        company_number: number,
        market: "UK",
        reason: reason.trim(),
      });
      setAsking(false);
      onDone();
    } catch (e) {
      setMsg(`Didn't work: ${(e as Error).message}. Nothing changed.`);
    }
    setBusy(false);
  };
  return (
    <div data-testid="never-contact">
      {!asking ? (
        <button type="button" className="btn pg-danger" onClick={() => setAsking(true)}>
          Never contact
        </button>
      ) : (
        <div className="pg-confirm" role="alertdialog" aria-label="Confirm never contact">
          <p className="small strong">Never contact {name}?</p>
          <p className="muted small">
            They join the suppression list: nothing is sent to them again, and any queued lead is
            pulled now. Undoing it needs the suppression list.
          </p>
          <label className="sr-only" htmlFor="never-reason">
            Why
          </label>
          <input
            id="never-reason"
            value={reason}
            maxLength={200}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Why (e.g. asked by phone)"
          />
          <div className="hub-actions">
            <button
              type="button"
              className="btn pg-danger"
              disabled={busy || !reason.trim()}
              onClick={() => void go()}
            >
              Yes, never contact
            </button>
            <button type="button" className="btn" onClick={() => setAsking(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {msg && (
        <p role="alert" className="small" style={{ color: "var(--broken)" }}>
          {msg}
        </p>
      )}
    </div>
  );
}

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
      <CompanyNotes id={d.business_id} name={d.row?.name ?? d.business_id} />

      <div className="pg-company-actions">
        <NeverContact
          id={d.business_id}
          name={d.row?.name ?? d.business_id}
          optedOut={d.opted_out}
          onDone={() => void c.load()}
        />
      </div>
      <p style={{ margin: "10px 0 0" }}>
        <a className="small strong" href={`#/sources/why/${encodeURIComponent(d.business_id)}`}>
          Why this lead?
        </a>
        {" · "}
        <a className="small" href={`#/crm/${encodeURIComponent(d.business_id)}/old`}>
          Full history (old page)
        </a>
      </p>
    </section>
  );
}

/** Companies per page (gate review, 2026-12-20). */
export const PAGE_SIZE = 50;

function Pager({
  page,
  total,
  onPage,
}: {
  page: number;
  total: number;
  onPage: (n: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (total <= PAGE_SIZE) return null;
  const from = page * PAGE_SIZE + 1;
  const to = Math.min(total, (page + 1) * PAGE_SIZE);
  return (
    <nav className="pg-pager" aria-label="Pages" data-testid="company-pager">
      <button type="button" className="btn" disabled={page === 0} onClick={() => onPage(page - 1)}>
        Previous
      </button>
      <span className="small num">
        {from}–{to} of {total.toLocaleString("en-GB")} · page {page + 1} of {pages}
      </span>
      <button
        type="button"
        className="btn"
        disabled={page >= pages - 1}
        onClick={() => onPage(page + 1)}
      >
        Next
      </button>
    </nav>
  );
}

function CompaniesView({ selected }: { selected: string | null }) {
  const sim = useShowSimulated();
  const [search, setSearch] = useState("");
  const [stage, setStage] = useState("");
  const [page, setPage] = useState(0);
  // A new search or stage starts again at page 1.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on these inputs only.
  useEffect(() => setPage(0), [search, stage, sim]);
  const params = new URLSearchParams({
    limit: String(PAGE_SIZE),
    offset: String(page * PAGE_SIZE),
  });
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
        {v.data && (
          <Pager
            page={page}
            total={v.data.total}
            onPage={(n) => {
              setPage(n);
              window.scrollTo({ top: 0 });
            }}
          />
        )}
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
