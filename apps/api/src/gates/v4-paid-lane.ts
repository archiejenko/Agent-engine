import { loadGraphPolicy, loadInfraConfig } from "@ae/config";
import { type Claim, LaneRefusedError, ToolRegistration } from "@ae/contracts";
import { baseContext, baseSpec, compile, fixtureLibrary } from "@ae/graph";
import { ToolBlockedError, ToolRegistry } from "@ae/infra";
import {
  companyCheck,
  FakeFacilitator,
  fakeAgentPayment,
  type PaymentRequirements,
  unb64,
} from "@ae/products";
import type { Storage, StoredTask } from "@ae/storage";
import { defaultContext, getVerifiedFacts, ingestClaims, stableUuid } from "@ae/verification";
import { createApp } from "../app.ts";

/**
 * Archie (2026-11-28): prove end to end that x402 refuses paid_own_use data, verified facts included.
 * One company with open Companies House facts plus facts bought from a vendor under own-use terms.
 * Every door a customer could reach is tried; the one door paid data may use (our own outreach) is
 * shown open. Shared by the Phase 2 gate and its test.
 */
const COMPANY = "01234567";
const PAY_TO = "0x2222222222222222222222222222222222222222";
/** The bought values: none may ever appear in anything served to a customer. */
export const PAID_MARKERS = ["bought-contact@vendor-only.example", "vendor-only.example"];

export interface Step {
  step: string;
  ok: boolean;
  evidence: string;
}

export async function runPaidLaneScenario(storage: Storage): Promise<Step[]> {
  const steps: Step[] = [];
  const ctx = defaultContext();
  ctx.confidence = {
    ...ctx.confidence,
    sources: {
      ...ctx.confidence.sources,
      contact_vendor: {
        tier: 4,
        upstream: "contact_vendor",
        continuous: false,
        lane: "paid_own_use",
        description: "A contacts vendor whose terms allow our own outreach only (test)",
      },
    },
  };
  const run = (await storage.runs.start({ kind: "paid-lane-scenario" })).run_id;
  const now = new Date().toISOString();
  const claim = async (
    field: string,
    value: Claim["value"],
    o: Partial<Claim> = {},
  ): Promise<Claim> => ({
    claim_id: await stableUuid([
      o.source ?? "companies_house",
      COMPANY,
      field,
      JSON.stringify(value),
    ]),
    entity_id: COMPANY,
    raw_entity_ref: { source_id: COMPANY, name: null },
    field,
    value,
    source: "companies_house",
    source_tier: 1,
    lane: "open",
    method: "api",
    evidence: { kind: "record", ref: "scenario" },
    observed_at: now,
    published_at: now,
    fetched_at: now,
    run_id: run,
    ...o,
  });
  const paid = { source: "contact_vendor", source_tier: 4, lane: "paid_own_use" as const };
  await ingestClaims(storage, ctx, { run_id: run, fetched_at: now }, [
    await claim("company_name", "ACME WIDGETS LTD"),
    await claim("company_status", "active"),
    await claim("contact_email", "bought-contact@vendor-only.example", paid),
    await claim("website_url", "vendor-only.example", paid),
    // A field both sources give: a paid claim supporting it makes the fact paid_own_use as well.
    await claim("company_type", "ltd"),
    await claim("company_type", "ltd", paid),
  ]);
  await storage.entities.upsertMany(
    [
      {
        entity_id: COMPANY,
        name: "ACME WIDGETS LTD",
        name_normalised: "ACME WIDGETS",
        postcode: null,
        lad_code: null,
        company_status: "active",
        accounts_category: null,
        sic_codes: [],
        charges_count: null,
        incorporation_date: null,
      },
    ],
    run,
  );
  const fields = ["company_name", "company_status", "contact_email", "website_url", "company_type"];
  const asOf = new Date(Date.now() + 1000).toISOString();

  // 1. Verified facts carry the lane of their claims.
  const all = await getVerifiedFacts(storage, ctx, {
    entities: [COMPANY],
    fields,
    minConfidence: 0,
    asOf,
    lanes: ["open", "paid_own_use", "licensed"],
    caller: "internal",
  });
  const lanes = Object.fromEntries(all.map((f) => [f.field, f.lane]));
  steps.push({
    step: "Verified facts take the most restrictive lane of their claims (a paid claim makes the fact paid_own_use, even alongside an open one)",
    ok:
      lanes.contact_email === "paid_own_use" &&
      lanes.website_url === "paid_own_use" &&
      lanes.company_type === "paid_own_use" &&
      lanes.company_name === "open",
    evidence: JSON.stringify(lanes),
  });

  // 2. x402 asking for the paid lane is refused outright.
  const refusal = await getVerifiedFacts(storage, ctx, {
    entities: [COMPANY],
    fields,
    minConfidence: 0,
    asOf,
    lanes: ["open", "paid_own_use"],
    caller: "x402",
  })
    .then(() => null)
    .catch((e: unknown) =>
      e instanceof LaneRefusedError ? e.message : `other error: ${String(e)}`,
    );
  steps.push({
    step: "The facts query refuses an x402 caller that asks for paid_own_use",
    ok: refusal?.includes("paid_own_use lane refused") === true,
    evidence: refusal ?? "NOT REFUSED",
  });

  // 3. x402 asking for open gets no paid fact.
  const open = await getVerifiedFacts(storage, ctx, {
    entities: [COMPANY],
    fields,
    minConfidence: 0,
    asOf,
    lanes: ["open"],
    caller: "x402",
  });
  steps.push({
    step: "An x402 caller asking for the open lane gets only open facts",
    ok: open.every((f) => f.lane === "open") && open.some((f) => f.field === "company_name"),
    evidence: `fields served: ${open.map((f) => `${f.field} (${f.lane})`).join(", ")}`,
  });

  // 4. The paid x402 route, end to end (402 challenge, fake payment, response).
  const facilitator = new FakeFacilitator();
  const app = createApp({
    runtime: "node",
    storage: () => storage,
    x402: { facilitator, payTo: PAY_TO },
  });
  const ch = await app.request(`/x402/check/${COMPANY}`);
  const req = unb64<{ accepts: PaymentRequirements[] }>(
    ch.headers.get("PAYMENT-REQUIRED") as string,
  ).accepts[0] as PaymentRequirements;
  const res = await app.request(`/x402/check/${COMPANY}`, {
    headers: { "PAYMENT-SIGNATURE": fakeAgentPayment(req) },
  });
  const body = await res.text();
  const served = Object.keys(
    (JSON.parse(body) as { fields?: Record<string, unknown> }).fields ?? {},
  );
  steps.push({
    step: "The paid x402 check (HTTP, after payment) contains no paid_own_use field or value",
    ok:
      res.status === 200 &&
      !served.includes("contact_email") &&
      !served.includes("website_url") &&
      !served.includes("company_type") &&
      PAID_MARKERS.every((m) => !body.includes(m)),
    evidence: `HTTP ${res.status}; fields: ${served.join(", ")}`,
  });

  // 5. The human check (the other customer-facing product).
  const human = await companyCheck(storage, ctx, COMPANY, {
    tier: "cached",
    caller: "human_check",
  });
  const humanText = JSON.stringify(human);
  steps.push({
    step: "The human company check contains no paid_own_use field or value",
    ok:
      human !== null &&
      PAID_MARKERS.every((m) => !humanText.includes(m)) &&
      !("company_type" in (human?.fields ?? {})),
    evidence: `fields: ${Object.keys(human?.fields ?? {}).join(", ")}`,
  });

  // 6. Our own outreach may read paid facts (that's what own-use terms allow).
  const own = await getVerifiedFacts(storage, ctx, {
    entities: [COMPANY],
    fields: ["contact_email"],
    minConfidence: 0,
    asOf,
    lanes: ["open", "paid_own_use"],
    caller: "playbook",
  });
  steps.push({
    step: "A playbook (our own outreach) can read the paid contact",
    ok: own.length === 1 && own[0]?.lane === "paid_own_use",
    evidence: `${own.length} fact(s), lane ${own[0]?.lane ?? "none"}`,
  });

  // 7. Tool registry: a customer-serving tool can't even be declared with paid_own_use, and a paid task
  // can't call one; an external outreach tool that allows paid_own_use works for a paid task.
  const declared = ToolRegistration.safeParse({
    name: "send_report_paid",
    description: "x",
    allowed_lanes: ["open", "paid_own_use"],
    external: true,
    serves_customer: true,
    allowed_roles: ["operator"],
    rate_limit_per_min: 1,
    cost_gbp_per_call: 0,
  });
  const reg = new ToolRegistry(storage, loadInfraConfig());
  reg.register(
    {
      name: "send_report",
      description: "Customer report (test)",
      allowed_lanes: ["open"],
      external: true,
      serves_customer: true,
      allowed_roles: ["operator"],
      rate_limit_per_min: 60,
      cost_gbp_per_call: 0,
    },
    async () => ({ result: "sent" }),
  );
  reg.register(
    {
      name: "outreach_probe",
      description: "Own outreach (test, dry-run)",
      allowed_lanes: ["open", "paid_own_use"],
      external: false,
      serves_customer: false,
      allowed_roles: ["operator"],
      rate_limit_per_min: 60,
      cost_gbp_per_call: 0,
    },
    async () => ({ result: "drafted" }),
  );
  const task = {
    task_id: "paid-lane-task",
    idempotency_key: "paid-lane-task",
    playbook: "sme_outreach",
    playbook_version: 1,
    revenue_path: "lead_gen",
    source_ref: `opp:paid-lane:entity:${COMPANY}`,
    lane: "paid_own_use",
    autonomy: "L0",
    status: "running",
    budget_gbp: 1,
    revenue_gbp: 0,
    cost_gbp: 0,
    priority: "normal",
    state: {},
    error: null,
    created_at: now,
    updated_at: now,
    synthetic: true,
  } as unknown as StoredTask;
  const blocked = await reg
    .call("send_report", {}, { task, role: "operator", step_tools: ["send_report"] })
    .then(() => null)
    .catch((e: unknown) => (e instanceof ToolBlockedError ? e.reason : String(e)));
  const allowed = await reg
    .call("outreach_probe", {}, { task, role: "operator", step_tools: ["outreach_probe"] })
    .then((r) => r.result)
    .catch((e: unknown) => `refused: ${String(e)}`);
  steps.push({
    step: "Tool registry: a customer-serving tool can't be declared with paid_own_use; a paid task can't call one; it can use own-outreach tools",
    ok: !declared.success && blocked !== null && allowed === "drafted",
    evidence: `declaration refused: ${!declared.success}; send_report → ${blocked ?? "ALLOWED"}; outreach_probe → ${String(allowed)}`,
  });

  // 8. Compiler: a paid_own_use graph with a customer-serving node is refused; own outreach compiles.
  const policy = loadGraphPolicy();
  const lib = fixtureLibrary(policy);
  const withSend = (servesCustomer: boolean) => ({
    ...lib,
    tools: lib.tools.map((t) =>
      t.ref === "send_email"
        ? {
            ...t,
            serves_customer: servesCustomer,
            allowed_lanes: ["open", "paid_own_use"] as const,
          }
        : { ...t, allowed_lanes: ["open", "paid_own_use", "licensed"] as const },
    ),
  });
  const ctxPaid = { ...baseContext(), taskLane: "paid_own_use" as const };
  const customer = await compile(baseSpec(), withSend(true) as never, policy, ctxPaid);
  const outreach = await compile(baseSpec(), withSend(false) as never, policy, ctxPaid);
  steps.push({
    step: "Compiler: a paid_own_use graph that serves a customer is refused; the same graph as own outreach compiles",
    ok:
      !customer.ok &&
      customer.errors.some((e) => e.rule === "lane" && /paid_own_use/.test(e.message)) &&
      outreach.ok,
    evidence: `customer-serving: ${customer.ok ? "COMPILED" : customer.errors.map((e) => e.message).join("; ")}; own outreach: ${outreach.ok ? "compiled" : outreach.errors.map((e) => e.message).join("; ")}`,
  });
  return steps;
}
