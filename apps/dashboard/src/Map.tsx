import { useCallback, useEffect, useState } from "react";
import { getJson } from "./api.ts";
import { KindBadge, money } from "./kit/format.tsx";
import { EmptyState, Sheet } from "./os/Shell.tsx";

/**
 * The Market Map (outbound Phase 2, PLAN-outbound.md §3.5): Maps category × place, coloured by an offer's
 * expected margin, a signal's density or lead burn. Every number and colour strength comes from the API
 * (/api/map/cells); this page only formats. Expected margins are ASSUMED until outcomes exist.
 */

type OfferId = "web_build" | "marketing" | "video" | "reputation" | "sales_systems";
interface CellSummary {
  cell_id: string;
  market: "UK" | "US";
  region_code: string;
  region_name: string;
  maps_category: string;
  registry_count: number | null;
  registry_source: string | null;
  treg_rows: number | null;
  treg_with_email: number | null;
  coverage: number | null;
  no_website_share: number | null;
  low_rating_share: number | null;
  ch_match_rate: number | null;
  best_offer: { offer_id: OfferId; margin_gbp: number; assumed: boolean } | null;
  mapped_at: string | null;
  cost_gbp: number;
  allocated: number;
  heat: {
    offer: Partial<Record<OfferId, number>>;
    no_website: number;
    low_rating: number;
    burn: number;
  };
}
interface MapView {
  cells: CellSummary[];
  regions: { market: "UK" | "US"; region_code: string; region_name: string }[];
  categories: string[];
  offers: { offer_id: OfferId; label: string; ready: boolean }[];
  budget: { budget_gbp: number; spent_gbp: number; in_flight_gbp: number; left_gbp: number };
  mapped_cells: number;
  assumed: boolean;
}
interface CellDetail {
  cell: CellSummary & {
    registry_as_of: string | null;
    densities: Record<string, { share: number; n: number }>;
    corporate_share: number | null;
    sole_trader_share: number | null;
    free_mail_share: number | null;
  };
  margins: {
    offer_id: OfferId;
    fit: number;
    margin_gbp: number;
    ready: boolean;
    assumed: boolean;
  }[];
  burn: {
    mapped: number;
    approved: number;
    contacted: number;
    cooling_down: number;
    opted_out: number;
    never_contacted: number;
  };
  runs: {
    run_id: string;
    status: string;
    cost_gbp: number;
    rows: number;
    with_email: number;
    started_at: string;
    error: string | null;
  }[];
  assumed: boolean;
}

type ColourBy = `offer:${OfferId}` | "no_website" | "low_rating" | "burn";

const pct = new Intl.NumberFormat("en-GB", { style: "percent", maximumFractionDigits: 0 });
const share = (v: number | null | undefined) =>
  v === null || v === undefined ? "–" : pct.format(v);
const count = (v: number | null | undefined) => (v === null || v === undefined ? "–" : String(v));

function intensity(c: CellSummary, by: ColourBy): number {
  if (by.startsWith("offer:")) return c.heat.offer[by.slice(6) as OfferId] ?? 0;
  return c.heat[by as "no_website" | "low_rating" | "burn"];
}

const DENSITY_LABEL: Record<string, string> = {
  no_website: "No website",
  rating_lt_4: "Rating under 4.0",
  rating_4_45: "Rating 4.0–4.5",
  rating_gte_45: "Rating 4.5+",
  reviews_lt_10: "Under 10 reviews",
  reviews_10_50: "10–50 reviews",
  reviews_gt_50: "Over 50 reviews",
};

function CellSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const [d, setD] = useState<CellDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    getJson<CellDetail>(`/api/map/cells/${encodeURIComponent(id)}`)
      .then(setD)
      .catch((e: Error) => setErr(e.message));
  }, [id]);
  const c = d?.cell;
  return (
    <Sheet title={c ? `${c.maps_category} · ${c.region_name}` : "Cell"} onClose={onClose}>
      {err && <p className="error">Couldn't load this cell: {err}</p>}
      {!d && !err && <p className="muted">Loading…</p>}
      {c && d && (
        <div className="map-sheet">
          <section>
            <h3>Registry vs Maps</h3>
            <dl className="map-dl">
              <dt>
                Registered ({c.registry_source === "census_cbp" ? "Census CBP" : "Companies House"})
              </dt>
              <dd>{count(c.registry_count)}</dd>
              <dt>On Google Maps</dt>
              <dd>{count(c.treg_rows)}</dd>
              <dt>With an email</dt>
              <dd>{count(c.treg_with_email)}</dd>
              <dt>Coverage</dt>
              <dd>{share(c.coverage)}</dd>
              {c.market === "UK" && (
                <>
                  <dt>Matched to Companies House</dt>
                  <dd>{share(c.ch_match_rate)}</dd>
                  <dt>Not matched (likely sole traders: letters only)</dt>
                  <dd>{share(c.sole_trader_share)}</dd>
                </>
              )}
              <dt>Free-mail addresses (dropped)</dt>
              <dd>{share(c.free_mail_share)}</dd>
            </dl>
          </section>
          <section>
            <h3>Signals</h3>
            <dl className="map-dl">
              {Object.entries(c.densities).map(([k, v]) => (
                <div key={k} className="map-dl-row">
                  <dt>{DENSITY_LABEL[k] ?? k}</dt>
                  <dd>
                    {share(v.share)} <span className="muted">of {v.n}</span>
                  </dd>
                </div>
              ))}
            </dl>
          </section>
          <section>
            <h3>
              Offer fit and expected margin <KindBadge kind={d.assumed ? "assumed" : "estimated"} />
            </h3>
            <table className="map-offers">
              <thead>
                <tr>
                  <th scope="col">Offer</th>
                  <th scope="col">Fit</th>
                  <th scope="col">Margin</th>
                </tr>
              </thead>
              <tbody>
                {d.margins.map((m) => (
                  <tr key={m.offer_id}>
                    <th scope="row">
                      {m.offer_id.replace("_", " ")}
                      {!m.ready && <span className="muted small"> (not sellable yet)</span>}
                    </th>
                    <td>{m.fit}</td>
                    <td>{money(m.margin_gbp)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="muted small">
              Fit: businesses here showing the offer's signals. Margin uses assumed reply and close
              rates until real outcomes exist.
            </p>
          </section>
          <section>
            <h3>Lead burn</h3>
            <dl className="map-dl">
              <dt>Mapped</dt>
              <dd>{d.burn.mapped}</dd>
              <dt>Approved for a campaign</dt>
              <dd>{d.burn.approved}</dd>
              <dt>Contacted</dt>
              <dd>{d.burn.contacted}</dd>
              <dt>Cooling down</dt>
              <dd>{d.burn.cooling_down}</dd>
              <dt>Opted out</dt>
              <dd>{d.burn.opted_out}</dd>
              <dt>Never contacted</dt>
              <dd>{d.burn.never_contacted}</dd>
            </dl>
          </section>
          <section>
            <h3>Mapping runs</h3>
            {d.runs.length === 0 ? (
              <p className="muted">Not mapped yet.</p>
            ) : (
              <ul className="map-runs">
                {d.runs.map((r) => (
                  <li key={r.run_id}>
                    {r.started_at.slice(0, 10)} · {r.status} · {r.rows} rows · {money(r.cost_gbp)}
                    {r.error && <span className="muted small"> · {r.error}</span>}
                  </li>
                ))}
              </ul>
            )}
            <p className="muted small">Spent on this cell so far: {money(c.cost_gbp)}</p>
          </section>
        </div>
      )}
    </Sheet>
  );
}

interface Preflight {
  active: boolean;
  pass: boolean;
  checks: { id: string; label: string; pass: boolean; required: boolean; detail: string }[];
  cells: {
    rank: number;
    cell_id: string;
    market: "UK" | "US";
    region_name: string;
    maps_category: string;
    status: string;
    label: string;
    ch_companies: number | null;
    max_cost_gbp: number;
  }[];
  budget: { approved_gbp: number; configured_gbp: number; per_cell_gbp: number };
  tier: {
    playbook: string;
    current: string;
    temporary: string;
    expiry: { until_phase: string; by_date: string } | null;
  };
}

/**
 * Outbound Phase 8 preflight (Archie, 2026-12-07): the checks the mapper runs before it spends, and the
 * approved cells in priority order. Read-only: every figure comes from /api/map/preflight.
 */
/** The exact phrase the server requires before it records Phase 8's end. */
const END_PHRASE = "end phase 8";

/**
 * "End Phase 8" (Archie, 2026-12-08): a typed confirmation, then the existing route. Recording the end only
 * makes things safer: the preflight stops gating and market_map's temporary tier goes back to S0.
 */
function EndPhase8({ onEnded }: { onEnded: () => void }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ok = typed.trim().toLowerCase() === END_PHRASE;
  const submit = () => {
    setBusy(true);
    setErr(null);
    fetch("/api/map/phase8/end", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: END_PHRASE }),
    })
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json()).error ?? `HTTP ${r.status}`);
        onEnded();
      })
      .catch((e: Error) => setErr(e.message))
      .finally(() => setBusy(false));
  };
  if (!open)
    return (
      <button type="button" className="btn" data-testid="end-phase8" onClick={() => setOpen(true)}>
        End Phase 8
      </button>
    );
  return (
    <form
      className="phase8-end"
      data-testid="end-phase8-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok && !busy) submit();
      }}
    >
      <label htmlFor="end-phase8-confirm">
        This ends Phase 8 and, in the same step, <strong>turns market_map's kill switch ON</strong>{" "}
        and <strong>cancels any mapping job still running</strong> (what it recorded is kept; it is
        never resumed). Mapping stops, even with budget left. Switching market_map back on doesn't
        restart it: new mapping only runs from a newly approved plan. Mapping's daily cap also goes
        back to S0. Type <strong>{END_PHRASE}</strong> to confirm.
      </label>
      <input
        id="end-phase8-confirm"
        autoComplete="off"
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
      />
      <div className="phase8-end-actions">
        <button type="submit" className="btn primary" disabled={!ok || busy}>
          {busy ? "Ending…" : "End Phase 8"}
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => {
            setOpen(false);
            setTyped("");
          }}
        >
          Cancel
        </button>
      </div>
      {err && (
        <p className="error" role="alert">
          Couldn't end Phase 8: {err}
        </p>
      )}
    </form>
  );
}

function Phase8Preflight() {
  const [p, setP] = useState<Preflight | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [ended, setEnded] = useState(false);
  const load = useCallback(() => {
    getJson<Preflight>("/api/map/preflight")
      .then(setP)
      .catch((e: Error) => setErr(e.message));
  }, []);
  useEffect(load, [load]);
  if (ended && !p?.active)
    return (
      <div className="card" role="status" data-testid="phase8-ended">
        Phase 8 ended. market_map's kill switch is ON (mapping stopped) and its daily cap is back to
        S0.
      </div>
    );
  if (err)
    return (
      <div className="card" role="alert">
        <p className="error">Couldn't load the Phase 8 preflight: {err}</p>
      </div>
    );
  if (!p?.active) return null;
  const failing = p.checks.filter((c) => c.required && !c.pass).length;
  return (
    <div className="card phase8" data-testid="phase8-preflight">
      <h3>
        Phase 8 preflight:{" "}
        {p.pass ? (
          <span className="ok">all checks pass</span>
        ) : (
          <span className="error">
            {failing} check{failing === 1 ? "" : "s"} failing, nothing is spent
          </span>
        )}
      </h3>
      <p className="muted">
        {p.cells.length} approved cells, {money(p.budget.approved_gbp)} budget,{" "}
        {money(p.budget.per_cell_gbp)} cap per cell. Mapping tier {p.tier.current}
        {p.tier.expiry
          ? ` until Phase 8 ends (by ${p.tier.expiry.by_date.slice(0, 10)} at the latest)`
          : p.tier.current === "S0"
            ? ` (the ${p.tier.temporary} raise for Phase 8 is a card in Needs you)`
            : ""}
        .
      </p>
      <ul className="checks">
        {p.checks.map((c) => (
          <li key={c.id} className={c.pass ? "ok" : c.required ? "error" : "muted"}>
            <span aria-hidden="true">{c.pass ? "✓" : c.required ? "✗" : "–"}</span> {c.label}
            <span className="muted"> · {c.detail}</span>
          </li>
        ))}
      </ul>
      <ol className="phase8-cells">
        {p.cells.map((c) => (
          <li key={c.cell_id} data-status={c.status}>
            <span>
              {c.maps_category}, {c.region_name} ({c.market})
            </span>{" "}
            <span className={c.status === "waiting_ch_data" ? "badge warn" : "badge"}>
              {c.label}
            </span>
          </li>
        ))}
      </ol>
      <EndPhase8
        onEnded={() => {
          setEnded(true);
          load();
        }}
      />
    </div>
  );
}

export function MarketMap() {
  const [market, setMarket] = useState<"UK" | "US">("UK");
  const [by, setBy] = useState<ColourBy>("offer:web_build");
  const [view, setView] = useState<MapView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(() => {
    setErr(null);
    getJson<MapView>(`/api/map/cells?market=${market}`)
      .then(setView)
      .catch((e: Error) => setErr(e.message));
  }, [market]);
  useEffect(load, [load]);

  if (err)
    return (
      <section className="map-page">
        <h2>Map</h2>
        <div className="card" role="alert">
          <p className="error">Couldn't load the Market Map: {err}</p>
          <button type="button" className="btn" onClick={load}>
            Try again
          </button>
        </div>
      </section>
    );
  if (!view)
    return (
      <section className="map-page">
        <h2>Map</h2>
        <p className="muted">Loading…</p>
      </section>
    );

  const regions = view.regions.filter((r) => r.market === market);
  const at = (cat: string, region: string) =>
    view.cells.find((c) => c.maps_category === cat && c.region_code === region);
  return (
    <section className="map-page">
      <h2>Map</h2>
      <p className="muted">
        Every Google Maps category in every pilot place. Tap a square for its numbers.{" "}
        <a href="#/map/plan">Outbound plan</a> · <a href="#/map/research">Offer research</a> ·{" "}
        <a href="#/map/queue">Send queue</a>
      </p>
      <div className="map-budget card" data-testid="map-budget">
        <span>
          Mapping budget: <strong>{money(view.budget.spent_gbp)}</strong> spent of{" "}
          {money(view.budget.budget_gbp, { whole: Number.isInteger(view.budget.budget_gbp) })}
        </span>
        <span className="muted">
          {money(view.budget.left_gbp)} left
          {view.budget.in_flight_gbp > 0 &&
            ` · ${money(view.budget.in_flight_gbp)} held by jobs running`}
        </span>
      </div>
      <Phase8Preflight />
      <div className="map-controls">
        <fieldset className="seg">
          <legend className="sr-only">Market</legend>
          {(["UK", "US"] as const).map((m) => (
            <button
              key={m}
              type="button"
              className={`btn${m === market ? " primary" : ""}`}
              aria-pressed={m === market}
              onClick={() => setMarket(m)}
            >
              {m === "UK" ? "Greater Manchester" : "Tampa Bay"}
            </button>
          ))}
        </fieldset>
        <label className="map-colour">
          Colour by{" "}
          <select
            value={by}
            onChange={(e) => setBy(e.target.value as ColourBy)}
            aria-label="Colour by"
          >
            <optgroup label="Offer: expected margin (assumed)">
              {view.offers.map((o) => (
                <option key={o.offer_id} value={`offer:${o.offer_id}`}>
                  {o.label}
                  {o.ready ? "" : " (not sellable yet)"}
                </option>
              ))}
            </optgroup>
            <optgroup label="Signal">
              <option value="no_website">No website</option>
              <option value="low_rating">Rating under 4.0</option>
            </optgroup>
            <optgroup label="Lead burn">
              <option value="burn">Share allocated to campaigns</option>
            </optgroup>
          </select>
        </label>
      </div>
      {view.mapped_cells === 0 && (
        <EmptyState
          title="Nothing mapped yet"
          text={`${view.cells.length === 0 ? "The pilot places and categories appear after the mapper's first scheduled run (free: it only counts the registry)." : "Each square shows how many businesses the registry lists."} Mapping fills in Google Maps numbers once the Maps source is connected and the mapping playbook may spend (each place-and-category costs at most £1.50, inside the ${money(view.budget.budget_gbp, { whole: Number.isInteger(view.budget.budget_gbp) })} budget).`}
          action={{ label: "Open controls", href: "#/more/controls", cost: "£0 (opens a page)" }}
        />
      )}
      {view.cells.length > 0 && (
        <div className="heatmap-wrap map-grid">
          <table className="heatmap">
            <thead>
              <tr>
                <th scope="col">Category</th>
                {regions.map((r) => (
                  <th key={r.region_code} scope="col">
                    {r.region_name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {view.categories.map((cat) => (
                <tr key={cat}>
                  <th scope="row">{cat}</th>
                  {regions.map((r) => {
                    const c = at(cat, r.region_code);
                    if (!c) return <td key={r.region_code} />;
                    const mapped = c.mapped_at !== null;
                    return (
                      <td
                        key={r.region_code}
                        className={`heat${mapped ? "" : " unmapped"}`}
                        style={{ "--i": mapped ? intensity(c, by) : 0 } as React.CSSProperties}
                      >
                        <button
                          type="button"
                          className="map-cell"
                          onClick={() => setOpen(c.cell_id)}
                          aria-label={`${cat} in ${r.region_name}: ${mapped ? `${c.treg_rows} on Maps` : "not mapped"}, ${count(c.registry_count)} registered`}
                        >
                          {mapped ? (
                            count(c.treg_rows)
                          ) : (
                            <span className="muted">{count(c.registry_count)}</span>
                          )}
                        </button>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">
        Number: businesses on Google Maps (grey: registered, not mapped yet). Colour: the choice
        above, stronger is more. <KindBadge kind={view.assumed ? "assumed" : "estimated"} />
      </p>
      {open && <CellSheet id={open} onClose={() => setOpen(null)} />}
    </section>
  );
}
