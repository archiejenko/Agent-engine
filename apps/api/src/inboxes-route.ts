import { inboxLimits, sha256Hex } from "@ae/nodes";
import type { SmartleadApi } from "@ae/ports";
import type { Storage } from "@ae/storage";
import type { Hono } from "hono";
import { z } from "zod";

/**
 * Controls → Inboxes (v4 Phase 4, Archie's addition 5, 2026-12-02): our sending inboxes and the Smartlead
 * email account each one sends through. Behind Access with the rest of /api.
 * - Add an inbox: its address (the inbox id), domain, market and warm-up start.
 * - See Smartlead's accounts, fetched server-side: ids, addresses and daily limits only (Smartlead's list
 *   also carries SMTP/IMAP passwords; the adapter drops them before anything reaches here).
 * - Link an inbox to the account with the SAME address; one account per inbox. Every link is audited.
 * - Each inbox's effective daily limit: the lower of our warm-up limit and Smartlead's.
 */
const Address = z.string().trim().toLowerCase().email().max(254);

export function mountInboxes(
  // biome-ignore lint/suspicious/noExplicitAny: the app's env type is generic across runtimes.
  app: Hono<any>,
  storageFor: (env: unknown) => Storage,
  apiFor: () => SmartleadApi | null,
) {
  app.get("/api/inboxes", async (c) => {
    const storage = storageFor(c.env);
    const deps = { storage, api: null, now: () => new Date(), synthetic: false };
    const limits = new Map(
      [...(await inboxLimits(deps, "UK")), ...(await inboxLimits(deps, "US"))].map((l) => [
        l.inbox_id,
        l,
      ]),
    );
    const inboxes = [];
    for (const i of await storage.guardrails.inboxes.list()) {
      const p = await storage.inboxProviders.get(i.inbox_id);
      const l = limits.get(i.inbox_id);
      inboxes.push({
        inbox_id: i.inbox_id,
        domain: i.domain,
        market: i.market,
        warmup_started_at: i.warmup_started_at,
        health: i.health,
        account_id: p?.account_id ?? null,
        campaign_id: p?.campaign_id ?? null,
        smartlead_daily_limit: p?.daily_limit ?? null,
        // Infinity (no Smartlead limit known) never reaches JSON: no account → nothing can send anyway.
        effective_daily_limit: p?.account_id ? (l?.limit ?? 0) : 0,
        sent_today: l?.sent_today ?? 0,
      });
    }
    return c.json({ inboxes, smartlead_connected: apiFor() !== null });
  });

  app.post("/api/inboxes", async (c) => {
    const b = z
      .object({
        address: Address,
        market: z.enum(["UK", "US"]).default("UK"),
        warmup_started_at: z.iso.date(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: "bad_request" }, 400);
    const storage = storageFor(c.env);
    const domain = b.data.address.split("@")[1] as string;
    await storage.guardrails.inboxes.add({
      inbox_id: b.data.address,
      domain,
      market: b.data.market,
      warmup_started_at: `${b.data.warmup_started_at}T00:00:00.000Z`,
    });
    await audit(storage, `inbox_added:${b.data.address}`, b.data.market);
    return c.json({ ok: true, inbox_id: b.data.address, domain });
  });

  app.get("/api/inboxes/smartlead-accounts", async (c) => {
    const api = apiFor();
    if (!api) return c.json({ error: "smartlead_key_not_set", accounts: [] }, 200);
    try {
      // Only these four fields leave the server (the adapter already dropped the passwords).
      const accounts = (await api.accounts()).map((a) => ({
        id: a.id,
        from_email: a.from_email,
        message_per_day: a.message_per_day,
        daily_sent_count: a.daily_sent_count,
      }));
      return c.json({ accounts });
    } catch (e) {
      return c.json({ error: `smartlead_unreachable: ${(e as Error).message}`, accounts: [] }, 502);
    }
  });

  app.post("/api/inboxes/:id/link", async (c) => {
    const inboxId = Address.safeParse(decodeURIComponent(c.req.param("id")));
    const b = z
      .object({ account_id: z.string().trim().min(1).max(64) })
      .safeParse(await c.req.json().catch(() => null));
    if (!inboxId.success || !b.success) return c.json({ error: "bad_request" }, 400);
    const storage = storageFor(c.env);
    const inbox = (await storage.guardrails.inboxes.list()).find(
      (i) => i.inbox_id === inboxId.data,
    );
    if (!inbox) return c.json({ error: "no_such_inbox" }, 404);
    const api = apiFor();
    if (!api) return c.json({ error: "smartlead_key_not_set" }, 409);
    const account = (await api.accounts()).find((a) => String(a.id) === b.data.account_id);
    if (!account) return c.json({ error: "no_such_smartlead_account" }, 404);
    // The same mailbox on both sides, or the engine's limits and Smartlead's sends would describe
    // different inboxes.
    if (account.from_email.trim().toLowerCase() !== inbox.inbox_id)
      return c.json({ error: "address_mismatch", smartlead: account.from_email }, 409);
    for (const other of await storage.inboxProviders.list())
      if (other.account_id === account.id && other.inbox_id !== inbox.inbox_id)
        return c.json({ error: "account_already_linked", inbox_id: other.inbox_id }, 409);
    const before = await storage.inboxProviders.get(inbox.inbox_id);
    await storage.inboxProviders.set(inbox.inbox_id, {
      account_id: account.id,
      // A different account means a new standing campaign (created and read back on the first send).
      campaign_id: before?.account_id === account.id ? (before?.campaign_id ?? null) : null,
      daily_limit: account.message_per_day,
    });
    await audit(storage, `inbox_linked:${inbox.inbox_id}->smartlead:${account.id}`, inbox.market);
    return c.json({ ok: true, inbox_id: inbox.inbox_id, account_id: account.id });
  });
}

async function audit(storage: Storage, action: string, market: "UK" | "US") {
  const at = new Date().toISOString();
  await storage.auditLog.append({
    audit_id: `ctl-${(await sha256Hex(`${action}|${at}`)).slice(0, 24)}`,
    at,
    actor: "archie",
    action,
    opportunity_id: null,
    touch_id: null,
    recipient_hash: null,
    basis: null,
    source_ids: [],
    fact_ids: [],
    compliance_pack: null,
    guardrail_hash: null,
    effect_key: null,
    market,
    dry_run: false,
    synthetic: false,
  });
}
