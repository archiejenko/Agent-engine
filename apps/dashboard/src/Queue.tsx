import { useCallback, useEffect, useState } from "react";
import { getJson } from "./api.ts";

/**
 * #/map/queue (outbound Phase 5, PLAN-outbound.md §8): the next 7 days' send capacity and its split across
 * origins, where approved businesses are, why some are held, the arms cap, and money spent on businesses
 * we never contacted. Read-only: nothing is approved or spent from here.
 */
type Origin = "icp" | "signal" | "local";
export interface QueueView {
  horizon_days: number;
  capacity_per_day: number;
  in_pipeline: number;
  slots: number;
  split: Record<Origin, number>;
  split_mode?: "configured" | "bandit";
  split_why?: string;
  waiting: Record<Origin, number>;
  next_pull: Record<Origin, number>;
  states: Record<string, Record<string, number>>;
  held: { reason: string; n: number }[];
  arms: { live: number; cap: number };
  named_person_sends: boolean;
  inboxes?: {
    inbox_id: string;
    provider: string | null;
    health: "warming" | "ok" | "paused";
    daily_limit: number;
    sent_today: number;
    left_today: number;
  }[];
  never_contacted: {
    businesses: number;
    spent_gbp: number;
    rows: { business_id: string; spent_gbp: number; calls: number; last_at: string }[];
  };
}

const ORIGINS: Origin[] = ["icp", "signal", "local"];
const LABEL: Record<Origin, string> = {
  icp: "From offer research",
  signal: "From signals",
  local: "From the Maps map",
};
const REASON: Record<string, string> = {
  "verify:catchall": "Address accepts everything (catch-all): never sent",
  "verify:unknown": "Address couldn't be checked: never sent",
  "verify:invalid": "Address doesn't exist",
  "verify:disposable": "Throwaway address",
  "route:sme_letter": "Not a company we may email: a letter instead",
  "route:held": "Not a company we may email, and no letter route",
  "contacts:none": "No address to write to",
  "offer:none": "No offer fits",
  "suppressed:opt_out": "Asked not to be contacted",
  "suppressed:complaint": "Complained: never contacted again",
};
const why = (r: string) =>
  REASON[r] ??
  (r.startsWith("comply:")
    ? `Blocked by the send rules (${r.slice(7)})`
    : r.startsWith("offer:not_ready:")
      ? `The offer (${r.slice(16)}) isn't ready to fulfil`
      : r);
const gbp = (x: number) => `£${x.toFixed(2)}`;

export function QueuePage() {
  const [view, setView] = useState<QueueView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => {
    setErr(null);
    getJson<QueueView>("/api/outbound/queue").then(setView, (e: Error) => setErr(e.message));
  }, []);
  useEffect(load, [load]);
  return (
    <section className="map-page queue-page">
      <h2>Send queue</h2>
      <p className="muted">
        Only businesses in a plan you approved are looked up, and only as many as the inboxes can
        send in the next {view?.horizon_days ?? 7} days. <a href="#/map">Back to the map</a>
      </p>
      {err && (
        <div className="card" role="alert">
          <p className="error">Couldn't load the queue: {err}</p>
          <button type="button" className="btn" onClick={load}>
            Try again
          </button>
        </div>
      )}
      {!view && !err && <p className="muted">Loading…</p>}
      {view && (
        <>
          <div className="card" data-testid="queue-capacity">
            <h3>Next {view.horizon_days} days</h3>
            {view.capacity_per_day === 0 ? (
              <p className="empty" data-testid="queue-empty">
                No inbox can send yet, so nothing is looked up or paid for.
              </p>
            ) : (
              <p>
                {view.capacity_per_day} sends a day. {view.in_pipeline} already being prepared,{" "}
                {view.slots} more slots.
              </p>
            )}
            <table className="queue-table">
              <thead>
                <tr>
                  <th scope="col">Origin</th>
                  <th scope="col">Share</th>
                  <th scope="col">Waiting</th>
                  <th scope="col">Next pull</th>
                </tr>
              </thead>
              <tbody>
                {ORIGINS.map((o) => (
                  <tr key={o} data-testid={`queue-origin-${o}`}>
                    <th scope="row">{LABEL[o]}</th>
                    <td>{Math.round(view.split[o] * 100)}%</td>
                    <td>{view.waiting[o]}</td>
                    <td>{view.next_pull[o]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="muted">
              {view.split_why ? (
                <span data-testid="queue-split-why">
                  {view.split_mode === "bandit" ? "Split moved by results: " : "Split as set: "}
                  {view.split_why}.{" "}
                </span>
              ) : null}
              A share one origin can't use goes to the others. Live arms: {view.arms.live} of{" "}
              {view.arms.cap}.
            </p>
          </div>
          <div className="card" data-testid="queue-inboxes">
            <h3>Inboxes today</h3>
            {(view.inboxes ?? []).length === 0 ? (
              <p className="muted">No inbox yet. Sends start once an inbox is warmed up.</p>
            ) : (
              <ul>
                {(view.inboxes ?? []).map((i) => (
                  <li key={i.inbox_id}>
                    {i.inbox_id}
                    {i.provider ? ` (${i.provider})` : ""}:{" "}
                    {i.health === "paused"
                      ? "paused by a safety breaker, sends nothing"
                      : `${i.left_today} of ${i.daily_limit} sends left${i.health === "warming" ? ", warming up" : ""}`}
                    .
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="card" data-testid="queue-held">
            <h3>Held</h3>
            {view.held.length === 0 ? (
              <p className="muted">Nothing held.</p>
            ) : (
              <ul>
                {view.held.map((h) => (
                  <li key={h.reason}>
                    {why(h.reason)}: {h.n}.
                  </li>
                ))}
              </ul>
            )}
            {!view.named_person_sends && (
              <p className="muted">
                Named people aren't emailed until your legitimate interests assessment is recorded;
                only business addresses are used.
              </p>
            )}
          </div>
          <div className="card" data-testid="queue-never-contacted">
            <h3>Spent on businesses never contacted</h3>
            <p>
              {gbp(view.never_contacted.spent_gbp)} on {view.never_contacted.businesses}{" "}
              {view.never_contacted.businesses === 1 ? "business" : "businesses"}.
            </p>
            {view.never_contacted.rows.length > 0 && (
              <ul>
                {view.never_contacted.rows.map((r) => (
                  <li key={r.business_id}>
                    {r.business_id}: {gbp(r.spent_gbp)} over {r.calls}{" "}
                    {r.calls === 1 ? "call" : "calls"}.
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  );
}
