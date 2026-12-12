/// <reference lib="dom" />
/**
 * Outbound Phase 4, in the browser at 390 px: the offer research page (#/map/research) on seeded, empty
 * and failing data. Asking for a URL opens an `icp_research` decision and records the choice through
 * POST /api/decisions/:id/decide only. No sideways scroll anywhere. AE_SCREENS=docs/screens/outbound-4
 * saves the screenshots for the gate report.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { fakeGeminiHandlers, icpResearchNode } from "@ae/nodes";
import { FakeModel, FakeWebFetcher } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { defaultContext } from "@ae/verification";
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

const URL = "https://offer.example.com/web";
const ANSWER = {
  offer: {
    summary: {
      text: "Websites for local trades",
      evidence: ["We build websites for local trades"],
    },
    proof: [{ text: "120 sites built since 2019", evidence: ["120 sites built since 2019"] }],
    pricing: [{ text: "From £149 set-up", evidence: ["From £149 set-up"] }],
  },
  icps: [
    {
      name: "Plumbers and heating engineers in Bolton and Bury",
      market: "UK",
      region: "Bolton",
      sic_codes: ["43220"],
      naics_codes: [],
      size_band: "micro",
      pain: "no website, so jobs go to whoever ranks on Maps",
      buying_trigger: "a busy winter with more calls than they can answer",
      evidence: ["Plumbers and heating engineers"],
      local: { maps_categories: ["Plumber"], cities: ["Bolton", "Bury"] },
    },
    {
      name: "Roofers across Tampa Bay",
      market: "US",
      region: "Tampa",
      sic_codes: [],
      naics_codes: ["238160"],
      size_band: "small",
      pain: "storm-season leads lost to rivals with booking pages",
      buying_trigger: "hurricane season",
      evidence: ["Also serving roofers across Tampa Bay"],
      local: { maps_categories: ["Roofing contractor"], cities: ["Tampa"] },
    },
  ],
};
const HTML = `<html><body><h1>We build websites for local trades</h1>
<p>120 sites built since 2019. From £149 set-up.</p><p>Plumbers and heating engineers.</p>
<p>Also serving roofers across Tampa Bay.</p>
<script type="application/x-fake-answer">${JSON.stringify(ANSWER)}</script></body></html>`;

async function seeded() {
  const storage = await openSqliteStorage(":memory:");
  const gemini = new FakeModel(fakeGeminiHandlers({ pages: new Map([[URL, HTML]]) }));
  const r = await icpResearchNode(
    { url: URL },
    {
      storage,
      ctx: defaultContext(),
      now: () => new Date(),
      synthetic: false,
      lane: "paid_own_use",
      run_id: "run_ui",
      gemini,
      web: new FakeWebFetcher(new Map([[URL, { body: HTML }]])),
    },
  );
  if (r.status !== "done") throw new Error("seed research failed");
  return storage;
}

describe("offer research at 390 px (outbound Phase 4)", () => {
  it("seeded: research with its ICPs, TAM and campaign draft; no sideways scroll", async () => {
    const url = await start(await seeded());
    const page = await open(url, "/map/research");
    await page.waitForSelector('[data-testid="research-row"]');
    expect(await page.locator('[data-testid="research-icp"]').count()).toBe(2);
    const text = (await page.locator('[data-testid="research-row"]').textContent()) ?? "";
    expect(text).toContain("a hypothesis");
    expect(text).toContain("Companies House");
    expect(text).toContain("Census CBP");
    await page.locator("summary", { hasText: "Campaign draft" }).first().click();
    expect(await sideways(page)).toBe(0);
    await shot(page, "research-seeded");
    await page.close();
  }, 60_000);

  it("empty, then asking: the request opens a decision and records the choice through /decide", async () => {
    const storage = await openSqliteStorage(":memory:");
    const url = await start(storage);
    const page = await open(url, "/map/research");
    await page.waitForSelector('[data-testid="research-empty"]');
    const button = page.getByRole("button", { name: "Research it" });
    expect(await button.isDisabled()).toBe(true);
    await page.fill("#research-url", "http://not-https.example.com");
    expect(await button.isDisabled()).toBe(true);
    expect(await sideways(page)).toBe(0);
    await shot(page, "research-empty");
    const calls: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST") calls.push(new globalThis.URL(r.url()).pathname);
    });
    await page.fill("#research-url", URL);
    await button.click();
    await page.waitForSelector('[role="status"]');
    expect(await page.locator('[role="status"]').textContent()).toContain("Approved");
    expect(calls[0]).toBe("/api/decisions/request");
    expect(calls[1]).toMatch(/^\/api\/decisions\/[^/]+\/decide$/);
    expect(await storage.offerResearch.queued()).toHaveLength(1);
    await page.waitForSelector('[data-testid="research-row"]');
    expect(await page.locator('[data-testid="research-row"]').textContent()).toContain(
      "Approved, waiting to run",
    );
    expect(await sideways(page)).toBe(0);
    await shot(page, "research-queued");
    await page.close();
  }, 60_000);

  it("error: the API fails, the page says so and offers a retry", async () => {
    const url = await start(await openSqliteStorage(":memory:"));
    const page = await browser.newPage({ viewport: { width: W, height: 800 } });
    await page.route("**/api/outbound/research", (r) =>
      r.fulfill({
        status: 500,
        contentType: "application/json",
        body: '{"error":"database busy"}',
      }),
    );
    await page.goto(`${url}/#/map/research`);
    await page.waitForSelector('[role="alert"]');
    expect(await page.locator('[role="alert"]').textContent()).toContain("database busy");
    expect(await page.getByRole("button", { name: "Try again" }).count()).toBe(1);
    expect(await sideways(page)).toBe(0);
    await shot(page, "research-error");
    await page.close();
  }, 60_000);
});
