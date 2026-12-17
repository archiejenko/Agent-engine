import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadSalesLinkConfig, rawOpportunity1 } from "@ae/config";
import { decide, startOfferClaim } from "@ae/infra";
import { createOfferLink, newOfferToken, OFFER_TOKEN } from "@ae/opportunity";
import { FakeStripe } from "@ae/ports";
import type { DecisionRow, StoredTask } from "@ae/storage";
import { describe, expect, it } from "vitest";
import {
  type AccessApp,
  accessVerdict,
  liveHost,
  opensToEveryone,
  ownerOnly,
  toAccessApp,
  wranglerHosts,
} from "./access-check.ts";
import { createApp } from "./app.ts";
import { entity, type Harness, opportunityHarness } from "./gates/opportunity-harness.ts";
import { memoryRateLimiter, PUBLIC_ACCESS_PATHS } from "./public-host.ts";

/**
 * Archie's conditions for the public checkout page (v4 Phase 4c approval, 2026-12-04), one block each:
 * 1. served on the public Bypass host, never behind Access, plus a check that fails if it would be;
 * 2. tokens unguessable and single use, one live link per business;
 * 3. noindex and rate-limited;
 * 4. the page shows only the business name, the offer and the price.
 */
const PUBLIC = "sites.ejtech.example";
const DASH = "engine.ejtech.co.uk";
const OPP = "opp_uk_gm_website_retainer_email";

function priced() {
  // biome-ignore lint/suspicious/noExplicitAny: a test sets the prices Archie will set.
  const raw = structuredClone(rawOpportunity1()) as Record<string, any>;
  raw.arms.price = [
    { arm: "P1", monthly_gbp: 49, assumed: false },
    { arm: "P2", monthly_gbp: 99, assumed: false },
  ];
  raw.route.offer.setup_gbp = 150;
  return raw;
}

async function world(o: { publicHost?: string | null; limit?: number } = {}) {
  const h = await opportunityHarness({ raw: priced(), synthetic: false });
  await h.sign();
  const stripe = new FakeStripe("whsec_pub");
  const limiter = memoryRateLimiter(o.limit ?? 1000, 60);
  const app = createApp({
    runtime: "worker",
    storage: () => h.storage,
    decide: (t, d, e) => h.service.decide(t, d, e),
    payments: { provider: stripe, webhookSecret: "whsec_pub", publicBaseUrl: `https://${PUBLIC}` },
    hosts: { public: o.publicHost === undefined ? PUBLIC : o.publicHost },
    claimLimiter: () => limiter,
  });
  const get = (host: string, path: string, ip = "198.51.100.1") =>
    app.request(`https://${host}${path}`, { headers: { "cf-connecting-ip": ip } });
  const pay = (host: string, path: string, ip = "198.51.100.1") =>
    app.request(`https://${host}/public${path}`, {
      method: "POST",
      headers: { "cf-connecting-ip": ip },
      body: new URLSearchParams({ name: "Sam", email: "sam@buyer.example", accept: "1" }),
    });
  return { h, app, stripe, get, pay };
}

async function sentTouch(h: Harness, i: number, o: { blankName?: boolean } = {}) {
  await h.seed(i);
  const t = (await h.service.startOpportunityTouch(entity(i), { holdout: false }))
    .task as StoredTask;
  await h.drain();
  await decide(h.dd, ((await h.card(t.task_id)) as DecisionRow).id, "approve", "archie");
  await h.drain();
  const [touch] = (await h.storage.touchesForBusiness(`gb-ch:${entity(i)}`)).filter(
    (x) => x.status === "sent",
  );
  if (!touch) throw new Error("no sent touch");
  // The register's entry for the business (blank: the register has no name for it).
  const run = (await h.storage.runs.start({ kind: "test-entity" })).run_id;
  await h.storage.entities.upsertMany(
    [
      {
        entity_id: entity(i),
        name: o.blankName ? "" : "Acme Plumbing Ltd",
        name_normalised: o.blankName ? "" : "acme plumbing",
        postcode: "M1 1AA",
        lad_code: "E08000003",
        company_status: "active",
        accounts_category: null,
        sic_codes: [],
        charges_count: null,
        incorporation_date: "2012-03-01",
      },
    ],
    run,
  );
  return touch;
}

async function link(h: Harness, touchId: string) {
  const l = await createOfferLink(h.storage, {
    touch_id: touchId,
    created_by: "archie",
    now: new Date(),
  });
  if ("refused" in l) throw new Error(l.refused);
  return l;
}

// ---- 1. Public host, never behind Access

const DOMAIN_WIDE: AccessApp = {
  name: "engine",
  domains: ["ejtech.co.uk", "*.ejtech.co.uk"],
  policies: [{ decision: "allow", include: [{ email: { email: "owner@example.com" } }] }],
};
// Follow-up 2: the Bypass lists only the public routes' paths; the rest of the host is behind Allow.
const BYPASS: AccessApp = {
  name: "public pages",
  domains: PUBLIC_ACCESS_PATHS.map((p) => `sites.ejtech.co.uk${p}`),
  policies: [{ decision: "bypass", include: [{ everyone: {} }] }],
};
const WHOLE_HOST_BYPASS: AccessApp = {
  ...BYPASS,
  name: "whole host",
  domains: ["sites.ejtech.co.uk"],
};
const hosts = {
  publicHost: "sites.ejtech.co.uk" as string | null,
  dashboardHost: "engine.ejtech.co.uk",
  ownerEmail: "owner@example.com" as string | null,
};

describe("condition 1: claim pages are on the public Bypass host, never behind Access", () => {
  it("the Access check fails while only the domain-wide Access app covers the public host", () => {
    const v = accessVerdict([DOMAIN_WIDE], hosts);
    expect(v.ok).toBe(false);
    expect(v.lines.join("\n")).toMatch(/claim\/offer\/probe sits behind Access \("engine"\)/);
  });
  it("passes with a Bypass-for-Everyone app on the public host, and the dashboard stays behind Access", () => {
    const v = accessVerdict([DOMAIN_WIDE, BYPASS], hosts);
    expect(v.ok).toBe(true);
    // the dashboard's /api, "engine lets in your email only", the 7 public paths, and
    // "everything else is behind Access"
    expect(v.lines.filter((l) => l.startsWith("ok"))).toHaveLength(10);
  });
  it("follow-up 2: a Bypass on the whole public host fails (/, the dashboard's files, /api, letters)", () => {
    const v = accessVerdict([DOMAIN_WIDE, WHOLE_HOST_BYPASS], hosts);
    expect(v.ok).toBe(false);
    const text = v.lines.join("\n");
    expect(text).toMatch(/Bypass is too wide/);
    for (const p of ["/ (", "/assets/index.js", "/api/health", "/stop/probe", "/x402/check"])
      expect(text).toContain(p);
  });
  it("follow-up 2: with no Access app over the rest of the public host, the check fails", () => {
    const onlyDash = { ...DOMAIN_WIDE, domains: ["engine.ejtech.co.uk"] };
    const v = accessVerdict([onlyDash, BYPASS], hosts);
    expect(v.ok).toBe(false);
    expect(v.lines.join("\n")).toMatch(/\/inbox \(no Access app\)/);
  });
  it("follow-up 2: a Bypass missing the Telegram webhook fails", () => {
    const noTg = {
      ...BYPASS,
      domains: BYPASS.domains.filter((d) => !d.endsWith("/webhooks/telegram")),
    };
    const v = accessVerdict([DOMAIN_WIDE, noTg], hosts);
    expect(v.ok).toBe(false);
    expect(v.lines.join("\n")).toMatch(/webhooks\/telegram sits behind Access/);
  });
  it("a Bypass that doesn't include Everyone still counts as behind Access", () => {
    const partial = {
      ...BYPASS,
      policies: [{ decision: "bypass", include: [{ ip: { ip: "203.0.113.0/24" } }] }],
    };
    expect(accessVerdict([DOMAIN_WIDE, partial], hosts).ok).toBe(false);
  });
  it("a Bypass scoped to /claim alone leaves /public/claim behind Access: fails", () => {
    const scoped = {
      ...BYPASS,
      domains: ["sites.ejtech.co.uk/claim/*", "sites.ejtech.co.uk/webhooks/*"],
    };
    const v = accessVerdict([DOMAIN_WIDE, scoped], hosts);
    expect(v.ok).toBe(false);
    expect(v.lines.join("\n")).toMatch(/public\/claim\/offer\/probe sits behind Access/);
  });
  it("an exact-host Access app with a short path vs a wildcard with a longer one: both must agree", () => {
    const wildPath: AccessApp = {
      name: "wild claim lock",
      domains: ["*.ejtech.co.uk/claim/offer/probe"],
      policies: [{ decision: "allow", include: [{ everyone: {} }] }],
    };
    expect(accessVerdict([DOMAIN_WIDE, BYPASS, wildPath], hosts).ok).toBe(false);
  });
  it("a bypass that would also open the dashboard's /api fails", () => {
    const everything = { ...BYPASS, name: "too wide", domains: ["*.ejtech.co.uk"] };
    const v = accessVerdict([everything], hosts);
    expect(v.ok).toBe(false);
    expect(v.lines.join("\n")).toMatch(/engine\.ejtech\.co\.uk\/api would be public/);
  });
  it("review fix 6: no public host FAILS (it used to skip)", () => {
    const v = accessVerdict([DOMAIN_WIDE], { ...hosts, publicHost: null });
    expect(v.ok).toBe(false);
    expect(v.lines.join("\n")).toMatch(/FAIL PUBLIC_BASE_URL is empty/);
  });
  it("review fix 6: 0.0.0.0/0, ::/0, a country rule and Everyone all count as open to everyone", () => {
    expect(opensToEveryone({ everyone: {} })).toBe(true);
    expect(opensToEveryone({ ip: { ip: "0.0.0.0/0" } })).toBe(true);
    expect(opensToEveryone({ ip: { ip: "::/0" } })).toBe(true);
    expect(opensToEveryone({ geo: { country_code: "GB" } })).toBe(true);
    expect(opensToEveryone({ ip: { ip: "203.0.113.0/24" } })).toBe(false);
    expect(opensToEveryone({ email: { email: "owner@example.com" } })).toBe(false);
    for (const rule of [{ ip: { ip: "0.0.0.0/0" } }, { geo: { country_code: "GB" } }]) {
      const open = { ...BYPASS, policies: [{ decision: "bypass", include: [rule] }] };
      // a 0.0.0.0/0 or country Bypass on the whole host opens the dashboard's paths: fails
      const wide = { ...open, name: "wide", domains: ["*.ejtech.co.uk"] };
      expect(accessVerdict([wide], hosts).ok).toBe(false);
    }
  });
  it("review fix 5: a guarding Access policy that isn't limited to the owner's email fails", () => {
    expect(ownerOnly(DOMAIN_WIDE.policies[0] as never, "OWNER@example.com")).toBe(true);
    const loose: [string, Record<string, unknown>[]][] = [
      ["domain", [{ email_domain: { domain: "example.com" } }]],
      ["everyone", [{ everyone: {} }]],
      ["login methods", [{ login_method: { id: "otp" } }]],
      ["other person", [{ email: { email: "owner@example.com" } }, { email: { email: "x@y.z" } }]],
      ["group", [{ group: { id: "g1" } }]],
      ["whole internet", [{ ip: { ip: "0.0.0.0/0" } }]],
      ["country", [{ geo: { country_code: "GB" } }]],
    ];
    for (const [why, include] of loose) {
      const app = { ...DOMAIN_WIDE, policies: [{ decision: "allow", include }] };
      const v = accessVerdict([app, BYPASS], hosts);
      expect(v.ok, why).toBe(false);
      expect(v.lines.join("\n"), why).toMatch(/lets in more than your email/);
    }
    // a deny policy alongside the owner's allow is fine
    const withDeny = {
      ...DOMAIN_WIDE,
      policies: [...DOMAIN_WIDE.policies, { decision: "deny", include: [{ everyone: {} }] }],
    };
    expect(accessVerdict([withDeny, BYPASS], hosts).ok).toBe(true);
    // no owner email configured: fails rather than guess
    expect(accessVerdict([DOMAIN_WIDE, BYPASS], { ...hosts, ownerEmail: null }).ok).toBe(false);
  });
  it("review fix 6: PUBLIC_BASE_URL is read from the shell, vars and env vars; disagreement fails", () => {
    const cfg = (o: Record<string, unknown>) =>
      JSON.stringify({ name: "ae", routes: [{ pattern: "engine.ejtech.co.uk" }], ...o });
    expect(
      wranglerHosts(cfg({}), { PUBLIC_BASE_URL: "https://sites.ejtech.co.uk" }).publicHost,
    ).toBe("sites.ejtech.co.uk");
    expect(
      wranglerHosts(cfg({ env: { production: { vars: { PUBLIC_BASE_URL: "https://a.b.c/" } } } }))
        .publicHost,
    ).toBe("a.b.c");
    const clash = wranglerHosts(cfg({ vars: { PUBLIC_BASE_URL: "https://a.b.c" } }), {
      PUBLIC_BASE_URL: "https://d.e.f",
    });
    expect(clash.publicHost).toBeNull();
    expect(clash.publicHostProblem).toMatch(/differs/);
    expect(
      wranglerHosts(cfg({ vars: { PUBLIC_BASE_URL: "not a url" } })).publicHostProblem,
    ).toMatch(/isn't a URL/);
    expect(wranglerHosts(cfg({}), { OWNER_EMAIL: " Owner@Example.com " }).ownerEmail).toBe(
      "owner@example.com",
    );
  });
  it("review fix 6: the live Worker's PUBLIC_BASE_URL binding is compared with the config", () => {
    const pt = (text: string) => [{ type: "plain_text", name: "PUBLIC_BASE_URL", text }];
    expect(liveHost(pt("https://sites.ejtech.co.uk"), null).host).toBe("sites.ejtech.co.uk");
    expect(liveHost(pt("https://other.ejtech.co.uk"), "sites.ejtech.co.uk").problem).toMatch(
      /differs/,
    );
    const secret = [{ type: "secret_text", name: "PUBLIC_BASE_URL" }];
    expect(liveHost(secret, null).problem).toMatch(/secret the check can't read/);
    expect(liveHost(secret, "sites.ejtech.co.uk").host).toBe("sites.ejtech.co.uk");
    expect(liveHost([], null)).toMatchObject({ host: null, problem: null });
  });
  it("review fix 6: a failed --live check says the deploy is ALREADY LIVE", () => {
    const src = readFileSync(
      fileURLToPath(new URL("../../../scripts/check-access.ts", import.meta.url)),
      "utf8",
    );
    expect(src).toMatch(/ALREADY LIVE/);
    expect(src).not.toMatch(/nothing to check/);
  });
  it("reads the Cloudflare API's application shapes (destinations, the older self_hosted_domains)", () => {
    expect(
      toAccessApp(
        {
          name: "a",
          destinations: [
            { type: "public", uri: "sites.ejtech.co.uk" },
            { type: "private", hostname: "x" },
          ],
          self_hosted_domains: ["ignored.ejtech.co.uk"],
        },
        [],
      ).domains,
    ).toEqual(["sites.ejtech.co.uk"]);
    expect(
      toAccessApp({ name: "b", self_hosted_domains: ["old.ejtech.co.uk"] }, []).domains,
    ).toEqual(["old.ejtech.co.uk"]);
  });
  it("wrangler.jsonc: the dashboard host, the public host (sites.ejtech.co.uk, 2026-12-17), and the rate limit matches the config", () => {
    const w = wranglerHosts(
      readFileSync(fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)), "utf8"),
    );
    expect(w.dashboardHost).toBe(DASH);
    expect(w.publicHost).toBe("sites.ejtech.co.uk");
    expect(w.publicHostProblem).toBeNull();
    expect(w.customDomains).toContain("sites.ejtech.co.uk");
    const rl = loadSalesLinkConfig().public_rate_limit;
    expect(w.claimRateLimit?.simple).toEqual({ limit: rl.limit, period: rl.period_s });
  });
  it("cf:deploy runs the Access check before deploying and probes the live host after", () => {
    const pkg = JSON.parse(
      readFileSync(fileURLToPath(new URL("../../../package.json", import.meta.url)), "utf8"),
    ) as { scripts: Record<string, string> };
    const steps = (pkg.scripts["cf:deploy"] ?? "").split("&&").map((s) => s.trim());
    const check = steps.indexOf("pnpm check:access");
    const deploy = steps.findIndex((s) => s.includes("@ae/api run cf:deploy"));
    expect(check).toBeGreaterThanOrEqual(0);
    expect(check).toBeLessThan(deploy);
    expect(steps.at(-1)).toBe("pnpm check:access --live");
  });

  it("the Worker answers claim pages only on the public host, and never /api there", async () => {
    const { h, get } = await world();
    const l = await link(h, (await sentTouch(h, 1)).touch_id);
    expect((await get(PUBLIC, `/claim/offer/${l.token}`)).status).toBe(200);
    const onDash = await get(DASH, `/claim/offer/${l.token}`);
    expect(onDash.status).toBe(404);
    expect(onDash.headers.get("x-robots-tag")).toMatch(/noindex/);
    expect((await get(DASH, "/api/health")).status).toBe(200);
    expect((await get(PUBLIC, "/api/health")).status).toBe(404);
    expect((await get(PUBLIC, "/api/sales/business/1")).status).toBe(404);
  });
  it("with no public host configured, claim pages answer nowhere (fail closed)", async () => {
    const { h, get } = await world({ publicHost: null });
    const l = await link(h, (await sentTouch(h, 2)).touch_id);
    expect((await get(PUBLIC, `/claim/offer/${l.token}`)).status).toBe(404);
    expect((await get(DASH, `/claim/offer/${l.token}`)).status).toBe(404);
  });
});

// ---- 2. Unguessable, single use, one per business

describe("condition 2: tokens are unguessable and single-use per business", () => {
  it("a token is 256 random bits (43 base64url characters), never repeated", () => {
    const seen = new Set(Array.from({ length: 2000 }, () => newOfferToken()));
    expect(seen.size).toBe(2000);
    for (const t of seen) expect(t).toMatch(OFFER_TOKEN);
  });
  it("a link pays once: the second checkout is refused, and the page then says so", async () => {
    const { h, get, pay } = await world();
    const l = await link(h, (await sentTouch(h, 3)).touch_id);
    expect(l.token).toMatch(OFFER_TOKEN);
    expect((await pay(PUBLIC, `/claim/offer/${l.token}`)).status).toBe(303);
    const again = await pay(PUBLIC, `/claim/offer/${l.token}`);
    expect(again.status).toBe(404);
    expect(await again.text()).toMatch(/already been used/);
    const page = await get(PUBLIC, `/claim/offer/${l.token}`);
    expect(page.status).toBe(404);
    expect(await page.text()).toMatch(/already been used/);
    expect((await h.storage.siteClaims.list({ includeSynthetic: true })).length).toBe(1);
  });
  it("two buyers racing the same link: exactly one checkout starts", async () => {
    const { h } = await world();
    const l = await link(h, (await sentTouch(h, 4)).touch_id);
    const at = new Date().toISOString();
    const r = await Promise.all([
      h.storage.offerLinks.consume(l.token, at),
      h.storage.offerLinks.consume(l.token, at),
      h.storage.offerLinks.consume(l.token, at),
    ]);
    expect(r.filter(Boolean)).toHaveLength(1);
  });
  it("making a new link for the business retires its earlier unused one", async () => {
    const { h, get } = await world();
    const t = await sentTouch(h, 5);
    const first = await link(h, t.touch_id);
    const second = await link(h, t.touch_id);
    const old = await get(PUBLIC, `/claim/offer/${first.token}`);
    expect(old.status).toBe(404);
    expect(await old.text()).toMatch(/newer link/);
    expect((await get(PUBLIC, `/claim/offer/${second.token}`)).status).toBe(200);
    expect((await h.storage.offerLinks.get(first.token))?.revoked_at).toBeTruthy();
  });
  it("a token of the wrong shape is never looked up; a checkout that fails to start leaves the link usable", async () => {
    const { h, get } = await world();
    expect((await get(PUBLIC, "/claim/offer/abc")).status).toBe(404);
    const l = await link(h, (await sentTouch(h, 6)).touch_id);
    const broken = {
      createCheckout: async () => {
        throw new Error("down");
      },
      createSubscriptionCheckout: async () => {
        throw new Error("down");
      },
    } as unknown as Parameters<typeof startOfferClaim>[3];
    const { loadInfraConfig, loadProductsConfig } = await import("@ae/config");
    await expect(
      startOfferClaim(h.storage, loadInfraConfig(), loadProductsConfig(), broken, {
        token: l.token,
        name: "Sam",
        email: "sam@buyer.example",
        accepted: true,
        publicBaseUrl: `https://${PUBLIC}`,
      }),
    ).rejects.toThrow(/down/);
    expect((await h.storage.offerLinks.get(l.token))?.used_at).toBeNull();
  });
});

// ---- 3. Noindex and rate-limited

describe("condition 3: responses are noindex and rate-limited", () => {
  it("every claim response says noindex (header and page) and never sends the token on as a Referer", async () => {
    const { h, get, pay } = await world();
    const l = await link(h, (await sentTouch(h, 7)).touch_id);
    for (const r of [
      await get(PUBLIC, `/claim/offer/${l.token}`),
      await get(PUBLIC, `/claim/offer/${l.token}/thanks`),
      await get(PUBLIC, `/claim/offer/${l.token}/cancelled`),
      await get(PUBLIC, `/claim/offer/${"x".repeat(43)}`),
      await pay(PUBLIC, `/claim/offer/${"x".repeat(43)}`),
    ]) {
      expect(r.headers.get("x-robots-tag")).toMatch(/noindex/);
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(await r.text()).toContain('<meta name="robots" content="noindex">');
    }
  });
  it("past the limit, a visitor gets 429 (noindex); another visitor is unaffected", async () => {
    const { h, get } = await world({ limit: 3 });
    const l = await link(h, (await sentTouch(h, 8)).touch_id);
    const path = `/claim/offer/${l.token}`;
    for (let i = 0; i < 3; i++) expect((await get(PUBLIC, path, "203.0.113.9")).status).toBe(200);
    const over = await get(PUBLIC, path, "203.0.113.9");
    expect(over.status).toBe(429);
    expect(over.headers.get("x-robots-tag")).toMatch(/noindex/);
    expect((await get(PUBLIC, path, "203.0.113.10")).status).toBe(200);
  });
  it("the in-memory limiter opens a fresh window after the period", async () => {
    let t = 0;
    const lim = memoryRateLimiter(2, 60, () => t);
    expect((await lim.limit({ key: "a" })).success).toBe(true);
    expect((await lim.limit({ key: "a" })).success).toBe(true);
    expect((await lim.limit({ key: "a" })).success).toBe(false);
    t = 60_000;
    expect((await lim.limit({ key: "a" })).success).toBe(true);
  });
});

// ---- 4. Only the business name, the offer and the price

describe("condition 4: the page shows only the business name, the offer and the price", () => {
  it("names the business, states the offer and the price; nothing internal", async () => {
    const { h, get } = await world();
    const t = await sentTouch(h, 9);
    const l = await link(h, t.touch_id);
    const html = await (await get(PUBLIC, `/claim/offer/${l.token}`)).text();
    const monthly = t.price_arm === "P2" ? 99 : 49;
    expect(html).toContain("A website for Acme Plumbing Ltd");
    expect(html).toContain("A mobile-ready website for your business");
    expect(html).toContain(`£150.00 setup, then £${monthly.toFixed(2)} a month`);
    const body = html.replace(l.token, "TOKEN");
    for (const secret of [
      t.touch_id,
      OPP,
      "opportunity",
      entity(9),
      "gb-ch:",
      `"${t.price_arm}"`,
      ` ${t.price_arm} `,
      "price arm",
      "holdout",
      "@",
    ])
      expect(body, secret).not.toContain(secret);
  });
  it("without a business name it says 'your business', never the company number", async () => {
    const { h, get } = await world();
    const l = await link(h, (await sentTouch(h, 10, { blankName: true })).touch_id);
    const html = await (await get(PUBLIC, `/claim/offer/${l.token}`)).text();
    expect(html).toContain("A website for your business");
    expect(html).not.toContain(entity(10));
  });
});
