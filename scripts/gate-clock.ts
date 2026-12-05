import { GATE_CLOCK, shiftedDate } from "../tests/gate-clock.ts";

/**
 * Loaded before every standalone gate script (`tsx --import ./scripts/gate-clock.ts …`, package.json),
 * so a gate run on a fresh checkout reads the same clock as its CI test: the synthetic world has fixed
 * filing dates, and on the real clock its facts go stale. Time still moves at the real rate.
 * `GATE_REAL_CLOCK=1` turns this off (e.g. the Phase 1 gate against Archie's real database).
 */
if (process.env.GATE_REAL_CLOCK !== "1") {
  // The report says when it really ran and which clock the gate read (gateMarkdown).
  process.env.AE_GATE_RAN_AT = new Date().toISOString();
  process.env.AE_GATE_CLOCK = process.env.GATE_CLOCK ?? GATE_CLOCK;
  globalThis.Date = shiftedDate(process.env.GATE_CLOCK ?? GATE_CLOCK);
  console.error(`gate clock: ${new Date().toISOString()} (GATE_REAL_CLOCK=1 for the real clock)`);
}
