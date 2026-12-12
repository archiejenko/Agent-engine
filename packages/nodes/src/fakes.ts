import { type CompanyBrief, fakeOutreachWriter } from "@ae/infra";
import type { ModelRequest } from "@ae/ports";

/**
 * Deterministic fake-model handlers for the node prompts (sandbox and evals). They stand in for the
 * model so the CODE around it (sentence dropping, evidence checks, value matching, rule-first replies,
 * retries, failure recording) is what an eval measures. They say nothing about the real model's quality:
 * the same eval cases run against the real model on Archie's deployment (a costed cutover step).
 */
const sentences = (text: string) =>
  text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

const FACTUAL_WORDS =
  /\b(award|winning|largest|biggest|best|leading|founded|established|since|employs?|staff|turnover|offices?)\b/i;

export const NODE_FAKE_HANDLERS: Record<string, (req: ModelRequest) => string> = {
  /** answer_reply@1 (outbound Phase 6): answers with the first fact's own statement, citing it. */
  answer_reply: (req) => {
    const m = req.user.match(/- fact_id (\S+) \(key: "[^"]*"\): (.+)/);
    return JSON.stringify({
      sentences: m ? [{ text: `The company ${(m[2] as string).trim()}.`, fact_ids: [m[1]] }] : [],
    });
  },
  brief: (req) => {
    const facts = [...req.user.matchAll(/- fact_id (\S+) \(key: "([^"]*)"\): (.+)/g)].map((m) => ({
      id: m[1] as string,
      statement: (m[3] as string).trim(),
    }));
    return JSON.stringify({
      sentences: facts
        .slice(0, 4)
        .map((f) => ({ text: `The company ${f.statement}.`, fact_ids: [f.id] })),
    });
  },

  verify: (req) => {
    const allowed = [...req.user.matchAll(/^- (\S+): (.+)$/gm)].map((m) => ({
      id: m[1] as string,
      statement: m[2] as string,
    }));
    const text = req.user.split("\n\nText:\n")[1] ?? "";
    const claims: { text: string; fact_id: string | null }[] = [];
    for (const s of sentences(text)) {
      const f = allowed.find((a) =>
        s.toLowerCase().includes(a.statement.toLowerCase().slice(0, 24)),
      );
      if (f) claims.push({ text: s, fact_id: f.id });
      else if (/\d/.test(s) || FACTUAL_WORDS.test(s)) claims.push({ text: s, fact_id: null });
    }
    return JSON.stringify({ claims });
  },

  sme_outreach_draft: (req) => {
    const json = req.user
      .slice(req.user.indexOf("Brief:\n") + "Brief:\n".length)
      .split("\n\nYour last draft")[0];
    const brief = JSON.parse(json ?? "{}") as CompanyBrief;
    return fakeOutreachWriter({ ...req, user: JSON.stringify({ brief }) });
  },

  enrich_extract: (req) => {
    const wanted = (req.user.match(/Fields wanted: (.+)/)?.[1] ?? "").split(/,\s*/);
    const text = req.untrusted ?? "";
    const facts: { field: string; value: string | number; evidence: string }[] = [];
    for (const line of text.split("\n")) {
      const m = line.match(/^\s*([a-z_]+)\s*:\s*(.+?)\s*$/);
      if (m && wanted.includes(m[1] as string)) {
        const raw = m[2] as string;
        facts.push({
          field: m[1] as string,
          value: /^\d+$/.test(raw) ? Number(raw) : raw,
          evidence: line.trim(),
        });
      }
    }
    return JSON.stringify({ facts });
  },

  resolve_adjudicate: (req) => {
    const { record, candidates } = JSON.parse(req.user) as {
      record: { name: string; postcode?: string | null };
      candidates: { entity_id: string; name: string; postcode: string | null }[];
    };
    const n = (s: string) =>
      s
        .toUpperCase()
        .replace(/\b(LIMITED|LTD)\b/g, "")
        .replace(/[^A-Z0-9]/g, "");
    const pick = candidates.find(
      (c) => n(c.name) === n(record.name) && (!record.postcode || c.postcode === record.postcode),
    );
    return JSON.stringify({
      entity_id: pick?.entity_id ?? null,
      reasoning: pick ? "same name and postcode" : "none clear",
    });
  },

  handle_reply: (req) => {
    const t = (req.untrusted ?? "").toLowerCase();
    if (/\b(interested|sounds good|let'?s talk|book|call me|yes please|send (it|me))\b/.test(t))
      return JSON.stringify({ class: "positive", confidence: 0.9 });
    if (/\b(later|next (year|month|quarter)|not right now|maybe in)\b/.test(t))
      return JSON.stringify({ class: "not_now", confidence: 0.85 });
    if (t.includes("?")) return JSON.stringify({ class: "question", confidence: 0.8 });
    return JSON.stringify({ class: "question", confidence: 0.4 });
  },
};

/**
 * Outbound Phase 4: fake Gemini for icp_research and list_build. Google reads the page for the real
 * model (URL context); the fake can't, so each fake page carries what "the model would say" about it in
 * a `<script type="application/x-fake-answer">` block (the page text check never sees scripts). The
 * fake hands that answer back as is, planted fields and invented quotes included, so the CODE around the
 * model (schema stripping, the evidence-span check, the call cap, resolution) is what a test measures.
 */
export function fakeGeminiHandlers(o: {
  pages?: Map<string, string>;
  lists?: Record<string, unknown[]>;
}): Record<string, (req: ModelRequest) => string> {
  return {
    icp_research: (req) => {
      const url = req.user.match(/^URL: (\S+)/)?.[1] ?? "";
      const html = o.pages?.get(url) ?? "";
      const m = html.match(/<script type="application\/x-fake-answer">([\s\S]*?)<\/script>/);
      return m ? (m[1] as string).trim() : "I couldn't read that page.";
    },
    list_build: (req) => {
      const ask = JSON.parse(req.user) as { profile: string; want: number };
      return JSON.stringify({ candidates: (o.lists?.[ask.profile] ?? []).slice(0, ask.want) });
    },
  };
}
