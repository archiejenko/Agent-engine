/**
 * Dashboard routing (PLAN-ui.md, UI Phase 1). Pure functions, so a test can walk every old route.
 *
 * - The bottom bar copies Archie's mockup: Hub (/), Agents, CRM, Money, Sources.
 * - The top bar's Control icon opens /control: the engine, settings pages and Old pages.
 * - Until Phase 2 rebuilds them, CRM shows the companies page, Money the Analytics page and Sources
 *   the Vault, each inside the new shell.
 * - Old pages (Archie, 2026-12-19): Missions, Map and Analytics stay for one phase under
 *   Control › Old pages (/more), with the other v3 pages, then go.
 * - /plans/:graph (the raw plan view) and /kit (hidden) stay where they are.
 * - /controls still opens the engine sheet over Control › Playbooks and autonomy.
 */

export type Tab = "hub" | "agents" | "crm" | "money" | "sources";

export const TABS: { path: string; label: string; tab: Tab }[] = [
  { path: "/", label: "Hub", tab: "hub" },
  { path: "/agents", label: "Agents", tab: "agents" },
  { path: "/crm", label: "CRM", tab: "crm" },
  { path: "/money", label: "Money", tab: "money" },
  { path: "/sources", label: "Sources", tab: "sources" },
];

/** Control's settings pages (kept as they are; Phase 4 rebuilds Control, frozen until 50 real sends). */
export const SETTINGS: { path: string; label: string; what: string }[] = [
  {
    path: "/more/controls",
    label: "Playbooks and autonomy",
    what: "Playbooks, autonomy, kill switches, alerts and outbox",
  },
  { path: "/more/keys", label: "Keys", what: "API keys (write-only)" },
  { path: "/more/controls/inboxes", label: "Inboxes", what: "Sending inboxes and their limits" },
];

/** Control › Old pages: every old page, unchanged, for one more phase (Archie, 2026-12-19). */
export const MORE: { path: string; label: string; what: string }[] = [
  { path: "/missions", label: "Missions", what: "Every campaign with its funnel (old page)" },
  { path: "/map", label: "Map", what: "The market map, plans and the send queue (old page)" },
  {
    path: "/more/analytics",
    label: "Analytics",
    what: "Spend by agent, provider and ticket; ICP rates; unit costs; manual revenue",
  },
  {
    path: "/more/home",
    label: "Old cockpit",
    what: "Figures, money, playbooks and the full Needs-you queue",
  },
  { path: "/crm/old", label: "Old CRM", what: "The company table, CSV export and pipeline panel" },
  { path: "/more/ideas", label: "Ideas", what: "Proposed bets to pass or fail" },
  { path: "/more/board", label: "Board", what: "The idea board" },
  { path: "/more/inbox", label: "Inbox", what: "Sent, replies, drafts and letters" },
  { path: "/more/vault", label: "Vault", what: "Notes and the ideas matrix" },
  {
    path: "/more/home?tab=quality",
    label: "Data quality",
    what: "Every figure, the digest and data checks",
  },
];

const MOVED = ["/ideas", "/board", "/vault", "/inbox"];

/** Where an old link now lives, or null if the route is current. */
export function redirectOf(route: string): string | null {
  const [path = "", query] = route.split("?");
  const q = query ? `?${query}` : "";
  // v2 routes (kept working since v3), now pointing at their current homes.
  const company = path.match(/^\/company\/([A-Za-z0-9]{8})/)?.[1];
  if (company) return `/crm/${company}`;
  const v2: Record<string, string> = {
    "/overview": "/",
    "/metrics": "/more/home?tab=quality",
    "/facts": "/crm/facts",
    "/golden": "/crm/verify",
    "/review": "/more/inbox",
    "/letters": "/more/inbox/letters",
  };
  if (v2[path]) return v2[path] as string;
  // The old Home tabs: "Needs you (all)" and "Quality" live under Old pages › Old cockpit.
  if (path === "/" && /(^|&)tab=(queue|quality)/.test(query ?? "")) return `/more/home${q}`;
  // CRM is a tab again (UI Phase 1): the M0 /more/crm links come back to it.
  if (path === "/more/crm" || path.startsWith("/more/crm/")) return `${path.slice(5)}${q}`;
  if (path === "/controls/keys") return "/more/keys";
  if (path === "/controls" || path.startsWith("/controls/")) return "/more/controls?engine=open";
  for (const m of MOVED) if (path === m || path.startsWith(`${m}/`)) return `/more${path}${q}`;
  return null;
}

/** The bottom-bar tab a route belongs to (null on Control, Old pages, plans and the kit). */
export function tabOf(route: string): Tab | null {
  const path = route.split("?")[0] || "/";
  if (path === "/" || path === "") return "hub";
  const under = (p: string) => path === p || path.startsWith(`${p}/`);
  if (under("/agents")) return "agents";
  if (under("/crm") || under("/more/ideas")) return "crm";
  if (under("/money") || under("/more/analytics")) return "money";
  if (under("/sources") || under("/more/vault")) return "sources";
  return null;
}

/** For a /more/<page> route: the old route its page component understands (e.g. /inbox/sent). */
export function legacyRoute(route: string): string | null {
  if (!route.startsWith("/more/")) return null;
  const rest = route.slice("/more".length);
  // Analytics is a page in the new shell, not an old one.
  if (rest === "/analytics" || rest.startsWith("/analytics?")) return null;
  if (rest.startsWith("/home")) return `/${rest.slice("/home".length).replace(/^\//, "")}` || "/";
  if (rest.startsWith("/keys")) return "/controls/keys";
  return rest;
}

/** True when the route asks for the engine sheet to be open (?engine=open). */
export function engineOpen(route: string): boolean {
  return /(^|[?&])engine=open(&|$)/.test(route.split("?")[1] ? `?${route.split("?")[1]}` : "");
}
