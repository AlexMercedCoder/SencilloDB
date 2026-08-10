import { existsSync } from "node:fs";
import { appendFile, open, readFile } from "node:fs/promises";
import { removeFile } from "./persistence/io.js";
import type { AofEffect, FsyncPolicy } from "./types.js";

/**
 * Append only log.
 *
 * Entries are *resolved effects* (`{op:"create", collection, index, doc}`), not
 * the instructions the caller passed in. Instructions can hold functions —
 * dynamic `index`, `sort`, `callback` — which `JSON.stringify` silently drops,
 * so logging them would reorganise data on replay. Effects are plain json by
 * construction.
 */
export class AofLog {
  #file: string;
  #fsync: FsyncPolicy;
  #lastSync = 0;

  constructor(file: string, fsync: FsyncPolicy = "everysec") {
    this.#file = file;
    this.#fsync = fsync;
  }

  get file(): string {
    return this.#file;
  }

  exists(): boolean {
    return existsSync(this.#file);
  }

  async append(effects: AofEffect[]): Promise<void> {
    if (effects.length === 0) return;
    const payload = effects.map((effect) => JSON.stringify(effect)).join("\n") + "\n";

    if (this.#shouldSync()) {
      const handle = await open(this.#file, "a");
      try {
        await handle.appendFile(payload);
        await handle.sync();
        this.#lastSync = Date.now();
      } finally {
        await handle.close();
      }
      return;
    }

    await appendFile(this.#file, payload);
  }

  #shouldSync(): boolean {
    if (this.#fsync === "always") return true;
    if (this.#fsync === "no") return false;
    return Date.now() - this.#lastSync >= 1000;
  }

  /** Reads the log, skipping (and reporting) any trailing torn line. */
  async read(): Promise<{ effects: AofEffect[]; skipped: string[] }> {
    if (!this.exists()) return { effects: [], skipped: [] };

    const content = await readFile(this.#file, "utf-8");
    const effects: AofEffect[] = [];
    const skipped: string[] = [];

    for (const line of content.split("\n")) {
      if (line.trim() === "") continue;
      try {
        effects.push(JSON.parse(line) as AofEffect);
      } catch {
        skipped.push(line);
      }
    }

    return { effects, skipped };
  }

  async truncate(): Promise<void> {
    await removeFile(this.#file);
    this.#lastSync = 0;
  }
}
