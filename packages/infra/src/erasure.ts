import type { DecisionsConfig } from "@ae/config";
import {
  type ErasureFinding,
  type ErasureRequest,
  type ErasureSubject,
  hashText,
  normaliseEmail,
  normaliseName,
  type Storage,
} from "@ae/storage";
import { defaultContext, rebuildFacts } from "@ae/verification";
import { sha256Hex } from "./integrations.ts";

/**
 * Erase one person on request (Archie, 2026-12-22; docs/plans/erasure.md).
 *
 * 1. `findPerson`: Archie enters an email, or a name plus the company. Read only: everything we hold on them,
 *    across the three databases and R2, each place marked wipe, keep (with the reason) or convert.
 * 2. `openErasureRequest`: records the request (hashes only, keyed with ERASURE_HASH_KEY) with its one-month
 *    due date, and opens one `erasure` decision card. Safe default: nothing is wiped (rule 19).
 * 3. Archie's recorded approval marks the request approved (decisions.ts). `runErasure` then needs the same
 *    email or name again (the record can't give it back), checks it against the record's hashes, wipes,
 *    leaves the keyed suppression entry, and searches again. Anything still found keeps the request open.
 * 4. The steps outside the engine are ticked on the record (`tickManual`); the request is done, with its
 *    completion date, once the wipe is verified and every step is ticked.
 *
 * Without ERASURE_HASH_KEY nothing is recorded or wiped: erasure refuses to run.
 */
export const ERASURE = { type: "erasure", ref: (id: string) => `erasure:${id}` } as const;
const DAY = 86_400_000;

export class ErasureError extends Error {}

export interface ErasureInput {
  email?: string | null;
  name?: string | null;
  /** A Companies House number, a business id or the company's exact name. */
  company?: string | null;
}

export interface ResolvedPerson {
  subject: ErasureSubject;
  task_ids: string[];
  /** The business the name was matched at (for the person hash), when one was given. */
  business_id: string | null;
  name: string | null;
}

/** "Jane Smith" → "jane smith", "smith, jane", "smith jane". Needs two words, so a first name alone never matches. */
function nameForms(name: string): string[] {
  const words = name.trim().toLowerCase().replace(/\s+/g, " ").split(" ").filter(Boolean);
  if (words.length < 2) return [];
  const first = words.slice(0, -1).join(" ");
  const last = words[words.length - 1] as string;
  return [...new Set([words.join(" "), `${last}, ${first}`, `${last} ${first}`])];
}
const validEmail = (e: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);

/** Turns what Archie entered into who to look for. Throws a plain-English error when it can't. */
export async function resolvePerson(
  storage: Storage,
  input: ErasureInput,
): Promise<ResolvedPerson | { pick: { business_id: string; name: string }[] }> {
  const email = input.email?.trim() ? normaliseEmail(input.email) : null;
  const name = input.name?.trim() || null;
  if (email && !validEmail(email))
    throw new ErasureError("that doesn't look like an email address");
  if (!email && !(name && input.company?.trim()))
    throw new ErasureError("enter an email address, or a full name plus the company");
  if (name && !nameForms(name).length)
    throw new ErasureError("enter the person's full name (first and last), not one word");

  let business: { business_id: string; name: string; primary_domain: string | null } | null = null;
  if (input.company?.trim()) {
    const found = await storage.erasure.businesses(input.company);
    if (!found.length) throw new ErasureError("no company matches that number or name");
    if (found.length > 1)
      return { pick: found.map((b) => ({ business_id: b.business_id, name: b.name })) };
    business = found[0] ?? null;
  }

  const contacts = new Map<
    string,
    { contact_id: string; business_id: string; email: string | null; name: string | null }
  >();
  for (const c of await storage.erasure.contactsByEmail(email ? [email] : []))
    contacts.set(c.contact_id, c);
  if (business && name) {
    const want = normaliseName(name);
    for (const c of await storage.erasure.namedContacts([business.business_id]))
      if (normaliseName(c.name) === want) contacts.set(c.contact_id, c);
  }
  const emails = [
    ...new Set([
      ...(email ? [email] : []),
      ...[...contacts.values()].flatMap((c) => (c.email ? [normaliseEmail(c.email)] : [])),
    ]),
  ];
  // An email-only request still finds the name its contact rows carry.
  const names = [
    ...new Set([
      ...(name ? [name] : []),
      ...[...contacts.values()].flatMap((c) => (c.name ? [c.name] : [])),
    ]),
  ];
  const businessIds = [
    ...new Set([
      ...(business ? [business.business_id] : []),
      ...[...contacts.values()].map((c) => c.business_id),
    ]),
  ];
  const ch =
    businessIds.map((b) => b.match(/^gb-ch:([A-Z0-9]{8})$/i)?.[1]?.toUpperCase()).find(Boolean) ??
    null;
  const companies = (
    await Promise.all(businessIds.map((b) => storage.erasure.businesses(b)))
  ).flat();
  const mentions = [
    ...new Set(
      [
        ...companies.map((c) => c.name.toLowerCase()),
        ...companies.flatMap((c) => (c.primary_domain ? [c.primary_domain.toLowerCase()] : [])),
        ...(ch ? [ch.toLowerCase()] : []),
        ...emails.map((e) => e.split("@")[1] ?? ""),
      ].filter((x) => x.length >= 4),
    ),
  ];
  return {
    subject: {
      emails,
      email_sha256: await Promise.all(emails.map((e) => sha256Hex(e))),
      names: [...new Set(names.flatMap(nameForms))],
      name_tokens: name ? normaliseName(name).split(" ") : [],
      business_ids: businessIds,
      ch_number: ch,
      company_mentions: mentions,
      contact_ids: [...contacts.keys()],
    },
    task_ids: await storage.erasure.taskIds(ch),
    business_id: business?.business_id ?? null,
    name,
  };
}

const publicFinding = (f: ErasureFinding) => {
  const { refs: _refs, ...rest } = f;
  return rest;
};

/** Step 1, read only: what we hold and what would happen to it. */
export async function findPerson(storage: Storage, input: ErasureInput) {
  const p = await resolvePerson(storage, input);
  if ("pick" in p) return { pick: p.pick, findings: [] };
  const findings = await storage.erasure.find(p.subject, { taskIds: p.task_ids });
  return { pick: null, findings: findings.map(publicFinding) };
}

/** The keyed hashes for this person. Refuses when the key isn't set. */
async function hashesFor(storage: Storage, p: ResolvedPerson) {
  const emailKeys: { plain: string; keyed: string }[] = [];
  for (const e of p.subject.emails) {
    const keyed = await storage.erasureHash.key(hashText.email(e));
    if (!keyed)
      throw new ErasureError(
        "ERASURE_HASH_KEY isn't set: erasure refuses to run (add it on Controls → Keys)",
      );
    emailKeys.push({ plain: e, keyed });
  }
  let person: string | null = null;
  if (p.business_id && p.name) {
    person = await storage.erasureHash.key(hashText.person(p.business_id, p.name));
    if (!person)
      throw new ErasureError(
        "ERASURE_HASH_KEY isn't set: erasure refuses to run (add it on Controls → Keys)",
      );
  }
  return { emailKeys, person };
}

export interface ErasureMeta {
  received_at: string;
  channel: "reply" | "email" | "other";
  identity_check: string;
  note?: string | null;
}

/** The steps outside the engine, ticked on the record by Archie. */
function manualSteps(p: ResolvedPerson) {
  return [
    { key: "mailbox", label: "Delete their email thread in the real mailbox", done_at: null },
    ...(p.subject.ch_number
      ? [
          {
            key: "ch_cache",
            // The company number isn't stored here (the record holds hashes only): the run shows it.
            label:
              "Delete this company's cached Companies House responses on your laptop (data/); the run shows the company number",
            done_at: null,
          },
        ]
      : []),
  ];
}

/** Step 2: the request record (hashes only) and its decision card. */
export async function openErasureRequest(
  storage: Storage,
  input: ErasureInput,
  meta: ErasureMeta,
  o: { dcfg: DecisionsConfig; now: Date },
) {
  const p = await resolvePerson(storage, input);
  if ("pick" in p) throw new ErasureError("more than one company matches: pick one");
  const { emailKeys, person } = await hashesFor(storage, p);
  const typed = [...p.subject.emails, ...p.subject.names];
  const free = `${meta.identity_check}\n${meta.note ?? ""}`.toLowerCase();
  if (typed.some((t) => free.includes(t)))
    throw new ErasureError(
      "the record holds hashes only: leave the person's email and name out of the notes",
    );
  const received = new Date(meta.received_at);
  if (Number.isNaN(received.getTime())) throw new ErasureError("received date isn't a date");
  const due = new Date(received);
  due.setUTCMonth(due.getUTCMonth() + 1);
  const findings = await storage.erasure.find(p.subject, { taskIds: p.task_ids });
  const id = `er_${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = o.now.toISOString();
  const manual = [
    ...manualSteps(p),
    ...(findings.some((f) => f.place === "core.provider_leads")
      ? [
          {
            key: "smartlead",
            label: "Delete the lead in Smartlead (only if it was ever sent for real)",
            done_at: null,
          },
        ]
      : []),
  ];
  await storage.erasure.requests.create({
    request_id: id,
    received_at: received.toISOString(),
    due_at: due.toISOString(),
    channel: meta.channel,
    email_hmac: emailKeys[0]?.keyed ?? null,
    person_hmac: person,
    identity_check: meta.identity_check,
    manual,
    note: meta.note ?? null,
    now: nowIso,
  });
  await storage.erasure.requests.update(id, { found: findings.map(publicFinding) }, nowIso);
  const wipe = findings.filter((f) => f.action !== "keep");
  const decision = await storage.decisions.open({
    type: ERASURE.type,
    source_ref: ERASURE.ref(id),
    summary: `Erase one person on request (${id}, received ${received.toISOString().slice(0, 10)}, due ${due.toISOString().slice(0, 10)}): ${wipe.reduce((a, f) => a + f.count, 0)} items in ${wipe.length} places to wipe; Companies House facts and the suppression entry are kept. Details on Controls → Privacy requests.`,
    money_at_stake_gbp: 0,
    money_kind: "none",
    options: [
      {
        key: "erase",
        label: "Erase",
        effect:
          "Approves the erasure. It runs from Controls → Privacy requests, where you re-enter the email or name. It can't be undone.",
      },
      {
        key: "not_now",
        label: "Not now",
        effect: "Nothing is wiped. The request stays open until its due date.",
      },
    ],
    recommended: "erase",
    safe_default: "not_now",
    deadline: due.toISOString(),
    context: { kind: "erasure", request_id: id },
    synthetic: false,
  });
  await storage.erasure.requests.update(id, { decision_id: decision.id }, nowIso);
  return { request_id: id, due_at: due.toISOString(), findings: findings.map(publicFinding) };
}

/** Called by decisions.ts: only Archie's recorded "erase" approves (a defaulted card never does). */
export async function applyErasureAnswer(
  storage: Storage,
  sourceRef: string,
  option: string,
  o: { defaulted: boolean; approvalId?: string | null; now: Date },
) {
  const id = sourceRef.replace(/^erasure:/, "");
  if (option !== "erase" || o.defaulted || !o.approvalId) return;
  const r = await storage.erasure.requests.get(id);
  if (r?.status !== "open") return;
  await storage.erasure.requests.update(
    id,
    { status: "approved", approval_id: o.approvalId },
    o.now.toISOString(),
  );
}

/** Step 3: the wipe, after approval. `input` must be the same person the request was opened for. */
export async function runErasure(
  storage: Storage,
  requestId: string,
  input: ErasureInput,
  o: { now: Date },
) {
  const r = await storage.erasure.requests.get(requestId);
  if (!r) throw new ErasureError("no such request");
  if (r.status !== "approved")
    throw new ErasureError(
      r.status === "done" ? "this request is already done" : "this request isn't approved yet",
    );
  const p = await resolvePerson(storage, input);
  if ("pick" in p) throw new ErasureError("more than one company matches: pick one");
  const { emailKeys, person } = await hashesFor(storage, p);
  const matches =
    (r.email_hmac && emailKeys.some((k) => k.keyed === r.email_hmac)) ||
    (r.person_hmac && person === r.person_hmac);
  if (!matches)
    throw new ErasureError("that email or name isn't the one this request was opened for");

  const nowIso = o.now.toISOString();
  const findings = await storage.erasure.find(p.subject, { taskIds: p.task_ids });
  const counts: Record<string, number> = {};
  // Claims first: their fact pairs are read before the values go.
  const claimRefs = findings.find((f) => f.place === "facts.claims")?.refs ?? [];
  const pairs = await storage.erasure.claimPairs(claimRefs);
  for (const f of findings)
    if (f.action === "wipe") counts[f.place] = await storage.erasure.wipe(f, p.subject, nowIso);
  if (pairs.length) {
    counts["facts.verified_fact_versions"] = await storage.erasure.redactFactVersions(
      pairs,
      p.subject,
    );
    const run = await storage.runs.start({
      kind: "erasure",
      config_versions: { request: requestId },
    });
    await rebuildFacts(storage, defaultContext(), pairs, { run_id: run.run_id, now: nowIso });
    await storage.runs.finish(run.run_id, "succeeded");
  }
  counts["core.suppressions (converted)"] = await storage.erasure.suppressErased({
    pairs: emailKeys,
    extra: person ? [person] : [],
    now: nowIso,
  });

  // Verify: only kept items may remain.
  const after = await storage.erasure.find(p.subject, { taskIds: p.task_ids });
  const left = after.filter((f) => f.action !== "keep");
  const kept = after.filter((f) => f.action === "keep").map(publicFinding);
  // A second run (after a crash, or to finish) adds to the first run's counts and keeps its date.
  const total: Record<string, number | string | null> = { ...r.counts };
  for (const [k, n] of Object.entries(counts)) total[k] = Number(total[k] ?? 0) + n;
  total.wiped_at = left.length
    ? null
    : ((r.counts.wiped_at as string | null | undefined) ?? nowIso);
  await storage.erasure.requests.update(requestId, { counts: total, kept }, nowIso);
  await completeIfDone(storage, requestId, o.now);
  return { counts, left: left.map(publicFinding), kept, ch_number: p.subject.ch_number };
}

/** Archie ticks a step outside the engine. */
export async function tickManual(
  storage: Storage,
  requestId: string,
  key: string,
  o: { now: Date },
) {
  const r = await storage.erasure.requests.get(requestId);
  if (!r) throw new ErasureError("no such request");
  const manual = r.manual.map((m) =>
    m.key === key && !m.done_at ? { ...m, done_at: o.now.toISOString() } : m,
  );
  await storage.erasure.requests.update(requestId, { manual }, o.now.toISOString());
  await completeIfDone(storage, requestId, o.now);
}

/** Done = the wipe verified clean and every outside step ticked. The completion date is recorded then. */
async function completeIfDone(storage: Storage, id: string, now: Date) {
  const r = await storage.erasure.requests.get(id);
  if (r?.status !== "approved") return;
  const wiped = Boolean((r.counts as Record<string, unknown>).wiped_at);
  if (wiped && r.manual.every((m) => m.done_at))
    await storage.erasure.requests.update(
      id,
      { status: "done", completed_at: now.toISOString() },
      now.toISOString(),
    );
}

/** For the Hub: open requests and how long is left. */
export async function openErasureDeadlines(storage: Storage, now: Date) {
  return (await storage.erasure.requests.list({ open: true })).map((r: ErasureRequest) => ({
    request_id: r.request_id,
    status: r.status,
    received_at: r.received_at,
    due_at: r.due_at,
    days_left: Math.ceil((Date.parse(r.due_at) - now.getTime()) / DAY),
  }));
}
