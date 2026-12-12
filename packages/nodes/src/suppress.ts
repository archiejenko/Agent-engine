import type { SuppressFn, SuppressRequest } from "@ae/infra";
import type { SmartleadApi } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { PROVIDER, pullQueuedLeads, sha256Hex } from "./email-provider.ts";
import { holdSuppressed } from "./queue.ts";

/**
 * `suppress()`: the one suppression function (Archie, 2026-12-02). In order:
 * 1. our list (the source of truth): the address, its domain, the company and the business, each at its
 *    own scope. The list only grows (rule 14);
 * 2. any lead still queued at Smartlead that the suppression covers is pulled AT ONCE (delete, else
 *    pause, else pause the campaign and one card): the 5-minute sweep is only a backstop;
 * 3. the address goes to Smartlead's block list too (a second lock; a failure never unblocks anything).
 * Steps 2 and 3 are recorded effects and never call Smartlead on a dry run.
 */
export function makeSuppressor(o: {
  storage: Storage;
  api: () => SmartleadApi | null;
  dryRun: () => Promise<boolean>;
  now?: () => Date;
  synthetic?: boolean;
}): SuppressFn {
  return async (r: SuppressRequest) => {
    const s = o.storage;
    const email = r.email?.trim().toLowerCase() || null;
    const domain = (r.domain ?? null)?.trim().toLowerCase() || null;
    const entity =
      r.entity_id?.toUpperCase() ??
      r.business_id?.match(/^gb-ch:([A-Z0-9]{8})$/i)?.[1]?.toUpperCase() ??
      null;
    const business = r.business_id ?? (entity ? `gb-ch:${entity}` : null);
    const source = r.source === "manual" ? "manual" : r.source;
    const keys: string[] = [];
    // One table: the v4 scoped list is the same `suppressions` table the letters, CRM and checkSend read.
    const add = async (key: string, scope: "address" | "domain" | "business") => {
      await s.guardrails.suppression.add({
        key,
        reason: r.reason,
        scope,
        market: r.market,
        source,
      });
      if (scope !== "business" || key.startsWith("entity:"))
        await s.suppressions.add(key, r.reason);
      keys.push(key);
    };
    if (email) await add(email, "address");
    if (domain) await add(domain, "domain");
    if (entity && r.source !== "bounce") await add(`entity:${entity}`, "business");
    // A bounce is about the address, not the company (other people there can still be written to).
    if (business && r.source !== "bounce") await add(`business:${business}`, "business");
    if (!keys.length)
      throw new Error("suppress() needs an address, a domain, a company or a business");

    const dryRun = await o.dryRun();
    const api = dryRun ? null : o.api();
    const deps = {
      storage: s,
      api,
      now: o.now ?? (() => new Date()),
      synthetic: o.synthetic ?? false,
    };
    const pulled = await pullQueuedLeads(
      deps,
      { email, domain, business_id: r.source === "bounce" ? null : business },
      { dryRun },
    );
    if (email) {
      const key = `block:${PROVIDER}:${await sha256Hex(email)}`;
      if (!(await s.effects.get(key))) {
        await s.effects.start({
          key,
          task_id: "provider",
          tool: "smartlead_block",
          dry_run: dryRun,
          args: { scope: "address" },
        });
        if (dryRun || !api) await s.effects.finish(key, "done", { dry_run: true });
        else
          try {
            await api.blockList([email]);
            await s.effects.finish(key, "done", { blocked: true });
          } catch (e) {
            await s.effects.finish(key, "not_happened", null, (e as Error).message);
          }
      }
    }
    // Outbound Phase 6: the business's waiting lead (approved, queued or enriched) is held too.
    const held =
      business && r.source !== "bounce"
        ? await holdSuppressed(s, business, { source, at: deps.now().toISOString() })
        : 0;
    return { keys, pulled: pulled.withdrawn + pulled.unknown + held };
  };
}
