import { useCallback, useEffect, useState } from "react";
import { getJson } from "./api.ts";
import { decideDecision } from "./decide.ts";

/**
 * The outbound plan (outbound Phase 3, PLAN-outbound.md §9). One card, one sub-card per proposed test
 * campaign. Archie can keep or leave out each campaign, narrow it (fewer businesses, fewer places) and
 * then approve or reject the whole card. The answer goes through POST /api/decisions/:id/decide only
 * (rule 18): left-out campaigns as `exclude`, narrowed ones as `edited_text` (PlanEdits JSON). Nothing is
 * allocated, enriched or sent until he approves. Every number here was computed by plan_generate@1.
 */

interface Cell {
  cell_id: string;
  region_name: string;
  maps_category: string;
  eligible: number;
  allocated: number;
  burn_share: number;
  margin_gbp: number;
}
interface Range {
  low: number;
  mid: number;
  high: number;
}
export interface Campaign {
  campaign_id: string;
  market: "UK" | "US";
  offer_id: string;
  origin: string;
  cells: Cell[];
  allocation: number;
  letter_only: number;
  cost: { per_lead_gbp: number; enrichment_gbp: number; send_gbp: number; total_gbp: number };
  expected: { p_paid: number; replies: Range; sales: Range; margin_gbp: number; payback: string };
  capacity: { sends_per_day: number; inboxes_needed: number };
  stage_gate: { sends: number; spend_cap_gbp: number; pass: string; kill: string };
  assumed: boolean;
}
interface Card {
  id: string;
  summary: string;
  options: { key: string; label: string; effect: string }[];
  recommended: string;
  safe_default: string;
  deadline: string;
  money_at_stake_gbp: number;
  money_kind: string;
}
export interface PlanView {
  open: {
    plan_id: string;
    created_at: string;
    campaigns: Campaign[];
    decision: Card | null;
    capacity: Card | null;
  } | null;
  history: {
    plan_id: string;
    status: string;
    created_at: string;
    decided_at: string | null;
    chosen_option: string | null;
    decided_by: string | null;
    campaigns: number;
    businesses: number;
    total_gbp: number;
  }[];
}

interface Edit {
  out: boolean;
  allocation: number;
  drop: string[];
}

const gbp = (n: number) => `£${n.toFixed(2)}`;
const sentence = (t: string) => (/[.!?]$/.test(t.trim()) ? t.trim() : `${t.trim()}.`);
/** Pennies and below (a per-lead cost) keep their precision: £0.0543, not £0.05. */
const unit = (n: number) => (n < 1 ? `£${n.toFixed(4)}` : gbp(n));
/** Expected counts are small fractions on a 200-send test: one decimal is honest enough. */
const range = (r: { low: number; high: number }) => `${r.low.toFixed(1)}–${r.high.toFixed(1)}`;
const MARKET: Record<string, string> = { UK: "Greater Manchester", US: "Tampa Bay" };
const OFFER: Record<string, string> = { web_build: "Website build" };

function due(deadline: string) {
  const h = Math.round((Date.parse(deadline) - Date.now()) / 3_600_000);
  if (h <= 0) return "due now";
  return h < 48 ? `${h} h left` : `${Math.round(h / 24)} days left`;
}

/** The most businesses a campaign can keep once some places are dropped. */
const maxFor = (c: Campaign, drop: string[]) =>
  c.cells.filter((x) => !drop.includes(x.cell_id)).reduce((s, x) => s + x.allocated, 0);

function CampaignCard({
  c,
  edit,
  setEdit,
  busy,
}: {
  c: Campaign;
  edit: Edit;
  setEdit: (e: Edit) => void;
  busy: boolean;
}) {
  const max = maxFor(c, edit.drop);
  return (
    <article
      className={`card plan-campaign${edit.out ? " left-out" : ""}`}
      data-testid="plan-campaign"
      data-campaign={c.campaign_id}
    >
      <header className="plan-campaign-head">
        <b>
          {OFFER[c.offer_id] ?? c.offer_id} · {MARKET[c.market] ?? c.market}
        </b>
        <label className="plan-keep">
          <input
            type="checkbox"
            checked={!edit.out}
            disabled={busy}
            onChange={(e) => setEdit({ ...edit, out: !e.target.checked })}
          />{" "}
          Keep
        </label>
      </header>
      {edit.out ? (
        <p className="muted">
          Left out: none of its {c.allocation} businesses will be touched, and its places aren't
          proposed again for 30 days unless their data changes.
        </p>
      ) : (
        <>
          <dl className="map-dl">
            <div className="map-dl-row">
              <dt>Businesses</dt>
              <dd>{c.allocation}</dd>
            </div>
            <div className="map-dl-row">
              <dt>Cost to enrich, write and send</dt>
              <dd>
                {gbp(c.cost.total_gbp)}{" "}
                <span className="muted small">({unit(c.cost.per_lead_gbp)} each)</span>
              </dd>
            </div>
            <div className="map-dl-row">
              <dt>Replies expected</dt>
              <dd>{range(c.expected.replies)}</dd>
            </div>
            <div className="map-dl-row">
              <dt>Sales expected</dt>
              <dd>{range(c.expected.sales)}</dd>
            </div>
            <div className="map-dl-row">
              <dt>Expected margin</dt>
              <dd>{gbp(c.expected.margin_gbp)}</dd>
            </div>
            <div className="map-dl-row">
              <dt>Sends a day</dt>
              <dd>{c.capacity.sends_per_day}</dd>
            </div>
          </dl>
          {c.assumed && (
            <p className="muted small">
              Assumed: reply, sale and per-lead rates are placeholders until real outcomes exist.
            </p>
          )}
          <p className="small">
            Stage test: {c.stage_gate.sends} sends, spend cap {gbp(c.stage_gate.spend_cap_gbp)}.
            Pass: {sentence(c.stage_gate.pass)} Kill: {sentence(c.stage_gate.kill)}
          </p>
          <fieldset className="plan-cells">
            <legend>Places</legend>
            {c.cells.map((x) => (
              <label key={x.cell_id} className="plan-cell">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={!edit.drop.includes(x.cell_id)}
                  onChange={(e) => {
                    const drop = e.target.checked
                      ? edit.drop.filter((d) => d !== x.cell_id)
                      : [...edit.drop, x.cell_id];
                    setEdit({
                      ...edit,
                      drop,
                      allocation: Math.min(edit.allocation, maxFor(c, drop)),
                    });
                  }}
                />
                <span>
                  {x.region_name} · {x.maps_category}
                  <span className="muted small">
                    {" "}
                    {x.allocated} of {x.eligible} eligible · margin {gbp(x.margin_gbp)} · uses{" "}
                    {Math.round(x.burn_share * 100)}% of the place's mapped businesses
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
          <label className="plan-allocation">
            Businesses to approve (at most {max}){" "}
            <input
              type="number"
              inputMode="numeric"
              min={1}
              max={max}
              disabled={busy || max === 0}
              value={edit.allocation}
              onChange={(e) =>
                setEdit({
                  ...edit,
                  allocation: Math.max(1, Math.min(max, Math.floor(Number(e.target.value) || 1))),
                })
              }
            />
          </label>
        </>
      )}
    </article>
  );
}

/** The answer for /decide: which campaigns are left out and how the kept ones are narrowed. */
export function planAnswer(campaigns: Campaign[], edits: Record<string, Edit>) {
  const exclude = campaigns.filter((c) => edits[c.campaign_id]?.out).map((c) => c.campaign_id);
  const narrowed: Record<string, { allocation?: number; drop_cells?: string[] }> = {};
  for (const c of campaigns) {
    const e = edits[c.campaign_id];
    if (!e || e.out) continue;
    const x: { allocation?: number; drop_cells?: string[] } = {};
    if (e.drop.length) x.drop_cells = e.drop;
    // Only a smaller number than the kept places hold is an edit (dropping a place already narrows).
    if (e.allocation < maxFor(c, e.drop)) x.allocation = e.allocation;
    if (Object.keys(x).length) narrowed[c.campaign_id] = x;
  }
  return {
    exclude,
    edited_text: Object.keys(narrowed).length ? JSON.stringify({ campaigns: narrowed }) : undefined,
    kept: campaigns.length - exclude.length,
    changed: exclude.length > 0 || Object.keys(narrowed).length > 0,
  };
}

/** The plan card with its campaign sub-cards. Used in Needs you and on the plan page. */
export function OutboundPlanCard({
  view,
  onDone,
}: {
  view: NonNullable<PlanView["open"]>;
  onDone: (msg: string) => void;
}) {
  const fresh = () =>
    Object.fromEntries(
      view.campaigns.map((c) => [
        c.campaign_id,
        { out: false, allocation: c.allocation, drop: [] },
      ]),
    ) as Record<string, Edit>;
  const [edits, setEdits] = useState<Record<string, Edit>>(fresh);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const d = view.decision;
  if (!d) return null;
  const a = planAnswer(view.campaigns, edits);
  const safe = d.options.find((o) => o.key === d.safe_default);
  const choose = async (option: string) => {
    setBusy(true);
    setError(null);
    const err = await decideDecision(
      d.id,
      option,
      option === "approve"
        ? {
            ...(a.exclude.length ? { exclude: a.exclude } : {}),
            ...(a.edited_text ? { edited_text: a.edited_text } : {}),
          }
        : {},
    );
    setBusy(false);
    if (err) setError(err);
    else onDone(option === "approve" ? `Approved ${a.kept} campaign(s)` : "Plan rejected");
  };
  return (
    <div className="card decision plan-card" data-testid="plan-card">
      <div className="decision-head">
        <span className="kind">Outbound plan</span>
        <b>{d.summary}</b>
      </div>
      <p className="muted" style={{ margin: "0.2rem 0" }}>
        {gbp(d.money_at_stake_gbp)} at stake ({d.money_kind}) · {due(d.deadline)} · if you don't
        decide: <i>{safe?.label}</i> ({safe?.effect})
      </p>
      {view.capacity && (
        <p className="small plan-capacity" data-testid="plan-capacity">
          Inboxes: {view.capacity.summary}
        </p>
      )}
      {view.campaigns.map((c) => (
        <CampaignCard
          key={c.campaign_id}
          c={c}
          busy={busy}
          edit={edits[c.campaign_id] as Edit}
          setEdit={(e) => setEdits({ ...edits, [c.campaign_id]: e })}
        />
      ))}
      {error && (
        <p className="error" role="alert">
          Not recorded: {error}
        </p>
      )}
      <div className="decision-options">
        <button
          type="button"
          className="primary"
          disabled={busy || a.kept === 0}
          title={d.options.find((o) => o.key === "approve")?.effect}
          onClick={() => choose("approve")}
        >
          {a.kept === 0
            ? "Keep at least one to approve"
            : a.changed
              ? `Approve ${a.kept} as edited`
              : `Approve ${a.kept === 1 ? "the campaign" : `all ${a.kept}`}`}
        </button>
        <button
          type="button"
          disabled={busy}
          title={d.options.find((o) => o.key === "reject")?.effect}
          onClick={() => choose("reject")}
        >
          Reject the plan
        </button>
        {a.changed && (
          <button type="button" disabled={busy} onClick={() => setEdits(fresh())}>
            Undo edits
          </button>
        )}
      </div>
    </div>
  );
}

/** Loads the open plan for a card in the Needs-you queue. */
export function OutboundPlanDecision({ onDone }: { onDone: (msg: string) => void }) {
  const [view, setView] = useState<PlanView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    getJson<PlanView>("/api/outbound/plan").then(setView, (e: Error) => setErr(e.message));
  }, []);
  if (err) return <p className="error">Couldn't load the plan: {err}</p>;
  if (!view) return <p className="muted">Loading the plan…</p>;
  return view.open ? (
    <OutboundPlanCard view={view.open} onDone={onDone} />
  ) : (
    <p className="muted">This plan has been answered.</p>
  );
}

/** #/map/plan: the plan waiting for Archie, and the last few plans. */
export function OutboundPlanPage() {
  const [view, setView] = useState<PlanView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const load = useCallback(() => {
    setErr(null);
    getJson<PlanView>("/api/outbound/plan").then(setView, (e: Error) => setErr(e.message));
  }, []);
  useEffect(load, [load]);
  return (
    <section className="map-page plan-page">
      <h2>Outbound plan</h2>
      <p className="muted">
        Test campaigns proposed from the Market Map. No business is enriched, written to or sent to
        until you approve its campaign. <a href="#/map">Back to the map</a>
      </p>
      {msg && (
        <p className="card" role="status">
          {msg}
        </p>
      )}
      {err && (
        <div className="card" role="alert">
          <p className="error">Couldn't load the plan: {err}</p>
          <button type="button" className="btn" onClick={load}>
            Try again
          </button>
        </div>
      )}
      {!view && !err && <p className="muted">Loading…</p>}
      {view && !view.open && (
        <p className="empty" data-testid="plan-empty">
          No plan is waiting for you. The planner proposes one once mapped places have businesses
          worth a test.
        </p>
      )}
      {view?.open && (
        <OutboundPlanCard
          key={view.open.plan_id}
          view={view.open}
          onDone={(m) => {
            setMsg(m);
            load();
          }}
        />
      )}
      {view && view.history.length > 0 && (
        <section>
          <h3>Recent plans</h3>
          <ul className="plan-history">
            {view.history.map((p) => (
              <li key={p.plan_id}>
                {p.created_at.slice(0, 10)} · {p.campaigns} campaign(s), {p.businesses} businesses,{" "}
                {gbp(p.total_gbp)} ·{" "}
                {p.status === "proposed"
                  ? "waiting for you"
                  : p.status === "defaulted"
                    ? "took its safe default (rejected; not your decision)"
                    : `${p.chosen_option ?? p.status}${p.decided_by ? ` by ${p.decided_by}` : ""}`}
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
