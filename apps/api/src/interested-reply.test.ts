import { rawOpportunity1 } from "@ae/config";
import { DRAFT_CARD_TYPE, decide, syncDecisions } from "@ae/infra";
import type { DecisionRow, StoredTask } from "@ae/storage";
import { describe, expect, it } from "vitest";
import { entity, type Harness, opportunityHarness } from "./gates/opportunity-harness.ts";

/**
 * Archie (4c approval, for Phase 5): when reply handling classifies a reply as interested, draft a reply
 * that includes a checkout link for that email's price arm. It goes on the same "Email draft" card
 * (approve / edit / reject). The link is made only when Archie approves. Making links by hand in CRM
 * stays available.
 */
function priced() {
  // biome-ignore lint/suspicious/noExplicitAny: a test sets the prices Archie will set.
  const raw = structuredClone(rawOpportunity1()) as Record<string, any>;
  raw.arms.price = [
    { arm: "P1", monthly_gbp: 49, assumed: false },
    { arm: "P2", monthly_gbp: 99, assumed: false },
  ];
  raw.route.offer.setup_gbp = 150;
  return raw;
}

async function sent(h: Harness, i: number) {
  await h.seed(i);
  const t = (await h.service.startOpportunityTouch(entity(i), { holdout: false }))
    .task as StoredTask;
  await h.drain();
  await decide(h.dd, ((await h.card(t.task_id)) as DecisionRow).id, "approve", "archie");
  await h.drain();
  const [touch] = (await h.storage.touchesForBusiness(`gb-ch:${entity(i)}`)).filter(
    (x) => x.status === "sent",
  );
  if (!touch) throw new Error("no sent touch");
  const [out] = await h.storage.outbox.forRecipient(`info@hosted${i}.example`);
  if (!out) throw new Error("no outbox row");
  return { touch, outboxId: out.id, task: t };
}

/** The company answers our email; the next tick reads it. */
async function reply(h: Harness, i: number, outboxId: string, body: string) {
  h.clock.t += 60_000;
  const id = `in-${i}-${h.clock.t}`;
  h.inbox.messages.push({
    id,
    from: `info@hosted${i}.example`,
    to: "hello@sender.example",
    subject: "Re: your website",
    body,
    received_at: new Date(h.clock.t).toISOString(),
    in_reply_to: outboxId,
  });
  await h.service.tick();
  await syncDecisions(h.dd);
  return id;
}

const replyCards = async (h: Harness) =>
  (await h.storage.decisions.list({ status: "open", limit: 100 })).filter(
    (d) => d.type === DRAFT_CARD_TYPE && /Reply with checkout link/.test(d.summary),
  );

async function world(raw = priced()) {
  const h = await opportunityHarness({ raw, synthetic: false });
  await h.sign();
  return h;
}

describe("an interested reply gets a reply with a checkout link, on the Email draft card", () => {
  it("drafts the reply for the email's price arm; nothing is made before Archie answers", async () => {
    const h = await world();
    const { touch, outboxId } = await sent(h, 1);
    await reply(h, 1, outboxId, "Yes please, sounds good. Interested!");
    const [card] = await replyCards(h);
    expect(card).toBeDefined();
    const ctx = card?.context as {
      kind: string;
      email: { to: string; subject: string; body: string };
      checkout: { price_arm: string; setup_gbp: number; monthly_gbp: number };
    };
    const monthly = touch.price_arm === "P2" ? 99 : 49;
    expect(ctx.kind).toBe("interested_reply");
    expect(ctx.checkout).toMatchObject({
      price_arm: touch.price_arm,
      setup_gbp: 150,
      monthly_gbp: monthly,
    });
    expect(ctx.email.to).toBe("info@hosted1.example");
    expect(ctx.email.subject).toBe("Re: your website");
    expect(ctx.email.body).toContain(
      `[checkout link: £150.00 setup, then £${monthly.toFixed(2)} a month; made when you approve]`,
    );
    expect(card?.options.map((o) => o.key)).toEqual(["approve", "reject"]);
    expect(card?.safe_default).toBe("reject");
    // No link yet, no draft in the mailbox.
    expect(await h.storage.offerLinks.forTouch(touch.touch_id)).toHaveLength(0);
    expect(
      await h.storage.mail.list({ folder: "drafts", limit: 10, includeSynthetic: true }),
    ).toHaveLength(0);
  });

  it("approve: the link is made now, for that price arm, and the reply with it goes to the Inbox drafts", async () => {
    const h = await world();
    const { touch, outboxId } = await sent(h, 2);
    await reply(h, 2, outboxId, "Interested, let's talk");
    const [card] = await replyCards(h);
    await decide(h.dd, (card as DecisionRow).id, "approve", "archie");
    const [link] = await h.storage.offerLinks.forTouch(touch.touch_id);
    expect(link).toMatchObject({
      price_arm: touch.price_arm,
      setup_gbp: 150,
      created_by: "archie",
    });
    const [draft] = await h.storage.mail.list({
      folder: "drafts",
      limit: 10,
      includeSynthetic: true,
    });
    const full = await h.storage.mail.get((draft as { id: string }).id);
    expect(full?.to).toBe("info@hosted2.example");
    expect(full?.body).toContain(`/claim/offer/${link?.token}`);
    expect(full?.body).not.toContain("{checkout_link}");
    expect(full?.body).toMatch(/just reply 'stop'/); // the sender's footer, as on every email
    // Nothing was sent by the engine: the only outbox row is the first email.
    expect(await h.storage.outbox.forRecipient("info@hosted2.example")).toHaveLength(1);
    // Answered once.
    await expect(decide(h.dd, (card as DecisionRow).id, "approve", "archie")).rejects.toThrow();
    expect(await h.storage.offerLinks.forTouch(touch.touch_id)).toHaveLength(1);
  });

  it("edit: Archie's words are used; an edit that drops the placeholder still gets the link", async () => {
    const h = await world();
    const { touch, outboxId } = await sent(h, 3);
    await reply(h, 3, outboxId, "Sounds good, send it over");
    const [card] = await replyCards(h);
    await decide(h.dd, (card as DecisionRow).id, "approve", "archie", {
      edited_text: "Great, here you go.",
    });
    const [link] = await h.storage.offerLinks.forTouch(touch.touch_id);
    const [draft] = await h.storage.mail.list({
      folder: "drafts",
      limit: 10,
      includeSynthetic: true,
    });
    const body = (await h.storage.mail.get((draft as { id: string }).id))?.body ?? "";
    expect(body.startsWith("Great, here you go.")).toBe(true);
    expect(body).toContain(`/claim/offer/${link?.token}`);
  });

  it("reject makes nothing; a card that defaults makes nothing and isn't recorded as Archie's answer", async () => {
    const h = await world();
    const a = await sent(h, 4);
    await reply(h, 4, a.outboxId, "Interested!");
    await decide(h.dd, ((await replyCards(h))[0] as DecisionRow).id, "reject", "archie");
    expect(await h.storage.offerLinks.forTouch(a.touch.touch_id)).toHaveLength(0);

    const b = await sent(h, 5);
    await reply(h, 5, b.outboxId, "Interested!");
    const card = (await replyCards(h))[0] as DecisionRow;
    const { applyDraftCard } = await import("@ae/infra");
    const taskId = card.source_ref.replace(/^task:/, "");
    await applyDraftCard(h.storage, taskId, "approve", { defaulted: true, edited: null });
    expect(await h.storage.offerLinks.forTouch(b.touch.touch_id)).toHaveLength(0);
    const t = await h.storage.tasks.get(taskId);
    expect(((t as StoredTask).state.offer_reply as { result: unknown }).result).toMatchObject({
      made: false,
      why: expect.stringMatching(/defaulted/),
    });
    expect(await h.storage.approvals.forTask(taskId)).toHaveLength(0);
  });

  it("a reply that isn't interested gets the ordinary reply draft, with no checkout link", async () => {
    const h = await world();
    const { outboxId } = await sent(h, 6);
    await reply(h, 6, outboxId, "Who are you and what does this cost exactly?");
    expect(await replyCards(h)).toHaveLength(0);
    expect(
      (await h.storage.tasks.list({ playbook: "post_reply", limit: 10 })).filter(
        (t) => !(t.state as { offer_reply?: unknown }).offer_reply,
      ),
    ).toHaveLength(1);
  });

  it("while prices are unset, an interested reply falls back to the ordinary reply draft", async () => {
    const h = await opportunityHarness({ synthetic: false });
    await h.sign();
    const { outboxId } = await sent(h, 7);
    await reply(h, 7, outboxId, "Interested!");
    expect(await replyCards(h)).toHaveLength(0);
    expect(await h.storage.tasks.list({ playbook: "post_reply", limit: 10 })).toHaveLength(1);
  });

  it("an opt-out in the reply is never turned into a checkout card", async () => {
    const h = await world();
    const { outboxId } = await sent(h, 8);
    await reply(h, 8, outboxId, "Not interested, please remove me");
    expect(await replyCards(h)).toHaveLength(0);
  });

  it("a Smartlead reply to an opportunity email reaches the same card", async () => {
    const h = await world();
    const { touch } = await sent(h, 9);
    const { sha256Hex, PROVIDER } = await import("@ae/nodes");
    const to = "info@hosted9.example";
    await h.storage.providerLeads.add({
      provider: PROVIDER,
      touch_id: touch.touch_id,
      campaign_id: "c1",
      lead_id: "l1",
      inbox_id: null,
      recipient: to,
      recipient_hash: await sha256Hex(to),
      recipient_domain: "hosted9.example",
      business_id: touch.business_id,
      status: "sent",
      synthetic: false,
    } as never);
    h.clock.t += 60_000;
    await h.storage.webhookEvents.firstSeen(PROVIDER, "evt-9", "EMAIL_REPLY", {
      to_email: to,
      subject: "Re: your website",
      reply_body: "Yes please, interested",
    });
    await h.service.tick();
    await syncDecisions(h.dd);
    const [card] = await replyCards(h);
    expect(((card as DecisionRow).context as { reply_to: { from: string } }).reply_to.from).toBe(
      to,
    );
  });
});
