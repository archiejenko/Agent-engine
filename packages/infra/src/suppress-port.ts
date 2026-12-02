/**
 * The ONE way anything is suppressed (Archie, 2026-12-02; v4 Phase 4). Every surface (dashboard, reply
 * handling, letters' opt-out, provider webhooks, the sweep) calls a `SuppressFn`; the implementation
 * (`makeSuppressor` in @ae/nodes) writes our list and pulls any lead still queued at the email provider
 * at once. infra only declares the shape, and functions that suppress REQUIRE one (no default that could
 * skip the pull). An architecture test refuses any other direct suppression write.
 */
export interface SuppressRequest {
  email?: string | null;
  domain?: string | null;
  /** Companies House number (letters' existing `entity:<number>` key). */
  entity_id?: string | null;
  business_id?: string | null;
  source: "opt_out" | "complaint" | "bounce" | "manual";
  reason: string;
  market: "UK" | "US";
}
export type SuppressFn = (r: SuppressRequest) => Promise<{ keys: string[]; pulled: number }>;
