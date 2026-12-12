import type { GateCriterion } from "@ae/agent-runner";
import { loadDecisionsConfig, loadInfraConfig } from "@ae/config";
import { canTransition, TicketStatus } from "@ae/contracts";
import {
  createTicket,
  decide,
  expireDecisions,
  ideaFeed,
  ideaSubject,
  requestApproval,
  TicketError,
  transitionTicket,
} from "@ae/infra";
import type { Storage } from "@ae/storage";
import { migrate, rollback } from "@ae/storage";
import {
  loadDownMigrations,
  loadMigrations,
  migrationsDirFor,
  migrationsDownDirFor,
} from "@ae/storage/migrations-fs";
import { sqliteDriver } from "@ae/storage/sqlite";
import { seedIdeaFixtures } from "./v3-phase6.ts";

/**
 * Core build Phase 1 gate: the ticket layer (core-build-plan.md §4.1). Synthetic data on a scratch
 * SQLite database; nothing external happens. `pnpm gate:core --phase 1` → docs/gates/core-phase1.md.
 */
export async function runCorePhase1Gate(storage: Storage) {
  const dd = { storage, cfg: loadInfraConfig(), dcfg: loadDecisionsConfig() };
  const pass = (ok: boolean) => (ok ? "passed (synthetic)" : "failed") as GateCriterion["status"];
  const codeOf = async (p: Promise<unknown>) => {
    try {
      await p;
      return "ok";
    } catch (e) {
      return e instanceof TicketError ? e.code : "error";
    }
  };
  const base = {
    type: "campaign" as const,
    title: "Gate campaign",
    summary: "synthetic",
    created_by: "gate",
    synthetic: true,
    cost_to_serve_gbp: 2,
    cost_to_serve_basis: "assumed" as const,
    cost_to_acquire_gbp: 3,
    cost_to_acquire_basis: "assumed" as const,
  };

  // 1. Every move in the table: allowed ones are allowed, the other 64 − n refused (unit tests run
  //    each of the 64 against the database; here we count the table and try a sample of refusals).
  const all = TicketStatus.options;
  const allowed = all.flatMap((f) =>
    all.filter((t) => canTransition(f, t)).map((t) => `${f}→${t}`),
  );
  const t1 = await createTicket({ storage }, { ...base, type: "task" });
  const refused = [
    await codeOf(transitionTicket({ storage }, t1.ticket_id, "done", { actor: "gate" })),
    await codeOf(transitionTicket({ storage }, t1.ticket_id, "in_progress", { actor: "gate" })),
  ];

  // 2. Approval through the one decisions queue; defaulted and forged approvals don't approve.
  const a = await createTicket({ storage }, base);
  await requestApproval({ storage }, a.ticket_id, { actor: "gate" });
  const decA = (await storage.tickets.get(a.ticket_id))?.decision_id as string;
  const decided = await decide(dd, decA, "approve", "archie");
  const approved = await storage.tickets.get(a.ticket_id);

  const f = await createTicket({ storage }, base);
  await requestApproval({ storage }, f.ticket_id, { actor: "gate" });
  const forged = await codeOf(
    transitionTicket({ storage }, f.ticket_id, "approved", {
      actor: "agent",
      approval: {
        decision_id: (await storage.tickets.get(f.ticket_id))?.decision_id as string,
        approval_id: "made-up",
      },
    }),
  );
  let now = new Date("2026-12-01T00:00:00Z");
  const g = await createTicket({ storage, now: () => now }, base);
  await requestApproval({ storage, now: () => now }, g.ticket_id, { actor: "gate" });
  now = new Date("2027-01-01T00:00:00Z");
  await expireDecisions({ ...dd, now: () => now });
  const defaulted = await storage.tickets.get(g.ticket_id);

  // 3. Ideas need both costs, each with its basis.
  const bare = await createTicket(
    { storage },
    {
      ...base,
      type: "idea",
      cost_to_serve_gbp: null,
      cost_to_serve_basis: null,
      cost_to_acquire_gbp: null,
      cost_to_acquire_basis: null,
    },
  );
  const noCosts = await codeOf(requestApproval({ storage }, bare.ticket_id, { actor: "gate" }));

  // 4. Idea cards: each raised card has one idea ticket waiting on the card's own decision; the Ideas
  //    feed is read from the tickets.
  const cards = await seedIdeaFixtures(storage, ["00000001", "00000002", "00000003"]);
  const ideaTickets = await Promise.all(
    cards.map((c) => storage.tickets.bySubject(ideaSubject(c.card.card_id), "idea")),
  );
  const feed = await ideaFeed(storage);
  const genericForIdeas = (await storage.decisions.list({ type: "ticket" })).filter((x) =>
    ideaTickets.some((t) => t && x.source_ref === `ticket:${t.ticket_id}`),
  );

  // 5. Migration 0048 up, down, up (on its own scratch database) and the event log is append-only.
  const n = "0048_tickets.sql";
  const ups = loadMigrations(migrationsDirFor("core")).filter((m) => m.name <= n);
  const db = sqliteDriver(":memory:");
  await migrate(db, ups);
  const snap = async () =>
    JSON.stringify(
      await db.all(
        "SELECT type, name, sql FROM sqlite_master WHERE name <> 'sqlite_sequence' ORDER BY type, name",
      ),
    );
  const up = await snap();
  await rollback(
    db,
    ups.find((m) => m.name === n) as never,
    loadDownMigrations(migrationsDownDirFor("core")).get(n) as string,
  );
  const down = await snap();
  const reapplied = await migrate(db, ups);
  const upAgain = await snap();
  const [ev] = await storage.tickets.events(a.ticket_id);
  const appendOnly = await codeOf(
    storage.tickets.addEvent({
      ...(ev as NonNullable<typeof ev>),
      event_id: ev?.event_id as string,
    }),
  );

  const criteria: GateCriterion[] = [
    {
      criterion: "Ticket state machine: only the allowed moves happen; every other move is refused",
      status: pass(allowed.length === 16 && refused.every((r) => r === "invalid_transition")),
      evidence: `${allowed.length} allowed moves of 64 (${allowed.join(", ")}); proposed→done and proposed→in_progress refused; all 64 pairs run against the database in packages/infra/src/__tests__/tickets.test.ts`,
    },
    {
      criterion:
        "Approval is one decision in the existing queue; Archie's answer moves the ticket and is recorded as an owner approval",
      status: pass(
        approved?.status === "approved" &&
          !!approved.approval_id &&
          approved.approval_id === decided.approval_id &&
          !!(await storage.ownerApprovals.get(approved.approval_id)) &&
          decided.ticket_id === a.ticket_id &&
          decided.channel === "dashboard",
      ),
      evidence: `ticket ${approved?.status}, approval ${approved?.approval_id ? "recorded" : "MISSING"}, decision linked to ticket ${decided.ticket_id === a.ticket_id}, channel ${decided.channel}`,
    },
    {
      criterion: "A defaulted decision never approves (rule 19); a made-up approval is refused",
      status: pass(
        defaulted?.status === "proposed" &&
          defaulted.approval_id === null &&
          forged === "not_approved",
      ),
      evidence: `defaulted → ${defaulted?.status} (no approval id); forged approval → ${forged}`,
    },
    {
      criterion:
        "An idea can't go to approval without cost to serve and cost to acquire, each labelled",
      status: pass(noCosts === "missing_costs"),
      evidence: `bare idea → ${noCosts}; the database also refuses an idea past proposed without both costs (CHECK)`,
    },
    {
      criterion:
        "Idea cards have tickets: one per raised card, waiting on the card's own decision; the Ideas feed reads tickets",
      status: pass(
        ideaTickets.every((t) => t?.status === "awaiting_approval" && !!t.decision_id) &&
          genericForIdeas.length === 0 &&
          feed.length === cards.length &&
          feed.every((r) => !!r.ticket_id),
      ),
      evidence: `${ideaTickets.filter(Boolean).length} tickets for ${cards.length} cards; ${genericForIdeas.length} extra decisions; feed shows ${feed.length} cards, each with its ticket`,
    },
    {
      criterion: "Migration 0048 runs up, down and up again; the ticket event log is append-only",
      status: pass(up !== down && reapplied.length === 1 && upAgain === up && appendOnly === "ok"),
      evidence: `up/down/up schema identical: ${upAgain === up}; replaying an event id is ignored (INSERT OR IGNORE), UPDATE/DELETE refused by triggers on SQLite and Miniflare D1 (storage suite)`,
    },
  ];
  return { criteria };
}
