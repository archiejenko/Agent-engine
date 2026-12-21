import { useShowSimulated } from "../os/useLive.ts";
import { Failed, type HubAgent, modelName, money2, STATE_WORD, useData } from "./Hub.tsx";

/**
 * Agents (docs/design/mockup/Agent.dc.html; PLAN-ui.md Phases 2–3). The list, and one agent's page:
 * spend against its cap, its model, its playbooks and its last actions with their reasons. Read-only:
 * switching a model (Phase 5) and changing playbooks (Phase 4) are frozen until the first 50 real
 * sends, so this page shows them with no controls. Every number comes from /api/agents.
 */

interface Playbook {
  playbook: string;
  autonomy: string;
  stopped: boolean;
}
interface AgentRow extends HubAgent {
  purpose: string;
  spend_7d_gbp: number;
  playbooks: Playbook[];
}
interface AgentsView {
  caps_assumed: boolean;
  acting: number;
  agents: AgentRow[];
}
interface ActionLine {
  at: string;
  action: string;
  phase: "end" | "fail";
  reasons: string[];
  cost_gbp: number;
  business_id: string | null;
  dry_run: boolean;
}
interface AgentDetail extends AgentRow {
  cost_per_action_gbp: number | null;
  actions_today: number;
  actions: ActionLine[];
}

const time = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  });

export function AgentsPage() {
  const sim = useShowSimulated();
  const v = useData<AgentsView>(`/api/agents${sim ? "?synthetic=1" : ""}`);
  return (
    <div className="hub" data-testid="agents-page">
      <div className="hub-row">
        <h1 className="hub-h pg-title">Agents</h1>
        {v.data && <span className="small strong">{v.data.acting} acting now</span>}
      </div>
      {v.err && <Failed what="the agents" err={v.err} retry={v.load} />}
      {!v.data && !v.err && <p className="muted">Loading the agents…</p>}
      {v.data && (
        <div className="hub-list">
          {v.data.agents.map((a) => (
            <a
              key={a.id}
              className="hub-agent pg-agent"
              data-state={a.state}
              href={`#/agents/${a.id}`}
            >
              <span className="hub-agent-dot" aria-hidden="true" />
              <div className="hub-agent-body">
                <div className="hub-agent-head">
                  <span className="strong">{a.title}</span>
                  <span className="small strong hub-agent-state">{STATE_WORD[a.state]}</span>
                </div>
                <div className="muted small">{a.line}</div>
                <div className="muted small num">
                  {money2(a.spent_today_gbp)} of {money2(a.daily_cap_gbp)} today
                  {a.cap_assumed ? " (cap assumed)" : ""} · {money2(a.spend_7d_gbp)} in 7 days
                  {a.model ? ` · ${modelName(a.model)}` : " · no model"}
                </div>
              </div>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

export function AgentPage({ id }: { id: string }) {
  const sim = useShowSimulated();
  const v = useData<AgentDetail>(
    `/api/agents/${encodeURIComponent(id)}${sim ? "?synthetic=1" : ""}`,
  );
  const a = v.data;
  return (
    <div className="hub" data-testid="agent-page">
      <div className="pg-head">
        <a className="pg-back" href="#/agents" aria-label="Back to agents">
          ‹
        </a>
        <div className="pg-head-body">
          <h1 className="hub-h pg-title">{a?.title ?? "Agent"}</h1>
          {a && <div className="muted small">{a.purpose}</div>}
        </div>
        {a && (
          <span className="pg-state small strong" data-state={a.state}>
            {STATE_WORD[a.state]}
          </span>
        )}
      </div>
      {v.err && <Failed what="this agent" err={v.err} retry={v.load} />}
      {!a && !v.err && <p className="muted">Loading…</p>}
      {a && (
        <>
          <section className="hub-tiles3" data-testid="agent-tiles">
            <div className="hub-source">
              <div className="hub-label">Today</div>
              <div className="num hub-tile">{money2(a.spent_today_gbp)}</div>
              <div className="num hub-label">
                of {money2(a.daily_cap_gbp)} cap{a.cap_assumed ? " (assumed)" : ""}
              </div>
            </div>
            <div className="hub-source">
              <div className="hub-label">Cost per action</div>
              <div className="num hub-tile">
                {a.cost_per_action_gbp === null ? "–" : `£${a.cost_per_action_gbp}`}
              </div>
              <div className="num hub-label">{a.actions_today} finished today</div>
            </div>
            <div className="hub-source">
              <div className="hub-label">7 days</div>
              <div className="num hub-tile">{money2(a.spend_7d_gbp)}</div>
              <div className="hub-label">real spend</div>
            </div>
          </section>

          <section className="hub-card" data-testid="agent-model" data-frozen="phase-5">
            <div className="hub-row">
              <h2 className="hub-h">Model</h2>
              <span className="muted small">Switching: Phase 5, frozen</span>
            </div>
            <p className="strong" style={{ margin: "0 0 4px" }}>
              {a.model ? modelName(a.model) : "No model (deterministic)"}
            </p>
            <p className="muted small" style={{ margin: 0 }}>
              Comparing and switching models arrives with the model harness, after the first 50 real
              sends. A switch will always be your recorded decision.
            </p>
          </section>

          <section data-testid="agent-actions">
            <h2 className="hub-h">Last actions</h2>
            {a.actions.length === 0 ? (
              <p className="muted small hub-empty">No finished actions yet.</p>
            ) : (
              <div className="hub-list">
                {a.actions.map((x) => (
                  <div key={`${x.at}${x.action}`} className="pg-line" data-phase={x.phase}>
                    <div className="hub-agent-head">
                      <span>
                        {x.phase === "fail" ? "Failed: " : ""}
                        {x.action}
                      </span>
                      <span className="num muted small">{time(x.at)}</span>
                    </div>
                    <div className="muted small">
                      {[
                        ...x.reasons,
                        x.cost_gbp > 0 ? `£${x.cost_gbp}` : null,
                        x.dry_run ? "simulated" : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                    {x.business_id && (
                      <a
                        className="small strong"
                        href={`#/sources/why/${encodeURIComponent(x.business_id)}`}
                      >
                        Why?
                      </a>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="hub-card" data-testid="agent-playbooks" data-frozen="phase-4">
            <div className="hub-row">
              <h2 className="hub-h">Playbooks</h2>
              <span className="muted small">Editing: Phase 4, frozen</span>
            </div>
            {a.playbooks.length === 0 ? (
              <p className="muted small">No playbooks.</p>
            ) : (
              a.playbooks.map((p) => (
                <div key={p.playbook} className="pg-kv">
                  <span>
                    {p.playbook} · {p.autonomy}
                  </span>
                  <span className="small strong" data-on={p.stopped ? "0" : "1"}>
                    {p.stopped ? "Stopped" : "On"}
                  </span>
                </div>
              ))
            )}
            <p className="muted small" style={{ margin: "8px 0 0" }}>
              Stop a playbook from the engine controls (the status pill) or Control.
            </p>
          </section>
        </>
      )}
    </div>
  );
}
