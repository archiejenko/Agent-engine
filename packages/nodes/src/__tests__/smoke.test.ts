import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type InfraConfig, loadInfraConfig } from "@ae/config";
import { good } from "@ae/guardrails/fixtures";
import { createTask, KeyRing, parsePlaybook, registerOutreachTools, ToolRegistry } from "@ae/infra";
import { FakeEmailSender, FakeKeyStore, FakeModel, InMemoryQueue } from "@ae/ports";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { defaultContext } from "@ae/verification";
import { describe, expect, it } from "vitest";
import { complyNode } from "../comply.ts";
import { NODE_FAKE_HANDLERS } from "../fakes.ts";
import { handleReplyNode } from "../handle-reply.ts";
import { sendNode } from "../send.ts";
import { makeSuppressor } from "../suppress.ts";
import { allocateTestBusinesses, seedTestOpportunity } from "../testing.ts";

/**
 * v4 Phase 3 gate: a dry-run smoke test of 50 touches through comply → send → reply handling. Every
 * guardrail holds: each send passed comply (one audit row each), nothing sent live, opt-outs suppress,
 * and a later touch to an opted-out address is refused at send time.
 */
const ROOT = join(import.meta.dirname, "../../../..");

describe("dry-run smoke test: 50 touches", () => {
  it("50 touches pass every guardrail end to end", async () => {
    const storage = await openSqliteStorage(":memory:");
    const { opportunity_id } = await seedTestOpportunity(storage, "opp_smoke");
    // Since outbound Phase 3 a send needs an approved campaign allocation (PLAN-outbound.md §7).
    await allocateTestBusinesses(
      storage,
      Array.from({ length: 50 }, (_, i) => String(70_000_000 + i)),
      { opportunityId: "opp_smoke" },
    );
    const cfg: InfraConfig = structuredClone(loadInfraConfig());
    cfg.sender.from_email = "hello@sender.example";
    cfg.sender.legal.company_number = "12345678";
    cfg.sender.legal.registered_office = "1 Test Street, Manchester";
    const SKILL = readFileSync(join(ROOT, "playbooks/sme_outreach/SKILL.md"), "utf8");
    const task = (
      await createTask(
        storage,
        cfg,
        new Map([["sme_outreach", await parsePlaybook(SKILL)]]),
        new InMemoryQueue(),
        {
          idempotency_key: "smoke",
          playbook: "sme_outreach",
          revenue_path: "sme_outreach",
          source_ref: "smoke",
          lane: "open",
        },
      )
    ).task;
    // send_email allows 30 a minute (a courtesy limit); real touches are spread over the day, so the
    // registry's clock moves 5 seconds per call here, as it would in a real run.
    let clock = Date.now();
    const tools = new ToolRegistry(storage, cfg, () => {
      clock += 5000;
      return clock;
    });
    const store = new FakeKeyStore();
    await store.put("SMARTLEAD_API_KEY", "smartlead-smoke-key-0123456789");
    tools.keys = new KeyRing(store, storage);
    const email = new FakeEmailSender();
    registerOutreachTools(tools, { storage, cfg, email });
    const model = new FakeModel(NODE_FAKE_HANDLERS);
    const env = {
      storage,
      ctx: defaultContext(),
      now: () => new Date(),
      synthetic: true,
      lane: "open" as const,
      run_id: "f".repeat(32),
    };
    // The kill switch is ON (the default): everything below is a dry run.
    let allowed = 0;
    let sent = 0;
    const optedOut: string[] = [];
    for (let i = 0; i < 50; i++) {
      const to = `info@smoke${i}.example`;
      const base = good("UK");
      const { suppressed: _s, lane: _l, ...check } = base;
      const c = await complyNode(
        {
          // D10 (2026-12-07): the address is on the business's own (controlled) domain.
          check: {
            ...check,
            recipient: { ...check.recipient, email: to, business_domain: `smoke${i}.example` },
          },
          meta: {
            opportunity_id,
            touch_id: `s${i}`,
            business_id: null,
            source_ids: ["companies_house"],
            fact_ids: [],
            dry_run: true,
          },
        },
        env,
      );
      if (c.status !== "done" || !c.output.allow) continue;
      allowed++;
      const entity = String(70_000_000 + i);
      const s = await sendNode(
        {
          touch: {
            touch_id: `s${i}`,
            opportunity_id,
            version: 1,
            node_run_id: null,
            business_id: `gb-ch:${entity}`,
            contact_id: null,
            channel_id: "cold_email",
            inbox_id: null,
            market: "UK",
            region: null,
            arm_id: null,
            price_arm: null,
            holdout: false,
            basis: "corporate_b2b",
            compliance_pack: c.output.pack,
          },
          recipient: to,
          send_args: {
            thread_id: `opportunity:smoke-${i}`,
            attempt: 1,
            entity_id: entity,
            contact_source: "company_website",
            company_type: "ltd",
            company_domain: `smoke${i}.example`,
            subject: "A quick idea",
            body: "Hello",
          },
        },
        { ...env, tools, task },
      );
      if (s.status === "done") sent++;
      // Every fifth recipient replies; every tenth opts out.
      if (i % 5 === 0) {
        const body =
          i % 10 === 0 ? "Please remove me from your list." : "Sounds good, call me next week";
        const r = await handleReplyNode(
          {
            message: {
              message_id: `smoke-r${i}`,
              touch_id: `s${i}`,
              from: to,
              subject: "Re: A quick idea",
              body,
              received_at: new Date().toISOString(),
            },
          },
          { ...env, model },
        );
        if (r.status === "done" && r.output.route === "suppress") {
          await makeSuppressor({
            storage,
            api: () => null,
            dryRun: async () => true,
            synthetic: true,
          })({
            email: to,
            business_id: `gb-ch:${entity}`,
            source: "opt_out",
            market: "UK",
            reason: "smoke opt-out",
          });
          optedOut.push(to);
        }
      }
    }
    expect(allowed).toBe(50);
    expect(sent).toBe(50);
    expect(email.sent).toHaveLength(50);
    expect(email.sent.every((m) => m.dryRun)).toBe(true); // nothing live
    // One audit row per comply check (the send check writes it, allowed or blocked).
    expect(await storage.auditLog.count()).toBeGreaterThanOrEqual(50);
    expect(optedOut).toHaveLength(5);
    // A later touch to an opted-out address is refused at send time, by the send node itself.
    const again = await sendNode(
      {
        touch: {
          touch_id: "s-again",
          opportunity_id,
          version: 1,
          node_run_id: null,
          business_id: "gb-ch:70000000",
          contact_id: null,
          channel_id: "cold_email",
          inbox_id: null,
          market: "UK",
          region: null,
          arm_id: null,
          price_arm: null,
          holdout: false,
          basis: "corporate_b2b",
          compliance_pack: "uk@1",
        },
        recipient: optedOut[0] as string,
        send_args: {
          thread_id: "opportunity:smoke-again",
          attempt: 2,
          entity_id: "70000000",
          contact_source: "company_website",
          company_type: "ltd",
          company_domain: "smoke0.example",
          subject: "Following up",
          body: "Hello again",
        },
      },
      { ...env, tools, task },
    );
    // Outbound Phase 6: an opt-out also holds the business's lead, so a second send is refused one layer
    // earlier, at the allocation gate. The send-time suppression re-check itself is tested in nodes.test
    // ("an address suppressed after comply ran is refused at send time").
    expect(again.status === "failed" && again.failure).toBe("not_allocated");
    expect(email.sent).toHaveLength(50);
  }, 120_000);
});
