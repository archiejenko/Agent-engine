import { decide, expireDecisions, GRAPH_WORKFLOW, setKillSwitch, syncDecisions } from "@ae/infra";
import type { BatchModelPort } from "@ae/ports";
import type { DecisionRow, Storage, StoredTask } from "@ae/storage";
import { beforeEach, describe, expect, it } from "vitest";

import { entity, type Harness, opportunityHarness } from "./gates/opportunity-harness.ts";

/**
 * v4 Phase 4b: compiled opportunity graphs hosted on the `graph_run` workflow (the same definition
 * Cloudflare runs as GraphRunWorkflow), with the opportunity draft card on Needs you.
 */
const state = async (s: Storage, id: string) => (await s.tasks.get(id)) as StoredTask;

describe("v4 Phase 4b: compiled opportunity graphs on the graph_run workflow", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await opportunityHarness();
  });

  it("refuses to start a touch until the config is signed and running", async () => {
    await h.seed(0);
    const r = await h.service.startOpportunityTouch(entity(0), { holdout: false });
    expect(r.task).toBeNull();
    expect(r.refused).toMatch(/isn't running/);
    expect(await h.storage.tasks.list({ limit: 10 })).toHaveLength(0);
  });

  it("runs a touch to the draft card, then sends only after Archie approves on it", async () => {
    await h.sign();
    await h.seed(1);
    const r = await h.service.startOpportunityTouch(entity(1), { holdout: false });
    expect(r.refused).toBeUndefined();
    const id = (r.task as StoredTask).task_id;
    // The batched nodes (brief, write, verify) wait for their batch: the run sleeps, ticks, resumes.
    await h.drain();
    const t = await state(h.storage, id);
    expect(t.status).toBe("awaiting_approval");
    expect(h.email.sent).toHaveLength(0); // nothing sent before Archie decides

    // ONE card on Needs you, showing exactly what would be sent (footer included).
    const card = (await h.card(id)) as DecisionRow;
    expect(card.type).toBe("opportunity_draft");
    expect(card.safe_default).toBe("reject");
    const ctx = card.context as {
      email: { to: string; subject: string; body: string };
      comply: { allow: boolean; pack: string };
      opportunity: { opportunity_id: string; config_hash: string };
    };
    expect(ctx.email.to).toBe("info@hosted1.example");
    expect(ctx.email.body).toContain(
      "just reply 'stop' or 'no thanks' and I won't contact you again",
    );
    expect(ctx.comply).toEqual({ allow: true, pack: "uk@2" });
    expect(ctx.opportunity.opportunity_id).toBe("opp_uk_gm_website_retainer_email");
    expect(JSON.stringify(card.context)).not.toMatch(/holdout/); // rule 22
    await syncDecisions(h.dd);
    expect(
      (await h.storage.decisions.list({ status: "open", limit: 100 })).filter(
        (d) => d.source_ref === `task:${id}`,
      ),
    ).toHaveLength(1);

    // Archie approves through the one path; the run resumes and sends (dry run: kill switch on).
    await decide(h.dd, card.id, "approve", "archie");
    await h.drain();
    const done = await state(h.storage, id);
    expect(done.status, String(done.error)).toBe("done");
    expect(h.email.sent).toHaveLength(1);
    expect(h.email.sent[0]?.dryRun).toBe(true);
    expect((await h.storage.approvals.forTask(id)).map((a) => a.decision)).toEqual(["approve"]);
    const touches = await h.storage.touches.forOpportunity("opp_uk_gm_website_retainer_email");
    expect(touches.map((x) => [x.status, x.dry_run])).toEqual([["sent", true]]);

    // A replay of the finished workflow, and a second start for the same company, send nothing more.
    const wf = (done.state as { graph_run: { instance_id: string } }).graph_run.instance_id;
    await h.service.workflows.advance(wf);
    const again = await h.service.startOpportunityTouch(entity(1), { holdout: false });
    expect(again.created).toBe(false);
    await h.drain();
    expect(h.email.sent).toHaveLength(1);
  });

  it("reject sends nothing; a defaulted card sends nothing and isn't recorded as Archie's", async () => {
    await h.sign();
    await h.seed(2);
    await h.seed(3);
    const a = (await h.service.startOpportunityTouch(entity(2), { holdout: false }))
      .task as StoredTask;
    const b = (await h.service.startOpportunityTouch(entity(3), { holdout: false }))
      .task as StoredTask;
    await h.drain();
    await decide(h.dd, ((await h.card(a.task_id)) as DecisionRow).id, "reject", "archie");
    await h.drain();
    expect((await state(h.storage, a.task_id)).status).toBe("cancelled");
    expect((await h.storage.approvals.forTask(a.task_id)).map((x) => x.decision)).toEqual([
      "reject",
    ]);

    const cardB = (await h.card(b.task_id)) as DecisionRow;
    h.clock.t = Date.parse(cardB.deadline) + 60_000;
    expect(await expireDecisions(h.dd)).toBeGreaterThanOrEqual(1);
    await h.drain();
    expect((await h.storage.decisions.get(cardB.id))?.status).toBe("defaulted");
    expect((await state(h.storage, b.task_id)).status).toBe("cancelled");
    expect(await h.storage.approvals.forTask(b.task_id)).toEqual([]); // rule 19
    expect(h.email.sent).toHaveLength(0);
  });

  it("an edit is sent only if comply still allows it", async () => {
    await h.sign();
    await h.seed(4);
    const t = (await h.service.startOpportunityTouch(entity(4), { holdout: false }))
      .task as StoredTask;
    await h.drain();
    const card = (await h.card(t.task_id)) as DecisionRow;
    await decide(h.dd, card.id, "approve", "archie", {
      edited_text: "Hello. Your website could work harder for you. Shall I send a sample?",
    });
    await h.drain();
    expect((await state(h.storage, t.task_id)).status).toBe("done");
    expect(h.email.sent).toHaveLength(1);
    expect(h.email.sent[0]?.body).toContain("Shall I send a sample?");
    expect(h.email.sent[0]?.body).toContain(
      "just reply 'stop' or 'no thanks' and I won't contact you again",
    );
    expect(await h.storage.examples.list("sme_outreach", "draft", 10)).toHaveLength(1);
  });

  it("a kill switch on the playbook pauses the run before its next node; nothing is sent", async () => {
    await h.sign();
    await h.seed(5);
    const t = (await h.service.startOpportunityTouch(entity(5), { holdout: false }))
      .task as StoredTask;
    await h.drain();
    await setKillSwitch(h.storage, { playbook: "sme_outreach" }, true, "archie");
    await decide(h.dd, ((await h.card(t.task_id)) as DecisionRow).id, "approve", "archie");
    await h.drain();
    expect(h.email.sent).toHaveLength(0);
    const run = (await state(h.storage, t.task_id)).state as { graph_run: { run_id: string } };
    expect((await h.storage.graphRuns.get(run.graph_run.run_id))?.status).toBe("paused");
  });

  it("no verified role address → refused before anything starts", async () => {
    await h.sign();
    await h.seed(6, { email: null });
    const r = await h.service.startOpportunityTouch(entity(6), { holdout: false });
    expect([r.task, r.refused]).toEqual([null, expect.stringMatching(/role address/)]);
  });
  it("an edit that comply blocks is never sent (the run stops, recorded)", async () => {
    await h.sign();
    await h.seed(7);
    const t = (await h.service.startOpportunityTouch(entity(7), { holdout: false }))
      .task as StoredTask;
    await h.drain();
    const card = (await h.card(t.task_id)) as DecisionRow;
    // Posing as a survey breaks uk.truthful (rule 15), whoever wrote it.
    await decide(h.dd, card.id, "approve", "archie", {
      edited_text: "Hello. This is a quick survey about your website. Can you spare a minute?",
    });
    await h.drain();
    expect((await state(h.storage, t.task_id)).status).toBe("cancelled");
    expect(h.email.sent).toHaveLength(0);
    // Archie's edit is still recorded as his decision; comply's block has its own audit row.
    expect((await h.storage.approvals.forTask(t.task_id)).map((a) => a.decision)).toEqual(["edit"]);
  });

  it("on Workers (no runner in the API), a decision reaches the waiting run on the next tick", async () => {
    await h.sign();
    await h.seed(8);
    const t = (await h.service.startOpportunityTouch(entity(8), { holdout: false }))
      .task as StoredTask;
    await h.drain();
    const card = (await h.card(t.task_id)) as DecisionRow;
    // The dashboard API decides without a runner: the answer waits on the task...
    const { decideTask: _runner, ...api } = h.dd;
    await decide(api, card.id, "approve", "archie");
    expect(h.email.sent).toHaveLength(0);
    // ...and the runner's tick hands it to the graph run (it used to go to the old runner).
    expect(await h.service.applyPendingDecisions()).toBe(1);
    await h.drain();
    expect((await state(h.storage, t.task_id)).status).toBe("done");
    expect(h.email.sent).toHaveLength(1);
  });
});

describe("v4 Phase 4b: a model batch that never answers", () => {
  it("the run sleeps and checks up to the policy's rounds, then fails with nothing sent", async () => {
    const never: BatchModelPort = {
      name: "never",
      submit: async () => "batch-never",
      status: async () => "in_progress",
      results: async () => new Map(),
    };
    const h = await opportunityHarness({ batch: never });
    await h.sign();
    await h.seed(9);
    const t = (await h.service.startOpportunityTouch(entity(9), { holdout: false }))
      .task as StoredTask;
    await h.drain();
    const done = await state(h.storage, t.task_id);
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/model batch didn't answer after 48 checks \(24 h\)/);
    expect(h.email.sent).toHaveLength(0);
    const wf = (done.state as { graph_run: { instance_id: string } }).graph_run.instance_id;
    expect((await h.storage.workflows.get(wf))?.workflow).toBe(GRAPH_WORKFLOW);
  });
});

async function approvedLeads(h: Harness, ids: number[]) {
  const run = (await h.storage.runs.start({ kind: "module" })).run_id;
  await h.storage.opportunities.putMany(
    ids.map((i, rank) => ({
      opportunity_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      module: "lead_gen_sme_web",
      module_version: 1,
      note_hash: "a".repeat(64),
      entity_id: entity(i),
      as_of: new Date(h.clock.t).toISOString(),
      score: 1,
      expected_value_gbp: 100,
      confidence: 0.9,
      trace: [
        {
          signal_id: "website_age_years",
          signal_version: 1,
          raw_value: 9,
          normalised: 1,
          weight: 1,
          contribution: 1,
          fact_ids: ["f"],
        },
      ],
      lane: "open" as const,
      explore: false,
      status: "approved" as const,
      rank,
    })),
    run,
  );
}

describe("v4 Phase 4b: approved leads become touches of the signed opportunity", () => {
  it("50 touches through the hosted graph: one card each, approved one by one, 50 dry-run sends", async () => {
    const h = await opportunityHarness();
    await h.sign();
    const ids = Array.from({ length: 50 }, (_, i) => 100 + i);
    for (const i of ids) await h.seed(i);
    await approvedLeads(h, ids);
    await h.service.intakeApproved();
    await h.drain();
    const touches = (await h.storage.tasks.list({ limit: 500 })).filter(
      (t) => (t.state as { opportunity_touch?: unknown }).opportunity_touch,
    );
    expect(touches).toHaveLength(50);
    expect(touches.every((t) => t.status === "awaiting_approval")).toBe(true);
    expect(h.email.sent).toHaveLength(0); // nothing before Archie
    await syncDecisions(h.dd);
    const cards = (await h.storage.decisions.list({ status: "open", limit: 500 })).filter(
      (d) => d.type === "opportunity_draft",
    );
    expect(cards).toHaveLength(50); // one card per draft
    // D1: Archie approves each draft on its own card; each send follows its own approval.
    for (const [n, c] of cards.entries()) {
      await decide(h.dd, c.id, "approve", "archie");
      await h.drain();
      expect(h.email.sent).toHaveLength(n + 1);
    }
    for (const t of touches) {
      expect((await state(h.storage, t.task_id)).status).toBe("done");
      expect((await h.storage.approvals.forTask(t.task_id)).map((a) => a.decision)).toEqual([
        "approve",
      ]);
    }
    expect(h.email.sent.every((m) => m.dryRun)).toBe(true);
    const sent = await h.storage.touches.forOpportunity("opp_uk_gm_website_retainer_email");
    expect(sent).toHaveLength(50);
    expect(sent.every((t) => t.dry_run && t.status === "sent")).toBe(true);
    expect(await h.storage.auditLog.count()).toBeGreaterThanOrEqual(50); // a comply row each
    // Every run ended done, through the graph_run workflow (the one Cloudflare runs).
    const runs = await Promise.all(
      touches.map(async (t) =>
        h.storage.graphRuns.get(
          ((await state(h.storage, t.task_id)).state as { graph_run: { run_id: string } }).graph_run
            .run_id,
        ),
      ),
    );
    expect(runs.every((r) => r?.status === "done" && r.graph_id.startsWith("opp-uk-gm"))).toBe(
      true,
    );
  }, 180_000);

  it("approving drafts faster than send_email's per-minute limit loses none: the rest wait and send", async () => {
    const h = await opportunityHarness();
    await h.sign();
    const ids = Array.from({ length: 35 }, (_, i) => 200 + i);
    for (const i of ids) await h.seed(i);
    for (const i of ids) await h.service.startOpportunityTouch(entity(i), { holdout: false });
    await h.drain();
    await syncDecisions(h.dd);
    const cards = (await h.storage.decisions.list({ status: "open", limit: 500 })).filter(
      (d) => d.type === "opportunity_draft",
    );
    expect(cards).toHaveLength(35);
    for (const c of cards) await decide(h.dd, c.id, "approve", "archie"); // all within one minute
    expect(h.email.sent.length).toBeLessThan(35); // the limit held
    await h.drain();
    expect(h.email.sent).toHaveLength(35);
    const touches = await h.storage.touches.forOpportunity("opp_uk_gm_website_retainer_email");
    expect(touches.every((t) => t.status === "sent" && t.dry_run)).toBe(true);
  }, 120_000);

  it("refused at distribute while sales aren't linked (Archie's precondition reaches sends too)", async () => {
    const h = await opportunityHarness();
    await h.sign();
    await h.seed(14);
    await h.storage.portfolio.opportunities.setStage(
      "opp_uk_gm_website_retainer_email",
      1,
      "distribute",
    );
    const r = await h.service.startOpportunityTouch(entity(14), { holdout: false });
    expect(r.task).toBeNull();
    expect(r.refused).toMatch(/sales_unlinked/);
  });

  it("intake routes email leads through the compiled graph, keeping the cohort and EV gate", async () => {
    const h = await opportunityHarness();
    await h.sign();
    for (const i of [10, 11, 12]) await h.seed(i);
    await h.seed(13, { email: null }); // no role address: a letter lead, not this route
    await approvedLeads(h, [10, 11, 12, 13]);
    await h.service.intakeApproved();
    await h.drain();
    const tasks = await h.storage.tasks.list({ limit: 50 });
    const touches = tasks.filter(
      (t) => (t.state as { opportunity_touch?: unknown }).opportunity_touch,
    );
    expect(touches.map((t) => t.source_ref.split(":entity:")[1]).sort()).toEqual(
      [10, 11, 12].map(entity),
    );
    expect(touches.every((t) => t.status === "awaiting_approval")).toBe(true);
    // Each is a cohort member, and one draft card each is waiting on Needs you.
    await syncDecisions(h.dd);
    const cards = (await h.storage.decisions.list({ status: "open", limit: 100 })).filter(
      (d) => d.type === "opportunity_draft",
    );
    expect(cards).toHaveLength(3);
    expect(h.email.sent).toHaveLength(0);
  });
});
