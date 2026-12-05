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

export type ResponseParser = "json" | "exa_search_text" | "exa_fetch_text";

export function parseResponse(parser: ResponseParser, raw: unknown): unknown {
  switch (parser) {
    case "json":
      return raw;
    case "exa_search_text":
      return parseExaSearchText(raw);
    case "exa_fetch_text":
      return parseExaFetchText(raw);
  }
}
