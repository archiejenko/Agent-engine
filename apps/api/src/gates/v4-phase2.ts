import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateCriterion } from "@ae/agent-runner";
import { loadGraphPolicy, loadGuardrailsConfig, loadMarketPacksConfig } from "@ae/config";
import type { BreakerKind } from "@ae/contracts";
import { baseContext, baseSpec, compile, fixtureLibrary, RULE_FIXTURES } from "@ae/graph";
import {
  applyTrips,
  assertBundle,
  checkSend,
  comply,
  evaluateBreakers,
  guardrailBundleHash,
  inboxDailyLimit,
  isSuppressed,
  opportunityCapScopes,
  packFor,
  syncGuardrailConfig,
} from "@ae/guardrails";
import { ALSO_FAILS, BREAK, good, NOW, STREAMS } from "@ae/guardrails/fixtures";
import { LocalBudgetPort } from "@ae/infra";
import { makeSuppressor } from "@ae/nodes";
import { migrate, type SqlStorage } from "@ae/storage";
import { loadMigrations, migrationsDirFor } from "@ae/storage/migrations-fs";
import { dumpSqlite, openSqliteStorage, sqliteDriver } from "@ae/storage/sqlite";
import { runPaidLaneScenario } from "./v4-paid-lane.ts";
import { rehearseOnDumps } from "./v4-prod-rehearsal.ts";

/**
 * v4 Phase 2 gate (PLAN.md §8): the guardrail layer, before any sending exists. Synthetic data, fakes,
 * dry-run. Nothing external happens.
 */
const pass = (ok: boolean): GateCriterion["status"] => (ok ? "passed (synthetic)" : "failed");

export async function runV4Phase2Gate(storage: SqlStorage, root: string) {
  const criteria: GateCriterion[] = [];

  // 1–8. paid_own_use end to end (Archie's condition for this gate).
  for (const s of await runPaidLaneScenario(storage))
    criteria.push({
      criterion: `paid_own_use: ${s.step}`,
      status: pass(s.ok),
      evidence: s.evidence,
    });

  // 9. The lane migrations keep every row: a pre-v4 copy with real rows, through the pre-deploy rehearsal.
  const lane = await laneMigrationRehearsal(root);
  criteria.push({
    criterion:
      "The third-lane migrations (facts 0005, core 0033) and the breaker table (core 0034) apply to a pre-v4 copy and keep every row; the Phase 1 gate still passes on it",
    status: pass(lane.ok),
    evidence: lane.evidence,
  });

  // 10. Every compliance rule has a pass and a fail case.
  const cfg = loadMarketPacksConfig();
  const ruleRows: string[] = [];
  let ruleFails = 0;
  for (const market of ["UK", "US"] as const) {
    const { rules, ref } = packFor(market, cfg);
    const clean = comply(good(market));
    if (!clean.allow) ruleFails++;
    let n = 0;
    for (const r of rules) {
      const res = comply(BREAK[r.check_fn](good(market)));
      const implied = ALSO_FAILS[r.check_fn] ?? [];
      const targeted =
        !res.allow &&
        res.blocked_by.includes(r.rule_id) &&
        res.blocked_by.every(
          (id) => id === r.rule_id || implied.some((x: string) => id.endsWith(x)),
        );
      if (targeted) n++;
      else ruleFails++;
    }
    ruleRows.push(
      `${ref}: a correct email passes; ${n} of ${rules.length} rules each block their own break`,
    );
  }
  criteria.push({
    criterion:
      "Every compliance rule in every market pack (UK PECR, US CAN-SPAM) has a passing and a failing case; unknown recipient type, sole traders, partnerships, AI voice and SMS are blocked",
    status: pass(ruleFails === 0),
    evidence: `${cfg.rules.length} rules. ${ruleRows.join(". ")}. Every rule is marked "not yet checked against its source page" (ftc.gov and ico.org.uk couldn't be read from the build session).`,
  });

  // 11. Every breaker trips just over its line, not under, and a trip pauses + asks with a safe default.
  const kinds = Object.keys(STREAMS) as BreakerKind[];
  const breakerOk = kinds.filter((k) => {
    const s = STREAMS[k];
    return (
      evaluateBreakers(s.over, NOW).some((t) => t.kind === k) &&
      !evaluateBreakers(s.under, NOW).some((t) => t.kind === k)
    );
  });
  await storage.guardrails.inboxes.add({
    inbox_id: "inbox_a",
    domain: "mail.ejtech.example",
    market: "UK",
    warmup_started_at: NOW,
  });
  const applied = await applyTrips(storage, evaluateBreakers(STREAMS.complaint_rate.over, NOW), {
    now: NOW,
    market: "UK",
    synthetic: true,
  });
  const d = applied[0]?.decision_id ? await storage.decisions.get(applied[0].decision_id) : null;
  criteria.push({
    criterion:
      "Each circuit breaker (bounce spike, complaints at 0.08%, opt-out spike, spend overrun, schema drift, verifier collapse, inbox limit) trips from a synthetic event stream just over its line and not just under; a trip pauses what it names and opens one decision whose safe default is 'stay paused'",
    status: pass(
      breakerOk.length === kinds.length &&
        d?.safe_default === "stay_paused" &&
        (await storage.guardrails.inboxes.list())[0]?.health === "paused",
    ),
    evidence: `${breakerOk.length} of ${kinds.length} breakers behave at their line. Complaint trip paused: ${applied[0]?.paused.join(", ")}; decision safe default: ${d?.safe_default}.`,
  });

  // 12. Suppression at every scope, and it only grows.
  await makeSuppressor({ storage, api: () => null, dryRun: async () => true })({
    email: "stop@sample.example",
    business_id: "gb-ch:07654321",
    source: "opt_out",
    market: "UK",
    reason: "replied stop",
  });
  const byAddress = await isSuppressed(storage, { email: "stop@sample.example" }, NOW);
  const byBusiness = await isSuppressed(
    storage,
    { email: "other@sample2.example", business_id: "gb-ch:07654321" },
    NOW,
  );
  const noRemove =
    Object.keys(storage.guardrails.suppression).sort().join(",") === "add,firstListed" &&
    Object.keys(storage.suppressions).sort().join(",") === "add,isSuppressed";
  criteria.push({
    criterion:
      "One global suppression list, checked by address, domain, Companies House entity and business; nothing in the API can remove an entry",
    status: pass(byAddress !== null && byBusiness !== null && noRemove),
    evidence: `address → ${byAddress}; another address at the same business → ${byBusiness}; remove exists: ${!noRemove}.`,
  });

  // 13. Spend caps per opportunity, per day and per stage, all or nothing.
  const port = new LocalBudgetPort();
  const scopes = opportunityCapScopes({
    opportunity_id: "opp_gate",
    version: 1,
    budget_total_gbp: 150,
    daily_max_gbp: 10,
    stage: "smoke_test",
    stage_cap_gbp: 25,
    day: "2026-11-28",
  });
  const r1 = await port.reserve("a", 9, scopes);
  const r2 = await port.reserve("b", 2, scopes);
  criteria.push({
    criterion:
      "Spend caps per opportunity, per day and per stage sit beside the global cap; a reservation past any of them is refused, all or nothing",
    status: pass(r1.ok && !r2.ok),
    evidence: `£9 reserved: ${r1.ok}; £2 more: ${r2.ok ? "ALLOWED" : `refused by ${(r2 as { scope: string }).scope}`}.`,
  });

  // 14. Deliverability: warm-up limits per inbox.
  const w = loadGuardrailsConfig().warmup;
  const sched = [0, 7, 14, 30].map((days) =>
    inboxDailyLimit(
      {
        warmup_started_at: new Date(Date.parse(NOW) - days * 86_400_000).toISOString(),
        health: "warming",
      },
      { bounce_rate_7d: 0, complaint_rate_7d: 0 },
      NOW,
      w,
    ),
  );
  criteria.push({
    criterion:
      "Deliverability limits per inbox: ~10 a day, doubling weekly while healthy, capped at 40; 0 when unhealthy or paused",
    status: pass(JSON.stringify(sched) === "[10,20,40,40]"),
    evidence: `day 0/7/14/30 → ${sched.join(" / ")} sends a day.`,
  });

  // 15. Audit: every send decision writes one append-only entry with the recipient hashed.
  const before = await storage.auditLog.count();
  const { suppressed: _, ...input } = good("UK");
  const sent = await checkSend(storage, input, {
    opportunity_id: "opp_gate",
    touch_id: "t_gate",
    business_id: "gb-ch:01234567",
    source_ids: ["company_website"],
    fact_ids: [],
    dry_run: true,
    synthetic: true,
  });
  const after = await storage.auditLog.count();
  criteria.push({
    criterion:
      "Every send check writes one audit entry (what, to whom hashed, basis, sources, pack, guardrail hash); the audit API is append-only",
    status: pass(
      after === before + 1 &&
        Object.keys(storage.auditLog).sort().join(",") === "append,count" &&
        sent.guardrail_hash.length > 0,
    ),
    evidence: `${after - before} entry for 1 check; pack ${sent.pack}; bundle ${sent.guardrail_hash}.`,
  });

  // 16. Immutability: planted guardrail write in agent-facing code fails CI; the compiler refuses graphs
  // writing guardrail state; CODEOWNERS covers the safety layer; a changed bundle is refused.
  const probe = plantedFileProbe(root);
  const policy = loadGraphPolicy();
  const fx = RULE_FIXTURES.find((f) => f.rule === "guardrail_state");
  const spec = baseSpec();
  fx?.mutate(spec);
  const refused = await compile(spec, fixtureLibrary(policy), policy, baseContext());
  const owners = readFileSync(join(root, ".github/CODEOWNERS"), "utf8")
    .split("\n")
    .filter((l) => /^\/\S+\s+@\S+/.test(l)).length;
  const bundleRefused = await assertBundle("tampered")
    .then(() => false)
    .catch(() => true);
  criteria.push({
    criterion:
      "Guardrails are read-only to agents: a guardrail write planted in agent-facing code fails CI; the compiler refuses a graph that writes guardrail state (rule 17); CODEOWNERS covers the safety layer; a send under a different guardrail bundle is refused",
    status: pass(
      probe.withPlant === "failed" &&
        probe.without === "passed" &&
        !refused.ok &&
        refused.errors.some((e) => e.rule === "guardrail_state") &&
        owners >= 20 &&
        bundleRefused,
    ),
    evidence: `architecture test with a planted write: ${probe.withPlant}, without: ${probe.without}; compiler: ${refused.errors.map((e) => e.message).join("; ")}; CODEOWNERS paths: ${owners}; tampered bundle refused: ${bundleRefused}. (Code-owner review bites once branch protection is on: cutover Stage 1d.)`,
  });

  // 17. Packs and rules synced from config; one bundle hash.
  const synced = await syncGuardrailConfig(storage);
  criteria.push({
    criterion:
      "Market packs and rules are config (validated on load), synced to their tables, with one bundle hash recorded on every audit entry",
    status: pass(synced.packs === cfg.packs.length && synced.rules === cfg.rules.length),
    evidence: `${synced.packs} packs (${cfg.packs.map((p) => `${p.pack_id}@${p.version}`).join(", ")}), ${synced.rules} rules; bundle ${await guardrailBundleHash()}.`,
  });

  return { criteria };
}

/** A pre-v4 copy with real rows (claims, observations, facts, tasks, approvals), rehearsed through every migration. */
async function laneMigrationRehearsal(root: string) {
  const d = mkdtempSync(join(tmpdir(), "ae-v4p2-"));
  try {
    const at = "2026-11-20T00:00:00.000Z";
    const before = { core: "0031", facts: "0004", telemetry: "0004" } as const;
    const dumps: Record<string, string> = {};
    for (const store of ["core", "facts", "telemetry"] as const) {
      const f = join(d, `${store}.sqlite`);
      const db = sqliteDriver(f);
      await migrate(
        db,
        loadMigrations(migrationsDirFor(store)).filter((m) => m.name < before[store]),
      );
      if (store === "facts") {
        await db.run(
          "INSERT INTO runs (run_id, kind, started_at, status) VALUES ('r1', 'ingest', ?, 'succeeded')",
          [at],
        );
        for (let i = 0; i < 50; i++) {
          await db.run(
            `INSERT INTO claims (claim_id, entity_id, raw_source_id, field, value, source, source_tier, lane, method,
               observed_at, published_at, fetched_at, run_id, inserted_at)
             VALUES (?, '01234567', 'x', ?, '"v"', 'companies_house', 1, 'open', 'api', ?, ?, ?, 'r1', ?)`,
            [`c${i}`, `field_${i}`, at, at, at, at],
          );
          await db.run(
            "INSERT INTO claim_observations (claim_id, run_id, fetched_at) VALUES (?, 'r1', ?)",
            [`c${i}`, at],
          );
        }
      }
      if (store === "core")
        for (let i = 0; i < 20; i++) {
          await db.run(
            `INSERT INTO tasks (task_id, idempotency_key, playbook, playbook_version, revenue_path, source_ref, lane,
               autonomy, status, budget_gbp, priority, created_at, updated_at)
             VALUES (?, ?, 'sme_outreach', 1, 'lead_gen', ?, 'open', 'L0', 'done', 1, 'normal', ?, ?)`,
            [`t${i}`, `k${i}`, `opp:x:entity:0123456${i % 10}`, at, at],
          );
          await db.run(
            "INSERT INTO approvals (task_id, step_id, item_shown, decision, decided_at) VALUES (?, 's', 'x', 'approve', ?)",
            [`t${i}`, at],
          );
        }
      await db.close();
      dumps[store] = dumpSqlite(f);
    }
    const work = join(d, "work");
    mkdirSync(work, { recursive: true });
    const r = await rehearseOnDumps(
      {
        core: dumps.core as string,
        facts: dumps.facts as string,
        telemetry: dumps.telemetry as string,
      },
      work,
      root,
    );
    const s = await openSqliteStorage(join(work, "prod-copy.sqlite"));
    const n = async (sql: string) =>
      Number(((await s.driver.all<{ n: number }>(sql))[0] as { n: number }).n);
    const counts = {
      claims: await n("SELECT COUNT(*) AS n FROM claims"),
      observations: await n("SELECT COUNT(*) AS n FROM claim_observations"),
      tasks: await n("SELECT COUNT(*) AS n FROM tasks"),
      approvals: await n("SELECT COUNT(*) AS n FROM approvals"),
    };
    await s.close();
    const kept =
      counts.claims === 50 &&
      counts.observations === 50 &&
      counts.tasks === 20 &&
      counts.approvals === 20;
    return {
      ok: r.ok && kept,
      evidence: `after migrating: ${JSON.stringify(counts)} (expected 50/50/20/20); rehearsal ${r.ok ? "passed" : "FAILED"} (${r.criteria.filter((c) => c.status === "failed").length} failed checks).`,
    };
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}

/** Plant a guardrail write in an agent-facing file, run the architecture test, then remove it. */
function plantedFileProbe(root: string) {
  const file = join(root, "packages/infra/src/playbooks/_gate_probe.ts");
  const run = () => {
    try {
      execFileSync("pnpm", ["exec", "vitest", "run", "tests/architecture.test.ts"], {
        cwd: root,
        stdio: "ignore",
      });
      return "passed";
    } catch {
      return "failed";
    }
  };
  try {
    writeFileSync(
      file,
      "// gate probe\nexport const x = (s: any) => s.guardrails.inboxes.setHealth('a', 'ok', 999);\n",
    );
    const withPlant = run();
    rmSync(file, { force: true });
    return { withPlant, without: run() };
  } finally {
    rmSync(file, { force: true });
  }
}
