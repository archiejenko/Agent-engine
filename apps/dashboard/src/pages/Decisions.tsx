import { useShowSimulated } from "../os/useLive.ts";
import { closedWord } from "./decision-words.ts";
import { DecisionCardHub, Failed, type NeedsYouView, typeLabel, useData } from "./Hub.tsx";

/**
 * Decisions (docs/design/mockup/Decisions.dc.html; PLAN-ui.md Phase 2), opened from the bell. Every
 * open decision in the Hub's order (revenue impact, money at stake, deadline: ranked on the server by
 * GET /api/needs-you), one card each, then what was answered recently. `?only=<group>` lists one
 * grouped kind (the Hub's "3 data checks · review"). Ids never show: summaries come with names. Every answer goes through
 * POST /api/decisions/:id/decide, the one recorded path (rule 18). A defaulted decision says
 * "defaulted", never that Archie approved it (rule 19). On a wide screen the answered list is a
 * right-hand panel.
 */

interface Closed {
  id: string;
  type: string;
  summary: string;
  status: string;
  chosen_option: string | null;
  options: { key: string; label: string }[];
  decided_by: string | null;
  decided_at: string | null;
  channel: "dashboard" | "telegram" | null;
  synthetic: boolean;
}

const when = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString("en-GB", {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "UTC",
      })
    : "";

export function DecisionsPage({ route = "/decisions" }: { route?: string }) {
  const sim = useShowSimulated();
  const only = new URLSearchParams(route.split("?")[1] ?? "").get("only");
  const params = new URLSearchParams(only ? { only } : { group: "0" });
  if (sim) params.set("synthetic", "1");
  const v = useData<NeedsYouView & { recent: Closed[] }>(`/api/needs-you?${params.toString()}`);
  const open = (v.data?.items ?? []).flatMap((x) => (x.kind === "decision" ? [x] : []));
  const recent = v.data?.recent ?? [];
  return (
    <div className="hub" data-testid="decisions-page">
      <div className="hub-row">
        <h1 className="hub-h pg-title">
          {v.data?.group ? `Decisions · ${v.data.group.many}` : "Decisions"}
        </h1>
        {v.data && <span className="small strong num">{open.length} waiting</span>}
      </div>
      {v.err && <Failed what="the decisions" err={v.err} retry={v.load} />}
      {!v.data && !v.err && <p className="muted">Loading decisions…</p>}
      {v.data && (
        <div className="pg-split" data-has-detail="1">
          <div className="pg-split-main hub-stack" data-testid="decisions-open">
            {open.length === 0 ? (
              <p className="muted small hub-empty">Nothing needs you. New decisions land here.</p>
            ) : (
              open.map((x, i) => (
                <DecisionCardHub
                  key={x.decision.id}
                  d={x.decision}
                  first={i === 0}
                  hot={x.hot}
                  onDone={() => void v.load()}
                />
              ))
            )}
            {only && (
              <a className="small strong" href="#/decisions">
                All decisions
              </a>
            )}
          </div>
          <aside className="pg-split-side" data-testid="decisions-answered">
            <section className="hub-card">
              <h2 className="hub-h">Answered recently</h2>
              {recent.length === 0 ? (
                <p className="muted small">Nothing answered yet.</p>
              ) : (
                <ul className="pg-timeline">
                  {recent.map((d) => (
                    <li key={d.id} className="small" data-status={d.status}>
                      <span className="strong">{typeLabel(d.type)}</span> · {d.summary}
                      <div className="muted">
                        {closedWord(d)} · <span className="num">{when(d.decided_at)}</span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <p className="muted small" style={{ margin: "8px 0 0" }}>
                <a href="#/more/home?tab=queue">The full queue (old page)</a>
              </p>
            </section>
          </aside>
        </div>
      )}
    </div>
  );
}
