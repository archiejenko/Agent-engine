/**
 * Archie's Phase 3 follow-up 2 (2026-12-13): "confirm that the bypass on the public host covers only the
 * offer pages and /webhooks/telegram, and that every dashboard and API route stays behind Cloudflare
 * Access … add a test or gate check that fails if any non-webhook API route is reachable without Access."
 *
 * This test walks every route the app registers (so a route added later is checked too):
 * - on the dashboard host, without an Access token, every route that isn't a listed public route is
 *   refused by the Worker itself (403), and so are the dashboard's files;
 * - on the public host, every route that isn't a listed public route is a 404, and the dashboard's files
 *   are never served there;
 * - the public list is exact, every entry is a real route, and the Access Bypass paths cover it exactly.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requireAccess } from "./access.ts";
import { parseJsonc } from "./access-check.ts";
import { createApp } from "./app.ts";
import {
  isClaimPath,
  isPublicRoute,
  PRIVATE_PROBE_PATHS,
  PUBLIC_ACCESS_PATHS,
  PUBLIC_ROUTES,
  routeRequest,
} from "./public-host.ts";

const TEAM = "https://team.example.cloudflareaccess.com";
const AUD = "aud-test";
const DASH = "engine.ejtech.co.uk";
const PUB = "sites.ejtech.example";

let storage: Storage;
let token: string;
let jwks: ReturnType<typeof createLocalJWKSet>;
const assetCalls: string[] = [];

beforeAll(async () => {
  storage = await openSqliteStorage(":memory:");
  const k = await generateKeyPair("RS256");
  jwks = createLocalJWKSet({
    keys: [{ ...(await exportJWK(k.publicKey)), kid: "k1", alg: "RS256" }],
  });
  token = await new SignJWT({ email: "archie@example.com" })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(TEAM)
    .setAudience(AUD)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(k.privateKey);
});
afterAll(async () => {
  await storage.close();
});

const app = () =>
  createApp({
    runtime: "worker",
    storage: () => storage,
    auth: requireAccess({
      teamDomain: TEAM,
      policyAud: AUD,
      ownerEmail: "archie@example.com",
      jwks,
    }),
    hosts: { public: PUB },
    assets: async (req) => {
      assetCalls.push(new URL(req.url).pathname);
      return new Response("<html>dashboard</html>", { status: 200 });
    },
    telegram: {
      secret: "s".repeat(32),
      api: null,
      chatId: null,
      userId: null,
      dashboardUrl: `https://${DASH}`,
    },
  });

/** Every registered (method, path) with its :params filled in, so it can be requested. */
function allRoutes() {
  const seen = new Map<string, { method: string; path: string }>();
  for (const r of app().routes) {
    if (r.method === "ALL" || r.path.includes("*")) continue;
    const path = r.path.replace(/:[A-Za-z_]+(\{[^}]*\})?/g, "probe");
    seen.set(`${r.method} ${path}`, { method: r.method, path });
  }
  return [...seen.values()];
}

const req = (host: string, method: string, path: string, withToken = false) =>
  app().request(`https://${host}${path}`, {
    method,
    headers: withToken ? { "cf-access-jwt-assertion": token } : {},
    ...(method === "GET" || method === "HEAD" ? {} : { body: "{}" }),
  });

describe("follow-up 2: nothing but the listed public routes answers without Cloudflare Access", () => {
  it("there are routes to check, and the public list is small and exact", () => {
    const routes = allRoutes();
    expect(routes.length).toBeGreaterThan(100);
    const pub = routes.filter((r) => isPublicRoute(r.method, r.path));
    // offer page (3 GETs + 1 POST), the details form (GET + POST), three webhooks
    expect(pub.map((r) => `${r.method} ${r.path}`).sort()).toEqual(
      [
        "GET /claim/details/probe",
        "GET /claim/offer/probe",
        "GET /claim/offer/probe/cancelled",
        "GET /claim/offer/probe/thanks",
        "POST /public/claim/details/probe",
        "POST /public/claim/offer/probe",
        "POST /webhooks/smartlead",
        "POST /webhooks/stripe",
        "POST /webhooks/telegram",
      ].sort(),
    );
    // every listed public route is a real route (no stale entries)
    for (const r of PUBLIC_ROUTES)
      expect(
        pub.some((p) => p.method === r.method && r.path.test(p.path)),
        r.why,
      ).toBe(true);
  });

  it("dashboard host, no Access token: every non-public route is refused by the Worker (403, or 404 for claim pages)", async () => {
    const open: string[] = [];
    for (const r of allRoutes()) {
      if (isPublicRoute(r.method, r.path)) continue;
      const res = await req(DASH, r.method, r.path);
      // Claim pages are a 404 on the dashboard host before the login check (they answer only on the
      // public host): refused either way.
      const refused = res.status === 403 || (isClaimPath(r.path) && res.status === 404);
      if (!refused) open.push(`${r.method} ${r.path} → ${res.status}`);
    }
    expect(open).toEqual([]);
  });

  it("public host: every non-public route is a 404 (with or without a token)", async () => {
    const open: string[] = [];
    for (const r of allRoutes()) {
      if (isPublicRoute(r.method, r.path)) continue;
      for (const withToken of [false, true]) {
        const res = await req(PUB, r.method, r.path, withToken);
        if (res.status !== 404)
          open.push(`${r.method} ${r.path} (token ${withToken}) → ${res.status}`);
      }
    }
    expect(open).toEqual([]);
  });

  it("public host: the public routes reach the Worker without a login (no 403 from Access)", async () => {
    // The Telegram webhook without its secret: the Worker's own 401, not Access's 403.
    expect((await req(PUB, "POST", "/webhooks/telegram")).status).toBe(401);
    expect((await req(PUB, "GET", "/claim/offer/probe")).status).not.toBe(403);
  });

  it("the dashboard's files: Access login needed on the dashboard host, never served on the public host", async () => {
    assetCalls.length = 0;
    for (const p of ["/", "/index.html", "/inbox", "/assets/index.js"]) {
      expect((await req(DASH, "GET", p)).status, p).toBe(403);
      expect((await req(PUB, "GET", p)).status, p).toBe(404);
      expect((await req(PUB, "GET", p, true)).status, p).toBe(404);
    }
    expect(assetCalls).toEqual([]);
    const ok = await req(DASH, "GET", "/inbox", true);
    expect(ok.status).toBe(200);
    expect(assetCalls).toEqual(["/inbox"]);
    // /api never falls back to the dashboard's page
    expect((await req(DASH, "GET", "/api/no-such-route", true)).status).toBe(404);
  });

  it("routeRequest: the public host is the public routes or nothing", () => {
    for (const p of PRIVATE_PROBE_PATHS)
      expect(routeRequest({ host: PUB, path: p, method: "GET" }, PUB), p).toBe("not_found");
    expect(routeRequest({ host: PUB, path: "/webhooks/telegram", method: "POST" }, PUB)).toBe(
      "app",
    );
    expect(routeRequest({ host: DASH, path: "/inbox", method: "GET" }, PUB)).toBe("assets");
    expect(routeRequest({ host: DASH, path: "/api/health", method: "GET" }, PUB)).toBe("app");
  });

  it("the Access Bypass paths cover the public routes and nothing else", () => {
    const glob = (g: string) =>
      new RegExp(`^${g.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]+(/.*)?")}$`);
    const pub = allRoutes().filter((r) => isPublicRoute(r.method, r.path));
    for (const r of pub)
      expect(
        PUBLIC_ACCESS_PATHS.some((g) => glob(g).test(r.path)),
        `${r.path} needs a Bypass path`,
      ).toBe(true);
    for (const p of PRIVATE_PROBE_PATHS)
      expect(
        PUBLIC_ACCESS_PATHS.some((g) => glob(g).test(p)),
        `${p} must not be bypassed`,
      ).toBe(false);
  });

  it("wrangler.jsonc runs the Worker first for every request", () => {
    const w = parseJsonc(
      readFileSync(fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)), "utf8"),
    ) as { assets: { run_worker_first: unknown } };
    expect(w.assets.run_worker_first).toBe(true);
  });
});
