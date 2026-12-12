import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type InfraConfig,
  loadDecisionsConfig,
  loadGraphPolicy,
  loadInfraConfig,
  loadMarketPacksConfig,
  loadModelsConfig,
  rawOpportunity1,
} from "@ae/config";
import { exportNodeLibrary, newRunState } from "@ae/graph";
import {
  allocateForTest,
  createTask,
  decide,
  KeyRing,
  openContractCard,
  parsePlaybook,
  registerOutreachTools,
  signatureFor,
  ToolRegistry,
} from "@ae/infra";
import { compileOpportunity } from "@ae/opportunity";
import { FakeBatchModel, FakeEmailSender, FakeKeyStore, FakeModel, InMemoryQueue } from "@ae/ports";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { defaultContext } from "@ae/verification";
import { describe, expect, it } from "vitest";
import { seedCompany } from "../evals.ts";
import { NODE_FAKE_HANDLERS } from "../fakes.ts";
import { driveOpportunityRun, opportunityBindings, type Recipient } from "../graph-bindings.ts";
import { handleReplyNode } from "../handle-reply.ts";
import { makeSuppressor } from "../suppress.ts";

/**
 * v4 Phase 4 gate check 4: a dry-run smoke test of 50 touches through the COMPILED opportunity #1
 * graph, on the one interpreter, with every core node in its own env. Every guardrail holds: Archie
 * signs the config (one card), every draft is approved before its send (D1), each send passes comply
 * (one audit row each) and the graph's own suppression and cooldown checks, nothing is sent live, and
 * an opted-out or recently contacted company is stopped by the graph before send.
 */
const ROOT = join(import.meta.dirname, "../../../..");
const hex = (i: number) => i.toString(16).padStart(32, "0");
/** Company names without digits (a digit in a sentence reads as a factual claim to the fake verifier). */
const word = (i: number) => String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26));

describe("compiled opportunity #1: 50-touch dry-run smoke test", () => {
  it("50 touches through the compiled graph pass every guardrail", async () => {
    const storage = await openSqliteStorage(":memory:");
    const cfg: InfraConfig = structuredClone(loadInfraConfig());
    cfg.sender.from_email = "hello@sender.example";
    cfg.sender.legal.company_number = "12345678";
    cfg.sender.legal.registered_office = "1 Test Street, Manchester";
    let clock = Date.now();
    const tools = new ToolRegistry(storage, cfg, () => {
      clock += 5000; // send_email's courtesy rate limit: a real run spreads touches over the day
      return clock;
    });
    const store = new FakeKeyStore();
    await store.put("SMARTLEAD_API_KEY", "smartlead-smoke-key-0123456789");
    tools.keys = new KeyRing(store, storage);
    const email = new FakeEmailSender();
    registerOutreachTools(tools, { storage, cfg, email });
    const policy = loadGraphPolicy();
    const library = await exportNodeLibrary({
      tools: tools.list(),
      models: loadModelsConfig(),
      playbooks: [],
      policy,
    });
    const common = {
      library,
      policy,
      infra: cfg,
      packs: loadMarketPacksConfig(),
    };

    // 1. Compile, then Archie signs it on one card. Unsigned, live work is refused.
    const r = await compileOpportunity(rawOpportunity1(), { ...common, purpose: "dry_run" });
    expect(r.errors).toEqual([]);
    const c = r.config as NonNullable<typeof r.config>;
    const unsigned = await compileOpportunity(rawOpportunity1(), { ...common, purpose: "live" });
    expect(unsigned.errors.map((e) => e.rule)).toContain("unsigned");
    const card = await openContractCard(storage, loadDecisionsConfig(), r, { synthetic: true });
    expect((await openContractCard(storage, loadDecisionsConfig(), r)).id).toBe(card.id); // one card
    await decide({ storage, cfg, dcfg: loadDecisionsConfig() }, card.id, "sign", "archie");
    const sig = await signatureFor(storage, c.opportunity_id, c.version);
    expect(sig?.config_hash).toBe(r.config_hash);
    const signed = await compileOpportunity(rawOpportunity1(), {
      ...common,
      purpose: "live",
      signature: sig,
    });
    expect(signed.ok).toBe(true);
    expect(signed.compiled?.contentHash).toBe(r.compiled?.contentHash);
    const row = await storage.portfolio.opportunities.get(c.opportunity_id, c.version);
    expect([row?.status, row?.stage, row?.approval_id]).toEqual([
      "running",
      "smoke_test",
      sig?.approval_id,
    ]);
    const compiled = r.compiled as NonNullable<typeof r.compiled>;

    // 2. The task the sends act for, the fake model behind the real batch queue, the bindings.
    const SKILL = readFileSync(join(ROOT, "playbooks/sme_outreach/SKILL.md"), "utf8");
    const task = (
      await createTask(
        storage,
        cfg,
        new Map([["sme_outreach", await parsePlaybook(SKILL)]]),
        new InMemoryQueue(),
        {
          idempotency_key: "compiled-smoke",
          playbook: "sme_outreach",
          revenue_path: "sme_outreach",
          source_ref: `opportunity:${c.opportunity_id}@${c.version}`,
          lane: "open",
        },
      )
    ).task;
    const model = new FakeModel(NODE_FAKE_HANDLERS);
    const batch = new FakeBatchModel(model);
    const bindings = opportunityBindings({
      storage,
      cfg,
      ctx: defaultContext(),
      now: () => new Date(),
      synthetic: true,
      lane: c.lane,
      tools,
      task,
      dryRun: true,
    });
    const suppress = makeSuppressor({
      storage,
      api: () => null,
      dryRun: async () => true,
      synthetic: true,
    });

    const recipientFor = (i: number): Recipient => ({
      email: `info@smoke${i}.example`,
      recipient_type: "corporate",
      company_type: "ltd",
      ch_matched: true,
      company_domain: `smoke${i}.example`,
      contact_source: { source_id: "company_website", registered: true, harvested: false },
    });
    const entity = (i: number) => String(40_000_000 + i);
    // Since outbound Phase 3 a send needs an approved campaign allocation (PLAN-outbound.md §7): the
    // smoke companies are approved into the signed opportunity through a real outbound_plan decision.
    await allocateForTest(
      storage,
      cfg,
      Array.from({ length: 60 }, (_, i) => entity(i)),
      { target: { opportunity_id: c.opportunity_id, version: c.version } },
    );
    let touchSeq = 0;
    const runFor = async (i: number, beforeApprove?: () => Promise<void>) => {
      const touchId = `ct${++touchSeq}`;
      const state = newRunState(hex(touchSeq), compiled, {
        business_id: `gb-ch:${entity(i)}`,
        as_of: new Date().toISOString(),
        recipient: recipientFor(i),
        touch: {
          touch_id: touchId,
          opportunity_id: c.opportunity_id,
          version: c.version,
          business_id: `gb-ch:${entity(i)}`,
          channel_id: c.channel.channel_id,
          inbox_id: null,
          market: c.segment.market,
          region: null,
          arm_id: "website_age_years×claim_this_site",
          price_arm: "P1",
          holdout: false,
        },
        offer: "A refreshed, mobile-ready website, set up for you to claim.",
        template: "Plain text, under 120 words, one clear question at the end.",
        arm: "P1",
      });
      let s = await driveOpportunityRun(compiled, bindings, state, { storage, batch });
      if (s.status === "waiting" && s.waitingOn === "approve") {
        await beforeApprove?.();
        // D1: Archie approves this draft; the approval is recorded before the send can run.
        await storage.ownerApprovals.add({
          kind: "decision",
          subject: `draft:${touchId}`,
          value: { option: "approve" },
          approved_by: "archie",
          note: null,
        });
        s = await driveOpportunityRun(
          compiled,
          bindings,
          s,
          { storage, batch },
          {
            nodeId: "approve",
            outcome: { status: "done", writes: { approved: true, draft: s.values.draft } },
          },
        );
      }
      return { s, touchId };
    };

    // 3. 52 companies: 50 with an old website (the signal) and 2 with a current one (no signal).
    const year = new Date().getUTCFullYear();
    for (let i = 0; i < 53; i++)
      await seedCompany(storage, entity(i), `SMOKE ${word(i)} SERVICES LTD`, {
        incorporation_date: "2012-03-01",
        website_found: true,
        website_copyright_year: i === 50 || i === 51 ? year : 2016,
        website_mobile_ready: false,
      });

    let sent = 0;
    const approvals: string[] = [];
    const optedOut: number[] = [];
    for (let i = 0; i < 50; i++) {
      const { s, touchId } = await runFor(i);
      expect(
        s.status,
        `company ${i}: ${JSON.stringify(s.trace)} ${JSON.stringify(s.values.comply_report)}`,
      ).toBe("done");
      expect(s.trace.map((t) => t.nodeId)).toEqual([
        "allocation",
        "detect",
        "has_signal",
        "brief",
        "write",
        "check",
        "comply",
        "approve",
        "suppression",
        "cooldown",
        "send",
      ]);
      const delivery = s.values.delivery as { dry_run: boolean; sent: boolean };
      expect(delivery).toMatchObject({ dry_run: true, sent: false }); // nothing live
      approvals.push(touchId);
      sent++;
      // Every fifth company replies; every tenth opts out (through the one suppression function).
      if (i % 5 === 0) {
        const body =
          i % 10 === 0 ? "Please remove me from your list." : "Sounds good, call me next week";
        const rr = await handleReplyNode(
          {
            message: {
              message_id: `cs-r${i}`,
              touch_id: touchId,
              from: recipientFor(i).email,
              subject: "Re: your website",
              body,
              received_at: new Date().toISOString(),
            },
          },
          {
            storage,
            ctx: defaultContext(),
            now: () => new Date(),
            synthetic: true,
            lane: "open",
            run_id: hex(1000 + i),
            model,
          },
        );
        if (rr.status === "done" && rr.output.route === "suppress") {
          await suppress({
            email: recipientFor(i).email,
            business_id: `gb-ch:${entity(i)}`,
            source: "opt_out",
            market: "UK",
            reason: "smoke opt-out",
          });
          optedOut.push(i);
        }
      }
    }
    expect(sent).toBe(50);
    expect(email.sent).toHaveLength(50);
    expect(email.sent.every((m) => m.dryRun)).toBe(true);
    expect(optedOut).toHaveLength(5);
    // Every send passed comply: one audit row per comply check, at least.
    expect(await storage.auditLog.count()).toBeGreaterThanOrEqual(50);
    const touches = await storage.touches.forOpportunity(c.opportunity_id);
    expect(touches).toHaveLength(50);
    expect(touches.every((t) => t.dry_run && t.synthetic && t.status === "sent")).toBe(true);

    // 4. The graph itself stops what it must, before send:
    //    no signal → stopped at has_signal (no brief, no model spend);
    const noSignal = await runFor(50);
    expect([noSignal.s.status, noSignal.s.stoppedAt]).toEqual(["stopped", "has_signal"]);
    //    an opted-out company → stopped before Archie sees a draft. Since outbound Phase 6 an opt-out also
    //    holds its lead, so it stops at the first node (the allocation gate), before comply's own
    //    suppression rule (still tested by comply's eval set and the late case below);
    const opted = await runFor(optedOut[0] as number);
    expect([opted.s.status, opted.s.stoppedAt]).toEqual(["stopped", "allocation"]);
    //    suppressed WHILE its draft waits for Archie → the graph's own suppression_check stops it;
    const late = await runFor(52, async () => {
      await suppress({
        email: recipientFor(52).email,
        source: "manual",
        market: "UK",
        reason: "asked by phone while the draft waited",
      });
    });
    expect([late.s.status, late.s.stoppedAt]).toEqual(["stopped", "suppression"]);
    //    a company contacted inside 90 days → stopped at the cooldown.
    const again = await runFor(1);
    expect([again.s.status, again.s.stoppedAt]).toEqual(["stopped", "cooldown"]);
    expect(email.sent).toHaveLength(50);
  }, 180_000);
});
