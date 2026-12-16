import type { BlobStore } from "./blobs.ts";

/**
 * Departments step 3: department memory, versioned, in R2 (Archie, 2026-12-16: "Memory in R2 with
 * versioning"). R2 has no object versioning of its own, so versions are built here:
 *
 * - every write is a NEW object `memory/<path>/v/<000001>.json`, written create-only (an atomic
 *   conditional put on R2). Nothing is ever overwritten or deleted, so every version stays readable;
 * - the current version is the highest number under the path's prefix;
 * - two writers racing for the same number: one wins, the other takes the next number;
 * - rollback is a new version holding an earlier version's text (history only grows).
 *
 * Each version carries its provenance (who, when, which run and sources, labels), like the Vault
 * (rule 21). Domain rules (who may write what, budgets, PII) live in @ae/infra's memory.ts; this file
 * only stores and reads.
 */

export interface MemoryVersion {
  /** e.g. "outbound/lessons/2026-12-16-reply-price-ab12cd.md" (no leading "memory/"). */
  path: string;
  version: number;
  body: string;
  /** "archie", "archie (telegram)", "agent:<name>", "system". */
  author: string;
  at: string;
  /** The run that wrote it (dept run id), when one did. */
  run_id: string | null;
  /** What it rests on: decision ids, ledger rows, source ids. */
  sources: string[];
  /** "agent_written", "assumed", "synthetic", "redacted", "rollback". */
  labels: string[];
  note: string | null;
  sha256: string;
}

export type MemoryWrite = Omit<MemoryVersion, "path" | "version" | "sha256">;

export interface MemoryObjects {
  /** The newest version of a file, or null. */
  head(path: string): Promise<MemoryVersion | null>;
  get(path: string, version: number): Promise<MemoryVersion | null>;
  /** Version numbers of a file, oldest first. */
  versions(path: string): Promise<number[]>;
  /** Every file path under a folder prefix (e.g. "outbound/lessons/"), sorted. */
  paths(prefix: string): Promise<string[]>;
  /** Writes the next version. Never overwrites; returns the version written. */
  write(path: string, w: MemoryWrite): Promise<MemoryVersion>;
}

const PATH = /^[a-z][a-z0-9_]{1,30}\/(?:[a-z0-9_-]+\/)*[a-z0-9_.-]+\.md$/;
export const isMemoryPath = (p: string) => PATH.test(p) && !p.includes("..");

const keyOf = (path: string, v: number) => `memory/${path}/v/${String(v).padStart(6, "0")}.json`;
const VERSION = /\/v\/(\d{6})\.json$/;

async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function memoryObjects(blobs: BlobStore): MemoryObjects {
  const check = (path: string) => {
    if (!isMemoryPath(path)) throw new Error(`not a memory path: ${path}`);
  };
  const versions = async (path: string) => {
    check(path);
    const prefix = `memory/${path}/v/`;
    return (await blobs.keysUnder(prefix))
      .map((k) => Number(VERSION.exec(k)?.[1] ?? Number.NaN))
      .filter((n) => Number.isInteger(n) && n > 0)
      .sort((a, b) => a - b);
  };
  const get = async (path: string, v: number): Promise<MemoryVersion | null> => {
    check(path);
    const b = await blobs.get(keyOf(path, v));
    return b ? (JSON.parse(new TextDecoder().decode(b)) as MemoryVersion) : null;
  };
  return {
    versions,
    get,
    async head(path) {
      const vs = await versions(path);
      const last = vs.at(-1);
      return last ? get(path, last) : null;
    },
    async paths(prefix) {
      const keys = await blobs.keysUnder(`memory/${prefix}`);
      const out = new Set<string>();
      for (const k of keys) {
        const m = /^memory\/(.+)\/v\/\d{6}\.json$/.exec(k);
        if (m?.[1] && isMemoryPath(m[1])) out.add(m[1]);
      }
      return [...out].sort();
    },
    async write(path, w) {
      check(path);
      const sha = await sha256(w.body);
      let next = ((await versions(path)).at(-1) ?? 0) + 1;
      // A writer that loses the race for a number takes the next one.
      for (let attempt = 0; attempt < 5; attempt++, next++) {
        // Caller fields first: path, version and sha256 are always the store's own.
        const v: MemoryVersion = { ...w, path, version: next, sha256: sha };
        if (await blobs.create(keyOf(path, next), JSON.stringify(v))) return v;
      }
      throw new Error(`memory write lost the race five times: ${path}`);
    },
  };
}
