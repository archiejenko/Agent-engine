import { loadDecisionsConfig } from "@ae/config";
import {
  ErasureError,
  type ErasureInput,
  findPerson,
  openErasureRequest,
  runErasure,
  tickManual,
} from "@ae/infra";
import type { Storage } from "@ae/storage";
import type { Hono } from "hono";
import { z } from "zod";

/**
 * Erase one person on request (Archie, 2026-12-22): Controls → Privacy requests, behind Access. The
 * person's email and name come in on each call and are never stored or logged; the request record holds
 * keyed hashes only. Find is read-only; the wipe runs only after Archie's recorded approval of its decision.
 */
const Person = z.object({
  email: z.string().trim().max(320).optional().nullable(),
  name: z.string().trim().max(200).optional().nullable(),
  company: z.string().trim().max(200).optional().nullable(),
});
const Open = Person.extend({
  received_at: z.string().min(10).max(40),
  channel: z.enum(["reply", "email", "other"]),
  identity_check: z.string().trim().min(3).max(500),
  note: z.string().trim().max(500).optional().nullable(),
});

export function mountErasure(
  // biome-ignore lint/suspicious/noExplicitAny: the app's env type is generic across runtimes.
  app: Hono<any>,
  storageFor: (env: unknown) => Storage,
  now: () => Date = () => new Date(),
) {
  const fail = (e: unknown) => {
    if (e instanceof ErasureError) return { error: e.message, status: 400 as const };
    throw e;
  };
  const person = (b: z.infer<typeof Person>): ErasureInput => ({
    email: b.email || null,
    name: b.name || null,
    company: b.company || null,
  });

  app.get("/api/erasure", async (c) => {
    const s = storageFor(c.env);
    return c.json({ requests: await s.erasure.requests.list() });
  });

  // POST, so the email or name never sits in a URL or an access log.
  app.post("/api/erasure/find", async (c) => {
    const b = Person.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: "bad_request" }, 400);
    try {
      return c.json(await findPerson(storageFor(c.env), person(b.data)));
    } catch (e) {
      const f = fail(e);
      return c.json({ error: f.error }, f.status);
    }
  });

  app.post("/api/erasure", async (c) => {
    const b = Open.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: "bad_request" }, 400);
    try {
      const r = await openErasureRequest(
        storageFor(c.env),
        person(b.data),
        {
          received_at: b.data.received_at,
          channel: b.data.channel,
          identity_check: b.data.identity_check,
          note: b.data.note ?? null,
        },
        { dcfg: loadDecisionsConfig(), now: now() },
      );
      return c.json(r);
    } catch (e) {
      const f = fail(e);
      return c.json({ error: f.error }, f.status);
    }
  });

  app.post("/api/erasure/:id/run", async (c) => {
    const b = Person.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: "bad_request" }, 400);
    try {
      return c.json(
        await runErasure(storageFor(c.env), c.req.param("id"), person(b.data), { now: now() }),
      );
    } catch (e) {
      const f = fail(e);
      return c.json({ error: f.error }, f.status);
    }
  });

  app.post("/api/erasure/:id/tick", async (c) => {
    const b = z
      .object({ key: z.string().min(1).max(40) })
      .safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: "bad_request" }, 400);
    try {
      await tickManual(storageFor(c.env), c.req.param("id"), b.data.key, { now: now() });
      return c.json({ ok: true });
    } catch (e) {
      const f = fail(e);
      return c.json({ error: f.error }, f.status);
    }
  });
}
