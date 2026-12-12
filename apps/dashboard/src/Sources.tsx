import { useCallback, useEffect, useState } from "react";
import { getJson } from "./api.ts";

/**
 * Controls → Sources (go-live, Archie 2026-12-12): every registered data source, and a Connect /
 * Disconnect control with a typed confirmation (the source's id). Connecting approves no spend or send:
 * a paid source still needs its key, pinned tools, the switches and the preflight before anything is
 * bought.
 */
interface SourceRow {
  source_id: string;
  name: string;
  market: string;
  kind: string;
  lane: string;
  health: string;
  connected: boolean;
  connected_at: string | null;
}

const send = async (r: Response) => {
  if (!r.ok) {
    const b = (await r.json().catch(() => ({}))) as { error?: string; detail?: string };
    throw new Error(b.detail ?? b.error ?? `HTTP ${r.status}`);
  }
};
const connect = (id: string) =>
  fetch(`/api/sources/${encodeURIComponent(id)}/connect`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirm: id }),
  }).then(send);
const disconnect = (id: string) =>
  fetch(`/api/sources/${encodeURIComponent(id)}/disconnect`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirm: id }),
  }).then(send);

function SourceControl({ s, onDone }: { s: SourceRow; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const verb = s.connected ? "Disconnect" : "Connect";
  const ok = typed.trim() === s.source_id;
  const inputId = `source-confirm-${s.source_id}`;
  if (!open)
    return (
      <button
        type="button"
        className="btn"
        data-testid={`source-${s.source_id}`}
        onClick={() => setOpen(true)}
      >
        {verb}
      </button>
    );
  return (
    <form
      className="source-confirm"
      data-testid={`source-form-${s.source_id}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (!ok || busy) return;
        setBusy(true);
        setErr(null);
        (s.connected ? disconnect(s.source_id) : connect(s.source_id))
          .then(() => {
            setOpen(false);
            setTyped("");
            onDone();
          })
          .catch((e: Error) => setErr(e.message))
          .finally(() => setBusy(false));
      }}
    >
      <label htmlFor={inputId}>
        {s.connected ? (
          <>
            Disconnecting stops anything new being fetched from <strong>{s.name}</strong>. What it
            already recorded is kept.
          </>
        ) : (
          <>
            Connecting lets <strong>{s.name}</strong> be used. It approves no spend: a paid source
            still needs its key, pinned tools and the switches before anything is bought.
          </>
        )}{" "}
        Type <strong>{s.source_id}</strong> to confirm.
      </label>
      <input
        id={inputId}
        autoComplete="off"
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
      />
      <div className="source-confirm-actions">
        <button type="submit" className="btn primary" disabled={!ok || busy}>
          {busy ? `${verb}ing…` : verb}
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
          Couldn't {verb.toLowerCase()}: {err}
        </p>
      )}
    </form>
  );
}

export function Sources() {
  const [rows, setRows] = useState<SourceRow[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => {
    getJson<{ sources: SourceRow[] }>("/api/sources").then(
      (r) => setRows(r.sources),
      (e: Error) => setErr(e.message),
    );
  }, []);
  useEffect(load, [load]);
  return (
    <section className="sources" data-testid="sources">
      <h2>Sources</h2>
      {err && <p className="error">{err}</p>}
      {rows === null && !err && <p>Loading…</p>}
      {rows?.length === 0 && <p className="empty">No sources registered.</p>}
      <ul className="source-list">
        {rows?.map((s) => (
          <li key={s.source_id} className="source-item">
            <div className="source-head">
              <strong>{s.name}</strong>{" "}
              <span className={`pill ${s.connected ? "on" : "off"}`}>
                {s.connected ? "Connected" : "Not connected"}
              </span>
            </div>
            <small className="muted">
              {s.source_id} · {s.market} · {s.kind} · lane {s.lane}
              {s.health !== "ok" ? ` · ${s.health}` : ""}
            </small>
            <SourceControl s={s} onDone={load} />
          </li>
        ))}
      </ul>
    </section>
  );
}
