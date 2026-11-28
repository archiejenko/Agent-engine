import { z } from "zod";

/** ISO 8601 timestamp with timezone, e.g. 2026-11-07T09:30:00Z */
export const IsoDateTime = z.iso.datetime({ offset: true });
/** ISO calendar date, e.g. 2026-11-07 */
export const IsoDate = z.iso.date();
/** Either a date or a timestamp. Used for `asOf`. */
export const IsoDateOrDateTime = z.union([IsoDate, IsoDateTime]);

export const Uuid = z.uuid();

/** Companies House company number: 8 characters, digits or a 2-letter prefix (SC, NI, OC...). */
export const CompanyNumber = z
  .string()
  .regex(/^(?:\d{8}|[A-Z]{2}\d{6}|R\d{7})$/, "not a valid Companies House number");

/** Canonical field name from the field registry: snake_case. */
export const FieldName = z.string().regex(/^[a-z][a-z0-9_]*$/, "field names are snake_case");
/** Slug used for sources, modules, signals, playbooks, tools. */
export const Slug = z.string().regex(/^[a-z][a-z0-9_]*$/, "must be a snake_case slug");

/**
 * Data lanes (v4 decision 1, 2026-11-27):
 * - open: open data; may go anywhere, including x402 responses and customer reports;
 * - paid_own_use: bought under terms that allow our own outreach; may feed our own sends, never an
 *   x402 response or a customer report;
 * - licensed: licensed data (CB Insights, Beauhurst: not connected); never leaves the building.
 */
export const Lane = z.enum(["open", "paid_own_use", "licensed"]);
export type Lane = z.infer<typeof Lane>;

/** 1 statutory filing · 2 regulator register · 3 company's own disclosure · 4 vendor estimate · 5 LLM extraction */
export const SourceTier = z.number().int().min(1).max(5);

export const Method = z.enum(["api", "bulk_file", "scrape", "llm_extract", "human"]);
export type Method = z.infer<typeof Method>;

export const Probability = z.number().min(0).max(1);
export const Gbp = z.number().finite().nonnegative();

/** Most restrictive first. */
export const LANE_ORDER: readonly Lane[] = ["licensed", "paid_own_use", "open"];

/**
 * Lane inheritance (guardrail 1): anything built from inputs takes the most restrictive of their lanes.
 * Licensed beats paid_own_use beats open.
 */
export function combineLanes(lanes: readonly Lane[]): Lane {
  return LANE_ORDER.find((l) => lanes.includes(l)) ?? "open";
}

/** May data in this lane be served to a customer (an x402 response, a human report)? Open only. */
export const servableToCustomers = (lane: Lane) => lane === "open";
/** May data in this lane feed our own external outreach (a send)? Open and paid_own_use. */
export const usableForOwnOutreach = (lane: Lane) => lane !== "licensed";

/** Milliseconds since epoch for an ISO date or datetime (dates are read as UTC midnight). */
export function toMillis(iso: string): number {
  return Date.parse(iso.length === 10 ? `${iso}T00:00:00Z` : iso);
}
