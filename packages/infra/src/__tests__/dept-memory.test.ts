import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDecisionsConfig, loadInfraConfig } from "@ae/config";
import { type Department, loadDepartments } from "@ae/config/departments";
import { FakeModel, FakeTelegramApi, type ModelRequest } from "@ae/ports";
import {
  memoryBlobStore,
  memoryObjects,
  type R2Like,
  r2BlobStore,
  type Storage,
} from "@ae/storage";
import { fsBlobStore } from "@ae/storage/fs";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { K } from "../controls.ts";
import { replyDraftTopics, syncDecisions } from "../decisions.ts";
import { departmentHandlers } from "../departments/handlers.ts";
import { type DeptHandlers, recordEvent, runInboxOnce } from "../departments/inbox.ts";
import { lessonFromRejection, memoryTick } from "../departments/lessons.ts";
import {
  addLesson,
  appendLog,
  COMPANY_SOURCES,
  distillLesson,
  estimateTokens,
  findPii,
  loadContext,
  MemoryRefusedError,
  markReported,
  parseLesson,
  readIndex,
  renderSources,
  rollbackMemory,
  syncCompanySources,
  writeInstructions,
  writeProgress,
} from "../memory.ts";
import { handleTelegramUpdate, REASON_OPTION, telegramTick } from "../telegram/index.ts";
import { ticketForTask } from "../tickets.ts";

/**
 * Departments step 3: the outbound department's memory (R2, versioned) and Archie's reject-with-reason
 * becoming a lesson the next run on the same topic loads.
 */

const departments = await loadDepartments();
const outbound = departments.get("outbound") as Department;
const AT = "2026-12-16T10:00:00.000Z";
const archie = { author: "archie", at: AT, untrusted: false };
const agent = { author: "agent:campaign_manager", at: AT, untrusted: false };

let storage: Storage;
beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
});

/** The outbound department with other memory numbers (the spec itself is never changed by a test). */
const withMemory = (m: Partial<Department["spec"]["memory"]>): Department => ({
  ...outbound,
  spec: { ...outbound.spec, memory: { ...outbound.spec.memory, ...m } },
});

const distiller = (r: ModelRequest) => {
  const u = JSON.parse(r.user) as { archies_feedback: string; topics: string[] };
  return JSON.stringify({
    why: `It ignored this: ${u.archies_feedback}`,
    principle: `On ${u.topics[0]}, follow Archie's feedback.`,
  });
};

describe("the spec (step 3)", () => {
  it("has all nine sections written, marked as a draft until Archie signs it", () => {
    for (const [name, text] of Object.entries(outbound.sections))
      expect(text.trim().length, name).toBeGreaterThan(200);
    expect(outbound.spec.prose).toEqual({ status: "draft" });
    expect(outbound.body).toContain("DRAFT for Archie to edit and sign");
  });
  it("memory numbers: 6,000 tokens a run, 2,000 for the facts files, lessons from send and draft cards", () => {
    expect(outbound.spec.memory).toMatchObject({
      max_context_tokens: 6000,
      facts_max_tokens: 2000,
      distill_per_tick: 3,
    });
    expect(outbound.spec.memory.lessons_from).toEqual(
      expect.arrayContaining(["tool_send", "tool_call", "opportunity_draft", "draft"]),
    );
  });
});

describe("versioned memory objects", () => {
  it("every write is a new version; nothing is overwritten", async () => {
    const a = await storage.memory.write("outbound/notes.md", {
      body: "one",
      author: "archie",
      at: AT,
      run_id: null,
      sources: [],
      labels: [],
      note: null,
    });
    const b = await storage.memory.write("outbound/notes.md", { ...a, body: "two" });
    expect([a.version, b.version]).toEqual([1, 2]);
    expect((await storage.memory.get("outbound/notes.md", 1))?.body).toBe("one");
    expect((await storage.memory.head("outbound/notes.md"))?.body).toBe("two");
    expect(await storage.memory.versions("outbound/notes.md")).toEqual([1, 2]);
    expect(b.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
  it("two writers at once both land, as v1 and v2", async () => {
    const mem = memoryObjects(memoryBlobStore());
    const w = (body: string) =>
      mem.write("outbound/race.md", {
        body,
        author: "system",
        at: AT,
        run_id: null,
        sources: [],
        labels: [],
        note: null,
      });
    const r = await Promise.all([w("x"), w("y")]);
    expect(r.map((v) => v.version).sort()).toEqual([1, 2]);
    expect((await mem.get("outbound/race.md", 1))?.body).not.toBe(
      (await mem.get("outbound/race.md", 2))?.body,
    );
  });
  it("refuses paths outside a department or company folder", async () => {
    const mem = memoryObjects(memoryBlobStore());
    for (const p of ["../x.md", "outbound/../../x.md", "Outbound/a.md", "outbound/a.txt", "a.md"])
      await expect(mem.head(p), p).rejects.toThrow(/not a memory path/);
  });
  it("R2: create-only puts (If-None-Match: *) and paged listing", async () => {
    const objects = new Map<string, string>();
    const puts: (string | null)[] = [];
    const bucket: R2Like = {
      async put(key, value, o) {
        const cond = o?.onlyIf?.get("If-None-Match") ?? null;
        puts.push(cond);
        if (cond === "*" && objects.has(key)) return null;
        objects.set(key, typeof value === "string" ? value : new TextDecoder().decode(value));
        return {};
      },
      async get(key) {
        const v = objects.get(key);
        return v === undefined
          ? null
          : { arrayBuffer: async () => new TextEncoder().encode(v).buffer as ArrayBuffer };
      },
      async delete(key) {
        objects.delete(key);
      },
      async list(o) {
        const all = [...objects.keys()].filter((k) => k.startsWith(o.prefix)).sort();
        const start = o.cursor ? Number(o.cursor) : 0;
        const page = all.slice(start, start + 2); // tiny pages, to prove paging
        const truncated = start + 2 < all.length;
        return {
          objects: page.map((key) => ({ key })),
          truncated,
          ...(truncated ? { cursor: String(start + 2) } : {}),
        };
      },
    };
    const blobs = r2BlobStore(bucket);
    expect(await blobs.create("k", "a")).toBe(true);
    expect(await blobs.create("k", "b")).toBe(false);
    expect(new TextDecoder().decode((await blobs.get("k")) as Uint8Array)).toBe("a");
    expect(puts).toEqual(["*", "*"]);
    const mem = memoryObjects(blobs);
    for (let i = 0; i < 5; i++)
      await mem.write("outbound/log/2026-12.md", {
        body: `line ${i}`,
        author: "system",
        at: AT,
        run_id: null,
        sources: [],
        labels: [],
        note: null,
      });
    expect(await mem.versions("outbound/log/2026-12.md")).toEqual([1, 2, 3, 4, 5]);
  });
  it("local files: create-only too, and listed under a folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ae-mem-"));
    try {
      const blobs = fsBlobStore(dir);
      expect(await blobs.create("memory/outbound/a.md/v/000001.json", "{}")).toBe(true);
      expect(await blobs.create("memory/outbound/a.md/v/000001.json", "{}")).toBe(false);
      const mem = memoryObjects(blobs);
      await mem.write("outbound/lessons/x.md", {
        body: "x",
        author: "system",
        at: AT,
        run_id: null,
        sources: [],
        labels: [],
        note: null,
      });
      expect(await mem.paths("outbound/")).toEqual(["outbound/a.md", "outbound/lessons/x.md"]);
      expect(await readdir(join(dir, "memory/outbound/lessons/x.md/v"))).toEqual(["000001.json"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("memory rules", () => {
  it("a run that touched outside content can't write memory", async () => {
    const ctx = { ...agent, untrusted: true };
    await expect(appendLog(storage, "outbound", "did a thing", ctx)).rejects.toThrow(
      MemoryRefusedError,
    );
    await expect(writeProgress(storage, "outbound", "task_1", "x", ctx)).rejects.toThrow(
      /read-only/,
    );
    await expect(markReported(storage, outbound, "x", ctx)).rejects.toThrow(/read-only/);
    expect(await storage.memory.paths("outbound/")).toEqual([]);
  });
  it("no lead data: emails and phone numbers are refused in normal writes", async () => {
    expect(findPii("mail jo@acme.co.uk")).toEqual(["an email address"]);
    expect(findPii("ring 0161 496 0000")).toEqual(["a phone number"]);
    expect(findPii("ring +44 7700 900123")).toEqual(["a phone number"]);
    expect(findPii("business gb-ch:01234567, £149, 2026-12-16")).toEqual([]);
    await expect(appendLog(storage, "outbound", "emailed jo@acme.co.uk", agent)).rejects.toThrow(
      /no lead data/,
    );
  });
  it("instructions.md is Archie's alone, and the facts files stay under their cap", async () => {
    await expect(writeInstructions(storage, outbound, "Be brief.", agent)).rejects.toThrow(
      /Archie only/,
    );
    await writeInstructions(storage, outbound, "Be brief.", archie);
    const small = withMemory({ facts_max_tokens: 50 });
    await expect(writeInstructions(storage, small, "x".repeat(400), archie)).rejects.toThrow(
      /facts_max_tokens/,
    );
    const head = await storage.memory.head("outbound/instructions.md");
    expect(head).toMatchObject({ body: "Be brief.", author: "archie", labels: [] });
  });
  it("agent writes are labelled agent_written, with who and when", async () => {
    const v = await appendLog(storage, "outbound", "planned 3 cells", { ...agent, run_id: "r1" });
    expect(v).toMatchObject({ author: "agent:campaign_manager", run_id: "r1", at: AT });
    expect(v.labels).toEqual(["agent_written"]);
    expect(v.body).toContain("planned 3 cells");
  });
  it("rollback is a new version holding the old text (only Archie)", async () => {
    await writeInstructions(storage, outbound, "First.", archie);
    await writeInstructions(storage, outbound, "Second.", archie);
    await expect(
      rollbackMemory(storage, "outbound/instructions.md", 1, { ...agent }),
    ).rejects.toThrow(/only Archie/);
    const v = await rollbackMemory(storage, "outbound/instructions.md", 1, archie);
    expect(v).toMatchObject({ version: 3, body: "First.", labels: ["rollback"] });
    expect((await storage.memory.get("outbound/instructions.md", 2))?.body).toBe("Second.");
  });
  it("company/sources.md is generated from the source registry, and rewritten only when it changes", async () => {
    expect(await syncCompanySources(storage, AT)).toBe(true);
    expect(await syncCompanySources(storage, AT)).toBe(false);
    const head = await storage.memory.head(COMPANY_SOURCES);
    expect(head?.version).toBe(1);
    expect(head?.body).toBe(renderSources());
    expect(head?.body).toContain("companies_house");
  });
});

describe("lessons", () => {
  const input = {
    what_happened: "Archie rejected a tool_send card.",
    feedback: "Too pushy on price. Never mention discounts in a first reply.",
    topics: ["tool_send", "reply:price_objection"],
    decision_id: "dec_1",
  };
  it("a lesson keeps Archie's words verbatim and the index lists it", async () => {
    const l = await addLesson(storage, "outbound", input, archie);
    expect(l).toMatchObject({ version: 1, created: true });
    expect(l.path).toMatch(/^outbound\/lessons\/2026-12-16-tool-send-[0-9a-f]{6}\.md$/);
    const body = (await storage.memory.head(l.path))?.body ?? "";
    for (const h of [
      "## What happened",
      "## Archie's feedback (verbatim)",
      "## Why it was wrong",
      "## Principle to apply",
    ])
      expect(body).toContain(h);
    expect(parseLesson(body)).toMatchObject({ feedback: input.feedback, distilled: false });
    expect(await readIndex(storage, "outbound")).toEqual([
      expect.objectContaining({
        path: l.path,
        topics: ["tool_send", "reply:price_objection"],
        decision_id: "dec_1",
      }),
    ]);
    // The same decision again: the first lesson, nothing new.
    expect(await addLesson(storage, "outbound", input, archie)).toMatchObject({
      path: l.path,
      created: false,
    });
  });
  it("an email or phone number in the reason is removed and labelled, never refused", async () => {
    const l = await addLesson(
      storage,
      "outbound",
      { ...input, feedback: "Don't write to jo@acme.co.uk or 0161 496 0000 again." },
      archie,
    );
    const v = await storage.memory.head(l.path);
    expect(v?.body).toContain("[email removed]");
    expect(v?.body).toContain("[phone removed]");
    expect(v?.body).not.toContain("acme.co.uk");
    expect(v?.labels).toContain("redacted");
  });
  it("the why and principle come later, as a new agent-written version; Archie's words are unchanged", async () => {
    const l = await addLesson(storage, "outbound", input, archie);
    const model = new FakeModel({ lesson_distill: distiller });
    const r = await distillLesson(storage, model, l.path, { at: AT, untrusted: false });
    expect(r).toEqual({ distilled: true, version: 2 });
    const v2 = await storage.memory.head(l.path);
    const parsed = parseLesson(v2?.body ?? "");
    expect(parsed.feedback).toBe(input.feedback);
    expect(parsed.why).toContain("Too pushy on price");
    expect(parsed.principle).toContain("tool_send");
    expect(v2?.labels).toContain("agent_written");
    expect(v2?.author).toBe("agent:lesson_distill@1");
    expect((await storage.memory.get(l.path, 1))?.author).toBe("archie");
    expect((await readIndex(storage, "outbound"))[0]?.distilled).toBe(true);
    // A second pass does nothing.
    expect(await distillLesson(storage, model, l.path, { at: AT, untrusted: false })).toEqual({
      distilled: false,
      version: 2,
    });
  });
  it("a model answer that isn't {why, principle} writes nothing", async () => {
    const l = await addLesson(storage, "outbound", input, archie);
    const bad = new FakeModel({ lesson_distill: () => JSON.stringify({ why: "short" }) });
    await expect(distillLesson(storage, bad, l.path, { at: AT, untrusted: false })).rejects.toThrow(
      /isn't \{why, principle\}/,
    );
    expect(await storage.memory.versions(l.path)).toEqual([1]);
  });
});

describe("what a run loads (the 6,000-token budget)", () => {
  it("facts always; lessons only on a matching topic; newest first", async () => {
    await writeInstructions(storage, outbound, "Be brief and plain.", archie);
    await syncCompanySources(storage, AT);
    const price = await addLesson(
      storage,
      "outbound",
      {
        what_happened: "a",
        feedback: "price lesson",
        topics: ["reply:price_objection"],
        decision_id: "d1",
      },
      archie,
    );
    await addLesson(
      storage,
      "outbound",
      { what_happened: "b", feedback: "tone lesson", topics: ["reply:tone"], decision_id: "d2" },
      { ...archie, at: "2026-12-16T11:00:00.000Z" },
    );
    const m = await loadContext(storage, outbound, { topics: ["reply:price_objection"] });
    expect(m.loaded.map((f) => f.path)).toEqual([
      "outbound/instructions.md",
      "outbound/index.md",
      COMPANY_SOURCES,
      price.path,
    ]);
    expect(m.loaded.at(-1)?.why).toBe("lesson:reply:price_objection");
    expect(m.used).toBe(m.loaded.reduce((n, f) => n + f.tokens, 0));
    expect(m.used).toBeLessThanOrEqual(6000);
    expect(m.text).toContain("price lesson");
    expect(m.text).not.toContain("tone lesson");
    const none = await loadContext(storage, outbound, { topics: ["reply:other"] });
    expect(none.loaded.some((f) => f.path.includes("/lessons/"))).toBe(false);
  });
  it("a file that doesn't fit is skipped and named; the total never passes the budget", async () => {
    for (let i = 0; i < 4; i++)
      await addLesson(
        storage,
        "outbound",
        {
          what_happened: "x".repeat(2400),
          feedback: `lesson ${i}`,
          topics: ["reply:long"],
          decision_id: `d${i}`,
        },
        { ...archie, at: `2026-12-16T1${i}:00:00.000Z` },
      );
    const m = await loadContext(storage, withMemory({ max_context_tokens: 1500 }), {
      topics: ["reply:long"],
    });
    expect(m.used).toBeLessThanOrEqual(1500);
    expect(m.skipped.length).toBeGreaterThan(0);
    expect(m.skipped.every((s) => s.reason === "over_budget")).toBe(true);
    // Newest lesson first: the one written last is the one that got in.
    const lessons = m.loaded.filter((f) => f.path.includes("/lessons/"));
    expect(lessons).toHaveLength(1);
    expect((await storage.memory.head(lessons[0]?.path ?? ""))?.body).toContain("lesson 3");
  });
  it("the task's progress file is loaded when the run names the task", async () => {
    await writeProgress(storage, "outbound", "task_42", "Step 2 of 4 done.", agent);
    const m = await loadContext(storage, outbound, { topics: [], task_id: "task_42" });
    expect(m.loaded.map((f) => f.path)).toEqual(["outbound/progress/task-42.md"]);
    expect(estimateTokens("Step 2 of 4 done.")).toBe(m.used);
  });
});

// ---- The proof Archie asked for: reject with a reason → lesson file → the next run on that topic loads it

describe("Telegram reject-with-reason writes a lesson the next run loads", () => {
  const CHAT = "5550001";
  let api: FakeTelegramApi;
  let clock: Date;
  let update = 1;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    clock = new Date("2026-12-16T10:00:00.000Z");
    vi.setSystemTime(clock);
    api = new FakeTelegramApi();
    await storage.controls.set(K.telegram, true, "test");
  });
  afterEach(() => vi.useRealTimers());
  const tg = () => ({
    storage,
    api,
    chatId: CHAT,
    userId: CHAT,
    dashboardUrl: "https://engine.example",
    decisions: { storage, cfg: loadInfraConfig(), dcfg: loadDecisionsConfig(), now: () => clock },
    infra: loadInfraConfig(),
    now: () => clock,
    sleep: async () => {},
  });
  const press = (data: string) => ({
    update_id: update++,
    callback_query: {
      id: `cq${update}`,
      from: { id: Number(CHAT) },
      message: { message_id: 1, chat: { id: Number(CHAT), type: "private" } },
      data,
    },
  });
  const replyTo = (message_id: number, text: string) => ({
    update_id: update++,
    message: {
      message_id: 1000 + update,
      from: { id: Number(CHAT) },
      chat: { id: Number(CHAT), type: "private" },
      text,
      reply_to_message: { message_id },
    },
  });
  const openSendCard = (topics: string[], ref = "tool:task_1:smartlead_reply:abc") =>
    storage.decisions.open({
      type: "tool_send",
      source_ref: ref,
      summary: "outbound (level 0) wants to send smartlead_reply: level 0: every send waits",
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [
        { key: "approve", label: "Send it", effect: "This one send goes out, once." },
        { key: "reject", label: "Don't", effect: "Nothing is sent or spent." },
      ],
      recommended: "reject",
      safe_default: "reject",
      deadline: "2026-12-19T10:00:00.000Z",
      context: { topics },
      synthetic: false,
    });
  /** The card's "No, here's why" button code. */
  const reasonCode = async (decision_id: string) => {
    const codes = await storage.telegram.codes.forDecision(decision_id);
    return codes.find((c) => c.option === REASON_OPTION)?.code as string;
  };

  it("reject → lesson file written → the next run on the same topic loads it (and a run on another topic doesn't)", async () => {
    const card = await openSendCard(["reply:price_objection"]);
    await telegramTick(tg());
    const sent = api.sent.find((m) => m.text.includes("smartlead_reply"));
    const labels = (sent?.buttons ?? []).flat().map((b) => b.text);
    expect(labels).toContain("No, here's why");

    // 1. Archie presses "No, here's why" and is asked for the reason.
    expect(await handleTelegramUpdate(tg(), press(await reasonCode(card.id)))).toBe(
      "reason:prompted",
    );
    const prompt = api.sent.at(-1) as { message_id: number; force_reply_placeholder?: string };
    expect(prompt.force_reply_placeholder).toBe("Why not?");

    // 2. Archie replies in their own words: the card is rejected with that reason.
    const reason =
      "Don't offer a discount in a first reply to a price objection; ask what budget they had in mind.";
    expect(await handleTelegramUpdate(tg(), replyTo(prompt.message_id, reason))).toBe(
      "decided:reject",
    );
    const decided = await storage.decisions.get(card.id);
    expect(decided).toMatchObject({ status: "decided", chosen_option: "reject" });
    expect(JSON.stringify(decided)).toContain(reason);
    expect(api.sent.at(-1)?.text).toContain("Saved as a lesson for outbound");

    // 3. The lesson file exists, with Archie's words verbatim, and the index lists its topics.
    const [entry] = await readIndex(storage, "outbound");
    expect(entry?.topics).toEqual(["tool_send", "reply:price_objection"]);
    const lesson = parseLesson((await storage.memory.head(entry?.path ?? ""))?.body ?? "");
    expect(lesson.feedback).toBe(reason);
    expect(lesson.decision_id).toBe(card.id);
    expect((await storage.telegram.reasons.get(prompt.message_id))?.lesson_path).toBe(entry?.path);

    // 4. The next run on the same topic loads it (logged in the run's memory_load step).
    const handlers: DeptHandlers = departmentHandlers();
    const inbox = { storage, departments, handlers, now: () => clock };
    await recordEvent(storage, {
      department: "outbound",
      source: "smartlead",
      source_id: "reply-2",
      kind: "reply_received",
      payload: { topics: ["reply:price_objection"] },
      untrusted: true,
      now: clock,
    });
    const run = await runInboxOnce(inbox, "outbound");
    expect(run.ran).toBe(true);
    const loaded = async (run_id: string) => {
      const step = (await storage.deptRuns.steps(run_id)).find((s) => s.kind === "memory_load");
      return step?.body as { loaded: { path: string }[]; used: number; budget: number };
    };
    const m = await loadedOf(run);
    expect(m.loaded.map((f) => f.path)).toContain(entry?.path);
    expect(m.budget).toBe(6000);
    expect(m.used).toBeLessThanOrEqual(6000);

    // 5. A run on another topic doesn't load it.
    await recordEvent(storage, {
      department: "outbound",
      source: "smartlead",
      source_id: "reply-3",
      kind: "reply_received",
      payload: { topics: ["reply:not_interested"] },
      untrusted: true,
      now: clock,
    });
    const other = await loadedOf(await runInboxOnce(inbox, "outbound"));
    expect(other.loaded.map((f) => f.path)).not.toContain(entry?.path);

    async function loadedOf(r: Awaited<ReturnType<typeof runInboxOnce>>) {
      if (!r.ran) throw new Error(`no run: ${r.reason}`);
      return loaded(r.run_id);
    }
  });

  it("a reply draft: reject with a reason → lesson written → the next reply run on that kind of reply loads it", async () => {
    // A post_reply draft waiting for Archie (the card the reply agent's drafts go on), triaged "price".
    const ticket = await ticketForTask(
      { storage, now: () => clock },
      { source_ref: "probe:reply-draft", synthetic: false, actor: "test" },
    );
    await storage.tasks.insertIdempotent({
      task_id: "00000000-0000-4000-8000-00000000a001",
      idempotency_key: "test:reply_draft:1",
      playbook: "post_reply",
      playbook_version: 1,
      revenue_path: "sme_outreach",
      source_ref: "reply:r1:entity:01234567",
      lane: "open",
      autonomy: "L0",
      status: "awaiting_approval",
      budget_gbp: 0.2,
      revenue_gbp: 0,
      cost_gbp: 0,
      priority: "normal",
      state: {
        awaiting: { kind: "approval", item: {} },
        outputs: { triage: { triage: "price" } },
      },
      synthetic: false,
      ticket_id: ticket.ticket_id,
    } as never);
    await syncDecisions(tg().decisions);
    const card = (await storage.decisions.list({ type: "draft", status: "open" }))[0];
    expect(card?.summary).toMatch(/^Reply draft for/);
    expect((card?.context as { topics?: string[] } | undefined)?.topics).toEqual(["reply:price"]);

    await telegramTick(tg());
    await handleTelegramUpdate(tg(), press(await reasonCode(card?.id as string)));
    const prompt = api.sent.at(-1) as { message_id: number };
    const reason = "Never quote a price in a reply; offer a short call instead.";
    expect(await handleTelegramUpdate(tg(), replyTo(prompt.message_id, reason))).toBe(
      "decided:reject",
    );
    const [entry] = await readIndex(storage, "outbound");
    expect(entry?.topics).toEqual(["draft", "reply:price"]);
    expect(parseLesson((await storage.memory.head(entry?.path ?? ""))?.body ?? "").feedback).toBe(
      reason,
    );

    const inbox = { storage, departments, handlers: departmentHandlers(), now: () => clock };
    const runOn = async (source_id: string, topics: string[]) => {
      await recordEvent(storage, {
        department: "outbound",
        source: "smartlead",
        source_id,
        kind: "reply_received",
        payload: { topics },
        untrusted: true,
        now: clock,
      });
      const r = await runInboxOnce(inbox, "outbound");
      if (!r.ran) throw new Error(`no run: ${r.reason}`);
      const step = (await storage.deptRuns.steps(r.run_id)).find((x) => x.kind === "memory_load");
      return ((step?.body as { loaded: { path: string }[] } | undefined)?.loaded ?? []).map(
        (f) => f.path,
      );
    };
    expect(await runOn("reply-price", ["reply:price"])).toContain(entry?.path);
    expect(await runOn("reply-question", ["reply:question"])).not.toContain(entry?.path);
    expect(replyDraftTopics(undefined)).toEqual([]);
  });

  it("a second reply to the same prompt is refused; the card is decided once", async () => {
    const card = await openSendCard(["reply:tone"]);
    await telegramTick(tg());
    await handleTelegramUpdate(tg(), press(await reasonCode(card.id)));
    const prompt = api.sent.at(-1) as { message_id: number };
    expect(await handleTelegramUpdate(tg(), replyTo(prompt.message_id, "Too formal."))).toBe(
      "decided:reject",
    );
    expect(await handleTelegramUpdate(tg(), replyTo(prompt.message_id, "Also too long."))).toBe(
      "refused:reason_used",
    );
    expect(await readIndex(storage, "outbound")).toHaveLength(1);
  });

  it("the reason button appears only on cards a department learns from", async () => {
    const x = await storage.decisions.open({
      type: "ticket",
      source_ref: "test:ticket",
      summary: "A ticket",
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [
        { key: "approve", label: "Approve", effect: "" },
        { key: "send_back", label: "Send back", effect: "" },
      ],
      recommended: "approve",
      safe_default: "send_back",
      deadline: "2026-12-19T10:00:00.000Z",
      context: {},
      synthetic: false,
    });
    await telegramTick(tg());
    expect(await reasonCode(x.id)).toBeUndefined();
  });

  it("if the lesson couldn't be saved at the time, the next memory pass saves it, then distils it", async () => {
    const card = await openSendCard(["reply:timing"]);
    await telegramTick(tg());
    await handleTelegramUpdate(tg(), press(await reasonCode(card.id)));
    const prompt = api.sent.at(-1) as { message_id: number };
    // Memory down at the moment of the reply.
    const write = vi.spyOn(storage.memory, "write").mockRejectedValueOnce(new Error("R2 down"));
    expect(
      await handleTelegramUpdate(tg(), replyTo(prompt.message_id, "Too early in the day.")),
    ).toBe("decided:reject");
    expect(api.sent.at(-1)?.text).toContain("next scheduled pass");
    write.mockRestore();
    expect(await readIndex(storage, "outbound")).toEqual([]);

    const model = new FakeModel({ lesson_distill: distiller });
    const out = await memoryTick({ storage, model, now: () => clock, departments });
    expect(out.lessons_caught_up).toHaveLength(1);
    const [entry] = await readIndex(storage, "outbound");
    expect(entry).toMatchObject({ decision_id: card.id, distilled: true });
    expect(parseLesson((await storage.memory.head(entry?.path ?? ""))?.body ?? "").feedback).toBe(
      "Too early in the day.",
    );
    expect((await storage.telegram.reasons.get(prompt.message_id))?.lesson_path).toBe(entry?.path);
    // Nothing more to catch up.
    expect(
      (await memoryTick({ storage, model, now: () => clock, departments })).lessons_caught_up,
    ).toEqual([]);
  });

  it("a rejection on a type no department learns from writes no lesson", async () => {
    const x = await storage.decisions.open({
      type: "ticket",
      source_ref: "test:t2",
      summary: "x",
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [{ key: "reject", label: "No", effect: "" }],
      recommended: "reject",
      safe_default: "reject",
      deadline: "2026-12-19T10:00:00.000Z",
      context: {},
      synthetic: false,
    });
    expect(await lessonFromRejection(storage, x, "no", AT, departments)).toBeNull();
  });
});
