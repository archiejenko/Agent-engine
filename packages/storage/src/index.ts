// Runtime-neutral entry: safe to import from a Cloudflare Worker (no Node-only modules).

export {
  type BlobStore,
  memoryBlobStore,
  type R2Like,
  r2BlobStore,
} from "./blobs.ts";
export {
  type Bodies,
  BodyIntegrityError,
  type BodyKind,
  bodyKey,
  INLINE_MAX_BYTES,
  makeBodies,
  type StoredBody,
} from "./bodies.ts";
export type * from "./claims.ts";
export { type D1CallCounter, type D1Like, d1Driver } from "./d1.ts";
export type * from "./dept-events.ts";
export { type DurableSqlLike, durableSqlDriver } from "./do-sql.ts";
export type { SqlDriver, SqlStatement, SqlValue } from "./driver.ts";
export {
  type ErasureAction,
  type ErasureFinding,
  type ErasureRequest,
  type ErasureSubject,
  REDACTED_VALUE,
  redactText,
  TEXT_PLACES,
} from "./erasure.ts";
export {
  ERASURE_KEY_MISSING,
  type ErasureHasher,
  type ErasureHashSlot,
  HMAC_PREFIX,
  hashText,
  normaliseEmail,
  normaliseName,
} from "./erasure-hash.ts";
export type * from "./graph.ts";
export type * from "./idea-matrix.ts";
export type * from "./ideas.ts";
export type * from "./letters.ts";
export { type Migration, migrate, rollback, splitSqlStatements } from "./migrate.ts";
export type * from "./offer-figures.ts";
export type {
  CandidateIcpRow,
  CellDefinition,
  CellMeasurement,
  CellMember,
  CellRun,
  CellRunStatus,
  IcpSegmentRow,
  OfferResearchRow,
  OutboundReportRow,
  PlanRow,
  StoredCell,
} from "./outbound.ts";
export type * from "./outbound-analytics.ts";
export type * from "./phase2.ts";
export type * from "./phase3.ts";
export type * from "./phase4.ts";
export type * from "./phase5.ts";
export {
  CrossStoreError,
  D1_STORES,
  type D1Store,
  MOVED_OUT_OF_CORE,
  PLACEMENT,
  routedDriver,
  type Store,
  storeOf,
  tablesIn,
} from "./placement.ts";
export type * from "./provider-campaigns.ts";
export type { RetentionTarget, SimpleTarget } from "./retention.ts";
export { REMOVED, RETENTION_SQL, SIMPLE_TARGETS } from "./retention.ts";
export {
  type NodeFinish,
  RUN_STORE_SCHEMA,
  type RunArchive,
  type RunCloseResult,
  type RunStore,
  runArchive,
  runArchiveKey,
  type StateValueRow,
  sqlRunStore,
} from "./run-store.ts";
export type * from "./runtime.ts";
export { SqlStorage } from "./sql-storage.ts";
export type * from "./storage.ts";
export type * from "./telegram.ts";
export type * from "./tickets.ts";
export type * from "./v2.ts";
export type * from "./v3.ts";
export type * from "./watcher-reads.ts";

import { type R2Like, r2BlobStore } from "./blobs.ts";
import { type D1CallCounter, type D1Like, d1Driver } from "./d1.ts";
import { routedDriver } from "./placement.ts";
import { SqlStorage } from "./sql-storage.ts";

/**
 * D1-backed Storage over the three databases (data layer plan, step 2): DB (core), FACTS and TELEMETRY.
 * Migrations on D1 are applied by `wrangler d1 migrations apply` per database.
 */
export function createD1Storage(d: {
  core: D1Like;
  facts: D1Like;
  telemetry: D1Like;
  /** The R2 bucket for large bodies (agent-engine-files), data layer plan step 3. */
  files: R2Like;
  /** Optional: counts every D1 round trip across the three databases (per-job logging). */
  counter?: D1CallCounter;
}): SqlStorage {
  return new SqlStorage(
    routedDriver({
      core: d1Driver(d.core, d.counter),
      facts: d1Driver(d.facts, d.counter),
      telemetry: d1Driver(d.telemetry, d.counter),
    }),
    r2BlobStore(d.files),
  );
}
export type {
  MissionMoney,
  MissionStageRow,
  OsStorage,
  SectorPlaceCoverage,
  SectorPlacePending,
  SectorPlaceRow,
} from "./os.ts";
export type { SourceFetchRow, V4Storage } from "./v4.ts";
export type {
  ModelJobRow,
  ModelJobStatus,
  ProviderLeadRow,
  ProviderLeadStatus,
  ReplyClass,
  TouchRow,
  TouchStatus,
  V4P3Storage,
} from "./v4p3.ts";
export type {
  AllocationRunRow,
  NodeRungEventRow,
  NodeRungRow,
  Rung,
  V4P5Storage,
} from "./v4p5.ts";
export type {
  OfferLinkRow,
  SaleEvent,
  SaleMethod,
  SaleRow,
  V4SalesStorage,
} from "./v4sales.ts";
