import { useEffect, useState } from "react";
import { getJson } from "./api.ts";
import { Company } from "./Company.tsx";
import { Facts } from "./Facts.tsx";
import { EmptyRow, label } from "./format.tsx";
import { Golden } from "./Golden.tsx";
import { PagePanels } from "./pagePanels.tsx";
import { SalesLinks } from "./Sales.tsx";

const STAGES = [
  "mapped",
  "new",
  "contacted",
  "engaged",
  "replied",
  "claimed",
  "customer",
  "lost",
  "opted_out",
];
interface Row {
  /** The canonical id the CRM is keyed on: gb-ch:<number>, us-<state>:<id> or bz:<id>. */
  business_id: string;
  entity_id: string | null;
  market: "UK" | "US";
  origins: string;
  name: string;
  stage: string;
  expected_value_gbp: number | null;
  value_kind: "real" | "estimated" | null;
  last_contact: string | null;
  next_step: string;
  owner_agent: string | null;
  synthetic: boolean;
}
interface ListData {
  total: number;
  counts: Record<string, number>;
  rows: Row[];
}
const stageName = (s: string) => (s === "opted_out" ? "opted out" : s);
const gbp = (n: number | null) => (n === null ? "–" : `£${Math.round(n).toLocaleString("en-GB")}`);

function CompanyList() {
  const [search, setSearch] = useState("");
  const [stage, setStage] = useState("");
  const [sim, setSim] = useState(false);
  const [d, setD] = useState<ListData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const q = new URLSearchParams({
    ...(search ? { search } : {}),
    ...(stage ? { stage } : {}),
    ...(sim ? { synthetic: "1" } : {}),
  });
  const qs = q.toString();
  useEffect(() => {
    getJson<ListData>(`/api/crm?${qs}`).then(setD, (e: Error) => setError(e.message));
  }, [qs]);
  return (
    <>
      <div className="filters">
        <input
          type="search"
          placeholder="Name, company number or business id"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          aria-label="Search companies"
        />
        <select value={stage} onChange={(e) => setStage(e.target.value)} aria-label="Stage">
          <option value="">every stage</option>
          {STAGES.map((s) => (
            <option key={s} value={s}>
              {stageName(s)} ({d?.counts[s] ?? 0})
            </option>
          ))}
        </select>
        <label>
          <input type="checkbox" checked={sim} onChange={(e) => setSim(e.target.checked)} /> Include
          simulated
        </label>
        <a href={`/api/crm.csv?${qs}`}>Export CSV</a>
      </div>
      {error && <p style={{ color: "crimson" }}>{error}</p>}
      <table>
        <thead>
          <tr>
            <th align="left">Company</th>
            <th align="left">Market</th>
            <th align="left">Stage</th>
            <th>Value</th>
            <th align="left">Last contact</th>
            <th align="left">Next step</th>
          </tr>
        </thead>
        <tbody>
          {d && d.rows.length === 0 && <EmptyRow cols={6}>No companies match.</EmptyRow>}
          {d?.rows.map((r) => (
            <tr key={r.business_id}>
              <td>
                <a href={`#/crm/${encodeURIComponent(r.business_id)}`}>{r.name}</a>
                {r.synthetic && <span className="kind kind-synthetic">SIMULATED</span>}
              </td>
              <td>
                {r.market}
                {r.origins && <small className="muted"> · {r.origins}</small>}
              </td>
              <td>{stageName(r.stage)}</td>
              <td align="right">
                {gbp(r.expected_value_gbp)} {r.value_kind === "estimated" && <small>est.</small>}
              </td>
              <td>{r.last_contact?.slice(0, 10) ?? "never"}</td>
              <td>
                {r.next_step}
                {r.owner_agent && <small className="muted"> · {r.owner_agent}</small>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {d && d.total > d.rows.length && (
        <p className="muted">
          Showing {d.rows.length} of {d.total}. Narrow the search to see more.
        </p>
      )}
    </>
  );
}

interface CompanyHistory {
  row: Row | null;
  opted_out: boolean;
  contacts: {
    id: string;
    channel: string;
    to: string;
    subject: string;
    status: string;
    reason: string | null;
    at: string;
  }[];
  ledger: {
    id: number;
    event: string;
    value_gbp: number | null;
    value_kind: string;
    observed_at: string;
    source: string;
    dry_run: boolean;
    synthetic: boolean;
  }[];
  tasks: {
    task_id: string;
    playbook: string;
    status: string;
    cost_gbp: number;
    revenue_gbp: number;
    updated_at: string;
  }[];
  claims: {
    id: string;
    status: string;
    monthly_gbp: number;
    setup_fee_gbp: number;
    updated_at: string;
  }[];
}

/** The Companies House number behind a CRM id (an 8-char number or gb-ch:<number>), else null. */
const chNumberOf = (id: string): string | null => {
  const n = id.startsWith("gb-ch:") ? id.slice(6) : id;
  return /^[A-Z0-9]{8}$/i.test(n) ? n.toUpperCase() : null;
};

interface CustomerAccount {
  customer: boolean;
  lifetime_value_gbp: number;
  payments: number;
  first_paid_at: string | null;
  offers_bought: string[];
  cross_sell: { allowed: boolean; why: string; offer_id: string | null; next_at: string | null };
}

/** Outbound Phase 6: lifetime value and the cross-sell window (one per 60 days). Read-only. */
function AccountPanel({ id }: { id: string }) {
  const [a, setA] = useState<CustomerAccount | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    getJson<CustomerAccount>(`/api/outbound/customers/${encodeURIComponent(id)}?synthetic=1`).then(
      (x) => {
        setA(x);
        setErr(null);
      },
      (e: Error) => setErr(e.message),
    );
  }, [id]);
  return (
    <div data-testid="crm-account">
      <h3>Account</h3>
      {err && <p role="alert">Couldn't load the account: {err}</p>}
      {a && !a.customer && <p className="muted">Not a customer yet.</p>}
      {a?.customer && (
        <>
          <p>
            Lifetime value <b>£{a.lifetime_value_gbp.toFixed(2)}</b> from {a.payments}{" "}
            {a.payments === 1 ? "payment" : "payments"}
            {a.first_paid_at ? `, customer since ${a.first_paid_at.slice(0, 10)}` : ""}.
            {a.offers_bought.length > 0 && <> Bought: {a.offers_bought.join(", ")}.</>}
          </p>
          <p>
            Next offer:{" "}
            {a.cross_sell.allowed
              ? `${a.cross_sell.offer_id} can be offered now (once per 60 days).`
              : `${a.cross_sell.why}${a.cross_sell.next_at ? `; next from ${a.cross_sell.next_at.slice(0, 10)}` : ""}.`}
          </p>
        </>
      )}
    </div>
  );
}

interface CrmDetail {
  business_id: string;
  market: string | null;
  region: string | null;
  cells: { cell_id: string; rating: number | null; review_count: number | null }[];
  origins: { first_found_by: string | null; also_seen_by: string[] };
  signals: { definition_id: string; value: string | null; source_id: string | null; at: string }[];
  contacts: {
    contact_id: string;
    kind: string;
    email: string | null;
    source_id: string;
    provider: string | null;
    verify_result: string | null;
    verified_at: string | null;
  }[];
  offers: {
    scores: { offer_id: string; score: number; ready: boolean }[];
    pick: string | null;
    why: string;
  };
  campaigns: { opportunity_id: string; origin: string; state: string; cell_id: string | null }[];
  last_touch_at: string | null;
  value: { expected_gbp: number | null; real_gbp: number };
  spent_gbp: number;
}

/** Outbound Phase 7 (prompt §10): the CRM row's outbound fields. Read-only; agents never set a stage. */
function OutboundPanel({ id }: { id: string }) {
  const [d, setD] = useState<CrmDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    getJson<CrmDetail>(`/api/outbound/crm/${encodeURIComponent(id)}`).then(
      (x) => {
        setD(x);
        setErr(null);
      },
      (e: Error) => setErr(e.message),
    );
  }, [id]);
  return (
    <div data-testid="crm-outbound">
      <h3>Outbound</h3>
      {err && <p role="alert">Couldn't load the outbound record: {err}</p>}
      {!d && !err && <p className="muted">Loading…</p>}
      {d && (
        <ul className="crm-outbound">
          <li>
            Where: {d.market ?? "–"}
            {d.region ? `, ${d.region}` : ""}
            {d.cells.length
              ? ` · cell ${d.cells.map((c) => c.cell_id).join(", ")}`
              : " · not in a mapped cell"}
          </li>
          <li>
            Found by: {d.origins.first_found_by ?? "–"}
            {d.origins.also_seen_by.length
              ? ` (also seen by ${d.origins.also_seen_by.join(", ")})`
              : ""}
          </li>
          <li>
            Maps rating:{" "}
            {d.cells.find((c) => c.rating !== null)
              ? d.cells
                  .filter((c) => c.rating !== null)
                  .map((c) => `${c.rating} (${c.review_count ?? 0} reviews)`)
                  .join("; ")
              : "–"}
            {" · rank: not measured yet"}
          </li>
          <li>
            Signals:{" "}
            {d.signals.length
              ? d.signals
                  .map(
                    (x) => `${x.definition_id} (${x.source_id ?? "engine"}, ${x.at.slice(0, 10)})`,
                  )
                  .join("; ")
              : "none"}
          </li>
          <li data-testid="crm-contacts">
            Contacts:{" "}
            {d.contacts.length
              ? d.contacts
                  .map(
                    (c) =>
                      `${c.email ?? "no address"} (${c.kind === "named_person" ? "named person" : "role address"}, from ${c.source_id}${c.provider ? ` via ${c.provider}` : ""}, ${c.verify_result ?? "not checked"})`,
                  )
                  .join("; ")
              : "none found"}
          </li>
          <li data-testid="crm-offer">
            Offer: {d.offers.pick ?? "none"} ({d.offers.why})
            {d.offers.scores.some((x) => x.score > 0)
              ? ` · scores ${d.offers.scores
                  .filter((x) => x.score > 0)
                  .map((x) => `${x.offer_id} ${x.score}${x.ready ? "" : " (not ready)"}`)
                  .join(", ")}`
              : ""}
          </li>
          <li>
            Campaigns:{" "}
            {d.campaigns.length
              ? d.campaigns.map((c) => `${c.opportunity_id} (${c.origin}, ${c.state})`).join("; ")
              : "none"}
            {d.last_touch_at ? ` · last email ${d.last_touch_at.slice(0, 10)}` : ""}
          </li>
          <li data-testid="crm-value">
            Value:{" "}
            {d.value.expected_gbp === null
              ? "–"
              : `£${d.value.expected_gbp.toFixed(2)} expected (assumed)`}
            {` · £${d.value.real_gbp.toFixed(2)} paid · £${d.spent_gbp.toFixed(2)} spent on it so far`}
          </li>
        </ul>
      )}
    </div>
  );
}

function CompanyView({ id }: { id: string }) {
  const ch = chNumberOf(id);
  const [h, setH] = useState<CompanyHistory | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    getJson<CompanyHistory>(`/api/crm/${encodeURIComponent(id)}?synthetic=1`).then(
      (x) => {
        setH(x);
        setFailed(false);
      },
      () => {
        setH(null);
        setFailed(true);
      },
    );
  }, [id]);
  return (
    <>
      <p>
        <a href="#/crm">← All companies</a>
      </p>
      {failed && <p style={{ color: "crimson" }}>Couldn't load this company.</p>}
      {h && (
        <>
          <h2 style={{ overflowWrap: "anywhere" }}>
            {h.row?.name ?? id} <small className="muted">{id}</small>
          </h2>
          <p>
            Stage: <b>{stageName(h.row?.stage ?? "new")}</b> · Next step: {h.row?.next_step ?? "–"}
            {h.opted_out && <b style={{ color: "crimson" }}> · Opted out: never contact</b>}
          </p>
          <h3>Contacts</h3>
          <table>
            <tbody>
              {h.contacts.length === 0 && <EmptyRow cols={4}>No contact yet.</EmptyRow>}
              {h.contacts.map((c) => (
                <tr key={c.id}>
                  <td>{c.at.slice(0, 10)}</td>
                  <td>{c.channel}</td>
                  <td>{c.subject}</td>
                  <td>
                    {c.status}
                    {c.reason && <small className="muted"> · {c.reason}</small>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3>Outcome ledger</h3>
          <table>
            <tbody>
              {h.ledger.length === 0 && <EmptyRow cols={4}>No events yet.</EmptyRow>}
              {h.ledger.map((r) => (
                <tr key={r.id}>
                  <td>{r.observed_at.slice(0, 10)}</td>
                  <td>{label(r.event)}</td>
                  <td align="right">
                    {r.value_gbp === null ? "" : `£${r.value_gbp.toFixed(2)}`}
                    {r.value_kind === "estimate" && <small> est.</small>}
                  </td>
                  <td>
                    {r.source}
                    {r.dry_run && <span className="kind kind-dry_run">dry run</span>}
                    {r.synthetic && <span className="kind kind-synthetic">SIMULATED</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {h.claims.length > 0 && (
            <>
              <h3>Claimed site</h3>
              {h.claims.map((c) => (
                <p key={c.id}>
                  {c.status} · £{c.setup_fee_gbp} + £{c.monthly_gbp}/month ·{" "}
                  {c.updated_at.slice(0, 10)}
                </p>
              ))}
            </>
          )}
          <OutboundPanel id={id} />
          <AccountPanel id={id} />
          {ch && <SalesLinks entity={ch} />}
          <h3>Work</h3>
          <table>
            <tbody>
              {h.tasks.length === 0 && <EmptyRow cols={4}>No tasks.</EmptyRow>}
              {h.tasks.map((t) => (
                <tr key={t.task_id}>
                  <td>{t.playbook}</td>
                  <td>{t.status}</td>
                  <td align="right">£{t.cost_gbp.toFixed(3)} cost</td>
                  <td>{t.updated_at.slice(0, 10)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      <h3>Verified facts</h3>
      {ch ? (
        <Company id={ch} />
      ) : (
        <p className="muted">
          No verified facts yet: they come from Companies House, and this business isn't a UK
          company.
        </p>
      )}
    </>
  );
}

/** CRM: every company we've touched, its stage and full history; plus the facts browser and Verify. */
/** Companies: the pipeline board (default) or today's table; the choice lives in the address. */
const viewOf = (route: string): "board" | "table" =>
  new URLSearchParams(route.split("?")[1] ?? "").get("view") === "table" ? "table" : "board";

function Companies({ view }: { view: "board" | "table" }) {
  return (
    <>
      <nav className="tabs" aria-label="Companies view">
        <a href="#/crm" aria-current={view === "board" ? "page" : undefined}>
          Pipeline board
        </a>
        <a href="#/crm?view=table" aria-current={view === "table" ? "page" : undefined}>
          Table
        </a>
      </nav>
      {view === "table" ? (
        <CompanyList />
      ) : (
        <>
          <PagePanels page="crm" />
          <p>
            <a href="/api/crm.csv">Export CSV</a> · the table has search and stage filters.
          </p>
        </>
      )}
    </>
  );
}

export function Crm({ route }: { route: string }) {
  // A business id (gb-ch:<number>, us-<state>:<id>, bz:<id>), or an old 8-character company number
  // (still accepted: it is the gb-ch alias). The facts and verify tabs aren't ids.
  const raw = route.match(/^\/crm\/([^/?#]+)$/)?.[1];
  const decoded = raw ? decodeURIComponent(raw) : null;
  const id =
    decoded && /^[A-Za-z0-9]{8}$/.test(decoded) && !["facts", "verify"].includes(decoded)
      ? `gb-ch:${decoded.toUpperCase()}`
      : decoded && /^(gb-ch|us-[a-z]{2}|bz):/i.test(decoded)
        ? decoded
        : null;
  if (id) return <CompanyView id={id} />;
  const tab = route.startsWith("/crm/facts")
    ? "facts"
    : route.startsWith("/crm/verify")
      ? "verify"
      : "companies";
  return (
    <>
      <h2>CRM</h2>
      <div className="tabs" role="tablist">
        {[
          ["companies", "#/crm", "Companies"],
          ["facts", "#/crm/facts", "Facts"],
          ["verify", "#/crm/verify", "Verify"],
        ].map(([k, href, name]) => (
          <a
            key={k}
            href={href}
            role="tab"
            aria-selected={tab === k}
            className={tab === k ? "active" : undefined}
          >
            {name}
          </a>
        ))}
      </div>
      {tab === "facts" ? (
        <Facts />
      ) : tab === "verify" ? (
        <Golden />
      ) : (
        <Companies view={viewOf(route)} />
      )}
    </>
  );
}
