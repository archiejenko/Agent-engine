import { loadInfraConfig } from "@ae/config";
import {
  InMemoryQueue,
  STRIPE_API_VERSION,
  StripeCheckout,
  signStripePayload,
  toSubscriptionEvent,
} from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { checkSiteDraft } from "../claim.ts";
import { K } from "../controls.ts";
import { loadBundledPlaybooks } from "../playbook.ts";
import { checkReply, triageReply } from "../playbooks/post_reply.ts";
import { createTask } from "../tasks.ts";
import { ToolBlockedError, ToolRegistry } from "../tools.ts";

let storage: Storage;
beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
});

describe("post_reply", () => {
  it("triage is deterministic, complaints first", () => {
    expect(triageReply("This is spam, how did you get my email? Yes interested")).toBe("complaint");
    expect(triageReply("Not now thanks, maybe next year")).toBe("not_now");
    expect(triageReply("How much would it cost?")).toBe("price");
    expect(triageReply("Yes, sounds good")).toBe("interested");
    expect(triageReply("Do you do e-commerce?")).toBe("question");
  });
  it("reply rules: no prices, no placeholders, no disguise, no sales after a complaint", () => {
    expect(checkReply({ subject: "Re", body: "It's £499 all in." }, "price").join()).toMatch(
      /price/,
    );
    expect(checkReply({ subject: "Re", body: "Hi [NAME]" }, "question").join()).toMatch(
      /placeholder/,
    );
    expect(checkReply({ subject: "Re", body: "Just a personal note." }, "question").join()).toMatch(
      /presents itself/,
    );
    expect(checkReply({ subject: "Re", body: "Sorry. Fancy a call?" }, "complaint").join()).toMatch(
      /complaint/,
    );
    expect(
      checkReply({ subject: "Re", body: "Thanks, would a short call help?" }, "interested"),
    ).toEqual([]);
  });
});

describe("claim this site", () => {
  it("the site draft may only use what the customer sent", () => {
    const details = { business_description: "Boiler repairs, central heating", area: "Stockport" };
    expect(
      checkSiteDraft(
        { headline: "Boiler repairs", about: "Based in Stockport", services: ["Boiler repairs"] },
        details,
      ),
    ).toEqual([]);
    const bad = checkSiteDraft(
      { headline: "Since 1998", about: "Award-winning", services: ["Roofing"] },
      details,
    );
    expect(bad.join()).toMatch(/Roofing/);
    expect(bad.join()).toMatch(/1998/);
  });

  it("maps Stripe subscription events to provider-neutral ones", async () => {
    expect(
      toSubscriptionEvent(
        JSON.stringify({ id: "e", type: "customer.created", data: { object: {} } }),
      ),
    ).toBeNull();
    expect(await signStripePayload("{}", "s")).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
  });

  /**
   * A renewal invoice in the shape Stripe sends for API version STRIPE_API_VERSION (invoice object,
   * docs.stripe.com/api/invoices/object, read 2026-12-22): the subscription is under
   * parent.subscription_details.subscription; `invoice.subscription` was removed in 2025-03-31.basil.
   */
  it("a renewal invoice is read from invoice.parent.subscription_details.subscription", () => {
    const renewal = (object: Record<string, unknown>) =>
      JSON.stringify({
        id: "evt_renewal_1",
        object: "event",
        api_version: STRIPE_API_VERSION,
        type: "invoice.paid",
        data: {
          object: {
            id: "in_renewal_1",
            object: "invoice",
            amount_paid: 1500,
            currency: "gbp",
            billing_reason: "subscription_cycle",
            status: "paid",
            ...object,
          },
        },
      });
    const parent = {
      type: "subscription_details",
      quote_details: null,
      subscription_details: { metadata: {}, subscription: "sub_1" },
    };
    expect(toSubscriptionEvent(renewal({ parent }))).toEqual({
      kind: "invoice_paid",
      event_id: "evt_renewal_1",
      invoice_id: "in_renewal_1",
      subscription_id: "sub_1",
      amount_gbp: 15,
      first_invoice: false,
    });
    // Expanded subscription object: the id is taken from it.
    expect(
      toSubscriptionEvent(
        renewal({
          parent: { ...parent, subscription_details: { subscription: { id: "sub_2" } } },
        }),
      ),
    ).toMatchObject({ subscription_id: "sub_2" });
    // The pre-basil field alone is no longer read, and an invoice with no subscription parent isn't ours.
    expect(toSubscriptionEvent(renewal({ subscription: "sub_old", parent: null }))).toBeNull();
    expect(
      toSubscriptionEvent(
        renewal({ parent: { type: "quote_details", subscription_details: null } }),
      ),
    ).toBeNull();
  });

  it("the Stripe API version is pinned in one place and sent on every API call", async () => {
    expect(STRIPE_API_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}\.[a-z]+$/);
    let sent: Headers | null = null;
    const pay = new StripeCheckout("sk_test_dummy", async (_u, init) => {
      sent = new Headers(init?.headers);
      return new Response(JSON.stringify({ id: "cs_1", url: "https://checkout.stripe.test/x" }));
    });
    await pay.createCheckout({
      product: "human_report",
      amount_gbp: 1,
      description: "d",
      success_url: "https://x.test/ok",
      cancel_url: "https://x.test/no",
      metadata: {},
    });
    expect((sent as Headers | null)?.get("Stripe-Version")).toBe(STRIPE_API_VERSION);
  });

  it("a tool that refuses before acting is recorded as 'didn't happen', so a later retry may run", async () => {
    const cfg = loadInfraConfig();
    await storage.controls.set(K.global, false, "test");
    const reg = new ToolRegistry(storage, cfg);
    let refuse = true;
    let ran = 0;
    reg.register(
      {
        name: "ext",
        description: "x",
        allowed_lanes: ["open"],
        external: true,
        serves_customer: true,
        allowed_roles: ["operator"],
        rate_limit_per_min: 100,
        cost_gbp_per_call: 0,
      },
      async () => {
        if (refuse) throw new ToolBlockedError("ext", "not configured yet");
        ran++;
        return { result: "ok" };
      },
    );
    const { task } = await createTask(
      storage,
      cfg,
      await loadBundledPlaybooks(),
      new InMemoryQueue(),
      {
        idempotency_key: "t",
        playbook: "sme_outreach",
        revenue_path: "sme_outreach",
        source_ref: "test:x:entity:01234567",
        lane: "open",
      },
    );
    const ctx = { task, role: "operator" as const, step_tools: ["ext"] };
    await expect(reg.call("ext", { a: 1 }, ctx)).rejects.toThrow("not configured");
    expect((await storage.effects.forTask(task.task_id))[0]?.status).toBe("not_happened");
    refuse = false;
    await reg.call("ext", { a: 1 }, ctx);
    await reg.call("ext", { a: 1 }, ctx); // a repeat returns the recorded result
    expect(ran).toBe(1);
  });
});
