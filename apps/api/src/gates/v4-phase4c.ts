import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateCriterion } from "@ae/agent-runner";
import { loadMarketPacksConfig, loadSalesLinkConfig } from "@ae/config";

/**
 * v4 Phase 4c gate (brain/build-reports/v4-phase4c.md): sales linked to opportunities (Archie's
 * precondition for `distribute`), plus his two Phase 4b approval items (quote-normalised UK opt-out rule;
 * footer wording). Evidence is the named tests behind every check, run with vitest; a check passes only
 * when ALL its tests ran and passed.
 */
const FILES = [
  "packages/nodes/src/__tests__/footer.test.ts",
  "packages/opportunity/src/__tests__/sales-link.test.ts",
  "packages/opportunity/src/__tests__/lifecycle.test.ts",
  "apps/api/src/sales-link.test.ts",
  "apps/api/src/opportunity-runtime.test.ts",
  "packages/storage/src/__tests__/placement.test.ts",
  "tests/architecture.test.ts",
];

const CHECKS: { criterion: string; tests: string[] }[] = [
  {
    criterion:
      "1. UK opt-out rule (Archie, approved pack change): quote marks are normalised before matching; the footer passes with \"stop\", 'stop', “stop” and ‘stop’; an email with no opt-out wording is still refused; the US pack is untouched",
    tests: [
      "uk.opt_out v2: the patterns are unchanged and quote normalisation is the only change",
      "the footer passes the UK opt-out rule with straight double quotes",
      "the footer passes the UK opt-out rule with straight single quotes",
      "the footer passes the UK opt-out rule with curly double quotes",
      "the footer passes the UK opt-out rule with curly single quotes",
      "the UK opt-out rule still refuses a footer with no opt-out wording",
    ],
  },
  {
    criterion:
      "2. Footer wording (Archie): the footer and Smartlead's unsubscribe text say \"…just reply 'stop' or 'no thanks' and I won't contact you again.\" and a real email with it passes every UK rule",
    tests: [
      "the footer and the Smartlead text carry Archie's wording",
      "an email with the real footer passes every UK comply rule",
      "the Smartlead unsubscribe text passes the UK opt-out rule on its own",
      "runs a touch to the draft card, then sends only after Archie approves on it",
    ],
  },
  {
    criterion:
      "3. Every payment is recorded as a sale through one function: claim checkouts, renewals, refunds, cancellations, products checkouts and x402 calls; nothing else writes a payment; a replayed webhook changes nothing",
    tests: [
      "no code writes a payment except through recordPayment / recordSale",
      "every payment entry point records through it (claim checkout, renewal, refund, products, x402)",
      "recordPayment writes the payment and its sale once; a replay changes nothing; unlinked raises an alert",
      "the append-only triggers still refuse UPDATE and DELETE in their new homes",
      "0037_v4_sales.sql",
    ],
  },
  {
    criterion:
      "4. Attribution is deterministic: the checkout's own touch, else the paying task's touch, else the business's latest sent touch in the window; a live payment never links to a dry-run or synthetic touch; refunds and renewals follow their payment; x402 links only through a listed endpoint; anything else is kept as unlinked",
    tests: [
      "offer link first, then the paying task's touch, then the business's latest touch in the window",
      "the window is enforced; a live payment never links to a dry-run or synthetic touch",
      "refunds and cancellations follow the payment they undo; x402 links only through a listed endpoint",
      "a claim from a letter's demo page, with no link, still links by the business's latest touch",
    ],
  },
  {
    criterion:
      "5. A checkout link per email (offer link): made by Archie on the company page, at the opportunity's price for that email's price arm, carrying the email to Stripe; refused while prices are unset; expires",
    tests: [
      "frozen at the touch's arm price; refuses an unsent touch",
      "refuses while the opportunity's prices aren't set",
      "checkout link → test payment → the sale is linked to the touch, and distribute unlocks",
      "a checkout link is refused while prices are unset, and an expired link can't be paid",
    ],
  },
  {
    criterion:
      "6. The lifecycle's paid, revenue_gbp and margin_per_gbp come only from this opportunity's linked sales: test-mode, synthetic and holdout sales don't count; refunds net off; paid counts businesses",
    tests: [
      "test-mode, synthetic and holdout sales don't count; refunds net off; paid counts businesses",
      "the lifecycle's money comes from linked sales, never the opportunity row",
    ],
  },
  {
    criterion:
      "7. Archie's hard precondition, now satisfiable: nothing enters distribute until a Stripe test payment has come through the opportunity's own checkout (the wire test), per version; the compiler, decide() and the write path all still refuse before it",
    tests: [
      "no wire test: not linked; a synthetic or business-window test payment doesn't count; an offer-link one does",
      "a route with no sales path is never linked",
      "after the wire test, build_minimum advances into distribute",
      "the lifecycle moves into distribute only after the wire test",
      "hard precondition: no opportunity enters distribute until its sales are linked",
      "refused at distribute while sales aren't linked",
    ],
  },
  {
    criterion:
      "Before cutover (Archie, 2026-12-05): an opportunity's checkout charges only its signed config's price (setup fee + that email's price arm); a link whose amount doesn't match, or whose opportunity isn't signed, is refused before any checkout is made; partial refunds on one charge are each recorded once, and a replayed refund adds nothing; refunds only move money, a site comes down only when the subscription is deleted or goes unpaid, and a full refund on a running subscription asks Archie (default: leave the site up)",
    tests: [
      "a checkout charges only the signed config's price: a link whose amount doesn't match is refused",
      "a checkout link for an opportunity that isn't signed can't be paid",
      "a partial refund only adjusts money: the site stays up and no card opens",
      "subscription deleted takes the site down; so does unpaid after Stripe's retries",
      "a full refund on a running subscription opens one card and changes nothing until Archie answers",
      "answering 'cancel and take the site down' cancels in Stripe; the site comes down on Stripe's deletion",
      "checkout link → test payment → the sale is linked to the touch, and distribute unlocks",
    ],
  },
  {
    criterion: "Safety layer: every safety path has an owner (CODEOWNERS)",
    tests: ["every safety path has an owner"],
  },
];

export async function runV4Phase4cGate(root: string): Promise<{ criteria: GateCriterion[] }> {
  const criteria: GateCriterion[] = [];
  const s = loadSalesLinkConfig();
  const opt = loadMarketPacksConfig().rules.find((r) => r.rule_id === "uk.opt_out");
  criteria.push({
    criterion: "Config: how sales link (sales-link.json) and the UK opt-out rule version",
    status:
      s.attribution_window_days > 0 &&
      Object.keys(s.routes).includes("service_retainer") &&
      opt?.version === 2 &&
      opt.params.normalise_quotes === true
        ? "passed"
        : "failed",
    evidence: `attribution window ${s.attribution_window_days} days; offer links last ${s.offer_link_ttl_days} days; routes with a sales path: ${Object.entries(
      s.routes,
    )
      .map(([k, v]) => `${k} (${v.rails.join("+")}, ${v.checkout})`)
      .join(
        ", ",
      )}; x402 endpoints selling for an opportunity: ${Object.keys(s.x402_endpoints).length}; uk.opt_out v${opt?.version}, normalise_quotes ${String(opt?.params.normalise_quotes)}`,
  });

  const out = join(mkdtempSync(join(tmpdir(), "ae-gate-v4p4c-")), "results.json");
  try {
    execFileSync(
      "pnpm",
      ["exec", "vitest", "run", ...FILES, "--reporter=json", `--outputFile=${out}`],
      { cwd: root, stdio: "pipe" },
    );
  } catch {
    // Failures are reported per check below.
  }
  const json = JSON.parse(readFileSync(out, "utf8")) as {
    testResults: { assertionResults: { fullName: string; status: string }[] }[];
  };
  const results = json.testResults.flatMap((f) => f.assertionResults);
  for (const c of CHECKS) {
    let ok = true;
    const lines: string[] = [];
    for (const t of c.tests) {
      const hits = results.filter((x) => x.fullName.includes(t));
      const passed = hits.filter((h) => h.status === "passed").length;
      if (hits.length === 0 || passed !== hits.length) ok = false;
      lines.push(`"${t}": ${passed}/${hits.length} passed`);
    }
    criteria.push({
      criterion: c.criterion,
      status: ok ? "passed" : "failed",
      evidence: lines.join("; "),
    });
  }
  return { criteria };
}
