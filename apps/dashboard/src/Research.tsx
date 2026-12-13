import { useCallback, useEffect, useState } from "react";
import { getJson } from "./api.ts";
import { requestThenDecide } from "./decide.ts";

/**
 * #/map/research (outbound Phase 4, PLAN-outbound.md §4.2): ask for an offer URL to be researched, and
 * see what came back. Asking opens an `icp_research` decision and records your "Research it" through
 * /api/decisions/:id/decide (rule 18). ICPs are hypotheses: nothing is allocated or sent from here.
 */
interface Quoted {
  text: string;
  evidence: string[];
}
interface IcpView {
  segment_id: string;
  name: string;
  market: string;
  label: string | null;
  pain: string | null;
  trigger: string | null;
  evidence: string[];
  tam: {
    registry_count: number;
    registry_source: string;
    treg_count: number | null;
    gap: number | null;
    cell_ids: string[];
  } | null;
  campaign: {
    angle: string;
    title_targets: { primary: string; backup: string };
    sequence: { step: number; day: number; purpose: string }[];
    cap: number;
  } | null;
}
interface ResearchRow {
  offer_research_id: string;
  url: string;
  status: "queued" | "running" | "done" | "failed";
  calls: number;
  cost_gbp: number;
  summary: string | null;
  proof: Quoted[];
  pricing: Quoted[];
  created_at: string;
  icps: IcpView[];
}
export interface ResearchView {
  limits: { max_calls_per_url: number; max_icps: number; max_cost_gbp: number };
  research: ResearchRow[];
}

const STATUS: Record<ResearchRow["status"], string> = {
  queued: "Approved, waiting to run.",
  running: "Running.",
  done: "Done.",
  failed: "Failed: no usable answer.",
};
const stop = (t: string) => (/[.!?]$/.test(t.trim()) ? t : `${t}.`);
const n = (x: number | null) => (x === null ? "not mapped yet" : x.toLocaleString("en-GB"));

function Icp({ icp }: { icp: IcpView }) {
  return (
    <article className="card research-icp" data-testid="research-icp">
      <h4>
        {icp.name} <span className="muted">({icp.market}, a hypothesis)</span>
      </h4>
      {icp.pain && <p>Pain: {stop(icp.pain)}</p>}
      {icp.trigger && <p>Buying trigger: {stop(icp.trigger)}</p>}
      {icp.tam && (
        <p>
          Registry: {n(icp.tam.registry_count)} (
          {icp.tam.registry_source === "companies_house" ? "Companies House" : "Census CBP"}). On
          Maps: {n(icp.tam.treg_count)}
          {icp.tam.gap !== null && <>. Gap: {n(icp.tam.gap)}</>}.
        </p>
      )}
      {icp.campaign && (
        <details>
          <summary>Campaign draft</summary>
          <p>
            Write to: {icp.campaign.title_targets.primary} (else {icp.campaign.title_targets.backup}
            ). Angle: {stop(icp.campaign.angle)}
          </p>
          <ol>
            {icp.campaign.sequence.map((s) => (
              <li key={s.step}>
                Day {s.day}: {s.purpose}.
              </li>
            ))}
          </ol>
          <p className="muted">Cap {icp.campaign.cap} sends once a plan you approve includes it.</p>
        </details>
      )}
      <details>
        <summary>Quotes from the page</summary>
        <ul>
          {icp.evidence.map((q) => (
            <li key={q}>“{q}”</li>
          ))}
        </ul>
      </details>
    </article>
  );
}

export function ResearchPage() {
  const [view, setView] = useState<ResearchView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    setErr(null);
    getJson<ResearchView>("/api/outbound/research").then(setView, (e: Error) => setErr(e.message));
  }, []);
  useEffect(load, [load]);
  const valid = /^https:\/\/[^\s/]+\.[^\s]+$/.test(url.trim());
  const submit = async () => {
    setBusy(true);
    setMsg(null);
    const e = await requestThenDecide({ kind: "icp_research", url: url.trim() });
    setBusy(false);
    if (e) setMsg(`Not queued: ${e}`);
    else {
      setMsg("Approved. It runs on the next scheduled pass.");
      setUrl("");
      load();
    }
  };
  return (
    <section className="map-page research-page">
      <h2>Offer research</h2>
      <p className="muted">
        Give an offer page; Gemini reads it and proposes who would buy it. Only parts quoted from
        the page are kept, and nothing is sent. <a href="#/map">Back to the map</a>
      </p>
      <form
        className="card research-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid && !busy) void submit();
        }}
      >
        <label htmlFor="research-url">Offer page (https)</label>
        <input
          id="research-url"
          type="url"
          inputMode="url"
          placeholder="https://example.com/offer"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <p className="muted">
          At most {view?.limits.max_calls_per_url ?? 5} model calls. Each of up to{" "}
          {view?.limits.max_icps ?? 10} ICPs comes back to you as an idea; only the ones you approve
          get a list. Up to £{(view?.limits.max_cost_gbp ?? 0).toFixed(2)} in all.
        </p>
        <button type="submit" className="btn" disabled={!valid || busy}>
          {busy ? "Asking…" : "Research it"}
        </button>
      </form>
      {msg && (
        <p className="card" role="status">
          {msg}
        </p>
      )}
      {err && (
        <div className="card" role="alert">
          <p className="error">Couldn't load research: {err}</p>
          <button type="button" className="btn" onClick={load}>
            Try again
          </button>
        </div>
      )}
      {!view && !err && <p className="muted">Loading…</p>}
      {view && view.research.length === 0 && (
        <p className="empty" data-testid="research-empty">
          Nothing researched yet.
        </p>
      )}
      {view?.research.map((r) => (
        <section key={r.offer_research_id} className="research-row" data-testid="research-row">
          <h3 className="research-url">{r.url}</h3>
          <p className="muted">
            {r.created_at.slice(0, 10)} · {STATUS[r.status]} {r.calls} call(s), £
            {r.cost_gbp.toFixed(4)}.
          </p>
          {r.summary && <p>{stop(r.summary)}</p>}
          {[...r.proof, ...r.pricing].length > 0 && (
            <ul>
              {[...r.proof, ...r.pricing].map((p) => (
                <li key={p.text}>{stop(p.text)}</li>
              ))}
            </ul>
          )}
          {r.icps.map((i) => (
            <Icp key={i.segment_id} icp={i} />
          ))}
        </section>
      ))}
    </section>
  );
}
