/**
 * Large bodies and archives (data layer plan, steps 1 and 3). R2 on Cloudflare (`FILES`), a folder
 * locally (`data/blobs`, see `@ae/storage/fs`), memory in tests. Runtime-neutral.
 *
 * Callers outside `packages/storage` never use this directly for row bodies: they go through
 * `bodies.ts`, which decides inline-or-blob. The run archive is the one direct user.
 */
export interface BlobStore {
  put(key: string, body: Uint8Array | string, meta?: { contentType?: string }): Promise<void>;
  /** null when there's no such object. */
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
  /** Every key (tests and leak audits only; not on R2, where listing is paged and not needed). */
  list?(): Promise<string[]>;
  /**
   * Departments step 3 (memory): writes only if the key doesn't exist yet, atomically (R2: a conditional
   * put with `If-None-Match: *`). True when written, false when the key was already there. Never
   * overwrites, which is what makes memory versions immutable.
   */
  create(key: string, body: string): Promise<boolean>;
  /** Departments step 3: every key under a prefix, in key order (R2 lists in pages; all pages read). */
  keysUnder(prefix: string): Promise<string[]>;
}

export function memoryBlobStore(): BlobStore & { keys(): string[]; list(): Promise<string[]> } {
  const m = new Map<string, Uint8Array>();
  return {
    async put(key, body) {
      m.set(key, typeof body === "string" ? new TextEncoder().encode(body) : body.slice());
    },
    async get(key) {
      return m.get(key)?.slice() ?? null;
    },
    async delete(key) {
      m.delete(key);
    },
    keys: () => [...m.keys()],
    list: async () => [...m.keys()],
    async create(key, body) {
      if (m.has(key)) return false;
      m.set(key, new TextEncoder().encode(body));
      return true;
    },
    keysUnder: async (prefix) => [...m.keys()].filter((k) => k.startsWith(prefix)).sort(),
  };
}

/** The R2 binding's shape, as far as we use it (so this file needs no Workers types). */
export interface R2Like {
  put(
    key: string,
    value: Uint8Array | string,
    o?: { httpMetadata?: { contentType?: string }; onlyIf?: Headers },
  ): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  delete(key: string): Promise<void>;
  list(o: { prefix: string; cursor?: string; limit?: number }): Promise<{
    objects: { key: string }[];
    truncated: boolean;
    cursor?: string;
  }>;
}

export function r2BlobStore(bucket: R2Like): BlobStore {
  return {
    async put(key, body, meta) {
      await bucket.put(
        key,
        body,
        meta?.contentType ? { httpMetadata: { contentType: meta.contentType } } : undefined,
      );
    },
    async get(key) {
      const o = await bucket.get(key);
      return o ? new Uint8Array(await o.arrayBuffer()) : null;
    },
    async delete(key) {
      await bucket.delete(key);
    },
    // R2 has no object versioning (PutBucketVersioning is unimplemented); a conditional put is atomic,
    // and returns null when the precondition fails (R2 Workers API reference, read 2026-12-16).
    async create(key, body) {
      const r = await bucket.put(key, body, {
        httpMetadata: { contentType: "application/json" },
        onlyIf: new Headers({ "If-None-Match": "*" }),
      });
      return r !== null;
    },
    async keysUnder(prefix) {
      const out: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await bucket.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
        out.push(...page.objects.map((o) => o.key));
        if (!page.truncated || !page.cursor) break;
        cursor = page.cursor;
      }
      return out.sort();
    },
  };
}
