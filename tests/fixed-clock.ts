import { afterAll, vi } from "vitest";
import { GATE_CLOCK, shiftedDate } from "./gate-clock.ts";

export { GATE_CLOCK, shiftedDate };

/**
 * Starts the clock at `at` (default GATE_CLOCK) for this test file. Call once at the top level, right
 * after the imports: the clock switches immediately (not in a hook), so module-level values such as
 * `const today = new Date()…` read the fixed clock too. Restored after the file's tests.
 */
export function useFixedClock(at: string = GATE_CLOCK): void {
  vi.stubGlobal("Date", shiftedDate(at));
  afterAll(() => {
    vi.unstubAllGlobals();
  });
}
