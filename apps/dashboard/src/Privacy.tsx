import { useCallback, useEffect, useState } from "react";
import { getJson } from "./api.ts";

/**
 * Controls → Privacy requests (Archie, 2026-12-22): erase one person on request. Minimal, existing styles.
 * The email and name live only in this form's state: they go to the server on each call and are never
 * stored. The record holds keyed hashes. Find is read-only; Erase needs the decision approved first.
 */
interface Finding {
  place: string;
  action: "wipe" | "keep" | "convert";
  count: number;
  reason?: string;
}
interface Request {
  request_id: string;
  received_at: string;
  due_at: string;
  channel: string;
  status: "open" | "approved" | "done" | "cancelled";
  found: Finding[];
  kept: Finding[];
  counts: Record<string, number | string | null>;
  manual: { key: string; label: string; done_at: string | null }[];
  completed_at: string | null;
}

const ACTION: Record<Finding["action"], string> = {
  wipe: "wiped",
  convert: "replaced by its keyed hash",
  keep: "kept",
};

async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j as T;
}

function Findings({ f }: { f: Finding[] }) {
  if (!f.length) return <p className="empty">Nothing held.</p>;
  return (
    <table>
      <thead>
        <tr>
          <th>Where</th>
          <th className="num">Items</th>
          <th>On erase</th>
        </tr>
      </thead>
      <tbody>
        {f.map((x) => (
          <tr key={x.place}>
            <td>{x.place}</td>
            <td className="num">{x.count}</td>
            <td>
              {ACTION[x.action]}
              {x.reason ? ` · ${x.reason}` : ""}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Privacy() {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [company, setCompany] = useState("");
  const [received, setReceived] = useState(new Date().toISOString().slice(0, 10));
  const [channel, setChannel] = useState<"reply" | "email" | "other">("reply");
  const [identity, setIdentity] = useState("");
  const [found, setFound] = useState<Finding[] | null>(null);
  const [pick, setPick] = useState<{ business_id: string; name: string }[] | null>(null);
  const [list, setList] = useState<Request[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    getJson<{ requests: Request[] }>("/api/erasure")
      .then((r) => setList(r.requests))
      .catch((e) => setMsg(String(e.message ?? e)));
  }, []);
  useEffect(load, [load]);

  const person = { email: email || null, name: name || null, company: company || null };
  const act = async (f: () => Promise<void>) => {
    setBusy(true);
    setMsg(null);
    try {
      await f();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h1>Privacy requests</h1>
      <p className="muted">
        Erase one person. Enter their email, or their full name and company. Find changes nothing.
        Opening a request records it (hashes only) and asks you on the Decisions page; once you
        approve, come back, enter the same details and press Erase. Companies House facts are never
        removed.
      </p>
      {msg && (
        <p className="banner off" role="alert">
          {msg}
        </p>
      )}
      <section>
        <h2>Find a person</h2>
        <p>
          <input placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} />{" "}
          <input placeholder="Full name" value={name} onChange={(e) => setName(e.target.value)} />{" "}
          <input
            placeholder="Company number or name"
            value={company}
            onChange={(e) => setCompany(e.target.value)}
          />{" "}
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              act(async () => {
                const r = await post<{ pick: typeof pick; findings: Finding[] }>(
                  "/api/erasure/find",
                  person,
                );
                setPick(r.pick);
                setFound(r.pick ? null : r.findings);
              })
            }
          >
            Find
          </button>
        </p>
        {pick && (
          <p>
            More than one company matches:{" "}
            {pick.map((b) => (
              <button key={b.business_id} type="button" onClick={() => setCompany(b.business_id)}>
                {b.name}
              </button>
            ))}
          </p>
        )}
        {found && <Findings f={found} />}
        {found && (
          <p>
            Received{" "}
            <input type="date" value={received} onChange={(e) => setReceived(e.target.value)} /> by{" "}
            <select value={channel} onChange={(e) => setChannel(e.target.value as typeof channel)}>
              <option value="reply">reply to our email</option>
              <option value="email">email</option>
              <option value="other">other</option>
            </select>{" "}
            <input
              placeholder="How you checked it's them (no names or emails)"
              value={identity}
              onChange={(e) => setIdentity(e.target.value)}
            />{" "}
            <button
              type="button"
              className="primary"
              disabled={busy || identity.trim().length < 3}
              onClick={() =>
                act(async () => {
                  const r = await post<{ request_id: string; due_at: string }>("/api/erasure", {
                    ...person,
                    received_at: received,
                    channel,
                    identity_check: identity,
                  });
                  setMsg(
                    `Request ${r.request_id} opened, due ${r.due_at.slice(0, 10)}. Approve it on Decisions.`,
                  );
                  load();
                })
              }
            >
              Open request
            </button>
          </p>
        )}
      </section>
      <section>
        <h2>Requests</h2>
        {!list.length && <p className="empty">No requests.</p>}
        {list.map((r) => (
          <details
            key={r.request_id}
            open={r.status !== "done"}
            data-testid={`erasure-${r.request_id}`}
          >
            <summary>
              {r.request_id} · received {r.received_at.slice(0, 10)} · due {r.due_at.slice(0, 10)} ·{" "}
              {r.status === "open"
                ? "waiting for your decision"
                : r.status === "approved"
                  ? "approved"
                  : r.status === "done"
                    ? `done ${r.completed_at?.slice(0, 10)}`
                    : r.status}
            </summary>
            <Findings f={r.counts.wiped_at ? r.kept : r.found} />
            {r.status === "approved" && !r.counts.wiped_at && (
              <p>
                Enter the same email, or name and company, above, then{" "}
                <button
                  type="button"
                  className="primary"
                  disabled={busy}
                  onClick={() =>
                    act(async () => {
                      const out = await post<{ left: Finding[]; ch_number: string | null }>(
                        `/api/erasure/${r.request_id}/run`,
                        person,
                      );
                      setMsg(
                        out.left.length
                          ? `Wiped, but ${out.left.length} place(s) still hold data: run it again.`
                          : `Wiped.${out.ch_number ? ` Company number for the laptop cache step: ${out.ch_number}.` : ""}`,
                      );
                      load();
                    })
                  }
                >
                  Erase
                </button>{" "}
                <span className="muted">This can't be undone.</span>
              </p>
            )}
            <ul>
              {r.manual.map((m) => (
                <li key={m.key}>
                  <label>
                    <input
                      type="checkbox"
                      checked={Boolean(m.done_at)}
                      disabled={Boolean(m.done_at) || busy || r.status === "done"}
                      onChange={() =>
                        act(async () => {
                          await post(`/api/erasure/${r.request_id}/tick`, { key: m.key });
                          load();
                        })
                      }
                    />{" "}
                    {m.label}
                    {m.done_at ? ` · done ${m.done_at.slice(0, 10)}` : ""}
                  </label>
                </li>
              ))}
            </ul>
          </details>
        ))}
      </section>
    </>
  );
}
