import { execFileSync } from "node:child_process";
import type { SqlValue } from "./driver.ts";
import { assertReadOnly, type KeyProbe, type RemoteD1 } from "./first-load.ts";

/**
 * Remote D1 connections for the first load (Node only).
 *
 * - `wranglerD1`: Archie's laptop, through `wrangler` (his `wrangler login`). Can apply files: used for
 *   the throwaway rehearsal database and the production first load.
 * - `httpReadOnlyD1`: the Cloudflare REST API, SELECT only. This session reads production through it
 *   (its token is injected by the session's proxy); it has no way to write.
 */

/** Inlines parameters as SQL literals (for wrangler's --command, which takes no bindings). */
export function inlineParams(sql: string, params: SqlValue[] = []): string {
  let i = 0;
  const out = sql.replace(/\?/g, () => {
    if (i >= params.length) throw new Error("more ? than parameters");
    const v = params[i++];
    if (v === null || v === undefined) return "NULL";
    if (typeof v === "number" || typeof v === "bigint") return String(v);
    return `'${String(v).replace(/'/g, "''")}'`;
  });
  if (i !== params.length) throw new Error("more parameters than ?");
  return out;
}

export interface WranglerOptions {
  /** Where `pnpm --filter @ae/api exec wrangler` runs (the repo root). */
  cwd: string;
  /** Overridable for tests. */
  run?: (args: string[], o: { interactive?: boolean }) => string;
}

const defaultRun =
  (cwd: string) =>
  (args: string[], o: { interactive?: boolean } = {}) =>
    execFileSync("pnpm", ["--filter", "@ae/api", "exec", "wrangler", ...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      // Interactive commands (d1 delete asks "ok to proceed?") get the person's terminal.
      stdio: o.interactive ? "inherit" : ["ignore", "pipe", "inherit"],
    }) ?? "";

/** The JSON wrangler prints with --json, without any warning lines before it. */
function parseJson<T>(out: string): T {
  const start = out.search(/[[{]/);
  if (start < 0) throw new Error(`wrangler printed no JSON: ${out.slice(0, 200)}`);
  return JSON.parse(out.slice(start)) as T;
}

export interface WranglerD1 extends RemoteD1 {
  info(): { file_size: number | null; num_tables: number | null };
}

export function wranglerD1(name: string, o: WranglerOptions): WranglerD1 {
  const run = o.run ?? defaultRun(o.cwd);
  return {
    name,
    async select<T>(sql: string, params: SqlValue[] = []) {
      assertReadOnly(sql);
      const out = run(
        ["d1", "execute", name, "--remote", "--json", "--command", inlineParams(sql, params)],
        {},
      );
      const r = parseJson<{ results?: T[] }[]>(out);
      return r[0]?.results ?? [];
    },
    async applyFile(path: string) {
      const out = run(["d1", "execute", name, "--remote", "--json", "--yes", "--file", path], {});
      // Rows written, when wrangler reports them (its JSON shape for file imports varies by version).
      let rowsWritten: number | null = null;
      try {
        const r = parseJson<unknown>(out);
        const found = JSON.stringify(r).match(/"rows_written":\s*(\d+)/);
        rowsWritten = found ? Number(found[1]) : null;
      } catch {
        const m = out.match(/rows written[^\d]*(\d[\d,]*)/i);
        rowsWritten = m?.[1] ? Number(m[1].replace(/,/g, "")) : null;
      }
      return { rowsWritten };
    },
    info() {
      try {
        const r = parseJson<Record<string, unknown>>(run(["d1", "info", name, "--json"], {}));
        return {
          file_size: typeof r.file_size === "number" ? r.file_size : null,
          num_tables: typeof r.num_tables === "number" ? r.num_tables : null,
        };
      } catch {
        return { file_size: null, num_tables: null };
      }
    },
  };
}

/**
 * The names of a Worker's secrets (`wrangler secret list`: names only, never values). Production's keys
 * are Worker secrets: wrangler.jsonc binds no Secrets Store secrets (the load script also refuses if it
 * ever names one of the keys).
 */
export function wranglerSecretNames(worker: string, o: WranglerOptions): KeyProbe {
  const run = o.run ?? defaultRun(o.cwd);
  return async () =>
    parseJson<{ name: string }[]>(
      run(["secret", "list", "--name", worker, "--format", "json"], {}),
    ).map((s) => s.name);
}

/** Creates a D1 database (the throwaway rehearsal one). */
export function wranglerCreate(name: string, o: WranglerOptions): void {
  (o.run ?? defaultRun(o.cwd))(["d1", "create", name], {});
}

/** Deletes a D1 database. Wrangler asks for confirmation on the person's terminal. */
export function wranglerDelete(name: string, o: WranglerOptions): void {
  (o.run ?? defaultRun(o.cwd))(["d1", "delete", name], { interactive: true });
}

/** Read-only over the Cloudflare REST API. `applyFile` always refuses. */
export function httpReadOnlyD1(o: {
  name: string;
  accountId: string;
  databaseId: string;
  /** Sent as a Bearer token; in a cloud session the proxy replaces it with the real one. */
  token: string;
  fetch?: typeof fetch;
}): RemoteD1 {
  const f = o.fetch ?? fetch;
  return {
    name: o.name,
    async select<T>(sql: string, params: SqlValue[] = []) {
      assertReadOnly(sql);
      const r = await f(
        `https://api.cloudflare.com/client/v4/accounts/${o.accountId}/d1/database/${o.databaseId}/query`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${o.token}`, "content-type": "application/json" },
          body: JSON.stringify({ sql, params }),
        },
      );
      const body = (await r.json()) as {
        success: boolean;
        errors?: { message: string }[];
        result?: { results: T[] }[];
      };
      if (!body.success)
        throw new Error(`D1 query failed: ${body.errors?.map((e) => e.message).join("; ")}`);
      return body.result?.[0]?.results ?? [];
    },
    async applyFile() {
      throw new Error("this connection is read-only");
    },
  };
}
