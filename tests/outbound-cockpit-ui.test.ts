/// <reference lib="dom" />
/**
 * Outbound Phase 7, in the browser at 390 px: Missions (a campaign's funnel with cost per step, the
 * tracks view), the CRM row's outbound fields, and Command's headline, KPIs and the top of Needs you, on
 * seeded, empty and failing data. No sideways scroll. Nothing on these screens answers a card: Needs you
 * does, through /api/decisions/:id/decide.
 * AE_SCREENS=docs/screens/outbound-7 saves the screenshots for the gate report.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { loadDecisionsConfig, loadInfraConfig } from "@ae/config";
import { decide } from "@ae/infra";
import { openHeldCards, type PlanCellFixture, planGenerate, seedPlanCells } from "@ae/nodes";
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

const CELL: PlanCellFixture = {
  cell_id: "UK:E08000001:plumber",
  market: "UK",
  region_code: "E08000001",
  region_name: "Bolton",
  rows: 12,
  fit: 4,
  members: { eligible: 4, free_mail: 1 },
};

/** A real plan-made campaign: 4 businesses approved, 2 sent, 1 replied, 1 held; a card for the held one. */
async function seeded(): Promise<{ storage: Storage; opp: string; biz: string }> {
  const storage = await seedPlanCells(await openSqliteStorage(":memory:"), [CELL]);
  const now = new Date();
  const plan = await planGenerate(storage, { now });
  const c = plan.campaigns[0];
  if (!c) throw new Error("no campaign");
  await decide(
    { storage, cfg: loadInfraConfig(), dcfg: loadDecisionsConfig(), now: () => now } as never,
    plan.decision?.id as string,
    "approve",
    "archie",
  );
  const opp = `opp_${c.campaign_id}`;
  const [a, b, held] = [...c.business_ids].sort();
  for (const [id, n] of [
    [a, "1"],
    [b, "2"],
  ] as const) {
    await storage.touches.add({
      touch_id: `tch_ui_${n}`,
      opportunity_id: opp,
      version: 1,
      node_run_id: null,
      business_id: id as string,
      contact_id: null,
      channel_id: "cold_email",
      inbox_id: null,
      market: "UK",
      region: "ENG",
      arm_id: null,
      price_arm: null,
      holdout: false,
      basis: "corporate_b2b",
      compliance_pack: "uk@2",
      status: "queued",
      effect_key: null,
      dry_run: false,
      synthetic: false,
      origin: "local",
      offer_id: "web_build",
    });
    await storage.touches.setStatus(`tch_ui_${n}`, "sent", { sent_at: now.toISOString() });
  }
  await storage.replies.add({
    reply_id: "r_ui_1",
    touch_id: "tch_ui_1",
    mail_message_id: null,
    class: "positive",
    class_method: "rule",
    routed_to: null,
    synthetic: false,
    received_at: now.toISOString(),
  } as never);
  await storage.campaignAllocations.setState(opp, held as string, "held", {
    reason: "verify:catchall",
    actor: "test",
    at: now.toISOString(),
  });
  await openHeldCards(storage, { now });
  return { storage, opp, biz: a as string };
}

const fail500 = (page: Page, glob: string) =>
  page.route(glob, (r) =>
    r.fulfill({ status: 500, contentType: "application/json", body: '{"error":"database busy"}' }),
  );

describe("Missions, tracks, CRM row and Command at 390 px (outbound Phase 7)", () => {
  it("missions: the campaign card, then its funnel with cost per step; no sideways scroll", async () => {
    const { storage, opp } = await seeded();
    const url = await start(storage);
    const page = await open(url, "/missions");
    await page.waitForSelector('[data-testid="mission-card"]');
    const card = (await page.locator('[data-testid="mission-card"]').textContent()) ?? "";
    expect(card).toContain("web_build");
    expect(card).toContain("Plumber, Bolton");
    expect(card).toContain("4 approved, 2 sent, 0 paid");
    expect(card).toContain("1 held");
    await page.waitForSelector('[data-testid="track-local"]');
    expect(await page.locator('[data-testid="track-local"]').textContent()).toContain("50%");
    expect(await sideways(page)).toBe(0);
    await shot(page, "missions-seeded");
    await page.click('[data-testid="mission-card"] a');
    await page.waitForSelector('[data-testid="mission-funnel"]');
    const row = async (k: string) =>
      (await page.locator(`[data-testid="funnel-${k}"]`).textContent()) ?? "";
    expect(await row("approved")).toContain("4");
    expect(await row("sent")).toContain("2");
    expect(await row("replied")).toContain("1");
    expect(await row("tam")).toMatch(/Registry|registry|not known|\d/);
    expect(page.url()).toContain(encodeURIComponent(opp));
    expect(await sideways(page)).toBe(0);
    await shot(page, "mission-funnel");
    await page.close();
  }, 90_000);

  it("missions empty: says how a mission starts, with the action and its cost", async () => {
    const url = await start(await openSqliteStorage(":memory:"));
    const page = await open(url, "/missions");
    await page.waitForSelector('[data-testid="missions-empty"] [data-empty-state]');
    expect(await page.locator('[data-testid="missions-empty"]').textContent()).toContain(
      "Estimated cost: £0",
    );
    expect(await sideways(page)).toBe(0);
    await shot(page, "missions-empty");
    await page.close();
  }, 60_000);

  it("missions error: the API fails, the page says so and offers a retry", async () => {
    const url = await start(await openSqliteStorage(":memory:"));
    const page = await browser.newPage({ viewport: { width: W, height: 800 } });
    await fail500(page, "**/api/outbound/missions*");
    await fail500(page, "**/api/outbound/tracks*");
    await page.goto(`${url}/#/missions`);
    await page.waitForSelector('[role="alert"]');
    const alerts = await page.locator('[role="alert"]').allTextContents();
    expect(alerts.join(" ")).toContain("database busy");
    expect(await page.locator('[role="alert"] button').count()).toBeGreaterThan(0);
    expect(await sideways(page)).toBe(0);
    await shot(page, "missions-error");
    await page.close();
  }, 60_000);

  it("CRM row: cell, origin, rating, contacts, offer, campaign, value and spend", async () => {
    const { storage, opp, biz } = await seeded();
    const url = await start(storage);
    // UI Phase 2: the outbound fields stay on the old company page (Control › Old pages) for one phase.
    const page = await open(url, `/crm/${encodeURIComponent(biz)}/old`);
    await page.waitForSelector('[data-testid="crm-value"]');
    const text = (await page.locator('[data-testid="crm-outbound"]').textContent()) ?? "";
    expect(text).toContain("cell UK:E08000001:plumber");
    expect(text).toContain("4.6 (40 reviews)");
    expect(text).toContain("Offer: web_build");
    expect(text).toContain(`${opp} (local, approved)`);
    expect(text).toContain("expected (assumed)");
    expect(text).toContain("spent on it so far");
    expect(await sideways(page)).toBe(0);
    await shot(page, "crm-outbound");
    await page.close();
  }, 60_000);

  it("CRM row error: the outbound API fails, the panel says so", async () => {
    const url = await start(await openSqliteStorage(":memory:"));
    const page = await browser.newPage({ viewport: { width: W, height: 800 } });
    await fail500(page, "**/api/outbound/crm/**");
    await page.goto(`${url}/#/crm/${encodeURIComponent("gb-ch:30000001")}/old`);
    await page.waitForSelector('[data-testid="crm-outbound"] [role="alert"]');
    expect(await page.locator('[data-testid="crm-outbound"]').textContent()).toContain(
      "database busy",
    );
    expect(await sideways(page)).toBe(0);
    await shot(page, "crm-outbound-error");
    await page.close();
  }, 60_000);

  it("Command: the headline, KPIs and the top of Needs you (answered there, not here)", async () => {
    const { storage } = await seeded();
    const url = await start(storage);
    // UI Phase 1: the old Command head sits on Control › Old pages › Old cockpit for one phase.
    const page = await open(url, "/more/home");
    await page.waitForSelector('[data-testid="command-headline"]');
    expect(await page.locator('[data-testid="command-headline"]').textContent()).toMatch(
      /1 campaign: 2 sent, 1 replied, 0 paid\./,
    );
    expect(await page.locator('[data-testid="command-kpis"]').textContent()).toContain("Held 1");
    await page.waitForSelector('[data-testid="command-needs-you"] li');
    const needs = (await page.locator('[data-testid="command-needs-you"]').textContent()) ?? "";
    expect(needs).toContain("1 held");
    expect(await page.locator('[data-testid="command-needs-you"] button').count()).toBe(0);
    expect(await page.locator('[data-testid="command-needs-you"] a').getAttribute("href")).toBe(
      "#/more/home?tab=queue",
    );
    expect(await sideways(page)).toBe(0);
    await shot(page, "command");
    await page.close();
  }, 60_000);

  it("Command empty: says no campaign is running", async () => {
    const url = await start(await openSqliteStorage(":memory:"));
    // UI Phase 1: the old Command head sits on Control › Old pages › Old cockpit for one phase.
    const page = await open(url, "/more/home");
    await page.waitForSelector('[data-testid="command-headline"]');
    expect(await page.locator('[data-testid="command-headline"]').textContent()).toContain(
      "No campaign is running yet",
    );
    expect(await sideways(page)).toBe(0);
    await shot(page, "command-empty");
    await page.close();
  }, 60_000);
});
