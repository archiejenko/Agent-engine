/**
 * Agent Engine OS M0 gate, in the browser at 390 px (missions plan §9): the shell on seeded, empty and
 * simulated-off data; live events (SSE and the polling fallback); a forced panel failure; reduced
 * motion; every old route; empty states with their cost; status cues; the engine controls behind a
 * confirm; and the one decisions path. AE_SCREENS=docs/screens/os-m0 saves the "after" screenshots.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { loadTokens } from "@ae/config";
import type { AgentAction } from "@ae/contracts";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../apps/api/src/app.ts";
import { runPhase5Gate } from "../apps/api/src/gates/phase5.ts";
import { markTestWorldLeadsSimulated } from "../apps/api/src/gates/test-world.ts";
import { MORE, redirectOf } from "../apps/dashboard/src/os/routes.ts";
import { useFixedClock } from "./fixed-clock.ts";

useFixedClock();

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
let seeded: Storage;
let seededUrl = "";
let emptyUrl = "";
let failUrl = "";

async function start(storage: Storage, failPanels?: string[]): Promise<string> {
  const api = createApp({
    runtime: "node",
    storage: () => storage,
    ...(failPanels ? { failPanels } : {}),
  });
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

let n = 0;
const action = (over: Partial<AgentAction>): AgentAction => ({
  action_id: `t${++n}`,
  at: new Date().toISOString(),
  run_id: `run-${n}`,
  graph_id: "pb-sme-outreach",
  node_id: "research",
  task_id: null,
  mission_id: null,
  mission_kind: null,
  entity_id: null,
  step: "read",
  agent: "Reader",
  phase: "start",
  action: "Reading a company's website and filings",
  reasons: [],
  quote_ref: null,
  cost_gbp: 0,
  synthetic: false,
  dry_run: true,
  ...over,
});

beforeAll(async () => {
  execFileSync("pnpm", ["build:dashboard"], { cwd: ROOT, stdio: "pipe" });
  seeded = await openSqliteStorage(":memory:");
  await runPhase5Gate(seeded, ROOT, { count: 400, leads: 3, letters: 3 });
  await markTestWorldLeadsSimulated(seeded);
  // One real agent acting now, and one simulated one (hidden unless the setting is on).
  await seeded.agentActions.append(action({}));
  await seeded.agentActions.append(
    action({ synthetic: true, agent: "Writer", step: "contact_email" }),
  );
  seededUrl = await start(seeded);
  emptyUrl = await start(await openSqliteStorage(":memory:"));
  failUrl = await start(seeded, ["brief"]);
  browser = await chromium.launch();
}, 240_000);

afterAll(async () => {
  await browser?.close();
  for (const s of servers) s.close();
});

async function open(
  base: string,
  hash: string,
  o: { reducedMotion?: "reduce" | "no-preference" } = {},
) {
  const ctx = await browser.newContext({
    viewport: { width: W, height: 844 },
    reducedMotion: o.reducedMotion ?? "no-preference",
  });
  const page = await ctx.newPage();
  await page.goto(`${base}/#${hash}`);
  await page.waitForSelector(".os-strip [data-pill-text]");
  await page.waitForFunction(
    () => (document.querySelector("main.app")?.textContent ?? "").trim().length > 0,
  );
  await page.waitForFunction(() => !document.querySelector('[data-panel-state="loading"]'), null, {
    timeout: 30_000,
  });
  return page;
}

/** The pill's text once the status request has answered (it reads "Checking" until then). */
const pill = async (p: Page) => {
  await p
    .waitForFunction(
      () => document.querySelector("[data-pill-text]")?.textContent?.trim() !== "Checking",
      undefined,
      { timeout: 10_000 },
    )
    .catch(() => {});
  return p.textContent("[data-pill-text]");
};
/** UI Phase 1: the pill shows one or two words (mockup); the agent count is in its accessible name. */
const PILL_NAME = ".os-strip .pill";
const agentsSay = async (p: Page) => p.getAttribute(PILL_NAME, "aria-label");
const sideways = (p: Page) =>
  p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

async function shot(p: Page, name: string) {
  if (!process.env.AE_OS_SCREENS) return;
  await p.screenshot({ path: join(ROOT, process.env.AE_OS_SCREENS, `os-${name}-after-${W}.png`) });
}

const SHELL_PAGES = [
  "/",
  "/agents",
  "/crm",
  "/money",
  "/sources",
  "/control",
  "/more",
  "/dictation",
];

describe("the shell at 390 px", () => {
  for (const [label, url] of [
    ["seeded", () => seededUrl],
    ["empty", () => emptyUrl],
  ] as const)
    it(`renders every tab with the bottom bar and pill, no sideways scroll (${label} data)`, async () => {
      for (const hash of SHELL_PAGES) {
        const p = await open(url(), hash);
        expect(await p.locator("nav.os-bottom a").allTextContents()).toEqual([
          "Hub",
          "Agents",
          "CRM",
          "Money",
          "Sources",
        ]);
        expect(await pill(p)).toMatch(/Dry run|Live|Paused|broken/);
        expect(await sideways(p)).toBe(0);
        await shot(
          p,
          `${hash === "/" ? "hub" : hash.slice(1)}${label === "empty" ? "-empty" : ""}`,
        );
        await p.context().close();
      }
    }, 120_000);

  it("every control in the shell is at least 44 × 44 px", async () => {
    const p = await open(seededUrl, "/more");
    await p.click(".os-strip .pill");
    await p.waitForSelector(".sheet");
    const small = await p.evaluate(() =>
      [
        ...document.querySelectorAll(
          "header.os-top a, .os-strip button, .os-fab, nav.os-bottom a, .sheet button, .sheet a, .sheet input, main .sheet-list a",
        ),
      ]
        .map((el) => {
          const r = el.getBoundingClientRect();
          return {
            what: (el.textContent ?? el.tagName).trim().slice(0, 30),
            w: r.width,
            h: r.height,
          };
        })
        .filter((b) => b.w < 44 || b.h < 44),
    );
    expect(small).toEqual([]);
    await shot(p, "engine-sheet");
    await p.context().close();
  });

  it("the type never goes under 11 px on the new screens", async () => {
    const p = await open(seededUrl, "/missions");
    await p.click(".os-strip .pill");
    await p.waitForSelector(".sheet");
    const tiny = await p.evaluate(() =>
      [...document.querySelectorAll(".os *")]
        .filter((el) => el.closest(".legacy") === null && (el.textContent ?? "").trim())
        .map((el) => Number.parseFloat(getComputedStyle(el).fontSize))
        .filter((px) => px < 11),
    );
    expect(tiny).toEqual([]);
    await p.context().close();
  });
});

describe("simulated data stays off unless switched on (rule 10)", () => {
  it("the pill counts the real agent only; switching the setting on adds the simulated one", async () => {
    const p = await open(seededUrl, "/missions");
    await p.waitForFunction(() =>
      /1 agent working/.test(
        document.querySelector(".os-strip .pill")?.getAttribute("aria-label") ?? "",
      ),
    );
    await p.click(".os-strip .pill");
    await p.check("#sim");
    await p.waitForFunction(() =>
      /2 agents working/.test(
        document.querySelector(".os-strip .pill")?.getAttribute("aria-label") ?? "",
      ),
    );
    await p.uncheck("#sim");
    await p.waitForFunction(() =>
      /1 agent working/.test(
        document.querySelector(".os-strip .pill")?.getAttribute("aria-label") ?? "",
      ),
    );
    await p.context().close();
  }, 60_000);
});

describe("live events", () => {
  it("arrive over server-sent events", async () => {
    const p = await open(emptyUrl, "/missions");
    await pill(p);
    expect(await agentsSay(p)).toMatch(/no agents working/);
    // The empty world gets one action while the page is open.
    const storage = await openSqliteStorage(":memory:");
    const url = await start(storage);
    const q = await open(url, "/missions");
    await q.waitForFunction(
      () => document.querySelector(".pill")?.getAttribute("data-transport") === "sse",
      null,
      {
        timeout: 15_000,
      },
    );
    await storage.agentActions.append(action({}));
    await q.waitForFunction(
      () =>
        /1 agent working/.test(
          document.querySelector(".os-strip .pill")?.getAttribute("aria-label") ?? "",
        ),
      null,
      {
        timeout: 15_000,
      },
    );
    await p.context().close();
    await q.context().close();
  }, 60_000);

  it("fall back to polling when the stream is blocked, within 30 s", async () => {
    const storage = await openSqliteStorage(":memory:");
    const url = await start(storage);
    const ctx = await browser.newContext({ viewport: { width: W, height: 844 } });
    await ctx.route(/\/api\/live(\?|$)/, (r) => r.abort());
    const page = await ctx.newPage();
    await page.goto(`${url}/#/missions`);
    await page.waitForFunction(
      () => document.querySelector(".pill")?.getAttribute("data-transport") === "polling",
      null,
      {
        timeout: 15_000,
      },
    );
    const t0 = Date.now();
    await storage.agentActions.append(action({}));
    await page.waitForFunction(
      () =>
        /1 agent working/.test(
          document.querySelector(".os-strip .pill")?.getAttribute("aria-label") ?? "",
        ),
      null,
      {
        timeout: 32_000,
      },
    );
    expect(Date.now() - t0).toBeLessThanOrEqual(31_000);
    await ctx.close();
  }, 60_000);
});

describe("one failed query doesn't take the page down", () => {
  it("the forced-failure panel shows its error; every other panel renders", async () => {
    // UI Phase 1: the panel cockpit lives under Control › Old pages (the Hub is its own page).
    const p = await open(failUrl, "/more/home");
    const states = await p.evaluate(() =>
      [...document.querySelectorAll("[data-panel-state]")].map((el) => ({
        title: el.getAttribute("aria-label"),
        state: el.getAttribute("data-panel-state"),
      })),
    );
    const failed = states.filter((s) => s.state === "error");
    expect(failed.length).toBe(1);
    expect(states.filter((s) => s.state === "ok").length).toBeGreaterThan(3);
    expect(await p.locator(".os-strip [data-pill-text]").isVisible()).toBe(true);
    await shot(p, "forced-failure");
    await p.context().close();
  });
});

describe("motion only for real events, and none under reduced motion", () => {
  it("the live pulse animates normally and is static with prefers-reduced-motion", async () => {
    const normal = await open(seededUrl, "/missions");
    await normal.waitForSelector('.pill .mark[data-status="live"][data-pulse="on"]');
    expect(await normal.evaluate(() => document.getAnimations().length)).toBeGreaterThan(0);
    await normal.context().close();
    const reduced = await open(seededUrl, "/missions", { reducedMotion: "reduce" });
    await reduced.waitForSelector('.pill .mark[data-status="live"]');
    expect(await reduced.evaluate(() => document.getAnimations().length)).toBe(0);
    await reduced.context().close();
  });

  it("no motion when nothing is happening", async () => {
    const p = await open(emptyUrl, "/missions");
    expect(await p.evaluate(() => document.getAnimations().length)).toBe(0);
    await p.context().close();
  });
});

describe("status colours always carry their cue", () => {
  it("live has a halo, earning a ring; the cue matches tokens.json", async () => {
    const p = await open(seededUrl, "/missions");
    await p.waitForSelector('.mark[data-status="live"]');
    const cue = loadTokens().status_cue;
    const marks = await p.evaluate(() =>
      [...document.querySelectorAll(".mark")].map((el) => ({
        status: el.getAttribute("data-status") as string,
        cue: el.getAttribute("data-cue"),
        halo: getComputedStyle(el, "::after").borderTopStyle,
      })),
    );
    expect(marks.length).toBeGreaterThan(0);
    for (const m of marks) expect(m.cue).toBe(cue[m.status as keyof typeof cue]);
    expect(marks.find((m) => m.status === "live")?.halo).toBe("solid");
    await p.context().close();
  });
});

describe("old routes", () => {
  const OLD = [
    "/",
    "/?tab=queue",
    "/?tab=quality",
    "/ideas",
    "/board",
    "/vault",
    "/vault/ideas",
    "/crm",
    "/crm/facts",
    "/crm/verify",
    "/inbox",
    "/inbox/letters",
    "/controls",
    "/controls/keys",
    "/overview",
    "/metrics",
    "/facts",
    "/golden",
    "/review",
    "/letters",
    ...MORE.map((m) => m.path),
  ];

  it("each lands on a page that renders (no blank, no 'Nothing here')", async () => {
    for (const r of OLD) {
      const p = await open(seededUrl, r);
      const hash = await p.evaluate(() => window.location.hash.slice(1));
      expect(redirectOf(hash), `${r} → ${hash} redirects again`).toBeNull();
      const text = (await p.textContent("main.app")) ?? "";
      expect(text.trim().length, r).toBeGreaterThan(20);
      // The not-found fallback, not a page that happens to say "Nothing here acts".
      expect(text, r).not.toContain("There's no page at");
      await p.context().close();
    }
  }, 180_000);

  it("/controls opens the engine sheet", async () => {
    const p = await open(seededUrl, "/controls");
    await p.waitForSelector('.sheet[aria-label="Engine"]');
    await p.context().close();
  });
});

describe("empty states", () => {
  it("each one offers an action and says what it costs", async () => {
    for (const hash of ["/missions", "/map", "/no-such-page"]) {
      const p = await open(emptyUrl, hash);
      const empties = await p.evaluate(() =>
        [...document.querySelectorAll("[data-empty-state]")].map((el) => ({
          action: el.querySelector("a[data-action-cost]")?.getAttribute("data-action-cost") ?? null,
          text: el.textContent ?? "",
        })),
      );
      expect(empties.length, hash).toBeGreaterThan(0);
      for (const e of empties) {
        expect(e.action, hash).toBeTruthy();
        expect(e.text, hash).toMatch(/Estimated cost: £/);
      }
      await p.context().close();
    }
  }, 60_000);
});

describe("home screen (iOS)", () => {
  it("serves the manifest (standalone, navy) and every icon it names", async () => {
    const m = (await (await fetch(`${seededUrl}/manifest.webmanifest`)).json()) as {
      display: string;
      theme_color: string;
      icons: { src: string }[];
    };
    expect(m.display).toBe("standalone");
    expect(m.theme_color).toBe(loadTokens().base.bg);
    for (const i of m.icons) {
      const r = await fetch(`${seededUrl}${i.src}`);
      expect(r.headers.get("content-type"), i.src).toBe("image/png");
    }
    const html = readFileSync(join(DIST, "index.html"), "utf8");
    expect(html).toContain('name="apple-mobile-web-app-capable" content="yes"');
    expect(html).toContain('rel="apple-touch-icon"');
    expect(html).toContain('crossorigin="use-credentials"');
  });
});

describe("engine controls sit behind a confirm", () => {
  const controls = async () =>
    (await (await fetch(`${seededUrl}/api/controls`)).json()) as {
      kill_global: boolean;
      queue_paused: boolean;
    };

  it("pause asks first; cancel changes nothing; confirm pauses; resume undoes it", async () => {
    const p = await open(seededUrl, "/missions");
    await p.click(".os-strip .pill");
    await p.click('.sheet button:has-text("Pause")');
    await p.waitForSelector('.sheet[aria-label="Pause the queue"]');
    await p.click('.sheet button:has-text("Cancel")');
    expect((await controls()).queue_paused).toBe(false);
    await p.click('.sheet button:has-text("Pause")');
    await p.click('.sheet button:has-text("Pause queue")');
    await p.waitForSelector('.sheet [role="status"]');
    expect((await controls()).queue_paused).toBe(true);
    await p.waitForFunction(() =>
      /Paused/.test(document.querySelector("[data-pill-text]")?.textContent ?? ""),
    );
    await p.click('.sheet button:has-text("Resume")');
    await p.click('.sheet[aria-label="Resume the queue"] button:has-text("Resume")');
    await p.waitForSelector('.sheet [role="status"]');
    expect((await controls()).queue_paused).toBe(false);
    await p.context().close();
  }, 60_000);

  it("Go live can't be pressed: dry run is enforced in this build (rule 9)", async () => {
    const p = await open(seededUrl, "/missions");
    await p.click(".os-strip .pill");
    expect(await p.isDisabled('.sheet button:has-text("Go live")')).toBe(true);
    expect((await controls()).kill_global).toBe(true);
    await p.context().close();
  }, 60_000);

  it("stop everything switches external actions off and pauses the queue", async () => {
    const p = await open(seededUrl, "/missions");
    await p.click(".os-strip .pill");
    await p.click('.sheet button:has-text("Stop")');
    await p.click('.sheet[aria-label="Stop everything"] button:has-text("Stop everything")');
    await p.waitForSelector('.sheet [role="status"]');
    const c = await controls();
    expect(c.kill_global).toBe(true);
    expect(c.queue_paused).toBe(true);
    await fetch(`${seededUrl}/api/controls/queue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paused: false }),
    });
    await p.context().close();
  }, 60_000);
});

describe("one decisions path (rule 18)", () => {
  it("the Decisions page answers only through /api/decisions/:id/decide", async () => {
    const r = (await (
      await fetch(`${seededUrl}/api/decisions/request`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "pool_topup", amount_gbp: 7, note: "UI Phase 2 test" }),
      })
    ).json()) as { decision_id: string };
    const p = await open(seededUrl, "/decisions");
    const posts: string[] = [];
    p.on("request", (q) => {
      if (q.method() === "POST") posts.push(new URL(q.url()).pathname);
    });
    const card = p
      .locator('[data-testid="decisions-open"] .hub-decision[data-type="pool_topup"]')
      .first();
    await card.locator(".btn.primary").click();
    await expect
      .poll(async () => (await seeded.decisions.get(r.decision_id))?.status, { timeout: 10_000 })
      .not.toBe("open");
    expect(posts.every((x) => /^\/api\/decisions\/[^/]+\/decide$/.test(x))).toBe(true);
    expect(posts.length).toBeGreaterThan(0);
    const d = await seeded.decisions.get(r.decision_id);
    expect(d?.approval_id).toBeTruthy();
    await p.context().close();
  }, 60_000);

  it("a decision resolves only through /api/decisions/:id/decide, with a recorded approval", async () => {
    const r = (await (
      await fetch(`${seededUrl}/api/decisions/request`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "pool_topup", amount_gbp: 5, note: "M0 approvals test" }),
      })
    ).json()) as { decision_id: string };
    const p = await open(seededUrl, "/?tab=queue");
    const posts: string[] = [];
    p.on("request", (q) => {
      if (q.method() === "POST") posts.push(new URL(q.url()).pathname);
    });
    await p.click('.card.decision:has-text("top-up") button:has-text("Record the top-up")');
    await expect
      .poll(async () => (await seeded.decisions.get(r.decision_id))?.status, { timeout: 10_000 })
      .toBe("decided");
    expect(posts.filter((x) => x.startsWith("/api/decisions/"))).toEqual([
      `/api/decisions/${r.decision_id}/decide`,
    ]);
    const d = await seeded.decisions.get(r.decision_id);
    expect(d?.status).toBe("decided");
    expect(d?.approval_id).toBeTruthy();
    expect(await seeded.ownerApprovals.get(d?.approval_id as string)).not.toBeNull();
    await p.context().close();
  }, 60_000);
});

describe("gate review of UI Phases 2–3 (Archie, 2026-12-20)", () => {
  it("Needs you: ranked on the server; only hot replies get the hot style; data checks open as one list", async () => {
    const p = await open(seededUrl, "/");
    await p.waitForSelector('[data-testid="needs-you"] .hub-decision');
    const types = await p
      .locator('[data-testid="needs-you"] .hub-decision[data-hot="1"]')
      .evaluateAll((els) => els.map((e) => e.getAttribute("data-type")));
    for (const t of types)
      expect(["reply", "hot_reply", "reply_review", "draft", "opportunity_draft"]).toContain(t);
    // The seeded world's quarantined records are one grouped list on the Decisions page.
    await p.goto(`${seededUrl}/#/decisions?only=data_checks`);
    await p.waitForSelector('[data-testid="decisions-open"] .hub-decision');
    const listed = await p
      .locator('[data-testid="decisions-open"] .hub-decision')
      .evaluateAll((els) => els.map((e) => e.getAttribute("data-type")));
    expect(listed.length).toBeGreaterThan(1);
    expect(listed.every((t) => t === "quarantine" || t === "data_conflict")).toBe(true);
    expect(await p.textContent("h1.pg-title")).toContain("data checks");
    await p.context().close();
  }, 60_000);

  it("the dry-run pill shows once, in the top bar, on every new page", async () => {
    for (const route of ["/", "/agents", "/crm", "/money", "/sources", "/decisions"]) {
      const p = await open(seededUrl, route);
      expect(await p.locator(".pill").count(), route).toBe(1);
      expect(await p.locator("main .pg-chip:text-is('Dry run')").count(), route).toBe(0);
      await p.context().close();
    }
  }, 90_000);

  it("Companies: 50 a page, with paging", async () => {
    const p = await open(seededUrl, "/crm/companies");
    await p.waitForSelector('[data-testid="company-list"] .pg-company');
    const total = (await (await fetch(`${seededUrl}/api/crm?limit=1`)).json()) as { total: number };
    const cards = () => p.locator('[data-testid="company-list"] .pg-company').count();
    expect(await cards()).toBe(Math.min(50, total.total));
    if (total.total > 50) {
      const first = await p
        .locator('[data-testid="company-list"] .pg-company')
        .first()
        .textContent();
      await p.click('[data-testid="company-pager"] button:has-text("Next")');
      await expect
        .poll(() => p.locator('[data-testid="company-list"] .pg-company').first().textContent())
        .not.toBe(first);
      expect(await p.textContent('[data-testid="company-pager"]')).toContain("page 2");
    }
    await p.context().close();
  }, 60_000);

  it("Add note saves through the Vault; Never contact asks first and uses the one suppression path", async () => {
    const list = (await (await fetch(`${seededUrl}/api/crm?limit=200`)).json()) as {
      rows: { business_id: string }[];
    };
    // A UK company that isn't already on the suppression list (earlier tests change the shared world).
    let id = "";
    for (const r of list.rows.filter((x) => x.business_id.startsWith("gb-ch:"))) {
      const c = (await (
        await fetch(`${seededUrl}/api/crm/${encodeURIComponent(r.business_id)}?synthetic=1`)
      ).json()) as { opted_out: boolean };
      if (!c.opted_out) {
        id = r.business_id;
        break;
      }
    }
    expect(id).not.toBe("");
    const number = id.slice("gb-ch:".length);
    const p = await open(seededUrl, `/crm/${encodeURIComponent(id)}`);
    const writes: string[] = [];
    p.on("request", (q) => {
      if (q.method() !== "GET") writes.push(`${q.method()} ${new URL(q.url()).pathname}`);
    });
    await p.waitForSelector('[data-testid="company-notes"] button:has-text("Add note")');

    await p.click('[data-testid="company-notes"] button:has-text("Add note")');
    await p.fill("#company-note", "Rang them: call back in January");
    await p.click('[data-testid="company-notes"] button:has-text("Save note")');
    await p.waitForSelector('[data-testid="company-notes"] li:has-text("call back in January")');
    expect(writes).toEqual(["PUT /api/vault/note"]);

    // Never contact: nothing is sent until it's confirmed; Cancel changes nothing.
    await p.click('[data-testid="never-contact"] button:has-text("Never contact")');
    await p.waitForSelector('[role="alertdialog"]');
    await p.click('[role="alertdialog"] button:has-text("Cancel")');
    expect(writes).toEqual(["PUT /api/vault/note"]);
    expect(await seeded.suppressions.isSuppressed(`entity:${number}`)).toBe(false);

    await p.click('[data-testid="never-contact"] button:has-text("Never contact")');
    expect(await p.isDisabled('[role="alertdialog"] button:has-text("Yes, never contact")')).toBe(
      true,
    );
    await p.fill("#never-reason", "Asked by phone");
    await p.click('[role="alertdialog"] button:has-text("Yes, never contact")');
    await expect
      .poll(() => seeded.suppressions.isSuppressed(`entity:${number}`), { timeout: 10_000 })
      .toBe(true);
    expect(writes).toEqual(["PUT /api/vault/note", "POST /api/suppressions"]);
    await p.waitForSelector('[data-testid="never-contact-on"]');
    await p.context().close();
  }, 60_000);
});

describe("go-live checklist in Blocked by you (Archie, 2026-12-21)", () => {
  it("lists the first-send steps by lead time, the role-only line, and every stage in order", async () => {
    const p = await open(seededUrl, "/");
    await p.waitForSelector('[data-testid="golive-first-send"] .gl-step');
    const first = p.locator('[data-testid="golive-first-send"] .gl-step');
    expect(await first.first().getAttribute("data-step")).toBe("s6.domains");
    expect(await first.first().textContent()).toContain("takes ~4–6 weeks, start first");
    expect(await p.textContent('[data-testid="golive-role-only"]')).toBe(
      "First sends go to role addresses only until the LIA and notice page are set.",
    );
    const stages = await p
      .locator('[data-testid="golive-stages"] [data-stage]')
      .evaluateAll((els) => els.map((e) => e.getAttribute("data-stage")));
    expect(stages).toEqual([
      "1",
      "1b",
      "1c",
      "1d",
      "2",
      "3",
      "4",
      "5",
      "0",
      "6",
      "6b",
      "7",
      "8",
      "ongoing",
    ]);
    // A stage opens to its steps; an unrecorded step is grey "You confirm", never "Done".
    await p.click('[data-testid="golive-stages"] details[data-stage="0"] summary');
    const ico = p.locator('[data-step="s0.ico"]');
    expect(await ico.getAttribute("data-status")).toBe("confirm");
    expect(await ico.locator(".gl-status").textContent()).toBe("You confirm");
    await p.click('[data-testid="golive-stages"] details[data-stage="6"] summary');
    expect(await p.locator('[data-step="s6.booking_link"] .gl-blocks').textContent()).toBe(
      "Blocks first sale",
    );
    // Nothing overflows sideways at 390 px.
    const wide = await p.evaluate(() => document.documentElement.scrollWidth);
    expect(wide).toBeLessThanOrEqual(W);
    await p.context().close();
  }, 60_000);
});
