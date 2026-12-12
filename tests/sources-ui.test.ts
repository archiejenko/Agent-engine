/// <reference lib="dom" />
/**
 * Controls → Sources at 390 px (go-live, Archie 2026-12-12): a fresh deployment lists the treg Maps
 * source as not connected; Connect needs the source's id typed back; the button stays disabled until it
 * matches; after connecting, the Map page's preflight shows the source check passing. No sideways scroll.
 * AE_SCREENS=docs/screens/go-live saves the screenshots for the gate report.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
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

describe("Controls → Sources at 390 px", () => {
  it("passes: Connect needs the id typed back, then the source and the preflight check turn green", async () => {
    const storage = await openSqliteStorage(":memory:");
    const url = await start(storage);
    const page = await browser.newPage({ viewport: { width: W, height: 800 } });
    await page.goto(`${url}/#/more/controls`);
    const panel = page.getByTestId("sources");
    await panel.waitFor();
    const item = panel.locator(".source-item", { hasText: "treg_local_business" });
    await item.waitFor();
    expect(await item.textContent()).toMatch(/Not connected/);
    expect(await sideways(page)).toBeLessThanOrEqual(0);
    await shot(page, "sources-not-connected");

    await page.getByTestId("source-treg_local_business").click();
    const form = page.getByTestId("source-form-treg_local_business");
    await form.waitFor();
    const submit = form.getByRole("button", { name: "Connect" });
    expect(await submit.isDisabled()).toBe(true);
    await form.locator("input").fill("treg");
    expect(await submit.isDisabled()).toBe(true);
    await form.locator("input").fill("treg_local_business");
    expect(await submit.isDisabled()).toBe(false);
    expect(await sideways(page)).toBeLessThanOrEqual(0);
    // Tap targets stay at least 44 px tall at 390 px.
    for (const b of await form.locator("button, input").all())
      expect((await b.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await shot(page, "sources-confirm");
    await submit.click();
    await item.getByText("Connected", { exact: true }).waitFor();
    expect((await storage.vault.sources.get("treg_local_business"))?.connected).toBe(true);
    await shot(page, "sources-connected");

    await page.goto(`${url}/#/map`);
    const pre = page.getByTestId("phase8-preflight");
    await pre.waitFor();
    await pre.getByText("Source treg_local_business connected").first().waitFor();
    const check = pre.locator("li", { hasText: "Source treg_local_business connected" }).first();
    expect(await check.getAttribute("class")).toMatch(/pass|ok/);
    await page.close();
  }, 60_000);

  it("fails: Cancel sends nothing and leaves the source as it was", async () => {
    const storage = await openSqliteStorage(":memory:");
    const url = await start(storage);
    const page = await browser.newPage({ viewport: { width: W, height: 800 } });
    await page.goto(`${url}/#/more/controls`);
    await page.getByTestId("source-treg_local_business").click();
    const form = page.getByTestId("source-form-treg_local_business");
    await form.locator("input").fill("treg_local_business");
    await form.getByRole("button", { name: "Cancel" }).click();
    await page.getByTestId("source-treg_local_business").waitFor();
    expect((await storage.vault.sources.get("treg_local_business"))?.connected).toBe(false);
    await page.close();
  }, 60_000);
});
