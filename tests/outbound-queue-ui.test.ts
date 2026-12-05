/// <reference lib="dom" />
/**
 * Outbound Phase 5, in the browser at 390 px: the send queue page (#/map/queue) on seeded, empty and
 * failing data. The page is a preview (dry pull): opening it moves no allocation. No sideways scroll.
 * AE_SCREENS=docs/screens/outbound-5 saves the screenshots for the gate report.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { loadInfraConfig } from "@ae/config";
import { allocateForTest } from "@ae/infra";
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

const ids = (n: number, base: number) =>
  Array.from({ length: n }, (_, k) => `gb-ch:${String(base + k).padStart(8, "0")}`);

async function seeded() {
  const storage = await openSqliteStorage(":memory:");
  const cfg = loadInfraConfig();
  const now = new Date().toISOString();
  for (const [i, domain] of ["mail-a.example", "mail-b.example"].entries()) {
    await storage.guardrails.inboxes.add({
      inbox_id: `ib${i}`,
      domain,
      market: "UK",
      warmup_started_at: now,
      daily_limit: 3,
    } as never);
    await storage.guardrails.inboxes.setHealth(`ib${i}`, "ok", 3);
  }
  const o = { state: "approved" as const, synthetic: false };
  await allocateForTest(storage, cfg, ids(30, 10_000_000), { ...o, campaign: "ui_local" });
  await allocateForTest(storage, cfg, ids(12, 11_000_000), {
    ...o,
    campaign: "ui_signal",
    origin: "signal",
  });
  const held = await allocateForTest(storage, cfg, ids(3, 12_000_000), {
    state: "queued",
    campaign: "ui_held",
    synthetic: false,
  });
  for (const [k, id] of ids(3, 12_000_000).entries())
    await storage.campaignAllocations.setState(held.opportunity_id, id, "held", {
      reason: ["verify:catchall", "verify:catchall", "route:sme_letter"][k] as string,
      actor: "ui",
      at: now,
    });
  return storage;
}

describe("send queue at 390 px (outbound Phase 5)", () => {
  it("seeded: capacity, the 40/30/30 split, held reasons and never-contacted spend; no sideways scroll", async () => {
    const storage = await seeded();
    const url = await start(storage);
    const page = await open(url, "/map/queue");
    await page.waitForSelector('[data-testid="queue-capacity"]');
    const cap = (await page.locator('[data-testid="queue-capacity"]').textContent()) ?? "";
    expect(cap).toContain("6 sends a day");
    expect(cap).toContain("42 more slots");
    expect(await page.locator('[data-testid="queue-origin-signal"]').textContent()).toContain("12");
    const held = (await page.locator('[data-testid="queue-held"]').textContent()) ?? "";
    expect(held).toContain("catch-all");
    expect(held).toContain("2");
    expect(await page.locator('[data-testid="queue-never-contacted"]').count()).toBe(1);
    // The page is a preview: looking at it moves nothing.
    expect(
      await storage.campaignAllocations.inStates(["queued"], "1970-01-01T00:00:00.000Z"),
    ).toHaveLength(0);
    expect(await sideways(page)).toBe(0);
    await shot(page, "queue-seeded");
    await page.close();
  }, 60_000);

  it("empty: no inbox, so nothing is looked up or paid for", async () => {
    const url = await start(await openSqliteStorage(":memory:"));
    const page = await open(url, "/map/queue");
    await page.waitForSelector('[data-testid="queue-empty"]');
    expect(await page.locator('[data-testid="queue-empty"]').textContent()).toContain(
      "No inbox can send yet",
    );
    expect(await sideways(page)).toBe(0);
    await shot(page, "queue-empty");
    await page.close();
  }, 60_000);

  it("error: the API fails, the page says so and offers a retry", async () => {
    const url = await start(await openSqliteStorage(":memory:"));
    const page = await browser.newPage({ viewport: { width: W, height: 800 } });
    await page.route("**/api/outbound/queue", (r) =>
      r.fulfill({
        status: 500,
        contentType: "application/json",
        body: '{"error":"database busy"}',
      }),
    );
    await page.goto(`${url}/#/map/queue`);
    await page.waitForSelector('[role="alert"]');
    expect(await page.locator('[role="alert"]').textContent()).toContain("database busy");
    expect(await page.getByRole("button", { name: "Try again" }).count()).toBe(1);
    expect(await sideways(page)).toBe(0);
    await shot(page, "queue-error");
    await page.close();
  }, 60_000);
});
