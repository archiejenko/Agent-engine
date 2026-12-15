import type { DeptHandlers } from "./inbox.ts";

/**
 * Departments plan: what each department does with each event kind. Adding a department is a spec
 * (config); a NEW kind of work is a handler here.
 *
 * PR 2 records the inbox's events and runs, but changes nothing about how replies are handled yet: the
 * existing `replies` cron job still classifies and drafts them. The outbound reply handler takes over in
 * step 4 (PR 7), after its gate.
 */
export function departmentHandlers(): DeptHandlers {
  return {
    outbound: {
      reply_received: async (ctx, events) => {
        await ctx.step("tool", null, {
          note: "recorded only: the replies job handles this reply until departments step 4",
          events: events.length,
        });
        return { outcome: "nothing_sent", note: "handled by the replies job until step 4" };
      },
    },
  };
}
