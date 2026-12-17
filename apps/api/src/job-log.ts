import type { D1CallCounter } from "@ae/storage";
import { safeName } from "./safe-error.ts";

/**
 * One structured log line per queue job run (Workers Logs indexes the fields), 2026-12-17. Kind only,
 * never the job's arguments (they can carry ids or text); the kind is scrubbed like safeLogLine's. d1_calls counts D1 round trips, each a
 * Workers subrequest, including the runtime set-up for that job.
 */
export function jobRunLine(
  kind: string,
  outcome: "ok" | "failed",
  ms: number,
  counter: D1CallCounter,
) {
  return { msg: "job_run", job: safeName(kind), outcome, ms, d1_calls: counter.calls };
}
