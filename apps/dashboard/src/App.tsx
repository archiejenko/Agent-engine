import { lazy, Suspense, useEffect, useState } from "react";
import { AnalyticsPage } from "./Analytics.tsx";
import { Board } from "./Board.tsx";
import { Controls } from "./Controls.tsx";
import { Crm } from "./Crm.tsx";
import { useTableLabels } from "./format.tsx";
import { Home } from "./Home.tsx";
import { Ideas } from "./Ideas.tsx";
import { Inbox } from "./Inbox.tsx";
import { Inboxes } from "./Inboxes.tsx";
import { ControlsTabs, Keys } from "./Keys.tsx";
import { MarketMap } from "./Map.tsx";
import { CommandHead, MissionPage, MissionsPage } from "./Missions.tsx";
import { OutboundPlanPage } from "./OutboundPlan.tsx";
import { engineOpen, legacyRoute, redirectOf, tabOf } from "./os/routes.ts";
import { ControlPage, DictationPage, EmptyState, MorePage, Shell } from "./os/Shell.tsx";
import { Plan } from "./Plan.tsx";
import { Privacy } from "./Privacy.tsx";
import { AgentPage, AgentsPage } from "./pages/Agents.tsx";
import { CrmPage } from "./pages/Crm.tsx";
import { DecisionsPage } from "./pages/Decisions.tsx";
import { HubPage } from "./pages/Hub.tsx";
import { MoneyPage } from "./pages/Money.tsx";
import { SourcesPage, WhyPage } from "./pages/Sources.tsx";
import { QueuePage } from "./Queue.tsx";
import { ResearchPage } from "./Research.tsx";
import { Vault } from "./Vault.tsx";

export { redirectOf };

// The cockpit kit (and its chart library) loads only when a page that uses it opens.
const KitPage = lazy(() => import("./kit/KitPage.tsx").then((m) => ({ default: m.KitPage })));

/** Tiny hash router. */
function useRoute() {
  const [hash, setHash] = useState(window.location.hash || "#/");
  useEffect(() => {
    const on = () => setHash(window.location.hash || "#/");
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return hash.slice(1);
}

/**
 * The seven v3 pages. Since Agent Engine OS M0 they live under Engine › More (their old paths redirect
 * there, see os/routes.ts); the v3 gate and the layout test still read this list.
 */
export const NAV: [string, string][] = [
  ["/", "Home"],
  ["/ideas", "Ideas"],
  ["/board", "Board"],
  ["/vault", "Vault"],
  ["/crm", "CRM"],
  ["/inbox", "Inbox"],
  ["/controls", "Controls"],
];

/** An old page, rendered unchanged inside the new shell. */
function Legacy({ route }: { route: string }) {
  return (
    <div className="legacy">
      {route.startsWith("/crm") ? (
        <Crm route={route} />
      ) : route.startsWith("/inbox") ? (
        <Inbox route={route} />
      ) : route.startsWith("/controls/keys") ? (
        <Keys />
      ) : route.startsWith("/controls/inboxes") ? (
        <Inboxes />
      ) : route.startsWith("/controls/privacy") ? (
        <>
          <ControlsTabs tab="privacy" />
          <Privacy />
        </>
      ) : route.startsWith("/controls") ? (
        <>
          <ControlsTabs tab="controls" />
          <Controls />
        </>
      ) : route.startsWith("/ideas") ? (
        <Ideas route={route} />
      ) : route.startsWith("/board") ? (
        <Board />
      ) : route.startsWith("/vault") ? (
        <Vault route={route} />
      ) : (
        <Home route={route} />
      )}
    </div>
  );
}

export function App() {
  const raw = useRoute();
  useTableLabels();
  const to = redirectOf(raw);
  useEffect(() => {
    if (to) window.location.replace(`#${to}`);
  }, [to]);
  const route = to ?? raw;
  const page = route.split("?")[0] || "/";
  const [sheet, setSheet] = useState(false);
  useEffect(() => {
    if (engineOpen(route)) setSheet(true);
  }, [route]);
  const legacy = legacyRoute(route);
  return (
    <Shell tab={tabOf(route)} sheetOpen={sheet} onSheet={setSheet}>
      {page.startsWith("/kit") ? (
        // Hidden: the cockpit component kit (not in the navigation).
        <Suspense fallback={<p className="muted">Loading the kit…</p>}>
          <KitPage />
        </Suspense>
      ) : page.startsWith("/plans/") ? (
        <Plan id={page.slice(7)} />
      ) : legacy === "/" ? (
        // Control › Old pages › Old cockpit: the old Command head over the old cockpit, kept for one
        // phase (Archie, 2026-12-18), then removed.
        <>
          <CommandHead />
          <Legacy route="/" />
        </>
      ) : legacy ? (
        <Legacy route={legacy} />
      ) : page === "/more" ? (
        <MorePage />
      ) : page.startsWith("/missions/") ? (
        <MissionPage id={decodeURIComponent(page.slice("/missions/".length))} />
      ) : page === "/missions" ? (
        <MissionsPage />
      ) : page === "/more/analytics" ? (
        <AnalyticsPage />
      ) : page === "/map/plan" ? (
        <OutboundPlanPage />
      ) : page === "/map/research" ? (
        <ResearchPage />
      ) : page === "/map/queue" ? (
        <QueuePage />
      ) : page === "/map" || page.startsWith("/map?") ? (
        <MarketMap />
      ) : page === "/agents" ? (
        <AgentsPage />
      ) : page.startsWith("/agents/") ? (
        <AgentPage id={decodeURIComponent(page.slice("/agents/".length))} />
      ) : page === "/crm/facts" || page === "/crm/verify" || page.startsWith("/crm/verify/") ? (
        // The facts browser and the golden-set check stay as they are (CRM tools, not mockup pages).
        <Legacy route={route} />
      ) : page === "/crm/old" ? (
        // The old CRM list (CSV export, pipeline panel) under Old pages for one phase.
        <Legacy route="/crm" />
      ) : page.startsWith("/crm/") && page.endsWith("/old") ? (
        // The old company page (notes, never-contact, full history) for one phase.
        <Legacy route={page.slice(0, -"/old".length)} />
      ) : page === "/crm" || page.startsWith("/crm/") ? (
        <CrmPage path={page} />
      ) : page === "/money" ? (
        <MoneyPage />
      ) : page === "/sources" ? (
        <SourcesPage />
      ) : page.startsWith("/sources/why/") ? (
        <WhyPage id={decodeURIComponent(page.slice("/sources/why/".length))} />
      ) : page === "/decisions" ? (
        <DecisionsPage route={route} />
      ) : page === "/control" ? (
        <ControlPage onEngine={() => setSheet(true)} />
      ) : page === "/dictation" ? (
        <DictationPage />
      ) : page === "/" ? (
        <HubPage />
      ) : (
        <EmptyState
          title="Nothing here"
          text={`There's no page at ${page}.`}
          action={{ label: "Back to the Hub", href: "#/", cost: "£0 (opens a page)" }}
        />
      )}
    </Shell>
  );
}
