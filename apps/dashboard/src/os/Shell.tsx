import { type ReactNode, useCallback, useEffect, useState } from "react";
import { type Controls, type EngineState, engineState, type Health, pillText } from "./engine.ts";
import { MORE, SETTINGS, TABS, type Tab } from "./routes.ts";
import { setShowSimulated, showSimulated, useLive, useShowSimulated } from "./useLive.ts";

/**
 * The dashboard shell, copied from Archie's mockup (PLAN-ui.md Phase 1): the top bar (logo, the
 * decisions bell, the Control icon), the status strip on every page (engine state, health, incidents,
 * "Sample data" only when simulated data is on), the page, the mic button and the five tabs. The engine
 * sheet keeps its controls, each behind a confirm (dry run, pause queue, stop everything).
 */

function useEngine() {
  const [controls, setControls] = useState<Controls | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [healthFailed, setHealthFailed] = useState(false);
  const refresh = useCallback(async () => {
    try {
      const r = await fetch("/api/controls");
      if (r.ok) setControls((await r.json()) as Controls);
    } catch {
      // the pill keeps its last state
    }
    try {
      const r = await fetch("/api/health");
      setHealth((await r.json()) as Health);
      setHealthFailed(!r.ok);
    } catch {
      setHealthFailed(true);
    }
  }, []);
  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 30_000);
    return () => clearInterval(t);
  }, [refresh]);
  return { controls, health, healthFailed, refresh };
}

export function StatusMark({
  status,
  pulse,
  label,
}: {
  status: "live" | "earning" | "needs_you" | "broken" | "dry_run";
  pulse?: boolean;
  label?: string;
}) {
  // The colour never stands alone (approved colour-clash rule): live has a halo, earning a ring, and
  // the rest carry a word.
  return (
    <span
      className="mark"
      data-status={status}
      data-pulse={pulse ? "on" : "off"}
      data-cue={status === "live" ? "halo" : status === "earning" ? "ring" : "tag"}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    />
  );
}

export function StatusTag({
  status,
  children,
}: {
  status: "live" | "earning" | "needs_you" | "broken" | "dry_run";
  children: ReactNode;
}) {
  return (
    <span className="tag" data-status={status} data-cue="tag">
      {children}
    </span>
  );
}

export function EmptyState({
  title,
  text,
  action,
}: {
  title: string;
  text: string;
  /** Every empty state offers a next step, and says what it would cost (missions plan §9). */
  action: { label: string; href: string; cost: string };
}) {
  return (
    <section className="card os-empty" data-empty-state>
      <h3>{title}</h3>
      <p className="muted">{text}</p>
      <a className="btn primary" href={action.href} data-action-cost={action.cost}>
        {action.label}
      </a>
      <p className="cost">Estimated cost: {action.cost}</p>
    </section>
  );
}

export function Sheet({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <div className="sheet" role="dialog" aria-modal="true" aria-label={title}>
        <div className="sheet-row" style={{ borderTop: 0 }}>
          <h2>{title}</h2>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </div>
        {children}
      </div>
    </>
  );
}

interface Confirm {
  title: string;
  text: string;
  label: string;
  danger?: boolean;
  run: () => Promise<void>;
}

function EngineSheet({
  state,
  controls,
  health,
  onClose,
  onChanged,
}: {
  state: EngineState;
  controls: Controls | null;
  health: Health | null;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const simulated = useShowSimulated();
  const post = async (url: string, body: unknown) => {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  };
  const ask = (c: Confirm) => {
    setDone(null);
    setError(null);
    setConfirm(c);
  };
  const run = async () => {
    if (!confirm) return;
    try {
      await confirm.run();
      setDone(`Done. ${confirm.title}.`);
      await onChanged();
    } catch (e) {
      setError(`Didn't work: ${(e as Error).message}. Nothing changed.`);
    }
    setConfirm(null);
  };
  if (confirm)
    return (
      <Sheet title={confirm.title} onClose={() => setConfirm(null)}>
        <p>{confirm.text}</p>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className={`btn ${confirm.danger ? "danger" : "primary"}`}
            onClick={() => void run()}
          >
            {confirm.label}
          </button>
          <button type="button" className="btn" onClick={() => setConfirm(null)}>
            Cancel
          </button>
        </div>
      </Sheet>
    );
  return (
    <Sheet title="Engine" onClose={onClose}>
      {done && <p role="status">{done}</p>}
      {error && (
        <p role="alert" style={{ color: "var(--broken)" }}>
          {error}
        </p>
      )}
      <div className="sheet-row">
        <div>
          <strong>Mode</strong>
          <div className="small muted">
            {state === "live"
              ? "Live: external actions happen."
              : "Dry run: agents work, every send, post and charge is simulated."}
          </div>
        </div>
        <StatusTag status={state === "live" ? "live" : "dry_run"}>
          {state === "live" ? "Live" : "Dry run"}
        </StatusTag>
      </div>
      <div className="sheet-row">
        <div>
          <strong>Go live</strong>
          <div className="small muted">
            Dry run is enforced in this build (rule 9). Going live is a recorded decision at v4
            Phase 4's first real send.
          </div>
        </div>
        <button type="button" className="btn" disabled aria-disabled="true">
          Go live
        </button>
      </div>
      <div className="sheet-row">
        <div>
          <strong>Dry run</strong>
          <div className="small muted">Switch every external action to simulated, now.</div>
        </div>
        <button
          type="button"
          className="btn"
          disabled={!!controls?.kill_global}
          onClick={() =>
            ask({
              title: "Switch to dry run",
              text: "Every send, post and charge becomes simulated straight away. Agents keep working.",
              label: "Switch to dry run",
              run: () => post("/api/controls/kill", { scope: "global", on: true }),
            })
          }
        >
          {controls?.kill_global ? "In dry run" : "Dry run"}
        </button>
      </div>
      <div className="sheet-row">
        <div>
          <strong>{controls?.queue_paused ? "Resume queue" : "Pause queue"}</strong>
          <div className="small muted">
            {controls?.queue_paused
              ? "New work starts again."
              : "No new work starts; work in progress finishes its current step."}
          </div>
        </div>
        <button
          type="button"
          className="btn"
          onClick={() =>
            ask(
              controls?.queue_paused
                ? {
                    title: "Resume the queue",
                    text: "New work starts again, within the caps.",
                    label: "Resume",
                    run: () => post("/api/controls/queue", { paused: false }),
                  }
                : {
                    title: "Pause the queue",
                    text: "No new work starts until you resume it.",
                    label: "Pause queue",
                    run: () => post("/api/controls/queue", { paused: true }),
                  },
            )
          }
        >
          {controls?.queue_paused ? "Resume" : "Pause"}
        </button>
      </div>
      <div className="sheet-row">
        <div>
          <strong>Stop everything</strong>
          <div className="small muted">Pause the queue and switch every external action off.</div>
        </div>
        <button
          type="button"
          className="btn danger"
          onClick={() =>
            ask({
              title: "Stop everything",
              text: "The queue pauses and every external action is switched off, now. You can resume the queue from here; going live again is a decision.",
              label: "Stop everything",
              danger: true,
              run: async () => {
                await post("/api/controls/kill", { scope: "global", on: true });
                await post("/api/controls/queue", { paused: true });
              },
            })
          }
        >
          Stop
        </button>
      </div>
      <div className="sheet-row">
        <div>
          <strong>Health</strong>
          <div className="small muted">
            {health
              ? health.status === "ok"
                ? "Databases answering."
                : "A database isn't answering."
              : "Not checked yet."}
          </div>
        </div>
        <StatusTag status={health?.status === "ok" ? "earning" : "broken"}>
          {health?.status === "ok" ? "OK" : "Broken"}
        </StatusTag>
      </div>
      <div className="sheet-row">
        <label htmlFor="sim">
          <strong>Show simulated data</strong>
          <div className="small muted">Off: simulated rows never appear on these screens.</div>
        </label>
        <input
          id="sim"
          type="checkbox"
          checked={simulated}
          style={{ width: 44, height: 44, flex: "none", margin: 0, accentColor: "var(--earning)" }}
          onChange={(e) => setShowSimulated(e.target.checked)}
        />
      </div>
      <p style={{ marginTop: 16 }}>
        <button
          type="button"
          className="btn"
          onClick={() => {
            onClose();
            window.location.hash = "#/control";
          }}
        >
          Control: every setting and the old pages
        </button>
      </p>
    </Sheet>
  );
}

/** The engine's words for the pill (mockup: one or two words). */
export function pillWord(state: EngineState): string {
  switch (state) {
    case "broken":
      return "Broken";
    case "paused":
      return "Paused";
    case "dry_run":
      return "Dry run";
    case "live":
      return "Live";
    default:
      return "Checking";
  }
}

const OPEN_TICKET = "proposed,awaiting_approval,approved,in_progress,blocked";

/** The decisions bell's count and the open incidents, refreshed every minute. */
function useCounts() {
  const [decisions, setDecisions] = useState<number | null>(null);
  const [incidents, setIncidents] = useState<number | null>(null);
  useEffect(() => {
    const load = async () => {
      try {
        const r = await fetch("/api/decisions");
        // Simulated decisions are counted only when simulated data is on (as on the Hub).
        if (r.ok)
          setDecisions(
            ((await r.json()) as { open: { synthetic?: boolean }[] }).open.filter(
              (d) => showSimulated() || !d.synthetic,
            ).length,
          );
      } catch {
        // keep the last count
      }
      try {
        const r = await fetch(`/api/tickets?type=incident&status=${OPEN_TICKET}`);
        if (r.ok) setIncidents(((await r.json()) as { tickets: unknown[] }).tickets.length);
      } catch {
        // keep the last count
      }
    };
    void load();
    const t = setInterval(() => void load(), 60_000);
    return () => clearInterval(t);
  }, []);
  return { decisions, incidents };
}

/** The mockup's line icons: decorative, so hidden from screen readers (each link has a label). */
function Icon({
  size = 22,
  stroke = 1.8,
  children,
}: {
  size?: number;
  stroke?: number;
  children: ReactNode;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export const TAB_ICONS: Record<Tab, ReactNode> = {
  hub: (
    <Icon>
      <path d="M3 11l9-7 9 7v9H3z" />
    </Icon>
  ),
  agents: (
    <Icon>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21c1-4 4-6 8-6s7 2 8 6" />
    </Icon>
  ),
  crm: (
    <Icon>
      <path d="M3 5h18l-7 8v6l-4 2v-8z" />
    </Icon>
  ),
  money: (
    <Icon>
      <rect x="3" y="6" width="18" height="13" rx="2" />
      <path d="M3 10h18" />
    </Icon>
  ),
  sources: (
    <Icon>
      <ellipse cx="12" cy="6" rx="8" ry="3" />
      <path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" />
    </Icon>
  ),
};

export function Shell({
  tab,
  sheetOpen,
  onSheet,
  children,
}: {
  tab: Tab | null;
  sheetOpen: boolean;
  onSheet: (open: boolean) => void;
  children: ReactNode;
}) {
  const engine = useEngine();
  const simulated = useShowSimulated();
  const live = useLive({ synthetic: simulated });
  const counts = useCounts();
  const state = engineState(engine);
  const healthy = engine.health?.status === "ok" && !engine.healthFailed;
  const n = counts.decisions;
  return (
    <div className="os">
      <header className="os-top">
        <a className="os-brand" href="#/" aria-label="Agent Engine: Hub">
          <span className="os-logo" aria-hidden="true">
            AE
          </span>
          <h1>Agent Engine</h1>
        </a>
        <div className="os-top-actions">
          <a
            className="os-icon"
            href="#/more/home?tab=queue"
            aria-label={`Decisions, ${n ?? 0} waiting`}
            data-testid="decisions-bell"
          >
            <Icon>
              <path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8" />
              <path d="M10.3 21a1.9 1.9 0 0 0 3.4 0" />
            </Icon>
            {n !== null && n > 0 && (
              <span className="os-badge num" aria-hidden="true">
                {n > 99 ? "99+" : n}
              </span>
            )}
          </a>
          <a className="os-icon" href="#/control" aria-label="Control: every layer">
            <Icon>
              <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
              <circle cx="16" cy="7" r="2" />
              <circle cx="10" cy="17" r="2" />
            </Icon>
          </a>
        </div>
      </header>
      <div
        className="os-strip"
        data-dry-run-banner={state === "dry_run" ? "on" : "off"}
        data-testid="status-strip"
      >
        <button
          type="button"
          className="pill"
          data-state={state}
          data-transport={live.transport}
          aria-haspopup="dialog"
          aria-label={`Engine: ${pillText(state, live.agentsWorking)}. Open the engine controls.`}
          title={
            state === "dry_run"
              ? "Dry run: agents work, every send, post and charge is simulated."
              : undefined
          }
          onClick={() => onSheet(true)}
        >
          {state === "broken" ? (
            <StatusMark status="broken" />
          ) : state === "paused" ? (
            <StatusMark status="needs_you" />
          ) : (live.agentsWorking ?? 0) > 0 ? (
            <StatusMark status="live" pulse />
          ) : (
            <StatusMark status="dry_run" />
          )}
          <span data-pill-text>{pillWord(state)}</span>
        </button>
        <span className="os-health" data-health={healthy ? "ok" : "broken"}>
          <span className="os-dot" aria-hidden="true" />
          {engine.health ? (healthy ? "Healthy" : "Something's broken") : "Checking"}
        </span>
        <span className="num">
          {counts.incidents === null
            ? "Incidents: checking"
            : `${counts.incidents} incident${counts.incidents === 1 ? "" : "s"}`}
        </span>
        <span className="os-strip-end num" data-agents-working={live.agentsWorking ?? 0}>
          {simulated ? (
            <span className="os-sample" data-testid="sample-data">
              Sample data
            </span>
          ) : (
            <span className="muted os-strip-note">
              {state === "dry_run" ? "Every send, post and charge is simulated" : ""}
            </span>
          )}
        </span>
      </div>
      <main className="app os-main">{children}</main>
      <a className="os-fab" href="#/dictation" aria-label="Dictate a direction">
        <Icon size={24} stroke={2}>
          <rect x="9" y="3" width="6" height="11" rx="3" />
          <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
        </Icon>
      </a>
      <nav className="os-bottom" aria-label="Main">
        {TABS.map((t) => (
          <a key={t.tab} href={`#${t.path}`} aria-current={tab === t.tab ? "page" : undefined}>
            {TAB_ICONS[t.tab]}
            {t.label}
          </a>
        ))}
      </nav>
      {sheetOpen && (
        <EngineSheet
          state={state}
          controls={engine.controls}
          health={engine.health}
          onClose={() => onSheet(false)}
          onChanged={engine.refresh}
        />
      )}
    </div>
  );
}

/** A screen whose controls are frozen (Phases 4–7 wait for the first 50 real sends). */
export function PlaceholderPage({
  title,
  coming,
  links,
}: {
  title: string;
  coming: string;
  links: { label: string; href: string }[];
}) {
  return (
    <section className="placeholder">
      <h2>{title}</h2>
      <p className="muted">{coming}</p>
      <EmptyState
        title="Meanwhile"
        text="Everything that will live here is already reachable."
        action={{
          label: links[0]?.label ?? "Open",
          href: links[0]?.href ?? "#/",
          cost: "£0 (opens a page)",
        }}
      />
      {links.slice(1).map((l) => (
        <p key={l.href}>
          <a className="btn" href={l.href}>
            {l.label}
          </a>
        </p>
      ))}
    </section>
  );
}

function PageList({
  label,
  pages,
}: {
  label: string;
  pages: { path: string; label: string; what: string }[];
}) {
  return (
    <nav className="sheet-list card" aria-label={label}>
      {pages.map((m) => (
        <a key={m.path} href={`#${m.path}`}>
          <span>
            {m.label}
            <span className="small muted" style={{ display: "block" }}>
              {m.what}
            </span>
          </span>
          <span aria-hidden="true">›</span>
        </a>
      ))}
    </nav>
  );
}

/** Control › Old pages (/more): kept for one phase, then removed (Archie, 2026-12-19). */
export function MorePage() {
  return (
    <section>
      <p className="small">
        <a href="#/control">‹ Control</a>
      </p>
      <h2>Old pages</h2>
      <p className="muted">
        The old pages, unchanged, for one more phase. Missions, Map and Analytics go after Phase 2,
        once Hub, CRM and Money show what they do.
      </p>
      <PageList label="Old pages" pages={MORE} />
    </section>
  );
}

/**
 * Control (top-bar icon). Phase 4 rebuilds it as the mockup's layers with freezes and a change log;
 * that's frozen until the first 50 real sends (Archie, 2026-12-19), so for now it shows the engine,
 * the settings pages as they are, and the old pages. No new controls.
 */
export function ControlPage({ onEngine }: { onEngine: () => void }) {
  return (
    <section>
      <h2>Control</h2>
      <article className="card">
        <h3>Engine</h3>
        <p className="muted small">
          Dry run, pause the queue, stop everything. Each asks you to confirm first.
        </p>
        <button type="button" className="btn primary" onClick={onEngine}>
          Open the engine controls
        </button>
      </article>
      <h3>Settings</h3>
      <PageList label="Settings" pages={SETTINGS} />
      <article className="card" data-frozen="phase-4">
        <h3>Layers, freezes and the change log</h3>
        <p className="muted small">
          Phase 4 (frozen until the first 50 real sends). Lowering a cap will be instant; raising a
          cap or autonomy, or anything an agent may never change, will open a reviewed change.
        </p>
      </article>
      <h3>Old pages</h3>
      <PageList label="Old pages" pages={MORE} />
    </section>
  );
}

/**
 * Dictation (the mic button). Phase 7, frozen until the first 50 real sends: no recording and no
 * controls yet. It says what it will do and what voice can never do.
 */
export function DictationPage() {
  return (
    <section data-frozen="phase-7">
      <h2>Dictate a direction</h2>
      <p className="muted">
        Arrives in Phase 7 (frozen until the first 50 real sends). Nothing is recorded here yet.
      </p>
      <article className="card">
        <h3>What it will do</h3>
        <p>
          You speak a direction; it becomes a direction ticket an agent works on, with its own
          budget. Any amount of money in it becomes a decision for you to answer.
        </p>
      </article>
      <article className="card">
        <h3>What voice can never do</h3>
        <p>
          Approve anything, or change caps, keys, kill switches or autonomy. Those stay on their own
          screens, behind a confirm.
        </p>
      </article>
    </section>
  );
}
