import { type ReactNode, useCallback, useEffect, useState } from "react";
import { type Controls, type EngineState, engineState, type Health, pillText } from "./engine.ts";
import { MORE, TABS, type Tab } from "./routes.ts";
import { setShowSimulated, useLive, useShowSimulated } from "./useLive.ts";

/**
 * The Agent Engine OS shell (missions plan §7): top bar with the engine pill, the page, and the bottom
 * bar. The engine sheet holds the controls (dry run, pause queue, stop everything: each behind a
 * confirm), the health list, the simulated-data setting and More (every old page).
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
      <h3 style={{ marginTop: 16 }}>More</h3>
      <nav className="sheet-list" aria-label="More">
        {MORE.map((m) => (
          <a key={m.path} href={`#${m.path}`} onClick={onClose}>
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
    </Sheet>
  );
}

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
  const state = engineState(engine);
  const acting = (live.agentsWorking ?? 0) > 0;
  return (
    <div className="os">
      <header className="os-top">
        <h1>Agent Engine</h1>
        <button
          type="button"
          className="pill"
          data-state={state}
          data-transport={live.transport}
          aria-haspopup="dialog"
          onClick={() => onSheet(true)}
        >
          {state === "broken" ? (
            <StatusMark status="broken" />
          ) : state === "paused" ? (
            <StatusMark status="needs_you" />
          ) : acting ? (
            <StatusMark status="live" pulse />
          ) : (
            <StatusMark status="dry_run" />
          )}
          <span data-pill-text>{pillText(state, live.agentsWorking)}</span>
        </button>
      </header>
      <main className="app os-main">{children}</main>
      <nav className="os-bottom" aria-label="Main">
        {TABS.map((t) => (
          <a key={t.tab} href={`#${t.path}`} aria-current={tab === t.tab ? "page" : undefined}>
            <span className="os-tab-dot" aria-hidden="true" />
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

/** Map and Agents: later phases. Says what's coming and where that content lives meanwhile. */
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

export function MorePage() {
  return (
    <section>
      <h2>More</h2>
      <p className="muted">
        The old pages, unchanged, until their content moves into Missions, Map and Agents.
      </p>
      <nav className="sheet-list card" aria-label="More pages">
        {MORE.map((m) => (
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
    </section>
  );
}
