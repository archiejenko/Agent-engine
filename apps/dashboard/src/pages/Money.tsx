import { useState } from "react";
import { useShowSimulated } from "../os/useLive.ts";
import { Failed, modelName, money, money2, useData } from "./Hub.tsx";

/**
 * Money (docs/design/mockup/Money.dc.html; PLAN-ui.md Phases 2–3): runway, caps closest first (dark =
 * spent, light = held for calls still running), 14 days of spend (simulated apart from live), spend by
 * agent and unit costs. Every number comes from GET /api/money, counted in code (rule 4). Recording a
 * top-up is a decision: the button opens the existing form, which asks through Needs you (rule 18).
 */

interface Cap {
  key: string;
  name: string;
  cap_gbp: number;
  spent_gbp: number;
  held_gbp: number;
  used: number;
  /** At or over its limit (spent plus held): amber bar and "Capped". */
  capped: boolean;
  assumed: boolean;
  note: string;
  model?: string | null;
}
interface MoneyView {
  dry_run: boolean;
  runway: { days: number | null; recorded: boolean; warn_days: number };
  caps: Cap[];
  held_total_gbp: number;
  daily: { day: string; live_gbp: number; simulated_gbp: number }[];
  first_live_day: string | null;
  revenue: { real_gbp: number; manual_gbp: number; spend_gbp: number };
  spend_by_agent_7d: { agent: string | null; title: string; gbp: number }[];
  unit_costs: {
    per_verified_lead_gbp: number | null;
    verified: number;
    per_reply_gbp: number | null;
    replies: number;
  };
}

const pc = (x: number) => `${Math.min(100, Math.max(0, x * 100))}%`;
const dayLabel = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });

function SpendChart({ m }: { m: MoneyView }) {
  const W = 358;
  const H = 130;
  const base = 110;
  const max = Math.max(0.01, ...m.daily.map((d) => d.live_gbp + d.simulated_gbp));
  const step = W / m.daily.length;
  const bw = Math.max(4, step - 8);
  const live = m.daily.reduce((s, d) => s + d.live_gbp, 0);
  const sim = m.daily.reduce((s, d) => s + d.simulated_gbp, 0);
  return (
    <svg
      width="100%"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={`Spend over 14 days: ${money2(live)} live, ${money2(sim)} simulated; revenue ${money2(m.revenue.real_gbp + m.revenue.manual_gbp)} in 30 days`}
    >
      <line x1="0" y1={base} x2={W} y2={base} stroke="var(--line)" />
      {m.daily.map((d, i) => {
        const hs = (d.simulated_gbp / max) * 90;
        const hl = (d.live_gbp / max) * 90;
        const x = i * step + 4;
        return (
          <g key={d.day}>
            {hs > 0 && (
              <rect x={x} y={base - hs} width={bw} height={hs} rx="2" fill="var(--held)" />
            )}
            {hl > 0 && (
              <rect x={x} y={base - hs - hl} width={bw} height={hl} rx="2" fill="var(--action)" />
            )}
          </g>
        );
      })}
      <text x="0" y="126" fontSize="11" fill="var(--muted)">
        {dayLabel(m.daily[0]?.day ?? "")}
      </text>
      <text x={W - 32} y="126" fontSize="11" fill="var(--muted)">
        Today
      </text>
    </svg>
  );
}

export function MoneyPage() {
  const sim = useShowSimulated();
  const v = useData<MoneyView>(`/api/money${sim ? "?synthetic=1" : ""}`);
  const m = v.data;
  const [allCaps, setAllCaps] = useState(false);
  const CAPS_SHOWN = 7;
  return (
    <div className="hub" data-testid="money-page">
      <h1 className="hub-h pg-title">Money</h1>
      {v.err && <Failed what="money" err={v.err} retry={v.load} />}
      {!m && !v.err && <p className="muted">Loading money…</p>}
      {m && (
        <>
          <section className="hub-card" data-testid="runway">
            <div className="muted small">Agent pool runway</div>
            <div className="hub-big">
              <span className="num hub-figure">
                {m.runway.days === null ? "–" : `${Math.floor(m.runway.days)} days`}
              </span>
              <span className="muted small">
                {m.runway.recorded ? "" : "record a top-up first"}
              </span>
            </div>
            <div className="muted small">Warning under {m.runway.warn_days} days</div>
            <a className="btn" href="#/more/controls?section=pool" style={{ marginTop: 12 }}>
              Record a top-up
            </a>
          </section>

          <section data-testid="caps">
            <div className="hub-row">
              <h2 className="hub-h">Caps, closest first</h2>
              {m.caps.some((c) => c.assumed) && (
                <span className="muted small">Some sizes assumed</span>
              )}
            </div>
            <p className="muted small" style={{ margin: "0 0 8px" }}>
              Dark = spent · light = held for calls still running ({money2(m.held_total_gbp)} now)
            </p>
            <div className="hub-list">
              {(allCaps ? m.caps : m.caps.slice(0, CAPS_SHOWN)).map((c) => (
                <div key={c.key} className="pg-cap" data-full={c.capped ? "1" : "0"}>
                  <div className="hub-agent-head">
                    <span>
                      <span className="strong">{c.name}</span>
                      {c.capped && <span className="pg-capped">Capped</span>}
                    </span>
                    <span className="num small">
                      {money2(c.spent_gbp)} of {money(c.cap_gbp)}
                      {c.assumed ? " (assumed)" : ""}
                    </span>
                  </div>
                  <div className="hub-bar" aria-hidden="true">
                    <div
                      style={{
                        width: pc(c.cap_gbp ? c.spent_gbp / c.cap_gbp : 0),
                        background: c.capped ? "var(--needs-you)" : "var(--action)",
                      }}
                    />
                    <div
                      style={{
                        width: pc(c.cap_gbp ? c.held_gbp / c.cap_gbp : 0),
                        background: c.capped ? "var(--needs-you-bg)" : "var(--held)",
                      }}
                    />
                  </div>
                  <div className="muted small">
                    {c.note ||
                      (c.model === undefined ? "" : c.model ? modelName(c.model) : "No model")}
                  </div>
                </div>
              ))}
            </div>
            {m.caps.length > CAPS_SHOWN && (
              <button type="button" className="btn" onClick={() => setAllCaps(!allCaps)}>
                {allCaps ? "Show the closest 7" : `Show all ${m.caps.length} caps`}
              </button>
            )}
          </section>

          <section className="hub-card" data-testid="spend-chart">
            <div className="hub-row">
              <h2 className="hub-h">Revenue against spend</h2>
              <span className="muted small">14 days</span>
            </div>
            <SpendChart m={m} />
            <div className="hub-legend small">
              <span>
                <span className="pg-sw" style={{ background: "var(--held)" }} /> simulated spend
              </span>
              <span>
                <span className="pg-sw" style={{ background: "var(--action)" }} /> live spend
              </span>
              <span>
                Revenue (30 days): {money2(m.revenue.real_gbp + m.revenue.manual_gbp)}
                {m.revenue.manual_gbp > 0 ? " incl. manual" : ""}
              </span>
            </div>
            <p className="muted small" style={{ margin: "6px 0 0" }}>
              {m.first_live_day
                ? `Live spend from ${dayLabel(m.first_live_day)}`
                : "No live spend yet: dry run"}
            </p>
          </section>

          <section data-testid="spend-by-agent">
            <h2 className="hub-h">Spend by agent · 7 days</h2>
            {m.spend_by_agent_7d.length === 0 ? (
              <p className="muted small hub-empty">No real spend in 7 days.</p>
            ) : (
              <div className="hub-list">
                {m.spend_by_agent_7d.map((a) => (
                  <div key={a.agent ?? "none"} className="pg-kv">
                    <span>{a.title}</span>
                    <span className="num">{money2(a.gbp)}</span>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section data-testid="unit-costs">
            <h2 className="hub-h">Unit costs</h2>
            <div className="hub-tiles3 pg-tiles2">
              <div className="hub-source">
                <div className="hub-label">Per verified lead</div>
                <div className="num hub-tile">
                  {m.unit_costs.per_verified_lead_gbp === null
                    ? "–"
                    : money2(m.unit_costs.per_verified_lead_gbp)}
                </div>
                <div className="hub-label num">{m.unit_costs.verified} verified</div>
              </div>
              <div className="hub-source">
                <div className="hub-label">Per reply</div>
                <div className="num hub-tile">
                  {m.unit_costs.per_reply_gbp === null ? "–" : money2(m.unit_costs.per_reply_gbp)}
                </div>
                <div className="hub-label num">
                  {m.unit_costs.replies} replies
                  {m.unit_costs.replies < 10 ? " · too few to judge" : ""}
                </div>
              </div>
            </div>
            <p className="muted small">
              <a href="#/more/analytics">Full analytics (old page)</a>
            </p>
          </section>
        </>
      )}
    </div>
  );
}
