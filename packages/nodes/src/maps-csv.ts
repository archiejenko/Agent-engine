/**
 * MapsData CSV, read strictly (outbound overhaul Phase 2, PLAN-outbound.md §3.3–3.4). The 17 columns were
 * read first-hand from MapsData's docs on 2026-12-05. The parser keeps only what the Market Map needs:
 * - a column we don't know (reviews, owner names, anything new) is dropped before anything is stored;
 * - review text, reviewer and owner names never get through (no column for them is kept);
 * - a free-mail address (gmail…) is never kept: only a `free_mail` flag survives. Decision D10 (Archie,
 *   2026-12-07): a US file keeps the free-mail address the business itself publishes on its listing
 *   (`keepFreeMail`), because a US business may be written to there (basis business_published_address);
 *   a UK file still never keeps one;
 * - a file missing a column we rely on is refused (`schema_drift`), never half-read.
 * Everything in the file is untrusted data: values are trimmed, length-capped and type-checked.
 */
export const MAPS_CSV_COLUMNS = [
  "query",
  "name",
  "phone",
  "email",
  "website",
  "domain",
  "address",
  "city",
  "state",
  "zip_code",
  "rating",
  "review_count",
  "categories",
  "business_status",
  "claimed",
  "working_hours",
  "google_maps_url",
] as const;

/** Columns the parser needs; the others listed above may be missing without harm. */
const REQUIRED = ["name", "email", "website", "address", "zip_code", "rating", "review_count"];

export interface MapsRow {
  name: string;
  phone: string | null;
  /**
   * Only a non-free-mail address survives; free-mail ones become `free_mail: true` and null here, except
   * in a US file read with `keepFreeMail` (D10: the business's own published address).
   */
  email: string | null;
  has_email: boolean;
  free_mail: boolean;
  domain: string | null;
  has_website: boolean;
  address: string | null;
  city: string | null;
  state: string | null;
  /** UK postcode or US ZIP, as written. */
  postal_code: string | null;
  rating: number | null;
  review_count: number | null;
  categories: string[];
  business_status: string | null;
  claimed: boolean | null;
  /** Google Maps listing id (the `cid` in google_maps_url), when present. */
  cid: string | null;
}

export class MapsCsvError extends Error {
  constructor(
    readonly failure: "schema_drift" | "bad_input",
    message: string,
  ) {
    super(message);
  }
}

/** RFC 4180 CSV: quoted fields, doubled quotes, newlines inside quotes. */
export function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((c) => c !== "")) out.push(row);
      row = [];
    } else field += ch;
  }
  if (quoted) throw new MapsCsvError("bad_input", "a quoted field never ends");
  row.push(field);
  if (row.some((c) => c !== "")) out.push(row);
  return out;
}

const cap = (v: string | undefined, n: number) => {
  // Control characters (tabs, newlines, NUL…) become spaces.
  const t = [...(v ?? "")]
    .map((ch) => (ch.charCodeAt(0) < 32 ? " " : ch))
    .join("")
    .trim();
  return t ? t.slice(0, n) : null;
};
const EMAIL = /^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/;

/** A website's registrable host, lower-case, without www (null for social pages and junk). */
export function websiteDomain(website: string | null, domain: string | null): string | null {
  const raw = (domain || website || "").trim().toLowerCase();
  if (!raw) return null;
  let host: string;
  try {
    host = new URL(raw.includes("://") ? raw : `https://${raw}`).hostname;
  } catch {
    return null;
  }
  host = host.replace(/^www\./, "");
  if (!/^[a-z0-9.-]+\.[a-z]{2,24}$/.test(host)) return null;
  // A Facebook or Instagram page isn't the business's own website.
  if (
    /(^|\.)(facebook|instagram|linkedin|twitter|x|tiktok|google|yell|checkatrade)\.com$/.test(host)
  )
    return null;
  return host;
}

export function parseMapsCsv(
  text: string,
  freeMailDomains: string[],
  o: { keepFreeMail?: boolean } = {},
): MapsRow[] {
  const table = parseCsv(text);
  const header = (table[0] ?? []).map((h) => h.trim().toLowerCase());
  const missing = REQUIRED.filter((c) => !header.includes(c));
  if (missing.length)
    throw new MapsCsvError("schema_drift", `the file has no ${missing.join(", ")} column`);
  // Only known columns are read: anything else (reviews, owner names…) is never looked at.
  const idx = new Map<string, number>();
  for (const c of MAPS_CSV_COLUMNS) {
    const i = header.indexOf(c);
    if (i >= 0) idx.set(c, i);
  }
  const free = new Set(freeMailDomains.map((d) => d.toLowerCase()));
  const get = (r: string[], c: (typeof MAPS_CSV_COLUMNS)[number]) => {
    const i = idx.get(c);
    return i === undefined ? undefined : r[i];
  };
  const rows: MapsRow[] = [];
  for (const r of table.slice(1)) {
    const name = cap(get(r, "name"), 200);
    if (!name) continue;
    const emailRaw = cap(get(r, "email"), 254)?.toLowerCase() ?? null;
    const email = emailRaw && EMAIL.test(emailRaw) ? emailRaw : null;
    const isFree = email ? free.has(email.split("@")[1] as string) : false;
    const rating = Number(cap(get(r, "rating"), 6));
    const reviews = Number(cap(get(r, "review_count"), 9));
    const domain = websiteDomain(cap(get(r, "website"), 500), cap(get(r, "domain"), 200));
    const claimed = cap(get(r, "claimed"), 5)?.toLowerCase();
    const cid = cap(get(r, "google_maps_url"), 500)?.match(/[?&]cid=(\d{5,30})/)?.[1] ?? null;
    rows.push({
      name,
      phone: cap(get(r, "phone"), 40),
      email: email && (!isFree || o.keepFreeMail === true) ? email : null,
      has_email: email !== null,
      free_mail: isFree,
      domain,
      has_website: domain !== null,
      address: cap(get(r, "address"), 300),
      city: cap(get(r, "city"), 100),
      state: cap(get(r, "state"), 60),
      postal_code: cap(get(r, "zip_code"), 12)?.toUpperCase() ?? null,
      rating:
        Number.isFinite(rating) && rating >= 0 && rating <= 5 && get(r, "rating") ? rating : null,
      review_count:
        Number.isInteger(reviews) && reviews >= 0 && get(r, "review_count") ? reviews : null,
      categories: (cap(get(r, "categories"), 300) ?? "")
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean)
        .slice(0, 10),
      business_status: cap(get(r, "business_status"), 40),
      claimed:
        claimed === "yes" || claimed === "true"
          ? true
          : claimed === "no" || claimed === "false"
            ? false
            : null,
      cid,
    });
  }
  return rows;
}
