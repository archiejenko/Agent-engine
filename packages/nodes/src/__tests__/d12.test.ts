import { loadInfraConfig, loadMarketPacksConfig, loadSendRulesConfig } from "@ae/config";
import { comply, packFor } from "@ae/guardrails";
import { goodNamed } from "@ae/guardrails/fixtures";
import { checkSend, checkSendDetail } from "@ae/infra";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { contactFor } from "../market-map.ts";

/**
 * Decision D12 (Archie, 2026-12-07): US contacts.
 *  - An address the business publishes on its own Maps/Facebook listing is a business address, named or
 *    not (basis business_published_address).
 *  - A US named contact from a people finder is allowed only when NeverBounce says valid, the finder says
 *    it checked the mailbox, its confidence is at or above the pack's threshold, and its provenance is
 *    recorded. Pattern-guessed or unverified finder results are refused. No LIA is needed in the US.
 *  - UK D11 is unchanged.
 * A pass and a fail test for each. Fakes only; no network, no model.
 */

const infra = loadInfraConfig();
const NOW = new Date("2026-12-07T10:00:00Z");
const US = "us-fl:joes-plumbing";
const UK = "gb-ch:44445555";
const THRESHOLD = 0.9;
let storage: Storage;

async function business(id: string, market: "UK" | "US", primary: string | null) {
  const run = (await storage.runs.start({ kind: "d12-test" })).run_id;
  await storage.vault.businesses.putMany([
    {
      business_id: id,
      name: "JOE'S PLUMBING",
      name_normalised: "joes plumbing",
      market,
      region: market === "UK" ? "ENG" : "FL",
      status: "active",
      company_type: "ltd",
      industry_code: "43220",
      size_band: null,
      primary_domain: primary,
      merged_into: null,
      source_run_id: run,
    },
  ]);
}

interface Finder {
  source?: string;
  kind?: "role_address" | "named_person";
  verify?: "valid" | "catchall";
  provider?: string | null;
  confidence?: number;
  provider_verified?: boolean | null;
  market?: "UK" | "US";
}

async function contact(id: string, email: string, o: Finder = {}) {
  const cid = `ct_${email}`;
  const market = o.market ?? "US";
  await storage.contacts.putMany([
    {
      contact_id: cid,
      business_id: id,
      kind: o.kind ?? "named_person",
      email,
      email_verified: "unknown",
      verifier_source_id: null,
      name: "Joe Bloggs",
      title: "Owner",
      recipient_type: "corporate",
      source_id: o.source ?? "treg_people",
      lane: "paid_own_use",
      confidence: o.confidence ?? 0.95,
      market,
      region: market === "US" ? "FL" : "ENG",
      fetched_at: NOW.toISOString(),
      synthetic: false,
      provider: o.provider === undefined ? "tomba" : o.provider,
      tool_id: (o.source ?? "treg_people") === "treg_people" ? "people_email_find" : null,
      provider_verified: o.provider_verified === undefined ? true : o.provider_verified,
    },
  ]);
  await storage.contacts.setVerification(cid, {
    result: o.verify ?? "valid",
    at: NOW.toISOString(),
    source_id: "neverbounce",
  });
}

const send = (id: string, to: string, source: string, market: "UK" | "US" = "US") => ({
  thread_id: `th_${to}`,
  attempt: 1,
  entity_id: id.replace(/^gb-ch:/, ""),
  business_id: id,
  market,
  recipients: [to],
  contact_source: source,
  company_type: "ltd",
  company_domain: null,
  subject: "s",
  body: "b",
});

/** A US named-person comply input from the shared fixture, with the finder fields overridden. */
const usNamed = (n: Partial<NonNullable<ReturnType<typeof goodNamed>["named"]>> = {}) => {
  const g = goodNamed("US");
  return { ...g, named: { ...(g.named as NonNullable<typeof g.named>), lia_ref: "", ...n } };
};

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
});

describe("D12: the threshold is config, one value for comply and send_email", () => {
  it("passes: us@4 carries us.named_contact with min_provider_confidence 0.9 from treg_people", () => {
    const { rules, ref } = packFor("US");
    expect(ref).toBe("us@4");
    const r = rules.find((x) => x.rule_id === "us.named_contact");
    expect(r?.params).toEqual({
      min_provider_confidence: THRESHOLD,
      people_finder_sources: ["treg_people"],
    });
    // D12 replaces the US named rules that needed an LIA / a UK match.
    expect(rules.map((x) => x.rule_id)).not.toContain("us.named_switch");
    expect(rules.map((x) => x.rule_id)).not.toContain("us.named_person_verified");
  });

  it("fails: UK D11 is unchanged (uk@3 still needs the LIA and the switch; it has no D12 rule)", () => {
    const { rules, ref } = packFor("UK");
    expect(ref).toBe("uk@3");
    const ids = rules.map((x) => x.rule_id);
    expect(ids).toEqual(expect.arrayContaining(["uk.named_person_verified", "uk.named_switch"]));
    expect(ids.some((id) => id.endsWith("named_contact"))).toBe(false);
    const g = goodNamed("UK");
    const noLia = { ...g, named: { ...(g.named as NonNullable<typeof g.named>), lia_ref: "" } };
    expect(comply(noLia).blocked_by).toEqual(
      expect.arrayContaining(["uk.named_person_verified", "uk.named_switch"]),
    );
    expect(loadMarketPacksConfig().packs.filter((p) => p.pack_id === "uk")).toHaveLength(3);
  });
});

describe("D12: an address the business publishes on its own listing is a business address", () => {
  it("passes: a US Maps address (named-looking, own domain) is stored as a business address and sent with basis business_published_address", async () => {
    const row = { email: "joe@joesplumbing.com", free_mail: false } as never;
    const c = await contactFor(US, row, {
      market: "US",
      region: "FL",
      registry_match: false,
      at: NOW.toISOString(),
      synthetic: false,
    });
    expect(c?.kind).toBe("role_address");
    await business(US, "US", null);
    // As stored before D12 (kind named_person): the listing source alone makes it a business address.
    await contact(US, "joe@joesplumbing.com", {
      source: "treg_local_business",
      provider: null,
      provider_verified: null,
    });
    const d = await checkSendDetail(
      storage,
      infra,
      send(US, "joe@joesplumbing.com", "treg_local_business"),
      NOW.getTime(),
    );
    expect(d.reason).toBeNull();
    expect(d.address_basis).toBe("business_published_address");
    expect(d.provenance[0]).toMatchObject({ source: "treg_local_business", field: "email" });
    const g = goodNamed("US");
    const r = comply({
      ...g,
      recipient: { ...g.recipient, published_by_business: true },
      named: null,
    });
    expect(r.allow).toBe(true);
    expect(r.basis).toBe("business_published_address");
  });

  it("fails: the same kind of address in the UK is still a named person (D11), and a finder address isn't 'published'", async () => {
    const row = { email: "joe@joesplumbing.co.uk", free_mail: false } as never;
    const c = await contactFor(UK, row, {
      market: "UK",
      region: "ENG",
      registry_match: true,
      at: NOW.toISOString(),
      synthetic: false,
    });
    expect(c?.kind).toBe("named_person");
    const g = goodNamed("US");
    const r = comply({
      ...g,
      recipient: { ...g.recipient, published_by_business: false },
      named: { ...(g.named as NonNullable<typeof g.named>), provider_verified: false },
    });
    expect(r.allow).toBe(false);
    expect(r.blocked_by).toContain("us.named_contact");
  });
});

describe("D12: a US named contact from a people finder", () => {
  it("passes: NeverBounce valid, the finder checked the mailbox, confidence ≥ 0.9 (boundary included), provenance recorded; no LIA needed", async () => {
    for (const confidence of [0.95, THRESHOLD]) {
      const r = comply(usNamed({ confidence }));
      expect(r.allow, String(confidence)).toBe(true);
      expect(r.pack).toBe("us@4");
    }
    await business(US, "US", "joesplumbing.com");
    await contact(US, "joe.bloggs@joesplumbing.com", { confidence: THRESHOLD });
    expect(
      await checkSend(
        storage,
        infra,
        send(US, "joe.bloggs@joesplumbing.com", "treg_people"),
        NOW.getTime(),
        { sendRules: loadSendRulesConfig() }, // lia_ref null, no notice page: the US needs neither
      ),
    ).toBeNull();
  });

  it.each([
    [
      "pattern-guessed (the finder didn't check the mailbox)",
      { provider_verified: false },
      /pattern-guessed/,
    ],
    ["the finder didn't say whether it checked", { provider_verified: null }, /pattern-guessed/],
    ["confidence just under the threshold", { confidence: 0.89 }, /below 0\.9/],
    ["no provider recorded", { provider: null }, /provenance/],
    ["NeverBounce catch-all", { verify: "catchall" as const }, /verified valid/],
  ])("fails: %s is refused by send_email and by comply", async (_name, o: Finder, why) => {
    await business(US, "US", "joesplumbing.com");
    await contact(US, "joe.bloggs@joesplumbing.com", o);
    expect(
      await checkSend(
        storage,
        infra,
        send(US, "joe.bloggs@joesplumbing.com", "treg_people"),
        NOW.getTime(),
      ),
    ).toMatch(/no contact policy/);
    // The same contact as comply sees it (as precheckContact builds it from the stored row).
    const g = goodNamed("US");
    const r = comply({
      ...g,
      recipient: { ...g.recipient, email_verified: o.verify === "catchall" ? "catchall" : "valid" },
      named: {
        ...(g.named as NonNullable<typeof g.named>),
        lia_ref: "",
        provider: o.provider === undefined ? "tomba" : o.provider,
        confidence: o.confidence ?? 0.95,
        provider_verified: o.provider_verified === undefined ? true : o.provider_verified,
      },
    });
    expect(r.allow).toBe(false);
    const rule = r.results.find((x) => x.rule_id === "us.named_contact");
    expect(rule?.ok).toBe(false);
    expect(rule?.reason ?? "").toMatch(why);
  });
});
