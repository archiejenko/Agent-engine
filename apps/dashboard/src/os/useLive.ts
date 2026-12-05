import { useEffect, useRef, useState } from "react";

/**
 * The live feed in the browser (missions plan §4): server-sent events from /api/live, falling back to
 * polling /api/live/recent every 30 s whenever the stream fails (EventSource missing, blocked, or
 * erroring). Real events only: nothing here animates unless an agent action arrived.
 */

export interface LiveAction {
  seq: number;
  action_id: string;
  at: string;
  agent: string;
  action: string;
  step: string;
  phase: "start" | "end" | "fail";
  entity_id: string | null;
  mission_id: string | null;
  reasons: { code: string; text: string }[];
  synthetic: boolean;
  dry_run: boolean;
}

export interface LiveState {
  actions: LiveAction[];
  agentsWorking: number | null;
  transport: "sse" | "polling" | "connecting";
  error: string | null;
}

const KEEP = 50;
const SIM_KEY = "ae.showSimulated";

/** The per-device "show simulated data" setting (off unless switched on in the engine sheet). */
export function showSimulated(): boolean {
  try {
    return localStorage.getItem(SIM_KEY) === "1";
  } catch {
    return false;
  }
}
export function setShowSimulated(on: boolean): void {
  try {
    if (on) localStorage.setItem(SIM_KEY, "1");
    else localStorage.removeItem(SIM_KEY);
  } catch {
    // private mode: the setting simply isn't remembered
  }
  window.dispatchEvent(new Event("ae-simulated"));
}

export function useShowSimulated(): boolean {
  const [on, setOn] = useState(showSimulated);
  useEffect(() => {
    const f = () => setOn(showSimulated());
    window.addEventListener("ae-simulated", f);
    return () => window.removeEventListener("ae-simulated", f);
  }, []);
  return on;
}

interface RecentBody {
  cursor: number;
  actions: LiveAction[];
  status: { agents_working: number };
  poll_seconds: number;
}

export function useLive(o: { synthetic?: boolean; pollSeconds?: number } = {}): LiveState {
  const [state, setState] = useState<LiveState>({
    actions: [],
    agentsWorking: null,
    transport: "connecting",
    error: null,
  });
  const cursor = useRef<number | null>(null);
  const sim = o.synthetic ? "&synthetic=1" : "";

  useEffect(() => {
    let stopped = false;
    let es: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const add = (rows: LiveAction[]) =>
      setState((s) => {
        const seen = new Set(s.actions.map((a) => a.seq));
        const merged = [...rows.filter((r) => !seen.has(r.seq)).reverse(), ...s.actions];
        return { ...s, actions: merged.slice(0, KEEP) };
      });

    const poll = async (every: number) => {
      if (stopped) return;
      try {
        const after = cursor.current === null ? "" : `after=${cursor.current}`;
        const r = await fetch(`/api/live/recent?${after}${sim}`);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const body = (await r.json()) as RecentBody;
        cursor.current = body.cursor;
        add(body.actions);
        setState((s) => ({
          ...s,
          agentsWorking: body.status.agents_working,
          transport: "polling",
          error: null,
        }));
      } catch (e) {
        setState((s) => ({ ...s, transport: "polling", error: (e as Error).message }));
      }
      if (!stopped) timer = setTimeout(() => void poll(every), every * 1000);
    };

    const startSse = () => {
      if (typeof EventSource === "undefined") return void poll(o.pollSeconds ?? 30);
      const after = cursor.current === null ? "" : `after=${cursor.current}`;
      es = new EventSource(`/api/live?${after}${sim}`);
      let opened = false;
      let failures = 0;
      es.addEventListener("open", () => {
        opened = true;
        failures = 0;
      });
      es.addEventListener("action", (ev) => {
        const row = JSON.parse((ev as MessageEvent).data) as LiveAction;
        cursor.current = row.seq;
        add([row]);
      });
      es.addEventListener("status", (ev) => {
        const s = JSON.parse((ev as MessageEvent).data) as { agents_working: number };
        setState((x) => ({ ...x, agentsWorking: s.agents_working, transport: "sse", error: null }));
      });
      // The server closes each stream after its window; EventSource reconnects by itself with the
      // last id. But if the stream never opened, was closed for good, or keeps failing (3 in a row),
      // SSE isn't getting through (a proxy, a blocked request): stop it and poll instead.
      es.addEventListener("error", () => {
        if (stopped || !es) return;
        failures++;
        if (!opened || es.readyState === EventSource.CLOSED || failures >= 3) {
          es.close();
          es = null;
          void poll(o.pollSeconds ?? 30);
        }
      });
    };

    // First paint from /recent (history and the count), then the stream for what's new.
    void (async () => {
      try {
        const r = await fetch(`/api/live/recent?${sim.slice(1)}`);
        if (r.ok) {
          const body = (await r.json()) as RecentBody;
          cursor.current = body.cursor;
          add(body.actions);
          setState((s) => ({ ...s, agentsWorking: body.status.agents_working }));
        }
      } catch {
        // the stream or the poller will report it
      }
      if (!stopped) startSse();
    })();

    return () => {
      stopped = true;
      es?.close();
      if (timer) clearTimeout(timer);
    };
  }, [sim, o.pollSeconds]);

  return state;
}
