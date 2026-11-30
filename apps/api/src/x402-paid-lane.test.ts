import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";
import { useFixedClock } from "../../../tests/fixed-clock.ts";
import { runPaidLaneScenario } from "./gates/v4-paid-lane.ts";

useFixedClock();

describe("GATE (v4 Phase 2): x402 refuses paid_own_use data end to end, verified facts included", () => {
  it("every step of the scenario holds", async () => {
    const steps = await runPaidLaneScenario(await openSqliteStorage(":memory:"));
    expect(steps.length).toBe(8);
    expect(steps.filter((s) => !s.ok).map((s) => `${s.step}: ${s.evidence}`)).toEqual([]);
  });
});
