import { Failed, useData } from "./Hub.tsx";

/**
 * Sources (docs/design/mockup/Sources.dc.html; PLAN-ui.md Phases 2–3): the source registry with each
 * source's lane, and "Why?" for one lead (GET /api/trace/:id): the agent's reasons → verified facts →
 * the claims behind them → sources and evidence. Read-only. Lanes are shown in words: Open, Paid (own
 * use) or Licensed; a paid-own-use source is never in an x402 answer or a customer report.
 */

interface Source {
  source_id: string;
  name: string;
  market: string;
  kind: string;
  lane: string;
  health: string;
  connected: boolean;
  connected_at: string | null;
}
interface Trace {
  business_id: string;
  name: string;
  reasons: {
    module: string;
    score: number;
    confidence: number;
    rationale: string | null;
    signals: { signal: string; contribution: number; facts: number }[];
  } | null;
  facts: {
    field: string;
    value: unknown;
    confidence: number;
    status: string;
    lane: string;
    supporting: number;
    conflicting: number;
  }[];
  claims: { count: number; conflicts: number; newest_observed_at: string | null };
  sources: {
    source: string;
    tier: number;
    lane: string;
    claims: number;
    evidence: string | null;
    evidence_kind: "quote" | "record" | null;
  }[];
  note: string | null;
}

export const LANE_WORD: Record<string, string> = {
  open: "Open",
  paid_own_use: "Paid, own use",
  licensed: "Licensed",
};
const show = (v: unknown) =>
  v === null || v === undefined ? "–" : typeof v === "object" ? JSON.stringify(v) : String(v);
const age = (iso: string | null) => {
  if (!iso) return "";
  const d = Math.floor((Date.now() - Date.parse(iso)) / 86_400_000);
  return d <= 0 ? "today" : d === 1 ? "1 day old" : `${d} days old`;
};

export function WhyPage({ id }: { id: string }) {
  const t = useData<Trace>(`/api/trace/${encodeURIComponent(id)}`);
  const d = t.data;
  return (
    <div className="hub" data-testid="why-page">
      <div className="pg-head">
        <a className="pg-back" href="#/sources" aria-label="Back to sources">
          ‹
        </a>
        <h1 className="hub-h pg-title">Why? · {d?.name ?? id}</h1>
      </div>
      {t.err && <Failed what="the trace" err={t.err} retry={t.load} />}
      {!d && !t.err && <p className="muted">Loading…</p>}
      {d && (
        <section className="hub-card pg-trace" data-testid="trace">
          <h2 className="pg-h3">Agent's reasons</h2>
          {d.reasons ? (
            <>
              {d.reasons.rationale && <p className="small">{d.reasons.rationale}</p>}
              {d.reasons.signals.map((s) => (
                <div key={s.signal} className="pg-kv small">
                  <span>{s.signal.replace(/_/g, " ")}</span>
                  <span className="num">
                    +{s.contribution.toFixed(2)} · {s.facts} fact{s.facts === 1 ? "" : "s"}
                  </span>
                </div>
              ))}
              <p className="muted small num">
                Score {d.reasons.score.toFixed(2)} · confidence {d.reasons.confidence.toFixed(2)} ·{" "}
                {d.reasons.module}
              </p>
            </>
          ) : (
            <p className="muted small">No scored reasons for this lead.</p>
          )}

          <h2 className="pg-h3">Verified facts</h2>
          {d.facts.length === 0 ? (
            <p className="muted small">{d.note ?? "No verified facts yet."}</p>
          ) : (
            d.facts.map((f) => (
              <div key={f.field} className="pg-kv small" data-status={f.status}>
                <span>
                  {f.field.replace(/_/g, " ")}: {show(f.value)}
                </span>
                <span className="num">{f.confidence.toFixed(2)}</span>
              </div>
            ))
          )}

          <h2 className="pg-h3">Claims behind them</h2>
          <p className="small num">
            {d.claims.count} claim{d.claims.count === 1 ? "" : "s"} · {d.claims.conflicts} conflict
            {d.claims.conflicts === 1 ? "" : "s"}
            {d.claims.newest_observed_at ? ` · newest ${age(d.claims.newest_observed_at)}` : ""}
          </p>

          <h2 className="pg-h3">Sources and evidence</h2>
          {d.sources.length === 0 && <p className="muted small">No sources.</p>}
          {d.sources.map((s) => (
            <div key={`${s.source}${s.lane}`} className="pg-evidence">
              <div className="small strong">
                {s.source} · tier {s.tier} ·{" "}
                <span className="pg-lane" data-lane={s.lane}>
                  {LANE_WORD[s.lane] ?? s.lane}
                </span>
              </div>
              {s.evidence && s.evidence_kind === "quote" && (
                <blockquote className="small">“{s.evidence}”</blockquote>
              )}
              {s.evidence && s.evidence_kind === "record" && (
                <p className="muted small pg-ref">Record: {s.evidence}</p>
              )}
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

export function SourcesPage() {
  const v = useData<{ sources: Source[] }>("/api/sources");
  return (
    <div className="hub" data-testid="sources-page">
      <h1 className="hub-h pg-title">Sources</h1>
      <section className="hub-card" data-testid="why-hint">
        <h2 className="hub-h">Why?</h2>
        <p className="muted small" style={{ margin: 0 }}>
          Every lead, draft and agent action links to its reasons, the verified facts and claims
          behind them, and their sources. Open one from a company in the CRM or an agent's last
          actions.
        </p>
      </section>
      <section data-testid="source-registry">
        <h2 className="hub-h">Source registry</h2>
        {v.err && <Failed what="the sources" err={v.err} retry={v.load} />}
        {!v.data && !v.err && <p className="muted">Loading sources…</p>}
        {v.data && v.data.sources.length === 0 && (
          <p className="muted small hub-empty">No sources registered yet.</p>
        )}
        <div className="hub-list">
          {v.data?.sources.map((s) => (
            <div key={s.source_id} className="pg-source">
              <div className="hub-agent-head">
                <span className="strong">{s.name}</span>
                <span className="pg-lane small" data-lane={s.lane}>
                  {LANE_WORD[s.lane] ?? s.lane}
                </span>
              </div>
              <div className="muted small">
                {s.market} · {s.kind.replace(/_/g, " ")} ·{" "}
                {s.connected
                  ? `connected, ${s.health}`
                  : "not connected · connects when a plan needs it"}
              </div>
            </div>
          ))}
        </div>
      </section>
      <section className="hub-card" data-testid="vault-link">
        <h2 className="hub-h">Vault</h2>
        <p className="muted small" style={{ margin: "0 0 8px" }}>
          Notes the agents and you wrote, as versions, with where each came from.
        </p>
        <a className="btn" href="#/more/vault">
          Open the vault
        </a>
      </section>
    </div>
  );
}
