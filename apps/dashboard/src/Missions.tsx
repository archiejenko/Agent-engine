import { useCallback, useEffect, useState } from "react";
import { getJson } from "./api.ts";
import { EmptyState } from "./os/Shell.tsx";

/**
 * Outbound Phase 7 (PLAN-outbound.md §11 Phase 7): Missions = campaigns, the tracks view, and the pieces
 * of Command they need. Read-only: every answer goes through Needs you (/api/decisions/:id/decide).
 */

type Origin = "icp" | "signal" | "local";

export interface FunnelRow {
  step: string;
  label: string;
  count: number | null;
  cost_gbp: number;
  simulated_gbp: number;
  cost_per_gbp: number | null;
}

export interface Mission {
  opportunity_id: string;
  campaign_id: string | null;
  origin: Origin | null;
  offer_id: string | null;
  market: string | null;
  cells: { cell_id: string; region_name: string; maps_category: string }[];
  approved_at: string;
  states: Record<string, number>;
  funnel: FunnelRow[];
  spend: { real_gbp: number; simulated_gbp: number };
  held: number;
}

export interface Track {
  origin: Origin;
  allocated: number;
  sendable: number;
  sends: number;
  replies: number;
  positive: number;
  spend_gbp: number;
  paid_gbp: number;
  cost_per_sendable_gbp: number | null;
  reply_rate: number | null;
  margin_per_gbp: number | null;
  share: number;
}

const ORIGIN_LABEL: Record<Origin, string> = {
  icp: "Offer research",
  signal: "Signals",
  local: "Maps map",
};
const gbp = (x: number | null, dp = 2) => (x === null ? "–" : `£${x.toFixed(dp)}`);
const pct = (x: number | null) => (x === null ? "–" : `${Math.round(x * 1000) / 10}%`);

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

function Failed({ what, err, retry }: { what: string; err: string; retry: () => void }) {
  return (
    <div className="card" role="alert">
      <p className="error">
        Couldn't load {what}: {err}
      </p>
      <button type="button" className="btn" onClick={retry}>
        Try again
      </button>
    </div>
  );
}

function missionName(m: Mission) {
  const where = m.cells.length
    ? m.cells.map((c) => `${c.maps_category}, ${c.region_name}`).join("; ")
    : m.origin
      ? ORIGIN_LABEL[m.origin]
      : "";
  return `${m.offer_id ?? "Campaign"}${where ? ` · ${where}` : ""}`;
}

/** The funnel with cost per step (one table; stacks on a phone). */
export function FunnelTable({ m }: { m: Mission }) {
  return (
    <table className="queue-table" data-testid="mission-funnel">
      <thead>
        <tr>
          <th scope="col">Step</th>
          <th scope="col">Businesses</th>
          <th scope="col">Spent here</th>
          <th scope="col">Cost each so far</th>
        </tr>
      </thead>
      <tbody>
        {m.funnel.map((f) => (
          <tr key={f.step} data-testid={`funnel-${f.step}`}>
            <th scope="row">{f.label}</th>
            <td>{f.count === null ? "not known" : f.count}</td>
            <td>
              {gbp(f.cost_gbp)}
              {f.simulated_gbp > 0 ? ` (+${gbp(f.simulated_gbp, 4)} simulated)` : ""}
            </td>
            <td>{gbp(f.cost_per_gbp, 4)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function TracksCard() {
  const { data, err, load } = useJson<{ tracks: Track[]; split_mode: string; split_why: string }>(
    "/api/outbound/tracks",
  );
  return (
    <div className="card" data-testid="tracks">
      <h3>Tracks</h3>
      {err && <Failed what="the tracks" err={err} retry={load} />}
      {!data && !err && <p className="muted">Loading…</p>}
      {data && (
        <>
          <table className="queue-table">
            <thead>
              <tr>
                <th scope="col">Origin</th>
                <th scope="col">Cost per sendable lead</th>
                <th scope="col">Reply rate</th>
                <th scope="col">Margin per £</th>
                <th scope="col">Share</th>
              </tr>
            </thead>
            <tbody>
              {data.tracks.map((t) => (
                <tr key={t.origin} data-testid={`track-${t.origin}`}>
                  <th scope="row">{ORIGIN_LABEL[t.origin]}</th>
                  <td>
                    {gbp(t.cost_per_sendable_gbp, 4)}
                    <span className="muted"> ({t.sendable} sendable)</span>
                  </td>
                  <td>
                    {pct(t.reply_rate)}
                    <span className="muted"> ({t.sends} sent)</span>
                  </td>
                  <td>{t.margin_per_gbp === null ? "–" : `£${t.margin_per_gbp.toFixed(2)}`}</td>
                  <td>{Math.round(t.share * 100)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted">
            Real sends and spend only.{" "}
            {data.split_mode === "bandit" ? "Split moved by results" : "Split as set"}:{" "}
            {data.split_why}.
          </p>
        </>
      )}
    </div>
  );
}

export function MissionsPage() {
  const { data, err, load } = useJson<{ missions: Mission[] }>("/api/outbound/missions");
  return (
    <section className="map-page queue-page">
      <h2>Missions</h2>
      <p className="muted">
        Every campaign you approved, from the businesses in its cells to the ones that paid. Nothing
        here acts: answers go through Needs you.
      </p>
      <TracksCard />
      {err && <Failed what="the missions" err={err} retry={load} />}
      {!data && !err && <p className="muted">Loading…</p>}
      {data && data.missions.length === 0 && (
        <div data-testid="missions-empty">
          <EmptyState
            title="No campaign yet"
            text="A mission starts when you approve a plan on the Map. Seeing the plan spends nothing."
            action={{ label: "See the plan", href: "#/map/plan", cost: "£0 (opens a page)" }}
          />
        </div>
      )}
      {data?.missions.map((m) => {
        const sent = m.funnel.find((f) => f.step === "sent")?.count ?? 0;
        const paid = m.funnel.find((f) => f.step === "paid")?.count ?? 0;
        return (
          <div className="card" key={m.opportunity_id} data-testid="mission-card">
            <h3>
              <a href={`#/missions/${encodeURIComponent(m.opportunity_id)}`}>{missionName(m)}</a>
            </h3>
            <p>
              {m.funnel.find((f) => f.step === "approved")?.count ?? 0} approved, {sent} sent,{" "}
              {paid} paid. Spent {gbp(m.spend.real_gbp)}.
              {m.held > 0 ? ` ${m.held} held (see Needs you).` : ""}
            </p>
          </div>
        );
      })}
    </section>
  );
}

export function MissionPage({ id }: { id: string }) {
  const { data, err, load } = useJson<Mission>(`/api/outbound/missions/${encodeURIComponent(id)}`);
  return (
    <section className="map-page queue-page">
      <p>
        <a href="#/missions">All missions</a>
      </p>
      {err && <Failed what="this mission" err={err} retry={load} />}
      {!data && !err && <p className="muted">Loading…</p>}
      {data && (
        <>
          <h2>{missionName(data)}</h2>
          <p className="muted">
            {data.origin ? ORIGIN_LABEL[data.origin] : "Campaign"} · {data.market ?? ""} · approved{" "}
            {data.approved_at.slice(0, 10)} · {data.opportunity_id}
          </p>
          <div className="card">
            <h3>Funnel</h3>
            <FunnelTable m={data} />
            <p className="muted">
              Spent {gbp(data.spend.real_gbp)} real
              {data.spend.simulated_gbp > 0
                ? `, ${gbp(data.spend.simulated_gbp, 4)} simulated (dry runs, never charged)`
                : ""}
              . "Cost each so far" is everything spent up to that step, divided by the businesses at
              it.
            </p>
          </div>
          <div className="card" data-testid="mission-states">
            <h3>Where the approved businesses are</h3>
            <ul>
              {Object.entries(data.states).map(([s, n]) => (
                <li key={s}>
                  {s}: {n}
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </section>
  );
}

interface CommandView {
  headline: string;
  kpis: {
    missions: number;
    approved: number;
    sent: number;
    replied: number;
    positive: number;
    paid: number;
    held: number;
    spend_gbp: number;
    paid_gbp: number;
  };
  needs_you: number;
}

interface OpenDecision {
  id: string;
  type: string;
  summary: string;
  deadline: string;
}

/** Command's headline, KPIs and the top of Needs you (answered on the Needs-you page only). */
export function CommandHead() {
  const cmd = useJson<CommandView>("/api/outbound/command");
  const dec = useJson<{ open: OpenDecision[] }>("/api/decisions");
  return (
    <section className="queue-page" data-testid="command-head">
      {cmd.err && <Failed what="the headline" err={cmd.err} retry={cmd.load} />}
      {cmd.data && (
        <div className="card">
          <p data-testid="command-headline">
            <b>{cmd.data.headline}</b>
          </p>
          <ul className="kpis" data-testid="command-kpis">
            <li>Sent {cmd.data.kpis.sent}</li>
            <li>Replied {cmd.data.kpis.replied}</li>
            <li>Positive {cmd.data.kpis.positive}</li>
            <li>
              Paid {cmd.data.kpis.paid} ({gbp(cmd.data.kpis.paid_gbp)})
            </li>
            <li>Spent {gbp(cmd.data.kpis.spend_gbp)}</li>
            <li>Held {cmd.data.kpis.held}</li>
          </ul>
          <p>
            <a href="#/missions">Missions</a>
          </p>
        </div>
      )}
      {dec.data && (
        <div className="card" data-testid="command-needs-you">
          <h3>Needs you</h3>
          {dec.data.open.length === 0 ? (
            <p className="muted">Nothing needs you.</p>
          ) : (
            <ul>
              {dec.data.open.slice(0, 3).map((d) => (
                <li key={d.id}>{d.summary}</li>
              ))}
            </ul>
          )}
          {dec.data.open.length > 0 && (
            <p>
              <a href="#/more/home?tab=queue">Answer on Needs you ({dec.data.open.length})</a>
            </p>
          )}
        </div>
      )}
    </section>
  );
}
