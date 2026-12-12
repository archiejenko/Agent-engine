/// <reference lib="dom" />
/**
 * Outbound Phase 3, in the browser at 390 px: the plan card (one sub-card per campaign) on seeded, empty
 * and failing data, in Needs you and on #/map/plan; Archie leaves a campaign out, drops a place and
 * narrows the number, and the answer goes through POST /api/decisions/:id/decide only. No sideways
 * scroll anywhere. AE_SCREENS=docs/screens/outbound-3 saves the screenshots for the gate report.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { type PlanCellFixture, planGenerate, seedPlanCells } from "@ae/nodes";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../apps/api/src/app.ts";

const ROOT = join(import.meta.dirname, "..");
const DIST = join(ROOT, "apps/dashboard/dist");
const W = 390;
const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

const BOLTON = "UK:E08000001:plumber";
const BURY = "UK:E08000002:plumber";
const HILLSBOROUGH = "US:12057:plumber";
const CELLS: PlanCellFixture[] = [
  {
    cell_id: BOLTON,
    market: "UK",
    region_code: "E08000001",
    region_name: "Bolton",
    rows: 16,
    fit: 13,
    members: { eligible: 10, free_mail: 2, unmatched_sole_trader: 1, has_website: 3 },
  },
  {
    cell_id: BURY,
    market: "UK",
    region_code: "E08000002",
    region_name: "Bury",
    rows: 4,
    fit: 4,
    members: { eligible: 4 },
  },
  {
    cell_id: HILLSBOROUGH,
    market: "US",
    region_code: "12057",
    region_name: "Hillsborough",
    rows: 9,
    fit: 8,
    members: { eligible: 8, has_website: 1 },
  },
];

let browser: Browser;
const servers: { close(): void }[] = [];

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
  return new Promise((resolve) => {
    const server = serve(
      { fetch: root.fetch, port: 0, hostname: "127.0.0.1" },
      (info: AddressInfo) => resolve(`http://127.0.0.1:${info.port}`),
    );
    servers.push(server);
  });
}

async function seededPlan() {
  const storage = await seedPlanCells(await openSqliteStorage(":memory:"), CELLS);
  const r = await planGenerate(storage, { now: new Date() });
  return { storage, plan: r };
}

async function open(url: string, hash: string): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: W, height: 800 } });
  await page.goto(`${url}/#${hash}`);
  return page;
}

const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

async function shot(page: Page, name: string) {
  if (!process.env.AE_SCREENS) return;
  const dir = join(ROOT, process.env.AE_SCREENS);
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}-${W}.png`), fullPage: true });
}

beforeAll(async () => {
  execFileSync("pnpm", ["build:dashboard"], { cwd: ROOT, stdio: "pipe" });
  browser = await chromium.launch();
}, 180_000);

afterAll(async () => {
  await browser?.close();
  for (const s of servers) s.close();
});

describe("the outbound plan card at 390 px", () => {
  it("seeded: one sub-card per campaign, figures from plan_generate, no sideways scroll", async () => {
    const { storage, plan } = await seededPlan();
    expect(plan.campaigns.map((c) => c.market)).toEqual(["UK", "US"]);
    const page = await open(await start(storage), "/map/plan");
    await page.waitForSelector('[data-testid="plan-campaign"]');
    expect(await page.locator('[data-testid="plan-campaign"]').count()).toBe(2);
    const uk = page.locator(`[data-campaign="${plan.campaigns[0]?.campaign_id}"]`);
    await expect.poll(() => uk.textContent()).toContain("Bolton · Plumber");
    expect(await uk.textContent()).toContain("£0.76"); // 14 × £0.0543, computed by the node
    expect(await uk.textContent()).toContain("Assumed");
    expect(await sideways(page)).toBe(0);
    await shot(page, "plan-seeded");
    await page.close();
  }, 60_000);

  it("Needs you shows the same card inline, with its campaigns", async () => {
    const { storage } = await seededPlan();
    const page = await open(await start(storage), "/more/home?tab=queue");
    await page.waitForSelector('[data-testid="plan-card"]', { timeout: 20_000 });
    expect(await page.locator('[data-testid="plan-campaign"]').count()).toBe(2);
    expect(await sideways(page)).toBe(0);
    await shot(page, "needs-you-plan");
    await page.close();
  }, 60_000);

  it("passes: leave one out, drop a place, narrow the number, approve: exactly that is allocated", async () => {
    const { storage, plan } = await seededPlan();
    const [uk, us] = plan.campaigns;
    const page = await open(await start(storage), "/map/plan");
    await page.waitForSelector('[data-testid="plan-campaign"]');
    const posts: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST") posts.push(new URL(r.url()).pathname);
    });
    const usCard = page.locator(`[data-campaign="${us?.campaign_id}"]`);
    await usCard.getByLabel("Keep").uncheck();
    const ukCard = page.locator(`[data-campaign="${uk?.campaign_id}"]`);
    await ukCard.getByLabel(/Bury · Plumber/).uncheck();
    await ukCard.getByLabel(/Businesses to approve/).fill("6");
    expect(await sideways(page)).toBe(0);
    await shot(page, "plan-edited");
    await page.getByRole("button", { name: "Approve 1 as edited" }).click();
    await page.waitForSelector('[data-testid="plan-empty"]');
    expect(posts).toEqual([`/api/decisions/${plan.decision?.id}/decide`]);
    // Six Bolton businesses (the top of the list), nothing in Bury or Tampa Bay.
    const taken = [...(await storage.campaignAllocations.taken())].sort();
    expect(taken).toEqual([1, 2, 3, 4, 5, 6].map((i) => `gb-ch:${String(i).padStart(8, "0")}`));
    const d = await storage.decisions.get(plan.decision?.id as string);
    expect(d?.status).toBe("decided");
    expect(d?.chosen_option).toBe("approve");
    // The campaign left out is remembered (not proposed again for 30 days unless its data changes).
    const since = new Date(Date.now() - 86_400_000).toISOString();
    expect(await storage.rejections.since(HILLSBOROUGH, "web_build", since)).toHaveLength(1);
    expect(await sideways(page)).toBe(0);
    await shot(page, "plan-approved");
    await page.close();
  }, 60_000);

  it("fails: with every campaign left out, approve is disabled; nothing is allocated", async () => {
    const { storage, plan } = await seededPlan();
    const page = await open(await start(storage), "/map/plan");
    await page.waitForSelector('[data-testid="plan-campaign"]');
    for (const c of plan.campaigns)
      await page.locator(`[data-campaign="${c.campaign_id}"]`).getByLabel("Keep").uncheck();
    const approve = page.getByRole("button", { name: "Keep at least one to approve" });
    expect(await approve.isDisabled()).toBe(true);
    expect((await storage.campaignAllocations.taken()).size).toBe(0);
    await page.close();
  }, 60_000);

  it("empty: no plan waiting, said plainly", async () => {
    const page = await open(await start(await openSqliteStorage(":memory:")), "/map/plan");
    await page.waitForSelector('[data-testid="plan-empty"]');
    expect(await sideways(page)).toBe(0);
    await shot(page, "plan-empty");
    await page.close();
  }, 60_000);

  it("error: the API fails, the page says so and offers a retry", async () => {
    const { storage } = await seededPlan();
    const url = await start(storage);
    const page = await browser.newPage({ viewport: { width: W, height: 800 } });
    await page.route("**/api/outbound/plan", (r) =>
      r.fulfill({
        status: 500,
        contentType: "application/json",
        body: '{"error":"database busy"}',
      }),
    );
    await page.goto(`${url}/#/map/plan`);
    await page.waitForSelector('[role="alert"]');
    expect(await page.locator('[role="alert"]').textContent()).toContain("database busy");
    expect(await page.getByRole("button", { name: "Try again" }).count()).toBe(1);
    expect(await sideways(page)).toBe(0);
    await shot(page, "plan-error");
    await page.close();
  }, 60_000);
});
