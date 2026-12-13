/**
 * Agent Engine OS routing (missions plan §5). Pure functions, so a test can walk every old route.
 *
 * - The bottom bar: Command (/), Missions, Map, Agents. Map and Agents are later phases (placeholders).
 * - The seven v3 pages live under Engine › More at /more/<page>; their old paths redirect there.
 * - /plans/:graph (the raw plan view) and /kit (hidden) stay where they are.
 * - /controls opens the engine sheet over More › Controls.
 */

export type Tab = "command" | "missions" | "map" | "agents";

export const TABS: { path: string; label: string; tab: Tab }[] = [
  { path: "/", label: "Command", tab: "command" },
  { path: "/missions", label: "Missions", tab: "missions" },
  { path: "/map", label: "Map", tab: "map" },
  { path: "/agents", label: "Agents", tab: "agents" },
];

/** Engine › More: every old page, unchanged, inside the new shell until a later phase rebuilds it. */
export const MORE: { path: string; label: string; what: string }[] = [
  {
    path: "/more/home",
    label: "Old cockpit",
    what: "Figures, money and playbooks (Command replaces it in M1)",
  },
  {
    path: "/more/ideas",
    label: "Ideas",
    what: "Proposed bets to pass or fail (moves to Missions in M2)",
  },
  { path: "/more/board", label: "Board", what: "The idea board (moves to Map later)" },
  { path: "/more/crm", label: "Companies", what: "Every company, facts and verification" },
  { path: "/more/inbox", label: "Inbox", what: "Sent, replies, drafts and letters" },
  { path: "/more/vault", label: "Vault", what: "Notes and the ideas matrix" },
  { path: "/more/controls", label: "Controls", what: "Playbooks, autonomy, alerts and outbox" },
  { path: "/more/keys", label: "Keys", what: "API keys (write-only)" },
  {
    path: "/more/analytics",
    label: "Analytics",
    what: "Spend by agent, provider and ticket; ICP rates; unit costs; manual revenue",
  },
  {
    path: "/more/home?tab=quality",
    label: "Data quality",
    what: "Every figure, the digest and data checks",
  },
];

const MOVED = ["/ideas", "/board", "/vault", "/crm", "/inbox"];

/** Where an old link now lives, or null if the route is current. */
export function redirectOf(route: string): string | null {
  const [path = "", query] = route.split("?");
  const q = query ? `?${query}` : "";
  // v2 routes (kept working since v3), now pointing at their current homes.
  const company = path.match(/^\/company\/([A-Za-z0-9]{8})/)?.[1];
  if (company) return `/more/crm/${company}`;
  const v2: Record<string, string> = {
    "/overview": "/",
    "/metrics": "/more/home?tab=quality",
    "/facts": "/more/crm/facts",
    "/golden": "/more/crm/verify",
    "/review": "/more/inbox",
    "/letters": "/more/inbox/letters",
  };
  if (v2[path]) return v2[path] as string;
  // The old Home tabs: "Needs you (all)" and "Quality" live under More › Old cockpit until M1.
  if (path === "/" && /(^|&)tab=(queue|quality)/.test(query ?? "")) return `/more/home${q}`;
  if (path === "/controls/keys") return "/more/keys";
  if (path === "/controls" || path.startsWith("/controls/")) return "/more/controls?engine=open";
  for (const m of MOVED) if (path === m || path.startsWith(`${m}/`)) return `/more${path}${q}`;
  return null;
}

/** The bottom-bar tab a route belongs to (null under More, plans and the kit). */
export function tabOf(route: string): Tab | null {
  const path = route.split("?")[0] || "/";
  if (path === "/" || path === "") return "command";
  for (const t of TABS)
    if (t.path !== "/" && (path === t.path || path.startsWith(`${t.path}/`))) return t.tab;
  return null;
}

/** For a /more/<page> route: the old route its page component understands (e.g. /crm/facts). */
export function legacyRoute(route: string): string | null {
  if (!route.startsWith("/more/")) return null;
  const rest = route.slice("/more".length);
  // Core build Phase 4: Analytics is a new page in the new shell, not an old one.
  if (rest === "/analytics" || rest.startsWith("/analytics?")) return null;
  if (rest.startsWith("/home")) return `/${rest.slice("/home".length).replace(/^\//, "")}` || "/";
  if (rest.startsWith("/keys")) return "/controls/keys";
  return rest;
}

/** True when the route asks for the engine sheet to be open (?engine=open). */
export function engineOpen(route: string): boolean {
  return /(^|[?&])engine=open(&|$)/.test(route.split("?")[1] ? `?${route.split("?")[1]}` : "");
}
