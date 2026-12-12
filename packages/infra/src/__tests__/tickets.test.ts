import { loadDecisionsConfig, loadIdeasConfig, loadInfraConfig } from "@ae/config";
import {
  canTransition,
  type NewTicket,
  TICKET_TRANSITIONS,
  TicketStatus,
  type TicketType,
} from "@ae/contracts";
import { FakeModel } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { decide, expireDecisions, syncDecisions } from "../decisions.ts";
import {
  fakeIdeaAnswerer,
  ideaFeed,
  raiseCard,
  type ScoutRecord,
  scoutSignals,
  storeSignals,
} from "../idea-cards.ts";
import {
  createTicket,
  ideaSubject,
  onDecisionClosed,
  pathBetween,
  requestApproval,
  requiresApproval,
  TicketError,
  transitionTicket,
} from "../tickets.ts";

/**
 * Core build Phase 1: the ticket layer. The state machine, approvals through the one decisions queue,
 * and idea cards kept in step with their tickets.
 */

const cfg = loadInfraConfig();
const dcfg = loadDecisionsConfig();
const icfg = loadIdeasConfig();
let storage: Storage;
const td = () => ({ storage });
const dd = () => ({ storage, cfg, dcfg });
beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
});

const base = (o: Partial<NewTicket> = {}): NewTicket => ({
  type: "task",
  title: "Check the mailbox warm-up",
  summary: "A plain task",
  created_by: "archie",
  ...o,
});

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof TicketError ? e.code : (e as Error).message;
  }
};

/** A ticket placed straight at a status (the storage backfill door), with a linked dummy decision. */
async function at(status: TicketStatus, type: TicketType = "task") {
  const r = await storage.tickets.insert({
    ...(base({ type }) as Required<Omit<NewTicket, "priority">>),
    priority: "normal",
    parent_ticket_id: null,
    assigned_agent: null,
    subject_ref: null,
    budget_cap_gbp: 0,
    cost_to_serve_gbp: 1,
    cost_to_serve_basis: "assumed",
    cost_to_acquire_gbp: 1,
    cost_to_acquire_basis: "assumed",
    market: null,
    finding_key: null,
    synthetic: true,
    ticket_id: `tk_${status}_${crypto.randomUUID()}`,
    requires_approval: false,
    at: new Date().toISOString(),
    ...(status === "proposed" ? {} : { initial_status: status }),
  });
  await storage.tickets.linkDecision({
    ticket_id: r.ticket.ticket_id,
    decision_id: "dec_dummy",
    approve: ["approve"],
    cancel: ["cancel"],
    at: new Date().toISOString(),
    event: {
      event_id: `${r.ticket.ticket_id}:link`,
      ticket_id: r.ticket.ticket_id,
      at: new Date().toISOString(),
      actor: "test",
      kind: "link",
    },
  });
  return r.ticket;
}

describe("ticket state machine", () => {
  const all = TicketStatus.options;
  it("covers all 64 moves: allowed ones succeed, the rest are refused", async () => {
    let checked = 0;
    for (const from of all)
      for (const to of all) {
        checked++;
        const t = await at(from);
        const got = await code(transitionTicket(td(), t.ticket_id, to, { actor: "test" }));
        const want = !canTransition(from, to)
          ? "invalid_transition"
          : from === "awaiting_approval" && to === "approved"
            ? "not_approved" // only Archie's decision approves (tested below)
            : "ok";
        expect(`${from}→${to}: ${got}`).toBe(`${from}→${to}: ${want}`);
        const after = await storage.tickets.get(t.ticket_id);
        expect(after?.status).toBe(want === "ok" ? to : from);
        if (want === "ok")
          expect(
            (await storage.tickets.events(t.ticket_id)).some(
              (e) => e.kind === "status" && e.from_status === from && e.to_status === to,
            ),
          ).toBe(true);
      }
    expect(checked).toBe(64);
  });

  it("closed statuses are final and stamp closed_at", async () => {
    for (const s of ["done", "failed", "cancelled"] as const)
      expect(TICKET_TRANSITIONS[s]).toEqual([]);
    const t = await at("in_progress");
    const done = await transitionTicket(td(), t.ticket_id, "done", { actor: "test" });
    expect(done.closed_at).toBeTruthy();
  });

  it("ideas and campaigns always need approval; tasks only when they spend or send to new leads", () => {
    expect(requiresApproval("idea")).toBe(true);
    expect(requiresApproval("campaign")).toBe(true);
    expect(requiresApproval("task")).toBe(false);
    expect(requiresApproval("task", { spends_on_new_campaign: true })).toBe(true);
    expect(requiresApproval("fix", { sends_to_new_leads: true })).toBe(true);
  });

  it("a ticket that needs approval can't skip straight to approved", async () => {
    const t = await createTicket(td(), base({ type: "campaign" }));
    expect(await code(transitionTicket(td(), t.ticket_id, "approved", { actor: "agent" }))).toBe(
      "needs_approval",
    );
    const free = await createTicket(td(), base());
    expect(
      (await transitionTicket(td(), free.ticket_id, "approved", { actor: "agent" })).status,
    ).toBe("approved");
  });

  it("a ticket can't ask for approval without a linked decision", async () => {
    const t = await createTicket(td(), base());
    expect(
      await code(transitionTicket(td(), t.ticket_id, "awaiting_approval", { actor: "agent" })),
    ).toBe("no_decision");
  });

  it("pathBetween only uses allowed moves", () => {
    expect(pathBetween("proposed", "done")).toEqual(["approved", "in_progress", "done"]);
    expect(pathBetween("done", "proposed")).toEqual([]);
  });

  it("one open ticket per subject; a closed one stays as history", async () => {
    const a = await createTicket(td(), base({ subject_ref: "x:1" }));
    const b = await createTicket(td(), base({ subject_ref: "x:1" }));
    expect(b.ticket_id).toBe(a.ticket_id);
    await transitionTicket(td(), a.ticket_id, "cancelled", { actor: "archie" });
    const c = await createTicket(td(), base({ subject_ref: "x:1" }));
    expect(c.ticket_id).not.toBe(a.ticket_id);
  });
});

describe("costs on ideas (rule 5)", () => {
  it("an idea without both costs and bases can't be raised for approval", async () => {
    const t = await createTicket(td(), base({ type: "idea" }));
    expect(await code(requestApproval(td(), t.ticket_id, { actor: "planner" }))).toBe(
      "missing_costs",
    );
    expect(await storage.decisions.list({ type: "ticket" })).toHaveLength(0);
  });

  it("the contract refuses a cost without its basis", () => {
    expect(() => createTicket(td(), base({ type: "idea", cost_to_serve_gbp: 5 }))).rejects.toThrow(
      /basis/,
    );
  });

  it("the database refuses an idea past proposed without costs", async () => {
    const t = await createTicket(td(), base({ type: "idea" }));
    await expect(
      storage.tickets.applyTransition({
        ticket_id: t.ticket_id,
        from: "proposed",
        to: "approved",
        at: new Date().toISOString(),
        patch: {},
        event: {
          event_id: "e1",
          ticket_id: t.ticket_id,
          at: new Date().toISOString(),
          actor: "x",
          kind: "status",
        },
      }),
    ).rejects.toThrow(/CHECK/i);
  });
});

describe("approvals through the one decisions queue", () => {
  const costed = () =>
    base({
      type: "campaign",
      cost_to_serve_gbp: 2,
      cost_to_serve_basis: "assumed",
      cost_to_acquire_gbp: 3,
      cost_to_acquire_basis: "estimated",
    });

  it("asking opens one decision; Archie's approve moves the ticket to approved with the approval id", async () => {
    const t = await createTicket(td(), costed());
    const w = await requestApproval(td(), t.ticket_id, { actor: "planner" });
    expect(w.status).toBe("awaiting_approval");
    await requestApproval(td(), t.ticket_id, { actor: "planner" }); // again: no second decision
    const open = await storage.decisions.list({ type: "ticket", status: "open" });
    expect(open).toHaveLength(1);
    expect(open[0]?.ticket_id).toBe(t.ticket_id);

    const dec = await decide(
      dd(),
      open[0]?.id as string,
      "approve",
      "archie",
      {},
      {
        comment: "go",
      },
    );
    const after = await storage.tickets.get(t.ticket_id);
    expect(after?.status).toBe("approved");
    expect(after?.approval_id).toBe(dec.approval_id);
    expect(await storage.ownerApprovals.get(after?.approval_id as string)).toBeTruthy();
    expect(dec.channel).toBe("dashboard");
    expect(dec.comment).toBe("go");
    const kinds = (await storage.tickets.events(t.ticket_id)).map((e) => e.kind);
    expect(kinds).toEqual(["created", "link", "status", "decision", "status"]);
  });

  it("send back returns it to proposed; cancel closes it", async () => {
    const a = await createTicket(td(), costed());
    await requestApproval(td(), a.ticket_id, { actor: "planner" });
    await decide(
      dd(),
      (await storage.tickets.get(a.ticket_id))?.decision_id as string,
      "send_back",
      "archie",
    );
    expect((await storage.tickets.get(a.ticket_id))?.status).toBe("proposed");

    const b = await createTicket(td(), costed());
    await requestApproval(td(), b.ticket_id, { actor: "planner" });
    await decide(
      dd(),
      (await storage.tickets.get(b.ticket_id))?.decision_id as string,
      "cancel",
      "archie",
    );
    const closed = await storage.tickets.get(b.ticket_id);
    expect(closed?.status).toBe("cancelled");
    expect(closed?.approval_id).toBeNull();
  });

  it("a defaulted decision never approves (rule 19)", async () => {
    let now = new Date("2026-12-01T00:00:00Z");
    const t = await createTicket({ storage, now: () => now }, costed());
    await requestApproval({ storage, now: () => now }, t.ticket_id, { actor: "planner" });
    now = new Date("2026-12-30T00:00:00Z");
    expect(await expireDecisions({ ...dd(), now: () => now })).toBe(1);
    const after = await storage.tickets.get(t.ticket_id);
    expect(after?.status).toBe("proposed");
    expect(after?.approval_id).toBeNull();
    const ev = (await storage.tickets.events(t.ticket_id)).find((e) => e.kind === "decision");
    expect(ev?.body).toMatchObject({ defaulted: true, option: "send_back" });
  });

  it("even an approving option, when defaulted, doesn't approve", async () => {
    const t = await createTicket(td(), costed());
    await requestApproval(td(), t.ticket_id, { actor: "planner" });
    const dec = await storage.decisions.get(
      (await storage.tickets.get(t.ticket_id))?.decision_id as string,
    );
    await onDecisionClosed(td(), dec as NonNullable<typeof dec>, "approve", {
      defaulted: true,
      approval_id: "fake",
      by: "system",
    });
    expect((await storage.tickets.get(t.ticket_id))?.status).toBe("proposed");
  });

  it("a made-up approval is refused", async () => {
    const t = await createTicket(td(), costed());
    await requestApproval(td(), t.ticket_id, { actor: "planner" });
    const decisionId = (await storage.tickets.get(t.ticket_id))?.decision_id as string;
    expect(
      await code(
        transitionTicket(td(), t.ticket_id, "approved", {
          actor: "agent",
          approval: { decision_id: decisionId, approval_id: "made-up" },
        }),
      ),
    ).toBe("not_approved");
    // Calling the decision hook directly with a forged approval does nothing either.
    const dec = await storage.decisions.get(decisionId);
    expect(
      await code(
        onDecisionClosed(td(), dec as NonNullable<typeof dec>, "approve", {
          defaulted: false,
          approval_id: "made-up",
          by: "agent",
        }),
      ),
    ).toBe("not_approved");
    expect((await storage.tickets.get(t.ticket_id))?.status).toBe("awaiting_approval");
  });
});

// ---- Idea cards → tickets

const rec = (o: Partial<ScoutRecord> = {}): ScoutRecord => ({
  source_name: "companies_house",
  source_url: "https://find-and-update.company-information.service.gov.uk/company/00000001",
  entity_id: "00000001",
  signal_type: "new_incorporation",
  value: 1,
  taxonomy_node: "marketing",
  buyer: "small business owner",
  industry: "construction",
  observed_at: "2026-11-18T09:00:00.000Z",
  ...o,
});

async function raised() {
  const model = new FakeModel({ idea_answer: fakeIdeaAnswerer });
  const { signals } = await scoutSignals(icfg, "sme_websites", [rec()]);
  await storeSignals(storage, signals, { synthetic: true });
  return raiseCard(
    { storage, cfg, icfg, model },
    {
      field: "sme_websites",
      signal_ids: [signals[0]?.signal_id as string],
      offer: "A fast new website for newly formed builders",
      thesis: "New construction companies need a site to win their first jobs.",
      route: "sell_fix",
      playbooks: ["sme_outreach"],
      created_by: "planner",
      synthetic: true,
    },
  );
}

describe("idea cards and their tickets", () => {
  it("a raised card gets one idea ticket waiting on the card's own decision, with labelled costs", async () => {
    const r = await raised();
    const t = await storage.tickets.bySubject(ideaSubject(r.card.card_id), "idea");
    expect(t?.status).toBe("awaiting_approval");
    expect(t?.cost_to_serve_basis).toMatch(/real|estimated|assumed/);
    expect(t?.cost_to_acquire_basis).toMatch(/real|estimated|assumed/);
    const dec = await storage.decisions.openFor("idea", `card:${r.card.card_id}@1`);
    expect(t?.decision_id).toBe(dec?.id);
    // No second, generic decision: the card's decision is the approval.
    expect(await storage.decisions.list({ type: "ticket" })).toHaveLength(0);
    // Syncing again changes nothing.
    await syncDecisions(dd());
    expect((await storage.tickets.list({ type: "idea", includeSynthetic: true })).length).toBe(1);
  });

  it("the Ideas feed reads the open idea tickets", async () => {
    const r = await raised();
    const feed = await ideaFeed(storage);
    expect(feed).toHaveLength(1);
    expect(feed[0]?.card.card_id).toBe(r.card.card_id);
    expect(feed[0]?.ticket_status).toBe("awaiting_approval");
  });

  it("pass approves the ticket, which then follows the card into its test", async () => {
    const r = await raised();
    const dec = await storage.decisions.openFor("idea", `card:${r.card.card_id}@1`);
    await decide(dd(), dec?.id as string, "pass", "archie");
    const t = await storage.tickets.bySubject(ideaSubject(r.card.card_id), "idea");
    expect(t?.status).toBe("approved");
    expect(t?.approval_id).toBe((await storage.decisions.get(dec?.id as string))?.approval_id);
    await syncDecisions(dd());
    const card = await storage.ideaCards.latest(r.card.card_id);
    expect((await storage.tickets.get(t?.ticket_id as string))?.status).toBe(
      card?.status === "testing" ? "in_progress" : "approved",
    );
  });

  it("park sends the idea ticket back to proposed", async () => {
    const r = await raised();
    const dec = await storage.decisions.openFor("idea", `card:${r.card.card_id}@1`);
    await decide(dd(), dec?.id as string, "park", "archie");
    await syncDecisions(dd());
    expect((await storage.tickets.bySubject(ideaSubject(r.card.card_id), "idea"))?.status).toBe(
      "proposed",
    );
  });

  it("fail cancels the idea ticket", async () => {
    const r = await raised();
    const dec = await storage.decisions.openFor("idea", `card:${r.card.card_id}@1`);
    await decide(dd(), dec?.id as string, "fail", "archie");
    await syncDecisions(dd());
    const t = await storage.tickets.bySubject(ideaSubject(r.card.card_id), "idea");
    expect(t?.status).toBe("cancelled");
    expect(await ideaFeed(storage)).toHaveLength(0);
  });

  it("backfill: a card already in testing before tickets existed gets a ticket at its state", async () => {
    const r = await raised();
    // A second card stored straight at "testing", as cards were before the ticket layer.
    const old = { ...r.card, card_id: `${r.card.card_id}-old` };
    await storage.ideaCards.add({
      card_id: old.card_id,
      version: 1,
      hypothesis_id: old.hypothesis_id,
      market_key: old.market.key,
      card: old,
      status: "testing",
      rank_value: 1,
      synthetic: true,
    });
    await syncDecisions(dd());
    const b = await storage.tickets.bySubject(ideaSubject(old.card_id), "idea");
    expect(b?.status).toBe("in_progress");
    const [created] = await storage.tickets.events(b?.ticket_id as string);
    expect(created?.body).toMatchObject({ backfilled: true });
    // And it then follows the card: killed → failed.
    await storage.ideaCards.setStatus(old.card_id, 1, "killed", "test");
    await syncDecisions(dd());
    expect((await storage.tickets.get(b?.ticket_id as string))?.status).toBe("failed");
  });
});
