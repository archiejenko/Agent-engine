import {
  loadInfraConfig,
  loadMappingConfig,
  loadSendRulesConfig,
  type SendRulesConfig,
} from "@ae/config";
import type { Contact } from "@ae/contracts";
import { comply, routeRecipient } from "@ae/guardrails";
import { good, goodNamed } from "@ae/guardrails/fixtures";
import { checkSend, checkSendDetail, controlledDomains } from "@ae/infra";
import type { WebFetcher } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { chooseContact } from "../contacts.ts";
import { parseMapsCsv } from "../maps-csv.ts";
import { namedSwitch } from "../named-switch.ts";

/**
 * Decisions D10 (business-controlled domain + market split) and D11 (the named-person switch),
 * Archie 2026-12-07. A pass and a fail test for each rule. Fakes only; no network, no model.
 */

const infra = loadInfraConfig();
const free = loadMappingConfig().free_mail_domains;
const NOW = new Date("2026-12-07T10:00:00Z");
const UK = "gb-ch:44445555";
const US = "us-fl:joes-plumbing";
const RULES = loadSendRulesConfig();
const ON: SendRulesConfig = { ...RULES, lia_ref: "LIA-TEST-1" };
let storage: Storage;

async function business(id: string, market: "UK" | "US", primary: string | null) {
  const run = (await storage.runs.start({ kind: "d10-test" })).run_id;
  await storage.vault.businesses.putMany([
    {
      business_id: id,
      name: "TEST BUSINESS",
      name_normalised: "test business",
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

async function contact(
  id: string,
  email: string,
  o: {
    source?: string;
    kind?: "role_address" | "named_person";
    verify?: "valid" | "invalid";
    market?: "UK" | "US";
  } = {},
) {
  const kind = o.kind ?? "role_address";
  const cid = `ct_${email}`;
  await storage.contacts.putMany([
    {
      contact_id: cid,
      business_id: id,
      kind,
      email,
      email_verified: "unknown",
      verifier_source_id: null,
      name: kind === "named_person" ? "Jane Doe" : null,
      title: kind === "named_person" ? "Director" : null,
      recipient_type: "corporate",
      source_id: o.source ?? "treg_local_business",
      lane: "paid_own_use",
      confidence: 0.8,
      market: o.market ?? "UK",
      region: o.market === "US" ? "FL" : "ENG",
      fetched_at: NOW.toISOString(),
      synthetic: false,
      ...(kind === "named_person" ? { tool_id: "people_email_find" } : {}),
    },
  ]);
  await storage.contacts.setVerification(cid, {
    result: o.verify ?? "valid",
    at: NOW.toISOString(),
    source_id: "neverbounce",
  });
}

const send = (
  id: string,
  to: string,
  o: { source?: string; market?: "UK" | "US"; domain?: string | null } = {},
) => ({
  thread_id: `th_${to}`,
  attempt: 1,
  entity_id: id.replace(/^gb-ch:/, ""),
  business_id: id,
  market: o.market ?? "UK",
  recipients: [to],
  contact_source: o.source ?? "treg_local_business",
  company_type: "ltd",
  company_domain: o.domain ?? null,
  subject: "s",
  body: "b",
});

const web = (status: number): WebFetcher =>
  ({ fetch: async () => ({ status, url: "", headers: {}, body: "" }) }) as unknown as WebFetcher;

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
});

describe("D10: business-controlled domains carry provenance", () => {
  it("passes: the website domain and a listing email's domain both count, each with source, field and fetched_at", async () => {
    await business(UK, "UK", "www.acme-heating.co.uk");
    await contact(UK, "office@acmeheatingltd.co.uk");
    const d = await controlledDomains(storage, UK);
    expect(d).toEqual([
      {
        domain: "acme-heating.co.uk",
        source: "vault.businesses",
        field: "primary_domain",
        fetched_at: "",
      },
      {
        domain: "acmeheatingltd.co.uk",
        source: "treg_local_business",
        field: "email",
        fetched_at: NOW.toISOString(),
      },
    ]);
  });

  it("fails: a free-mail domain is never business-controlled, and a people-finder address isn't a listing", async () => {
    await business(UK, "UK", null);
    await contact(UK, "acme@gmail.com");
    await contact(UK, "jane@other-firm.co.uk", { source: "treg_people", kind: "named_person" });
    expect(await controlledDomains(storage, UK)).toEqual([]);
  });
});

describe("D10: contact policy for treg_local_business matches company_website", () => {
  it("passes: the policy exists with the company_website limits", () => {
    expect(infra.outreach.contact_policy.treg_local_business).toEqual(
      infra.outreach.contact_policy.company_website,
    );
  });

  it("fails: treg_people has no policy of its own (named people only via D11)", async () => {
    expect(infra.outreach.contact_policy.treg_people).toBeUndefined();
    await business(UK, "UK", "acme.co.uk");
    await contact(UK, "jane.doe@acme.co.uk", { source: "treg_people", kind: "named_person" });
    expect(
      await checkSend(storage, infra, send(UK, "jane.doe@acme.co.uk", { source: "treg_people" })),
    ).toMatch(/no contact policy for source treg_people/);
  });
});

describe("D10: UK — free-mail blocked; no business-controlled email routes to a letter or is held", () => {
  const base = {
    market: "UK" as const,
    ch_matched: true,
    company_type: "ltd",
    recipient_type: "corporate" as const,
    has_postal_address: true,
  };

  it("passes: a controlled business address is emailed; send_email records basis business_controlled_domain", async () => {
    expect(
      routeRecipient({
        ...base,
        email: "info@acme.co.uk",
        email_controlled: true,
        email_published: true,
        letters_allowed: true,
      }).route,
    ).toBe("email");
    await business(UK, "UK", "acme.co.uk");
    await contact(UK, "info@acme.co.uk");
    const d = await checkSendDetail(storage, infra, send(UK, "info@acme.co.uk"), NOW.getTime());
    expect(d.reason).toBeNull();
    expect(d.address_basis).toBe("business_controlled_domain");
    expect(d.provenance[0]).toMatchObject({ domain: "acme.co.uk", field: "primary_domain" });
  });

  it("fails: UK free-mail or off-domain → a letter when the campaign allows letters, else held; send_email refuses", async () => {
    for (const email of ["acme@gmail.com", "info@not-theirs.co.uk", null]) {
      const r = { ...base, email, email_controlled: false, email_published: true };
      expect(routeRecipient({ ...r, letters_allowed: true }).route).toBe("sme_letter");
      expect(routeRecipient({ ...r, letters_allowed: false }).route).toBe("held");
      expect(routeRecipient({ ...r, letters_allowed: true, has_postal_address: false }).route).toBe(
        "held",
      );
    }
    await business(UK, "UK", "acme.co.uk");
    await contact(UK, "acme@gmail.com");
    expect(await checkSend(storage, infra, send(UK, "acme@gmail.com"))).toMatch(
      /free-mail is never emailed in the UK/,
    );
    expect(await checkSend(storage, infra, send(UK, "info@not-theirs.co.uk"))).toMatch(
      /isn't on a business-controlled domain/,
    );
  });
});

describe("D10: US — a free-mail address only when the business publishes it, verified valid", () => {
  const base = {
    market: "US" as const,
    ch_matched: false,
    company_type: null,
    recipient_type: "unknown" as const,
    letters_allowed: false,
    has_postal_address: false,
  };

  it("passes: a published, valid Gmail is emailed with basis business_published_address (route, send_email, comply)", async () => {
    expect(
      routeRecipient({
        ...base,
        email: "joes@gmail.com",
        email_controlled: false,
        email_published: true,
      }).route,
    ).toBe("email");
    await business(US, "US", null);
    await contact(US, "joes@gmail.com", { market: "US" });
    const d = await checkSendDetail(
      storage,
      infra,
      send(US, "joes@gmail.com", { market: "US" }),
      NOW.getTime(),
    );
    expect(d.reason).toBeNull();
    expect(d.address_basis).toBe("business_published_address");
    expect(d.provenance[0]).toMatchObject({ source: "treg_local_business", field: "email" });
    const g = good("US");
    const r = comply({
      ...g,
      recipient: {
        ...g.recipient,
        email: "joes@gmail.com",
        email_verified: "valid",
        published_by_business: true,
      },
    });
    expect(r.allow).toBe(true);
    expect(r.pack).toBe("us@4");
    expect(r.basis).toBe("business_published_address");
  });

  it("fails: an unpublished, a people-finder or an unverified Gmail is refused", async () => {
    expect(
      routeRecipient({
        ...base,
        email: "joes@gmail.com",
        email_controlled: false,
        email_published: false,
      }).route,
    ).toBe("held");
    await business(US, "US", null);
    await contact(US, "found@gmail.com", {
      market: "US",
      source: "treg_people",
      kind: "named_person",
    });
    await contact(US, "bad@gmail.com", { market: "US", verify: "invalid" });
    expect(
      await checkSend(storage, infra, send(US, "guessed@gmail.com", { market: "US" })),
    ).toMatch(/doesn't publish/);
    expect(await checkSend(storage, infra, send(US, "found@gmail.com", { market: "US" }))).toMatch(
      /doesn't publish/,
    );
    expect(await checkSend(storage, infra, send(US, "bad@gmail.com", { market: "US" }))).toMatch(
      /verified valid/,
    );
    const g = good("US");
    const r = comply({
      ...g,
      recipient: { ...g.recipient, email: "joes@gmail.com", email_verified: "valid" },
    });
    expect(r.allow).toBe(false);
    expect(r.blocked_by).toEqual(expect.arrayContaining(["us.free_mail_published"]));
  });

  it("passes/fails: the Maps parser keeps a published free-mail address for a US file only; the contact picker uses it in the US only", () => {
    const H =
      "query,name,phone,email,website,domain,address,city,state,zip_code,rating,review_count,categories,business_status,claimed,working_hours,google_maps_url";
    const csv = `${H}\nPlumber,Joe's,,joes@gmail.com,,,"1 St, Tampa FL 33602",Tampa,FL,33602,4.1,9,Plumber,Open,Yes,,https://maps.google.com/?cid=1234567890\n`;
    expect(parseMapsCsv(csv, free, { keepFreeMail: true })[0]?.email).toBe("joes@gmail.com");
    expect(parseMapsCsv(csv, free)[0]?.email).toBeNull();
    const c = {
      contact_id: "c",
      business_id: US,
      kind: "role_address",
      email: "joes@gmail.com",
      source_id: "treg_local_business",
      verify_result: "valid",
    } as unknown as Contact;
    expect(chooseContact([c], null, { market: "US" })?.email).toBe("joes@gmail.com");
    expect(chooseContact([c], null, { market: "UK" })).toBeNull();
  });
});

describe("D11: the named-person switch, both states", () => {
  const named = async () => {
    await business(UK, "UK", "acme.co.uk");
    await contact(UK, "jane.doe@acme.co.uk", { source: "treg_people", kind: "named_person" });
    return send(UK, "jane.doe@acme.co.uk", { source: "treg_people" });
  };

  it("fails: refused while the config is missing (no LIA, no notice URL, notice not 200)", async () => {
    const urlOnly: SendRulesConfig = {
      ...RULES,
      named_person: { notice_url: "https://ejtech.example/notice" },
    };
    expect((await namedSwitch(web(200), RULES)).on).toBe(false);
    expect((await namedSwitch(web(200), urlOnly)).missing).toEqual(["lia_ref isn't set"]);
    expect((await namedSwitch(web(200), ON)).missing).toEqual([
      "the Article 14 notice page URL isn't configured",
    ]);
    const live = { ...ON, named_person: { notice_url: "https://ejtech.example/notice" } };
    expect((await namedSwitch(web(404), live)).missing).toEqual(["the notice page answered 404"]);
    const a = await named();
    expect(
      await checkSend(storage, infra, a, NOW.getTime(), { sendRules: RULES, noticeStatus: 200 }),
    ).toMatch(/no contact policy/);
    expect(
      await checkSend(storage, infra, a, NOW.getTime(), { sendRules: ON, noticeStatus: 404 }),
    ).toMatch(/no contact policy/);
    const n = goodNamed("UK");
    const nn = n.named as NonNullable<typeof n.named>;
    expect(comply({ ...n, named: { ...nn, lia_ref: "" } }).blocked_by).toContain("uk.named_switch");
    expect(comply({ ...n, named: { ...nn, notice_status: null } }).blocked_by).toContain(
      "uk.named_switch",
    );
  });

  it("passes: allowed once LIA + a live notice page + a UK CH-matched corporate + a valid contact with provenance", async () => {
    const live = { ...ON, named_person: { notice_url: "https://ejtech.example/notice" } };
    const s = await namedSwitch(web(200), live);
    expect(s).toMatchObject({ on: true, lia_ref: "LIA-TEST-1", notice_status: 200, missing: [] });
    const a = await named();
    expect(
      await checkSend(storage, infra, a, NOW.getTime(), { sendRules: live, noticeStatus: 200 }),
    ).toBeNull();
    const r = comply(goodNamed("UK"));
    expect(r.allow).toBe(true);
    expect(r.basis).toBe("corporate_b2b");
  });

  it("fails: even with the switch on, a business without a CH match or an unverified contact is refused", async () => {
    const live = { ...ON, named_person: { notice_url: "https://ejtech.example/notice" } };
    await business(UK, "UK", "acme.co.uk");
    await contact(UK, "jo.bloggs@acme.co.uk", {
      source: "treg_people",
      kind: "named_person",
      verify: "invalid",
    });
    expect(
      await checkSend(
        storage,
        infra,
        send(UK, "jo.bloggs@acme.co.uk", { source: "treg_people" }),
        NOW.getTime(),
        {
          sendRules: live,
          noticeStatus: 200,
        },
      ),
    ).toMatch(/no contact policy/);
    // No Companies House match: the UK switch stays off for that business. (US named people follow D12.)
    const n = goodNamed("UK");
    expect(comply({ ...n, recipient: { ...n.recipient, ch_matched: false } }).blocked_by).toContain(
      "uk.named_switch",
    );
  });
});
