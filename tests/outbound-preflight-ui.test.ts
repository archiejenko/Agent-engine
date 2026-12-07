/// <reference lib="dom" />
/**
 * Outbound Phase 8 preflight, in the browser at 390 px (Archie, 2026-12-07): the Map page shows the
 * preflight checks and the 33 approved cells, UK ones "waiting for CH data" until Companies House
 * companies exist for their borough. Gone once Phase 8's end is recorded. No sideways scroll.
 * AE_SCREENS=docs/screens/outbound-8 saves the screenshots for the gate report.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { endPhase } from "@ae/infra";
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

describe("Phase 8 preflight panel at 390 px", () => {
  it("passes: a fresh deployment shows failing checks, 21 UK cells waiting for CH data and 12 US cells ready", async () => {
    const url = await start(await openSqliteStorage(":memory:"));
    const page = await open(url, "/map");
    const panel = page.getByTestId("phase8-preflight");
    await panel.waitFor();
    expect(await panel.textContent()).toMatch(/checks? failing, nothing is spent/);
    expect(await panel.locator('li[data-status="waiting_ch_data"]').count()).toBe(21);
    expect(await panel.locator('li[data-status="ready"]').count()).toBe(12);
    expect(await panel.locator(".badge.warn", { hasText: "waiting for CH data" }).count()).toBe(21);
    expect(await panel.textContent()).toMatch(/TREG_API_TOKEN saved/);
    expect(await panel.textContent()).toMatch(/£49\.50 budget/);
    expect(await sideways(page)).toBeLessThanOrEqual(0);
    await shot(page, "map-preflight");
    await page.close();
  });

  it("passes: once Phase 8's end is recorded the panel is gone and the budget line still shows £49.50", async () => {
    const storage = await openSqliteStorage(":memory:");
    await endPhase(storage, "outbound_8", "test", new Date().toISOString());
    const url = await start(storage);
    const page = await open(url, "/map");
    await page.getByTestId("map-budget").waitFor();
    expect(await page.getByTestId("phase8-preflight").count()).toBe(0);
    expect(await page.getByTestId("map-budget").textContent()).toMatch(/£49\.50/);
    expect(await sideways(page)).toBeLessThanOrEqual(0);
    await page.close();
  });
});
