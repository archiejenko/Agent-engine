/// <reference lib="dom" />
/**
 * Outbound Phase 6, in the browser at 390 px: a customer's account on the CRM company page (lifetime
 * value, offers bought, the cross-sell window) on customer, not-a-customer and failing data, and the
 * inboxes' sends left today on the send queue page (a paused inbox says so). No sideways scroll.
 * AE_SCREENS=docs/screens/outbound-6 saves the screenshots for the gate report.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { seedTestOpportunity } from "@ae/nodes";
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

const BIZ = "gb-ch:34567890";

async function customer(storage: Storage) {
  const now = new Date().toISOString();
  await storage.vault.businesses.putMany([
    {
      business_id: BIZ,
      name: "EXAMPLE ROOFING LIMITED",
      name_normalised: "example roofing",
      market: "UK",
      region: "ENG",
      status: "active",
      company_type: "ltd",
      industry_code: "43910",
      size_band: null,
      primary_domain: "example-roofing.co.uk",
      merged_into: null,
      source_run_id: null,
    },
  ]);
  await seedTestOpportunity(storage);
  await storage.touches.add({
    touch_id: "tch_ui_paid",
    opportunity_id: "opp_test",
    version: 1,
    node_run_id: null,
    business_id: BIZ,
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
    status: "sent",
    effect_key: null,
    dry_run: false,
    synthetic: false,
    offer_id: "web_build",
  });
  await storage.sales.add({
    rail: "stripe",
    reference: "cs_ui_1",
    event: "paid",
    amount_gbp: 149,
    business_id: BIZ,
    opportunity_id: "opp_test",
    version: 1,
    touch_id: "tch_ui_paid",
    price_arm: null,
    method: "offer_link",
    why: "ui",
    test_mode: false,
    synthetic: false,
    at: now,
  });
  await storage.outboundAccounts.addCrossSell({
    business_id: BIZ,
    offer_id: "marketing",
    touch_id: null,
    touched_at: new Date(Date.now() - 10 * 86_400_000).toISOString(),
    synthetic: false,
  });
  for (const [id, health] of [
    ["ib_ok", "ok"],
    ["ib_paused", "paused"],
  ] as const) {
    await storage.guardrails.inboxes.add({
      inbox_id: id,
      domain: `${id}.example`,
      market: "UK",
      warmup_started_at: "2026-09-01T00:00:00.000Z",
      daily_limit: 20,
    } as never);
    await storage.guardrails.inboxes.setHealth(id, health, 20);
  }
  return storage;
}

describe("customer account and inboxes at 390 px (outbound Phase 6)", () => {
  it("customer: lifetime value, offers bought, and the cross-sell window; no sideways scroll", async () => {
    const url = await start(await customer(await openSqliteStorage(":memory:")));
    const page = await open(url, `/crm/${encodeURIComponent(BIZ)}/old`);
    await page.waitForSelector('[data-testid="crm-account"] b');
    const text = (await page.locator('[data-testid="crm-account"]').textContent()) ?? "";
    expect(text).toContain("£149.00");
    expect(text).toContain("Bought: web_build");
    expect(text).toContain("one cross-sell per 60 days");
    expect(await sideways(page)).toBe(0);
    await shot(page, "account-customer");
    await page.close();
  }, 60_000);

  it("not a customer: says so, offers nothing", async () => {
    const url = await start(await openSqliteStorage(":memory:"));
    const page = await open(url, `/crm/${encodeURIComponent(BIZ)}/old`);
    await page.waitForSelector('[data-testid="crm-account"] p');
    expect(await page.locator('[data-testid="crm-account"]').textContent()).toContain(
      "Not a customer yet",
    );
    expect(await sideways(page)).toBe(0);
    await shot(page, "account-empty");
    await page.close();
  }, 60_000);

  it("error: the account API fails, the panel says so", async () => {
    const url = await start(await openSqliteStorage(":memory:"));
    const page = await browser.newPage({ viewport: { width: W, height: 800 } });
    await page.route("**/api/outbound/customers/**", (r) =>
      r.fulfill({
        status: 500,
        contentType: "application/json",
        body: '{"error":"database busy"}',
      }),
    );
    await page.goto(`${url}/#/crm/${encodeURIComponent(BIZ)}/old`);
    await page.waitForSelector('[data-testid="crm-account"] [role="alert"]');
    expect(await page.locator('[data-testid="crm-account"]').textContent()).toContain(
      "database busy",
    );
    expect(await sideways(page)).toBe(0);
    await shot(page, "account-error");
    await page.close();
  }, 60_000);

  it("queue: each inbox's sends left today; a paused inbox sends nothing", async () => {
    const url = await start(await customer(await openSqliteStorage(":memory:")));
    const page = await open(url, "/map/queue");
    await page.waitForSelector('[data-testid="queue-inboxes"] li');
    const text = (await page.locator('[data-testid="queue-inboxes"]').textContent()) ?? "";
    expect(text).toContain("ib_paused: paused by a safety breaker, sends nothing");
    expect(text).toMatch(/ib_ok: \d+ of \d+ sends left/);
    expect(await sideways(page)).toBe(0);
    await shot(page, "queue-inboxes");
    await page.close();
  }, 60_000);
});
