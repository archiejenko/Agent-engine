/**
 * Response parsers for integration tools (integrations I2). A server's response is read into plain,
 * typed JSON here, deterministically (no model), before anything is cached or stored:
 * - personal fields are DROPPED here (an article's author is a person's name);
 * - a response this code can't read is format drift: the caller pauses the source and asks Archie.
 * Every parsed value is still untrusted (fetched content is data, never instructions).
 *
 * Exa's MCP tools answer in text, formatted by exa-labs/exa-mcp-server (src/tools/webSearch.ts and
 * webFetch.ts, read 2026-12-01): one block per result, separated by "\n\n---\n\n" for search.
 */

export class ResponseFormatError extends Error {
  constructor(
    readonly parser: string,
    message: string,
  ) {
    super(message);
    this.name = "ResponseFormatError";
  }
}

export interface ExaSearchResult {
  title: string | null;
  url: string;
  published: string | null;
  /** The matching passages (or the page text when the server sends no highlights). */
  highlights: string[];
}

const NA = (v: string | undefined) => (v === undefined || v.trim() === "N/A" ? null : v.trim());

/** Reads one "Key: value" line (the value may be empty). */
function field(lines: string[], key: string): string | undefined {
  const l = lines.find((x) => x.startsWith(`${key}:`));
  return l === undefined ? undefined : l.slice(key.length + 1).trim();
}

const isHttpUrl = (u: string) => {
  try {
    const p = new URL(u);
    return p.protocol === "https:" || p.protocol === "http:";
  } catch {
    return false;
  }
};

/** `web_search_exa`: Title / URL / Published / Author / Highlights (or Text) per result. */
export function parseExaSearchText(raw: unknown): { results: ExaSearchResult[] } {
  if (typeof raw !== "string") throw new ResponseFormatError("exa_search_text", "expected text");
  const text = raw.trim();
  if (text === "" || /^No search results found\b/.test(text)) return { results: [] };
  const results: ExaSearchResult[] = [];
  for (const block of text.split(/\n\n---\n\n/)) {
    const lines = block.split("\n");
    const url = field(lines, "URL");
    if (url === undefined || !isHttpUrl(url))
      throw new ResponseFormatError("exa_search_text", "a result has no readable URL line");
    const hi = lines.indexOf("Highlights:");
    const tx = lines.findIndex((l) => l.startsWith("Text:"));
    const highlights =
      hi >= 0
        ? lines.slice(hi + 1).filter((l) => l.trim() !== "")
        : tx >= 0
          ? [lines.slice(tx).join("\n").slice("Text:".length).trim()]
          : [];
    // Author is deliberately NOT read: it's a person's name (personal data we don't need).
    results.push({
      title: NA(field(lines, "Title")),
      url,
      published: NA(field(lines, "Published")),
      highlights,
    });
  }
  return { results };
}

export interface ExaPage {
  title: string | null;
  url: string;
  published: string | null;
  text: string;
}

/** `web_fetch_exa`: "# Title", "URL: …", optional Published / Author, a blank line, then the text. */
export function parseExaFetchText(raw: unknown): { pages: ExaPage[]; errors: string[] } {
  if (typeof raw !== "string") throw new ResponseFormatError("exa_fetch_text", "expected text");
  const text = raw.trim();
  if (text === "" || /^No content found\b/.test(text)) return { pages: [], errors: [] };
  const errors = text
    .split("\n")
    .filter((l) => l.startsWith("Error fetching "))
    .map((l) => l.trim());
  const body = text
    .split("\n")
    .filter((l) => !l.startsWith("Error fetching "))
    .join("\n")
    .trim();
  const pages: ExaPage[] = [];
  if (body !== "") {
    // Each page starts with "# <title>" followed by a "URL:" line.
    const chunks = body.split(/\n(?=# [^\n]*\nURL: )/);
    for (const chunk of chunks) {
      const lines = chunk.split("\n");
      const title = lines[0]?.startsWith("# ") ? lines[0].slice(2).trim() : undefined;
      const url = field(lines.slice(0, 2), "URL");
      if (title === undefined || url === undefined || !isHttpUrl(url))
        throw new ResponseFormatError("exa_fetch_text", "a page has no title and URL header");
      let i = 2;
      let published: string | null = null;
      for (; i < lines.length; i++) {
        const l = lines[i] as string;
        if (l.startsWith("Published:")) published = NA(l.slice("Published:".length));
        else if (l.startsWith("Author:"))
          continue; // dropped: a person's name
        else break;
      }
      pages.push({
        title: title === "(no title)" ? null : title,
        url,
        published,
        text: lines.slice(i).join("\n").trim(),
      });
    }
  }
  return { pages, errors };
}

// ---- Outbound overhaul Phase 1: treg (MapsData scrapes, people finder) and NeverBounce. Read from
// the providers' docs on 2026-12-05 (fixtures in packages/ports/fixtures/). Strict: a field we rely on
// that is missing or of the wrong type is format drift; every other field is dropped.

const obj = (parser: string, raw: unknown): Record<string, unknown> => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new ResponseFormatError(parser, "expected a JSON object");
  return raw as Record<string, unknown>;
};
const optInt = (parser: string, v: unknown, name: string): number | null => {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0)
    throw new ResponseFormatError(parser, `${name} isn't a count`);
  return v;
};

/**
 * A MapsData validate answer (the free dry run). Kept: the resolved query terms, places, row limit and
 * whether the job would be clamped to the account's allowance. Outbound Phase 2: parsed, not raw, because
 * every maps tool shares one source and the registry's drift check keeps one fingerprint per source.
 */
export interface ScrapePlan {
  query_terms: string[];
  regions: { city: string; state: string | null }[];
  total_limit: number | null;
  clamped_to_allowance: boolean;
}

export function parseTregScrapePlan(raw: unknown): ScrapePlan {
  const P = "treg_scrape_plan";
  const o = obj(P, raw);
  if (!Array.isArray(o.query_terms) || !o.query_terms.every((t) => typeof t === "string"))
    throw new ResponseFormatError(P, "no query terms");
  if (!Array.isArray(o.regions)) throw new ResponseFormatError(P, "no regions");
  const regions = o.regions.map((r) => {
    const x = obj(P, r);
    if (typeof x.city !== "string") throw new ResponseFormatError(P, "a region has no city");
    return {
      city: x.city.slice(0, 100),
      state: typeof x.state === "string" ? x.state.slice(0, 60) : null,
    };
  });
  return {
    query_terms: (o.query_terms as string[]).map((t) => t.slice(0, 100)).slice(0, 20),
    regions: regions.slice(0, 50),
    total_limit: optInt(P, o.total_limit, "total_limit"),
    clamped_to_allowance: o.clamped_to_allowance === true,
  };
}

export interface ScrapeJob {
  job_id: string;
  status: string;
  progress: number | null;
  lead_count: number | null;
  email_count: number | null;
  warnings: string[];
}

/**
 * A MapsData job (start or status). Kept: id, status, counts, warnings. Dropped: `download_urls` and
 * anything else (signed links are short-lived credentials to the file, never cached or stored).
 */
export function parseTregScrapeJob(raw: unknown): ScrapeJob {
  const P = "treg_scrape_job";
  const o = obj(P, raw);
  if (typeof o.id !== "string" || !/^[A-Za-z0-9-]{4,64}$/.test(o.id))
    throw new ResponseFormatError(P, "no job id");
  if (typeof o.status !== "string" || !/^[a-z_]{2,20}$/.test(o.status))
    throw new ResponseFormatError(P, "no job status");
  const progress = o.progress === undefined || o.progress === null ? null : Number(o.progress);
  if (progress !== null && !(progress >= 0 && progress <= 100))
    throw new ResponseFormatError(P, "progress isn't 0-100");
  const warnings = o.warnings == null ? [] : Array.isArray(o.warnings) ? o.warnings : [o.warnings];
  return {
    job_id: o.id,
    status: o.status,
    progress,
    lead_count: optInt(P, o.lead_count, "lead_count"),
    email_count: optInt(P, o.email_count, "email_count"),
    warnings: warnings.map((w) => String(w).slice(0, 200)).slice(0, 10),
  };
}

/** A finished scrape's file link: https only, with its expiry. The caller fetches it within 15 minutes. */
export function parseTregSignedUrl(raw: unknown): { url: string; expires_at: string | null } {
  const P = "treg_signed_url";
  const o = obj(P, raw);
  if (typeof o.url !== "string" || !/^https:\/\/\S+$/.test(o.url))
    throw new ResponseFormatError(P, "no https file link");
  return { url: o.url, expires_at: typeof o.expires_at === "string" ? o.expires_at : null };
}

export interface FoundEmail {
  /** Null on a miss (misses are free). */
  email: string | null;
  /** The serving provider (provenance: contacts.provider). */
  provider: string | null;
  /** Whether the hit's mailbox domain matched the domain we sent (we send domain match strict). */
  domain_match: boolean | null;
  /** D12: treg's 0..1 confidence (each provider's scale mapped by treg); null when not given or invalid. */
  confidence: number | null;
  /** D12: the provider says it checked the mailbox; anything but true is treated as pattern-guessed. */
  verified: boolean | null;
}

/**
 * treg's routed people finder: `{output, raw, _treg}`. Kept: output.email, output.confidence (0..1),
 * output.verified (D12; treg's routing contract, read 2026-12-07), the serving provider and the domain
 * match. Dropped: `raw` (the provider's own answer: phones, sources, scores) and every other
 * personal field (names, LinkedIn URLs): we already hold the name we searched for.
 */
export function parseTregPeopleEmail(raw: unknown): FoundEmail {
  const P = "treg_people_email";
  const o = obj(P, raw);
  const out = obj(P, o.output);
  const meta = o._treg && typeof o._treg === "object" ? (o._treg as Record<string, unknown>) : {};
  const email = out.email ?? null;
  if (email !== null && (typeof email !== "string" || !/^[^\s@]{1,64}@[^\s@]{1,253}$/.test(email)))
    throw new ResponseFormatError(P, "output.email isn't an email address");
  const provider = meta.served_by ?? null;
  const match = meta.domain_match ?? null;
  const conf = out.confidence;
  return {
    email: email === null ? null : email.toLowerCase(),
    provider: typeof provider === "string" ? provider.slice(0, 60) : null,
    domain_match: typeof match === "boolean" ? match : null,
    // Unknown means no: a confidence outside 0..1 is dropped, never clamped.
    confidence:
      typeof conf === "number" && Number.isFinite(conf) && conf >= 0 && conf <= 1 ? conf : null,
    verified: typeof out.verified === "boolean" ? out.verified : null,
  };
}

export interface FoundPerson {
  /** The listed person's name, as the directory gives it. */
  full_name: string;
  /** The listed job title, or null. */
  title: string | null;
  /** The employer domain the row names (lower-case), or null when the row names none. */
  company_domain: string | null;
}
export interface PeopleSearch {
  people: FoundPerson[];
  /** The serving provider (provenance only). */
  provider: string | null;
}

const domainPart = (v: unknown): string | null => {
  if (typeof v !== "string" || !v.trim()) return null;
  const d = v
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split(/[/?#]/)[0];
  return d && /^[a-z0-9.-]{1,253}$/.test(d) ? d : null;
};
const text = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.trim() ? v.trim().replace(/\s+/g, " ").slice(0, max) : null;

/**
 * treg's routed people search (bias #50, decision 2026-12-07): `{output: {people: [...]}, raw, _treg}`.
 * The rows are directory listings, so only a NAME, a title and the row's employer domain are kept: the
 * name is then looked up with people_email_find (which returns treg's confidence and verified flag) and
 * the address must pass D12. Dropped: every listed email, phone, LinkedIn URL, location and `raw`. A
 * listed email is never used: it is unconfirmed (treg skill.md, read 2026-12-07). A miss is people == [].
 */
export function parseTregPeopleSearch(raw: unknown): PeopleSearch {
  const P = "treg_people_search";
  const o = obj(P, raw);
  const out = obj(P, o.output);
  if (!Array.isArray(out.people)) throw new ResponseFormatError(P, "output.people isn't a list");
  const meta = o._treg && typeof o._treg === "object" ? (o._treg as Record<string, unknown>) : {};
  const people: FoundPerson[] = [];
  for (const r of out.people.slice(0, 25)) {
    if (!r || typeof r !== "object") continue;
    const row = r as Record<string, unknown>;
    const joined = [text(row.first_name, 60), text(row.last_name, 60)].filter(Boolean).join(" ");
    const full_name = text(row.full_name, 120) ?? text(row.name, 120) ?? (joined || null);
    // A name must be at least two words: a first name alone can't be looked up.
    if (!full_name || full_name.split(" ").length < 2) continue;
    const company =
      row.company && typeof row.company === "object"
        ? (row.company as Record<string, unknown>)
        : {};
    people.push({
      full_name,
      title: text(row.title, 120) ?? text(row.job_title, 120),
      company_domain:
        domainPart(row.company_domain) ?? domainPart(company.domain) ?? domainPart(row.domain),
    });
  }
  const provider = meta.served_by ?? null;
  return { people, provider: typeof provider === "string" ? provider.slice(0, 60) : null };
}

export const NEVERBOUNCE_RESULT = [
  "valid",
  "invalid",
  "disposable",
  "catchall",
  "unknown",
] as const;
export interface EmailCheck {
  result: (typeof NEVERBOUNCE_RESULT)[number];
  flags: string[];
}

/** NeverBounce single check. Kept: the result code and flags. Anything else is dropped. */
export function parseNeverBounceCheck(raw: unknown): EmailCheck {
  const P = "neverbounce_check";
  const o = obj(P, raw);
  if (o.status !== "success") throw new ResponseFormatError(P, "status isn't success");
  if (typeof o.result !== "string" || !(NEVERBOUNCE_RESULT as readonly string[]).includes(o.result))
    throw new ResponseFormatError(P, `unknown result ${String(o.result).slice(0, 20)}`);
  const flags = Array.isArray(o.flags) ? o.flags.filter((f) => typeof f === "string") : [];
  return {
    result: o.result as EmailCheck["result"],
    flags: (flags as string[]).map((f) => f.slice(0, 40)).slice(0, 20),
  };
}

export type ResponseParser =
  | "json"
  | "exa_search_text"
  | "exa_fetch_text"
  | "treg_scrape_plan"
  | "treg_scrape_job"
  | "treg_signed_url"
  | "treg_people_email"
  | "treg_people_search"
  | "neverbounce_check";

export function parseResponse(parser: ResponseParser, raw: unknown): unknown {
  switch (parser) {
    case "json":
      return raw;
    case "exa_search_text":
      return parseExaSearchText(raw);
    case "exa_fetch_text":
      return parseExaFetchText(raw);
    case "treg_scrape_plan":
      return parseTregScrapePlan(raw);
    case "treg_scrape_job":
      return parseTregScrapeJob(raw);
    case "treg_signed_url":
      return parseTregSignedUrl(raw);
    case "treg_people_email":
      return parseTregPeopleEmail(raw);
    case "treg_people_search":
      return parseTregPeopleSearch(raw);
    case "neverbounce_check":
      return parseNeverBounceCheck(raw);
  }
}
