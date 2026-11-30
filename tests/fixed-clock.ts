import { afterAll, vi } from "vitest";

/**
 * The date the gate tests run at. The synthetic world (packages/verification/src/node/synthetic.ts) has
 * fixed filing and file dates, so a gate run on the real clock drifts: once enough days pass, its facts
 * go stale and the gates fail for no reason in the code. Every test that runs a gate starts the clock
 * here instead, so it passes on any date.
 */
export const GATE_CLOCK = "2026-11-27T12:00:00.000Z";

/**
 * A `Date` that reads the real clock shifted so that "now" started at `at`. Time still moves at the real
 * rate, millisecond by millisecond, so ordering, durations and waits behave exactly as on the real
 * clock. (Vitest's fake timers were tried first: they advance in steps on a timer, so the clock stands
 * still during synchronous SQLite work and events get identical timestamps.)
 */
export function shiftedDate(at: string): DateConstructor {
  const RealDate = Date;
  const offset = RealDate.parse(at) - RealDate.now();
  class ShiftedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...(args as [string | number | Date]));
    }
    static override now(): number {
      return RealDate.now() + offset;
    }
  }
  // Calling Date() without `new` returns a string in JS; keep that working too.
  return new Proxy(ShiftedDate, {
    apply: () => new ShiftedDate().toString(),
  }) as unknown as DateConstructor;
}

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
