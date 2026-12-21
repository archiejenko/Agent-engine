// UI phase gate screenshots (PLAN-ui.md §4): every changed page at 390 px and 1440 px, seeded and
// empty, into docs/screens/ui<N>-<page>-<width>[-empty|-sample].png. Local only: synthetic data and
// fakes, the kill switch stays ON, no network. Run: npx tsx scripts/screens/ui-phase.ts --phase 1
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { chromium } from "playwright";
import { createApp } from "../../apps/api/src/app.ts";
import { runPhase5Gate } from "../../apps/api/src/gates/phase5.ts";
import { markTestWorldLeadsSimulated } from "../../apps/api/src/gates/test-world.ts";
import { seedHubFixtures, seedPageFixtures } from "../../apps/api/src/gates/ui-hub-fixtures.ts";
import { ROOT } from "../lib.ts";

// The gates seed at a fixed clock (tests/fixed-clock.ts): the server and the browser both run at it.
const CLOCK = "2026-11-27T12:00:00.000Z";
{
  const RealDate = Date;
  const offset = RealDate.parse(CLOCK) - RealDate.now();
  class Shifted extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...(args as [string | number | Date]));
    }
    static override now(): number {
      return RealDate.now() + offset;
    }
  }
  globalThis.Date = new Proxy(Shifted, {
    apply: () => new Shifted().toString(),
  }) as unknown as DateConstructor;
}

const phase = process.argv[process.argv.indexOf("--phase") + 1] ?? "1";
// `open`: summaries to click first (the go-live card's stages are folded by default).
const PAGES: Record<string, { name: string; route: string; open?: string[] }[]> = {
  1: [
    { name: "hub", route: "/" },
    { name: "agents", route: "/agents" },
    { name: "crm", route: "/crm" },
    { name: "money", route: "/money" },
    { name: "sources", route: "/sources" },
    { name: "control", route: "/control" },
    { name: "old-pages", route: "/more" },
    { name: "dictation", route: "/dictation" },
  ],
  // UI Phases 2–3 (built together, one gate note each): the mockup's pages.
  2: [
    { name: "agents", route: "/agents" },
    { name: "agent", route: "/agents/researcher" },
    { name: "money", route: "/money" },
    { name: "crm-health", route: "/crm" },
    { name: "crm-companies", route: "/crm/companies" },
    { name: "crm-company", route: "/crm/gb-ch%3A90000008" },
    { name: "crm-ideas", route: "/crm/ideas" },
    { name: "decisions", route: "/decisions" },
    { name: "sources", route: "/sources" },
    { name: "why", route: "/sources/why/gb-ch%3A90000008" },
  ],
  // Gate review of UI Phases 2–3 (Archie, 2026-12-20): the pages the fixes changed.
  3: [
    { name: "hub", route: "/" },
    { name: "money", route: "/money" },
    { name: "decisions", route: "/decisions" },
    { name: "data-checks", route: "/decisions?only=data_checks" },
    { name: "crm-companies", route: "/crm/companies" },
    { name: "crm-company", route: "/crm/gb-ch%3A90000008" },
    { name: "crm-health", route: "/crm" },
  ],
  // Go-live checklist on the Hub (Archie, 2026-12-21): the card closed, then with stages 0 and 6 open.
  golive: [
    { name: "hub", route: "/" },
    {
      name: "hub-stages-open",
      route: "/",
      open: [
        '[data-testid="golive-stages"] details[data-stage="0"] summary',
        '[data-testid="golive-stages"] details[data-stage="6"] summary',
      ],
    },
  ],
};
const pages = PAGES[phase];
if (!pages) throw new Error(`no screenshot list for phase ${phase}`);

const DIST = join(ROOT, "apps/dashboard/dist");
const OUT = resolve(ROOT, "docs/screens");
const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

async function start(storage: Storage): Promise<string> {
  const api = createApp({ runtime: "node", storage: () => storage });
  const root = new Hono();
  root.route("/", api);
  root.get("*", (c) => {
    const path = c.req.path === "/" ? "/index.html" : c.req.path;
    const file = join(DIST, path);
    const target = existsSync(file) ? file : join(DIST, "index.html");
    return c.body(readFileSync(target), 200, {
      "content-type": TYPES[extname(target)] ?? "application/octet-stream",
    });
  });
  return new Promise((ok) => {
    serve({ fetch: root.fetch, port: 0, hostname: "127.0.0.1" }, (i: AddressInfo) =>
      ok(`http://127.0.0.1:${i.port}`),
    );
  });
}

execFileSync("pnpm", ["build:dashboard"], { cwd: ROOT, stdio: "inherit" });
const seeded = await openSqliteStorage(":memory:");
await runPhase5Gate(seeded, ROOT, { count: 400, leads: 3, letters: 3 });
await markTestWorldLeadsSimulated(seeded);
await seedHubFixtures(seeded, new Date());
await seedPageFixtures(seeded, new Date());
const empty = await openSqliteStorage(":memory:");
const urls = { seeded: await start(seeded), empty: await start(empty) };

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch();
const shots: { file: string; route: string; width: number; data: string }[] = [];
for (const width of [390, 1440])
  for (const data of ["seeded", "empty", "sample"] as const) {
    const ctx = await browser.newContext({
      viewport: { width, height: width === 390 ? 844 : 900 },
      deviceScaleFactor: 2,
    });
    await ctx.clock.install({ time: new Date(Date.now()) });
    const p = await ctx.newPage();
    const base = data === "empty" ? urls.empty : urls.seeded;
    // "sample": simulated data switched on (the Hub only), to show the "Sample data" label.
    await p.goto(`${base}/#/`);
    await p.evaluate(
      (on) => localStorage.setItem("ae.showSimulated", on ? "1" : "0"),
      data === "sample",
    );
    for (const pg of data === "sample" ? pages.slice(0, 1) : pages) {
      await p.goto(`${base}/#${pg.route}`);
      await p.reload();
      await p.waitForLoadState("networkidle");
      await p.waitForTimeout(400);
      for (const sel of pg.open ?? []) await p.click(sel);
      const suffix = data === "seeded" ? "" : `-${data}`;
      const file = `ui${phase}-${pg.name}-${width}${suffix}.png`;
      // Grow the viewport to the page, so the fixed tab bar sits at the bottom of the image.
      const h = await p.evaluate(() => document.documentElement.scrollHeight);
      await p.setViewportSize({ width, height: Math.max(width === 390 ? 844 : 900, h) });
      await p.waitForTimeout(150);
      await p.screenshot({ path: join(OUT, file) });
      await p.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      shots.push({ file, route: pg.route, width, data });
    }
    await ctx.close();
  }
await browser.close();
writeFileSync(join(OUT, `ui${phase}-manifest.json`), `${JSON.stringify(shots, null, 2)}\n`);
console.log(`${shots.length} screenshots → docs/screens/ui${phase}-*.png`);
process.exit(0);
