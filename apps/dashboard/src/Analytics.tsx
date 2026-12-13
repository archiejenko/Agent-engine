import { useCallback, useEffect, useState } from "react";
import { getJson } from "./api.ts";

/**
 * Core build Phase 4 (core-build-plan.md §4.4): Analytics. Spend by agent, provider and ticket; budget
 * left; per-ICP outbound rates; cost per verified lead, reply and positive reply; revenue vs spend; and
 * the manual revenue form. Every number is computed by the API (rule 4): this page only formats it.
 * Each table stacks on a phone (the existing queue-table style).
 */

interface Trace {
  table: string;
  ids: string[];
  note?: string;
}
interface SpendLine {
  key: string;
  gbp: number;
  events: number;
  trace: Trace;
}
interface SpendWindow {
  window: "today" | "7d" | "30d";
  since: string;
  total_gbp: number;
  by_agent: SpendLine[];
  by_provider: SpendLine[];
  by_ticket: SpendLine[];
}
interface UnitCosts {
  per_verified_lead_gbp: number | null;
  per_reply_gbp: number | null;
  per_positive_reply_gbp: number | null;
  verified: number;
  replies: number;
  positive: number;
}
interface Analytics {
  as_of: string;
  spend: SpendWindow[];
  agent_budgets: {
    agent: string;
    title: string;
    daily_cap_gbp: number;
    spent_today_gbp: number;
    left_today_gbp: number;
    assumed: boolean;
  }[];
  ticket_budgets: {
    ticket_id: string;
    title: string;
    status: string;
    budget_cap_gbp: number;
    spent_gbp: number;
    left_gbp: number;
  }[];
  icps: {
    segment_id: string;
    name: string;
    market: string;
    ticket_status: string | null;
    businesses: number;
    verified: number;
    sent: number;
    sent_real: number;
    bounce_rate: number | null;
    reply_rate: number | null;
    positive_rate: number | null;
  }[];
  campaigns: (UnitCosts & {
    opportunity_id: string;
    campaign_id: string | null;
    origin: string | null;
  })[];
  overall: UnitCosts;
  revenue: {
    since: string;
    real_revenue_gbp: number;
    manual_revenue_gbp: number;
    spend_gbp: number;
    net_gbp: number;
  };
  notes: string[];
}
interface ManualEntry {
  entry_id: string;
  received_on: string;
  amount_gbp: number;
  market: string;
  note: string;
  reverses: string | null;
  entered_at: string;
}

const gbp = (x: number | null, dp = 2) =>
  x === null ? "–" : `${x < 0 ? "−" : ""}£${Math.abs(x).toFixed(dp)}`;
const pct = (x: number | null) => (x === null ? "–" : `${(x * 100).toFixed(1)}%`);
const WINDOW_LABEL = { today: "Today (UTC)", "7d": "Last 7 days", "30d": "Last 30 days" };

function useJson<T>(path: string) {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => {
    setErr(null);
    getJson<T>(path).then(setData, (e: Error) => setErr(e.message));
  }, [path]);
  useEffect(load, [load]);
  return { data, err, load };
}

function SpendTable({ title, lines }: { title: string; lines: SpendLine[] }) {
  return (
    <table className="queue-table">
      <thead>
        <tr>
          <th scope="col">{title}</th>
          <th scope="col">Spent</th>
          <th scope="col">Cost events</th>
        </tr>
      </thead>
      <tbody>
        {lines.length === 0 && (
          <tr>
            <td colSpan={3} className="muted">
              No live spend in this window.
            </td>
          </tr>
        )}
        {lines.map((l) => (
          <tr key={l.key}>
            <th scope="row">{l.key}</th>
            <td>{gbp(l.gbp, 4)}</td>
            <td title={`${l.trace.table}: ${l.trace.ids.join(", ")}`}>{l.events}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ManualRevenue({ onSaved }: { onSaved: () => void }) {
  const { data, err, load } = useJson<{ total_gbp: number; entries: ManualEntry[] }>(
    "/api/revenue/manual",
  );
  const [form, setForm] = useState({
    received_on: new Date().toISOString().slice(0, 10),
    amount: "",
    market: "UK",
    note: "",
  });
  const [msg, setMsg] = useState<string | null>(null);
  const post = async (body: Record<string, unknown>) => {
    const r = await fetch("/api/revenue/manual", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const j = await r.json();
    if (!r.ok) {
      setMsg(j.issues?.join("; ") ?? j.error ?? "Error");
      return false;
    }
    setMsg("Recorded (labelled manual).");
    load();
    onSaved();
    return true;
  };
  return (
    <div className="card" data-testid="manual-revenue">
      <h3>Manual revenue</h3>
      <p className="muted">
        Money that arrived outside Stripe and x402 (a bank transfer, cash). Shown in the P&amp;L as
        "manual" and never used for scoring or learning. Entries can't be edited: reverse a mistake
        and enter it again.
      </p>
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          const ok = await post({
            received_on: form.received_on,
            amount_gbp: Number(form.amount),
            market: form.market,
            note: form.note,
          });
          if (ok) setForm({ ...form, amount: "", note: "" });
        }}
      >
        <label>
          Received on{" "}
          <input
            type="date"
            required
            value={form.received_on}
            onChange={(e) => setForm({ ...form, received_on: e.target.value })}
          />
        </label>
        <label>
          Amount (£){" "}
          <input
            type="number"
            inputMode="decimal"
            step="0.01"
            min="0.01"
            required
            value={form.amount}
            onChange={(e) => setForm({ ...form, amount: e.target.value })}
          />
        </label>
        <label>
          Market{" "}
          <select
            value={form.market}
            onChange={(e) => setForm({ ...form, market: e.target.value })}
          >
            <option value="UK">UK</option>
            <option value="US">US</option>
          </select>
        </label>
        <label>
          What it was for{" "}
          <input
            type="text"
            required
            minLength={3}
            maxLength={500}
            value={form.note}
            onChange={(e) => setForm({ ...form, note: e.target.value })}
          />
        </label>
        <button type="submit" className="btn">
          Record payment (£0, records a fact)
        </button>
      </form>
      {msg && <p role="status">{msg}</p>}
      {err && <p className="error">Couldn't load the entries: {err}</p>}
      {data && (
        <table className="queue-table">
          <thead>
            <tr>
              <th scope="col">Received</th>
              <th scope="col">Amount</th>
              <th scope="col">For</th>
              <th scope="col" />
            </tr>
          </thead>
          <tbody>
            {data.entries.map((e) => {
              const reversed = data.entries.some((x) => x.reverses === e.entry_id);
              return (
                <tr key={e.entry_id}>
                  <th scope="row">{e.received_on}</th>
                  <td>
                    {gbp(e.amount_gbp)} <span className="muted">manual</span>
                  </td>
                  <td>{e.reverses ? `Reversal: ${e.note}` : e.note}</td>
                  <td>
                    {!e.reverses && !reversed && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() =>
                          window.confirm(`Reverse ${gbp(e.amount_gbp)} (${e.note})?`) &&
                          post({
                            received_on: new Date().toISOString().slice(0, 10),
                            amount_gbp: -e.amount_gbp,
                            market: e.market,
                            note: `reverses ${e.received_on}: ${e.note}`.slice(0, 500),
                            reverses: e.entry_id,
                          })
                        }
                      >
                        Reverse
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function AnalyticsPage() {
  const { data, err, load } = useJson<Analytics>("/api/analytics/outbound");
  const [win, setWin] = useState<SpendWindow["window"]>("today");
  const w = data?.spend.find((s) => s.window === win);
  return (
    <section className="map-page queue-page" data-testid="analytics">
      <h2>Analytics</h2>
      {err && (
        <div className="card" role="alert">
          <p className="error">Couldn't load analytics: {err}</p>
          <button type="button" className="btn" onClick={load}>
            Try again
          </button>
        </div>
      )}
      {!data && !err && <p className="muted">Loading…</p>}
      {data && (
        <>
          <div className="card" data-testid="revenue-vs-spend">
            <h3>Revenue vs spend (last 30 days)</h3>
            <p>
              Paid in {gbp(data.revenue.real_revenue_gbp)} + manual{" "}
              {gbp(data.revenue.manual_revenue_gbp)} − spend {gbp(data.revenue.spend_gbp)} ={" "}
              <strong>{gbp(data.revenue.net_gbp)}</strong>
            </p>
          </div>

          <div className="card" data-testid="spend">
            <h3>Spend</h3>
            <div role="tablist" className="stack-row">
              {(["today", "7d", "30d"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={win === k}
                  className={`btn${win === k ? " active" : ""}`}
                  onClick={() => setWin(k)}
                >
                  {WINDOW_LABEL[k]}
                </button>
              ))}
            </div>
            {w && (
              <>
                <p>
                  Total: <strong>{gbp(w.total_gbp, 4)}</strong>
                </p>
                <SpendTable title="Agent" lines={w.by_agent} />
                <SpendTable title="Provider" lines={w.by_provider} />
                <SpendTable title="Ticket" lines={w.by_ticket} />
              </>
            )}
          </div>

          <div className="card" data-testid="budgets">
            <h3>Budget left</h3>
            <table className="queue-table">
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">Spent today</th>
                  <th scope="col">Left of daily cap</th>
                </tr>
              </thead>
              <tbody>
                {data.agent_budgets.map((a) => (
                  <tr key={a.agent}>
                    <th scope="row">{a.title}</th>
                    <td>{gbp(a.spent_today_gbp, 4)}</td>
                    <td>
                      {gbp(a.left_today_gbp)} of {gbp(a.daily_cap_gbp)}
                      {a.assumed && <span className="muted"> (assumed)</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {data.ticket_budgets.length > 0 && (
              <table className="queue-table">
                <thead>
                  <tr>
                    <th scope="col">Open ticket</th>
                    <th scope="col">Spent</th>
                    <th scope="col">Left of cap</th>
                  </tr>
                </thead>
                <tbody>
                  {data.ticket_budgets.map((t) => (
                    <tr key={t.ticket_id}>
                      <th scope="row">{t.title}</th>
                      <td>{gbp(t.spent_gbp, 4)}</td>
                      <td>
                        {gbp(t.left_gbp)} of {gbp(t.budget_cap_gbp)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="card" data-testid="unit-costs">
            <h3>Unit costs</h3>
            <table className="queue-table">
              <thead>
                <tr>
                  <th scope="col">Campaign</th>
                  <th scope="col">Per verified lead</th>
                  <th scope="col">Per reply</th>
                  <th scope="col">Per positive reply</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">All campaigns</th>
                  <td>{gbp(data.overall.per_verified_lead_gbp, 4)}</td>
                  <td>{gbp(data.overall.per_reply_gbp, 4)}</td>
                  <td>{gbp(data.overall.per_positive_reply_gbp, 4)}</td>
                </tr>
                {data.campaigns.map((c) => (
                  <tr key={c.opportunity_id}>
                    <th scope="row">
                      <a href={`#/missions/${encodeURIComponent(c.opportunity_id)}`}>
                        {c.campaign_id ?? c.opportunity_id}
                      </a>
                    </th>
                    <td>
                      {gbp(c.per_verified_lead_gbp, 4)}{" "}
                      <span className="muted">({c.verified})</span>
                    </td>
                    <td>
                      {gbp(c.per_reply_gbp, 4)} <span className="muted">({c.replies})</span>
                    </td>
                    <td>
                      {gbp(c.per_positive_reply_gbp, 4)}{" "}
                      <span className="muted">({c.positive})</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="card" data-testid="icp-rates">
            <h3>Per ICP</h3>
            {data.icps.length === 0 ? (
              <p className="muted">No ICPs yet: they come from offer research on the Map.</p>
            ) : (
              <table className="queue-table">
                <thead>
                  <tr>
                    <th scope="col">ICP</th>
                    <th scope="col">Businesses</th>
                    <th scope="col">Sent</th>
                    <th scope="col">Bounce</th>
                    <th scope="col">Reply</th>
                    <th scope="col">Positive</th>
                  </tr>
                </thead>
                <tbody>
                  {data.icps.map((i) => (
                    <tr key={i.segment_id}>
                      <th scope="row">
                        {i.name} <span className="muted">({i.ticket_status ?? "no ticket"})</span>
                      </th>
                      <td>
                        {i.businesses} <span className="muted">({i.verified} verified)</span>
                      </td>
                      <td>
                        {i.sent} <span className="muted">({i.sent_real} real)</span>
                      </td>
                      <td>{pct(i.bounce_rate)}</td>
                      <td>{pct(i.reply_rate)}</td>
                      <td>{pct(i.positive_rate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <ManualRevenue onSaved={load} />

          <ul className="muted">
            {data.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
