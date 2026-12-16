import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { BlobStore } from "./blobs.ts";

/** Node only. Blobs as files under one folder (locally `data/blobs`). Keys can't escape the folder. */
export function fsBlobStore(root: string): BlobStore {
  const base = resolve(root);
  const path = (key: string) => {
    const p = resolve(join(base, key));
    if (!p.startsWith(base + sep)) throw new Error(`blob key escapes the folder: ${key}`);
    return p;
  };
  return {
    async put(key, body) {
      const p = path(key);
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, body);
    },
    async get(key) {
      try {
        return new Uint8Array(await readFile(path(key)));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
    },
    async delete(key) {
      await rm(path(key), { force: true });
    },
    async create(key, body) {
      const p = path(key);
      await mkdir(dirname(p), { recursive: true });
      try {
        await writeFile(p, body, { flag: "wx" }); // fails if the file exists (atomic on one machine)
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw e;
      }
    },
    async keysUnder(prefix) {
      const out: string[] = [];
      const walk = async (dir: string) => {
        let entries: import("node:fs").Dirent[];
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
          throw e;
        }
        for (const e of entries) {
          const p = join(dir, e.name);
          if (e.isDirectory()) await walk(p);
          else
            out.push(
              p
                .slice(base.length + 1)
                .split(sep)
                .join("/"),
            );
        }
      };
      await walk(base);
      return out.filter((k) => k.startsWith(prefix)).sort();
    },
  };
}
