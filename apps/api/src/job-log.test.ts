import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseJsonc } from "./access-check.ts";
import { jobRunLine } from "./job-log.ts";

const wrangler = parseJsonc(
  readFileSync(fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)), "utf8"),
) as { queues: { consumers: { queue: string; max_batch_size: number }[] } };
const worker = readFileSync(fileURLToPath(new URL("./runtime-worker.ts", import.meta.url)), "utf8");

describe("queue jobs: one per invocation, each run logged (2026-12-17)", () => {
  it("the ae-jobs consumer takes one job per invocation, so jobs never share a subrequest budget", () => {
    const c = wrangler.queues.consumers.find((x) => x.queue === "ae-jobs");
    expect(c?.max_batch_size).toBe(1);
  });

  it("the log line names the job, outcome, run time and D1 calls, and nothing else", () => {
    expect(jobRunLine("departments", "ok", 1234, { calls: 57 })).toEqual({
      msg: "job_run",
      job: "departments",
      outcome: "ok",
      ms: 1234,
      d1_calls: 57,
    });
  });

  it("the queue consumer counts each job's D1 calls and logs every run, failed ones included", () => {
    expect(worker).toMatch(/runtimeFor\(env, counter\)/);
    expect(worker).toMatch(/finally \{\s*console\.log\(jobRunLine\(/);
  });
});

describe("job log line scrubbing", () => {
  it("scrubs the kind like safeLogLine (it comes from a queue message)", () => {
    const line = jobRunLine("x someone@example.com", "failed", 1, { calls: 0 });
    expect(line.job).not.toContain("someone@example.com");
  });
});
