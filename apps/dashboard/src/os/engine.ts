/** The engine pill's state and words (pure, so they're tested in tests/os-approvals.test.ts). */
export interface Controls {
  kill_global: boolean;
  queue_paused: boolean;
}
export interface Health {
  status: string;
  storage?: { ok: boolean };
}

export type EngineState = "broken" | "paused" | "dry_run" | "live" | "loading";

/** What the pill says, from the controls, health and the live count. Pure, so it's tested. */
export function engineState(o: {
  controls: Controls | null;
  health: Health | null;
  healthFailed: boolean;
}): EngineState {
  if (o.healthFailed || (o.health && o.health.status !== "ok")) return "broken";
  if (!o.controls) return "loading";
  if (o.controls.queue_paused) return "paused";
  return o.controls.kill_global ? "dry_run" : "live";
}

export function pillText(state: EngineState, agents: number | null): string {
  const n = agents ?? 0;
  const working = n === 0 ? "no agents working" : `${n} agent${n === 1 ? "" : "s"} working`;
  switch (state) {
    case "broken":
      return "Something's broken";
    case "paused":
      return "Paused";
    case "dry_run":
      return `Dry run, ${working}`;
    case "live":
      return `Live, ${working}`;
    default:
      return "Checking…";
  }
}
