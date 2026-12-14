import { loadGuardrailsConfig } from "@ae/config";
import type { BreakerKind } from "@ae/contracts";
import { LocalBudgetPort } from "@ae/infra";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";
import { applyTrips, evaluateBreakers, type GuardEvent } from "../breakers.ts";
import { assertBundle, guardrailBundleHash } from "../bundle.ts";
import { opportunityCapScopes } from "../caps.ts";
import { inboxDailyLimit, pickInbox } from "../deliverability.ts";
import { NOW as FIXTURE_NOW, STREAMS } from "../fixtures.ts";
import { isSuppressed, suppressionKeys } from "../suppression.ts";

/** Test-only stand-in for the production suppress() (packages/nodes/src/suppress.ts): our list only. */
async function suppressRecipient(
  storage: Storage,
  r: {
    email: string;
    business_id?: string | null;
    source: "opt_out";
    market: "UK";
    reason: string;
  },
) {
  await storage.guardrails.suppression.add({
    key: r.email,
    reason: r.reason,
    scope: "address",
    market: r.market,
    source: r.source,
  });
  if (r.business_id)
    await storage.guardrails.suppression.add({
      key: `business:${r.business_id}`,
      reason: r.reason,
      scope: "business",
      market: r.market,
      source: r.source,
    });
}

const NOW = FIXTURE_NOW;
const g = loadGuardrailsConfig();
const OPP = "opp_test@1";
const minutesAgo = (m: number) => new Date(Date.parse(NOW) - m * 60_000).toISOString();
const kinds = (events: GuardEvent[]) => evaluateBreakers(events, NOW).map((t) => t.kind);

describe("circuit breakers: each one trips just over its line and not just under", () => {
  for (const [kind, s] of Object.entries(STREAMS) as [BreakerKind, (typeof STREAMS)[BreakerKind]][])
    it(kind, () => {
      expect(kinds(s.over)).toContain(kind);
      expect(kinds(s.under)).not.toContain(kind);
    });

  it("per inbox: more than 5 hard bounces in an hour trips, even on few sends", () => {
    const b = Array.from({ length: 6 }, () => ({
      kind: "bounce" as const,
      opportunity: OPP,
      inbox_id: "inbox_b",
      domain: "mail.ejtech.example",
      hard: true,
      at: minutesAgo(30),
    }));
    expect(evaluateBreakers(b, NOW)).toEqual([
      expect.objectContaining({ kind: "bounce_spike", inbox_id: "inbox_b" }),
    ]);
  });

  it("is pure: the same events give the same trips", () => {
    const e = STREAMS.opt_out_spike.over;
    expect(evaluateBreakers(e, NOW)).toEqual(evaluateBreakers(e, NOW));
  });
});

describe("applying a trip", () => {
  it("pauses what it names, records it, audits it and opens one decision whose safe default stays paused", async () => {
    const s = await openSqliteStorage(":memory:");
    await s.guardrails.inboxes.add({
      inbox_id: "inbox_a",
      domain: "mail.ejtech.example",
      market: "UK",
      warmup_started_at: NOW,
    });
    const trips = evaluateBreakers(STREAMS.complaint_rate.over, NOW);
    const applied = await applyTrips(s, trips, { now: NOW, market: "UK", synthetic: true });
    expect(applied).toHaveLength(1);
    expect((await s.guardrails.inboxes.list())[0]?.health).toBe("paused");
    const d = await s.decisions.get(applied[0]?.decision_id as string);
    expect(d).toMatchObject({
      type: "breaker",
      safe_default: "stay_paused",
      recommended: "stay_paused",
      status: "open",
    });
    expect(await s.auditLog.count()).toBe(1);
    // The same breaker again the same day: no second decision.
    await applyTrips(s, trips, { now: NOW, market: "UK", synthetic: true });
    expect((await s.decisions.list({ status: "open", type: "breaker", limit: 10 })).length).toBe(1);
  });

  it("the daily inbox limit stops the inbox for the day without a decision", async () => {
    const s = await openSqliteStorage(":memory:");
    const a = await applyTrips(s, evaluateBreakers(STREAMS.inbox_daily_limit.over, NOW), {
      now: NOW,
      market: "UK",
      synthetic: true,
    });
    expect(a[0]?.decision_id).toBeNull();
  });
});

describe("suppression (one global list, every scope, only grows)", () => {
  it("blocks by address, domain and business; the letters' entity key still works", async () => {
    const s = await openSqliteStorage(":memory:");
    await suppressRecipient(s, {
      email: "Info@Sample.example",
      business_id: "gb-ch:01234567",
      source: "opt_out",
      market: "UK",
      reason: "replied stop",
    });
    expect(await isSuppressed(s, { email: "info@sample.example" }, NOW)).toBe(
      "info@sample.example",
    );
    expect(
      await isSuppressed(s, { email: "sales@other.example", business_id: "gb-ch:01234567" }, NOW),
    ).toBe("business:gb-ch:01234567");
    await s.suppressions.add("entity:09999999", "letter opt-out");
    expect(
      await isSuppressed(s, { email: "a@b.example", business_id: "gb-ch:09999999" }, NOW),
    ).toBe("entity:09999999");
    await s.suppressions.add("blocked.example", "whole domain");
    expect(await isSuppressed(s, { email: "x@blocked.example" }, NOW)).toBe("blocked.example");
    expect(await isSuppressed(s, { email: "fine@ok.example" }, NOW)).toBeNull();
  });

  it("has no remove anywhere in the API", async () => {
    const s = await openSqliteStorage(":memory:");
    expect(Object.keys(s.guardrails.suppression).sort()).toEqual(["add", "firstListed"]);
    expect(Object.keys(s.suppressions).sort()).toEqual(["add", "isSuppressed"]);
  });

  it("keys cover address, domain, business and entity", () => {
    expect(suppressionKeys({ email: "A@X.example", business_id: "gb-ch:01234567" })).toEqual(
      expect.arrayContaining([
        "a@x.example",
        "x.example",
        "business:gb-ch:01234567",
        "entity:01234567",
      ]),
    );
  });
});

describe("spend caps per opportunity and per stage", () => {
  const scopes = (spent = {}) =>
    opportunityCapScopes({
      opportunity_id: "opp_test",
      version: 1,
      budget_total_gbp: 150,
      daily_max_gbp: 10,
      stage: "smoke_test",
      stage_cap_gbp: 25,
      day: "2026-11-28",
      spent,
    });

  it("a reservation past the stage cap is refused, all or nothing", async () => {
    const port = new LocalBudgetPort();
    expect(await port.reserve("r1", 9, scopes())).toEqual({ ok: true });
    const r = await port.reserve("r2", 2, scopes());
    expect(r).toMatchObject({ ok: false, scope: "opportunity:opp_test@1:day:2026-11-28" });
    // Review fix 1+2 (budget.ts): spend recorded after the counter's first use still counts. With
    // £24.50 now on record for the stage, £9 held and £1 asked is past the £25 stage cap.
    const late = await port.reserve("r3", 1, scopes({ stage: 24.5 }));
    expect(late).toMatchObject({ ok: false });
    expect(await port.reserve("r4", 1, scopes({ stage: 10 }))).toEqual({ ok: true });
  });

  it("refuses a stage cap bigger than the whole budget", () => {
    expect(() =>
      opportunityCapScopes({
        opportunity_id: "o",
        version: 1,
        budget_total_gbp: 10,
        daily_max_gbp: 5,
        stage: "s",
        stage_cap_gbp: 20,
        day: "d",
      }),
    ).toThrow(/exceeds/);
  });
});

describe("deliverability (warm-up limits per inbox)", () => {
  const inbox = (daysAgo: number) => ({
    warmup_started_at: new Date(Date.parse(NOW) - daysAgo * 86_400_000).toISOString(),
    health: "warming" as const,
  });
  const ok = { bounce_rate_7d: 0, complaint_rate_7d: 0 };
  it("10 a day, doubling weekly, never over 40", () => {
    expect([0, 6, 7, 14, 21, 60].map((d) => inboxDailyLimit(inbox(d), ok, NOW, g.warmup))).toEqual([
      10, 10, 20, 40, 40, 40,
    ]);
  });
  it("0 when unhealthy or paused", () => {
    expect(
      inboxDailyLimit(inbox(30), { bounce_rate_7d: 0.02, complaint_rate_7d: 0 }, NOW, g.warmup),
    ).toBe(0);
    expect(inboxDailyLimit({ ...inbox(30), health: "paused" }, ok, NOW, g.warmup)).toBe(0);
  });
  it("picks the inbox with most room; none when all are full", () => {
    expect(
      pickInbox([
        { inbox_id: "a", limit: 10, sent_today: 9 },
        { inbox_id: "b", limit: 20, sent_today: 5 },
      ])?.inbox_id,
    ).toBe("b");
    expect(pickInbox([{ inbox_id: "a", limit: 10, sent_today: 10 }])).toBeNull();
  });
});

describe("the guardrail bundle hash", () => {
  it("is stable, and a different hash is refused", async () => {
    const h = await guardrailBundleHash();
    expect(await guardrailBundleHash()).toBe(h);
    await expect(assertBundle(h)).resolves.toBeUndefined();
    await expect(assertBundle("000000000000")).rejects.toThrow(/refused/);
  });
});

describe("checkSend: suppression read from the list, one audit entry per outcome", async () => {
  const { good } = await import("../fixtures.ts");
  const { checkSend, syncGuardrailConfig } = await import("../send-check.ts");
  const meta = {
    opportunity_id: "opp_test",
    touch_id: "t1",
    business_id: "gb-ch:01234567",
    source_ids: ["company_website"],
    fact_ids: ["f1"],
    dry_run: true,
    synthetic: true,
  };
  it("allows a clean send, blocks a suppressed business even when the caller says otherwise, audits both", async () => {
    const s = await openSqliteStorage(":memory:");
    const { suppressed: _, ...input } = good("UK");
    const ok = await checkSend(s, input, meta);
    expect(ok.allow).toBe(true);
    await suppressRecipient(s, {
      email: "someone@else.example",
      business_id: "gb-ch:01234567",
      source: "opt_out",
      market: "UK",
      reason: "stop",
    });
    const blocked = await checkSend(s, input, meta);
    expect(blocked).toMatchObject({ allow: false, suppressed_by: "business:gb-ch:01234567" });
    expect(blocked.blocked_by).toEqual(["uk.suppression"]);
    expect(await s.auditLog.count()).toBe(2);
    expect(ok.guardrail_hash).toBe(await guardrailBundleHash());
  });
  it("syncs packs and rules from config into their tables", async () => {
    const s = await openSqliteStorage(":memory:");
    // D10/D11 (2026-12-07): uk@3 and us@3 add 2 packs and 5 rules.
    expect(await syncGuardrailConfig(s)).toEqual({ packs: 7, rules: 34 }); // uk@1–3, us@1–4 (D10/D11 uk@3, us@3; D12 us@4);
  });
});
