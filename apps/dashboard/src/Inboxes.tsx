import { useCallback, useEffect, useState } from "react";
import { day, getJson } from "./api.ts";
import { ControlsTabs } from "./Keys.tsx";

/**
 * Controls → Inboxes (v4 Phase 4, additions 1 and 5). Our sending inboxes, each linked to the Smartlead
 * email account with the same address, and each one's effective daily limit (the lower of our warm-up
 * limit and Smartlead's). Also the manual suppression form: it goes through the one suppression
 * function, so a lead already queued at Smartlead is pulled at once.
 */
interface InboxView {
  inbox_id: string;
  domain: string;
  market: "UK" | "US";
  warmup_started_at: string | null;
  health: "warming" | "ok" | "paused";
  account_id: string | null;
  campaign_id: string | null;
  smartlead_daily_limit: number | null;
  effective_daily_limit: number;
  sent_today: number;
}
interface Account {
  id: string;
  from_email: string;
  message_per_day: number;
  daily_sent_count: number;
}

async function send(method: string, path: string, body: unknown) {
  const r = await fetch(path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new Error(String(j.error ?? `HTTP ${r.status}`));
  return j;
}

function AddInbox({ onDone }: { onDone: (m: string) => void }) {
  const [address, setAddress] = useState("");
  const [market, setMarket] = useState<"UK" | "US">("UK");
  const [warm, setWarm] = useState(new Date().toISOString().slice(0, 10));
  return (
    <form
      className="keyform"
      onSubmit={(e) => {
        e.preventDefault();
        send("POST", "/api/inboxes", { address, market, warmup_started_at: warm })
          .then(() => {
            setAddress("");
            onDone(`${address} added. Link it to its Smartlead account below.`);
          })
          .catch((x: Error) => onDone(x.message));
      }}
    >
      <input
        type="email"
        placeholder="inbox address, e.g. archie@mail-example.co.uk"
        aria-label="Inbox address"
        value={address}
        onChange={(e) => setAddress(e.target.value)}
      />
      <select
        aria-label="Market"
        value={market}
        onChange={(e) => setMarket(e.target.value as "UK" | "US")}
      >
        <option>UK</option>
        <option>US</option>
      </select>
      <input
        type="date"
        aria-label="Warm-up started"
        value={warm}
        onChange={(e) => setWarm(e.target.value)}
      />
      <button type="submit" disabled={!address}>
        Add inbox
      </button>
    </form>
  );
}

function Suppress({ onDone }: { onDone: (m: string) => void }) {
  const [what, setWhat] = useState("");
  const [reason, setReason] = useState("");
  const body = () => {
    const v = what.trim();
    if (/^[A-Za-z0-9]{8}$/.test(v)) return { company_number: v };
    if (v.includes("@")) return { email: v };
    return { domain: v };
  };
  return (
    <form
      className="keyform"
      onSubmit={(e) => {
        e.preventDefault();
        send("POST", "/api/suppressions", { ...body(), reason })
          .then((r) => {
            setWhat("");
            setReason("");
            onDone(
              `Suppressed ${(r.keys as string[]).join(", ")}. Queued Smartlead leads pulled: ${r.pulled}.`,
            );
          })
          .catch((x: Error) => onDone(x.message));
      }}
    >
      <input
        placeholder="email, domain or company number"
        aria-label="What to suppress"
        value={what}
        onChange={(e) => setWhat(e.target.value)}
      />
      <input
        placeholder="why (e.g. asked by phone)"
        aria-label="Reason"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <button type="submit" disabled={!what.trim() || !reason.trim()}>
        Suppress
      </button>
    </form>
  );
}

export function Inboxes() {
  const [inboxes, setInboxes] = useState<InboxView[] | null>(null);
  const [connected, setConnected] = useState(false);
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const load = useCallback(() => {
    getJson<{ inboxes: InboxView[]; smartlead_connected: boolean }>("/api/inboxes")
      .then((d) => {
        setInboxes(d.inboxes);
        setConnected(d.smartlead_connected);
      })
      .catch((e: Error) => setMsg(e.message));
  }, []);
  useEffect(load, [load]);
  const fetchAccounts = () =>
    getJson<{ accounts: Account[]; error?: string }>("/api/inboxes/smartlead-accounts")
      .then((d) => {
        setAccounts(d.accounts);
        if (d.error) setMsg(d.error);
      })
      .catch((e: Error) => setMsg(e.message));
  const done = (m: string) => {
    setMsg(m);
    load();
  };
  const link = (inbox: string, account: string) =>
    send("POST", `/api/inboxes/${encodeURIComponent(inbox)}/link`, { account_id: account })
      .then(() => done(`${inbox} linked to Smartlead account ${account}.`))
      .catch((e: Error) => setMsg(e.message));
  return (
    <>
      <ControlsTabs tab="inboxes" />
      <p className="muted">
        Every send goes out through one of these inboxes, under the lower of our warm-up limit and
        Smartlead's. An inbox with no Smartlead account linked sends nothing. Links are written to
        the audit log.
      </p>
      {msg && <p role="status">{msg}</p>}
      <h2>Inboxes</h2>
      {!inboxes ? (
        <p>Loading…</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Inbox</th>
              <th>Market</th>
              <th>Warm-up from</th>
              <th>Health</th>
              <th>Smartlead account</th>
              <th>Limit today (ours vs theirs)</th>
              <th>Sent today</th>
            </tr>
          </thead>
          <tbody>
            {inboxes.length === 0 && (
              <tr>
                <td colSpan={7} className="muted">
                  No inboxes yet.
                </td>
              </tr>
            )}
            {inboxes.map((i) => (
              <tr key={i.inbox_id}>
                <td>{i.inbox_id}</td>
                <td>{i.market}</td>
                <td>{day(i.warmup_started_at)}</td>
                <td>{i.health}</td>
                <td>
                  {i.account_id ?? "not linked"}
                  {accounts && (
                    <select
                      aria-label={`Smartlead account for ${i.inbox_id}`}
                      value=""
                      onChange={(e) => e.target.value && void link(i.inbox_id, e.target.value)}
                    >
                      <option value="">Link to…</option>
                      {accounts
                        .filter((a) => a.from_email.toLowerCase() === i.inbox_id)
                        .map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.from_email} (#{a.id}, {a.message_per_day}/day)
                          </option>
                        ))}
                    </select>
                  )}
                </td>
                <td>
                  {i.effective_daily_limit}
                  {i.smartlead_daily_limit !== null
                    ? ` (Smartlead ${i.smartlead_daily_limit})`
                    : ""}
                </td>
                <td>{i.sent_today}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p>
        {connected ? (
          <button type="button" onClick={() => void fetchAccounts()}>
            Show Smartlead accounts
          </button>
        ) : (
          <span className="muted">
            Save SMARTLEAD_API_KEY in Controls → Keys to see Smartlead's accounts.
          </span>
        )}
      </p>
      <h3>Add an inbox</h3>
      <AddInbox onDone={done} />
      <h2>Suppress</h2>
      <p className="muted">
        Adds to the one suppression list (it only grows). Anything already queued at Smartlead for
        it is pulled straight away.
      </p>
      <Suppress onDone={done} />
    </>
  );
}
