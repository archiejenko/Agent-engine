import { loadMissionsConfig } from "@ae/config";
import { NewTicket } from "@ae/contracts";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import {
  isHotReply,
  needsYouItems,
  type RankableDecision,
  rankDecisions,
  shortId,
  ticketName,
  withNames,
} from "./needs-you.ts";

/**
 * Gate review of UI Phases 2–3 (Archie, 2026-12-20): the Needs-you order (revenue impact, then money
 * at stake, then deadline), grouped low-stakes data checks, the hot-reply style only for hot replies,
 * and no raw ticket or campaign id on screen.
 */
const cfg = loadMissionsConfig().hub.needs_you;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const dec = (
  id: string,
  type: string,
  o: Partial<RankableDecision> = {},
): RankableDecision & { context?: unknown } => ({
  id,
  type,
  summary: `${type} ${id}`,
  money_at_stake_gbp: 0,
  money_kind: "none",
  deadline: "2026-12-25T12:00:00.000Z",
  ...o,
});

describe("the Needs-you order", () => {
  it("hot replies, then campaign launches, then the rest, then data checks; whatever the money", () => {
    const ranked = rankDecisions(
      [
        dec("q1", "quarantine", { deadline: "2026-12-20T13:00:00.000Z" }),
        dec("lead", "lead", { money_at_stake_gbp: 900, money_kind: "estimated" }),
        dec("launch", "provider_campaign_launch"),
        dec("reply", "draft", {
          money_at_stake_gbp: 40,
          money_kind: "estimated",
          context: { playbook: "post_reply" },
        }),
      ],
      cfg,
    );
    expect(ranked.map((d) => d.id)).toEqual(["reply", "launch", "lead", "q1"]);
  });

  it("within a tier: more money at stake first, then the sooner deadline", () => {
    const ranked = rankDecisions(
      [
        dec("late-small", "lead", { money_at_stake_gbp: 10, money_kind: "estimated" }),
        dec("big", "lead", { money_at_stake_gbp: 50, money_kind: "estimated" }),
        dec("soon-small", "lead", {
          money_at_stake_gbp: 10,
          money_kind: "estimated",
          deadline: "2026-12-21T09:00:00.000Z",
        }),
        // "none" money never counts, whatever number sits in the field.
        dec("none", "lead", { money_at_stake_gbp: 999, money_kind: "none" }),
      ],
      cfg,
    );
    expect(ranked.map((d) => d.id)).toEqual(["big", "soon-small", "late-small", "none"]);
  });

  it("the hot-reply style is for hot replies only: reply drafts and interested-reply cards", () => {
    expect(isHotReply(dec("a", "draft", { context: { playbook: "post_reply" } }), cfg)).toBe(true);
    expect(
      isHotReply(dec("b", "opportunity_draft", { context: { kind: "interested_reply" } }), cfg),
    ).toBe(true);
    expect(isHotReply(dec("c", "reply_review"), cfg)).toBe(true);
    expect(isHotReply(dec("d", "draft", { context: { playbook: "sme_outreach" } }), cfg)).toBe(
      false,
    );
    expect(
      isHotReply(dec("e", "opportunity_draft", { context: { kind: "first_email" } }), cfg),
    ).toBe(false);
    expect(isHotReply(dec("f", "provider_campaign_launch"), cfg)).toBe(false);
  });

  it("collapses low-stakes data checks into one card; one alone, or one with money at stake, stays a card", () => {
    const items = needsYouItems(
      [
        dec("q1", "quarantine", { deadline: "2026-12-22T12:00:00.000Z" }),
        dec("q2", "quarantine", { deadline: "2026-12-21T12:00:00.000Z" }),
        dec("c1", "data_conflict"),
        dec("c2", "data_conflict", { money_at_stake_gbp: 30, money_kind: "estimated" }),
        dec("launch", "provider_campaign_launch"),
      ],
      cfg,
    );
    expect(items.map((i) => (i.kind === "group" ? `group:${i.label}` : i.decision.id))).toEqual([
      "launch",
      "c2",
      "group:3 data checks",
    ]);
    const g = items.find((i) => i.kind === "group");
    expect(g?.kind === "group" && g.ids.sort()).toEqual(["c1", "q1", "q2"]);
    expect(g?.kind === "group" && g.deadline).toBe("2026-12-21T12:00:00.000Z");

    const one = needsYouItems([dec("q1", "quarantine"), dec("lead", "lead")], cfg);
    expect(one.every((i) => i.kind === "decision")).toBe(true);
  });
});

describe("names, never raw ids", () => {
  let storage: Storage;
  beforeEach(async () => {
    storage = await openSqliteStorage(":memory:");
  });
  const ticket = async (title: string, subject: string, type: "task" | "campaign") =>
    storage.tickets.insert({
      ...NewTicket.parse({
        type,
        title,
        summary: "fixture",
        created_by: "system",
        subject_ref: subject,
        budget_cap_gbp: 100,
      }),
      ticket_id: `tk_${crypto.randomUUID()}`,
      requires_approval: false,
      at: "2026-12-19T12:00:00.000Z",
      initial_status: "approved",
    });

  it("short ids", () => {
    expect(shortId("tk_17afc63f-7e59-4697-acd6-3417e1928611")).toBe("17afc63f");
    expect(shortId("opp_cmp_test_d399a7d2")).toBe("d399a7d2");
    expect(shortId("cs_test_fake_6e036acdb0c840dd8681fc2d209a34e7")).toBe("6e036acd");
  });

  it("a campaign with a name shows it; one without says Unnamed campaign and the short id", async () => {
    const named = "035bc8d8-9a4a-453d-bed5-1a9965a76ed0";
    const unnamed = "6eeb0ef5-475b-45bc-bca1-282242f5ba47";
    await ticket("Campaign: web_build to icp buyers (UK)", `campaign:${named}`, "campaign");
    await ticket(`Campaign ${named}`, `campaign:${named}`, "task");
    await ticket(`Campaign ${unnamed}`, `campaign:${unnamed}`, "task");

    expect(
      await ticketName(storage, { title: `Campaign ${named}`, subject_ref: `campaign:${named}` }),
    ).toBe("Campaign: web_build to icp buyers (UK)");
    expect(
      await ticketName(storage, {
        title: `Campaign ${unnamed}`,
        subject_ref: `campaign:${unnamed}`,
      }),
    ).toBe("Unnamed campaign · 6eeb0ef5");
    expect(
      await ticketName(storage, {
        title: "Customer order cs_test_fake_6e036acdb0c840dd8681fc2d209a34e7",
        subject_ref: "order:cs_test_fake_6e036acdb0c840dd8681fc2d209a34e7",
      }),
    ).toBe("Customer order 6e036acd");

    const text = await withNames(
      storage,
      `Campaign ${unnamed}: 3 held (no route). Campaign ${named} has used its 50-send stage test. Ticket tk_17afc63f-7e59-4697-acd6-3417e1928611.`,
    );
    expect(text).not.toMatch(UUID);
    expect(text).toContain("Unnamed campaign · 6eeb0ef5: 3 held");
    expect(text).toContain("Campaign web_build to icp buyers (UK) has used");
    expect(text).toContain("Ticket 17afc63f.");
    // Company numbers, dates, money and plain words with underscores are left alone.
    const plain = "Lead 10000139 on 2026-12-04 at £43.50 for web_build (icp_research, S1)";
    expect(await withNames(storage, plain)).toBe(plain);
  });
});

describe("GET /api/needs-you", () => {
  let storage: Storage;
  beforeEach(async () => {
    storage = await openSqliteStorage(":memory:");
  });
  const app = () => createApp({ runtime: "node", storage: () => storage });
  const open = (type: string, ref: string, o: Record<string, unknown> = {}) =>
    storage.decisions.open({
      type,
      source_ref: ref,
      summary: `${type} ${ref}`,
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [
        { key: "keep", label: "Keep", effect: "nothing changes" },
        { key: "go", label: "Go", effect: "it goes" },
      ],
      recommended: "keep",
      safe_default: "keep",
      deadline: "2027-01-10T12:00:00.000Z",
      context: {},
      synthetic: false,
      ...o,
    } as Parameters<Storage["decisions"]["open"]>[0]);

  it("ranks, groups, names; ?group=0 and ?only= list single cards; simulated ones only on request", async () => {
    const opp = "2477ecc1-614f-4583-a222-e23f20154025";
    await open("outbound_held", `held:${opp}`, {
      summary: `Campaign ${opp}: 2 held (no route). None of them will be contacted.`,
    });
    await open("provider_campaign_launch", "launch:1", {
      money_at_stake_gbp: 5,
      money_kind: "estimated",
    });
    await open("quarantine", "quarantine:a");
    await open("quarantine", "quarantine:b");
    await open("data_conflict", "conflict:c");
    await open("outbound_held", "held:sim", { synthetic: true });

    const r = await app().request("/api/needs-you");
    expect(r.status).toBe(200);
    const v = (await r.json()) as {
      waiting: number;
      items: (
        | { kind: "decision"; hot: boolean; decision: { type: string; summary: string } }
        | { kind: "group"; label: string; count: number }
      )[];
    };
    const seen = v.items.map((i) => (i.kind === "group" ? i.label : i.decision.type));
    expect(seen).toEqual(["provider_campaign_launch", "outbound_held", "3 data checks"]);
    expect(v.waiting).toBe(5);
    // What's on screen (summaries, group labels) never carries an id; the decision id stays in the
    // payload only so the card can answer it.
    const shown = v.items.map((i) => (i.kind === "group" ? i.label : i.decision.summary));
    for (const t of shown) expect(t).not.toMatch(UUID);
    expect(JSON.stringify(v)).toContain("Unnamed campaign · 2477ecc1: 2 held");
    expect(v.items.every((i) => i.kind === "group" || i.hot === false)).toBe(true);

    const all = (await (await app().request("/api/needs-you?group=0")).json()) as typeof v;
    expect(all.items).toHaveLength(5);
    expect(all.items.every((i) => i.kind === "decision")).toBe(true);

    const only = (await (
      await app().request("/api/needs-you?only=data_checks")
    ).json()) as typeof v;
    expect(only.items.map((i) => i.kind === "decision" && i.decision.type).sort()).toEqual([
      "data_conflict",
      "quarantine",
      "quarantine",
    ]);

    const sim = (await (await app().request("/api/needs-you?synthetic=1")).json()) as typeof v;
    expect(sim.waiting).toBe(6);

    expect((await app().request("/api/needs-you?only=nope")).status).toBe(404);
    expect((await app().request("/api/needs-you?group=yes")).status).toBe(400);
    for (const method of ["POST", "PUT", "DELETE"])
      expect((await app().request("/api/needs-you", { method })).status).toBe(404);
  });
});
