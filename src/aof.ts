import { existsSync } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { CorruptDataError } from "./errors.js";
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
    const body = JSON.stringify({ v: 2, tx: randomUUID(), effects });
    const checksum = createHash("sha256").update(body).digest("hex");
    const payload = JSON.stringify({ body, checksum }) + "\n";

    const handle = await open(this.#file, "a");
    try {
      await handle.appendFile(payload);
      if (this.#shouldSync()) {
        await handle.sync();
        this.#lastSync = Date.now();
      }
    } finally {
      await handle.close();
    }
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

    const lines = content.split("\n");
    const lastNonEmpty = lines.reduce(
      (last, line, index) => (line.trim() === "" ? last : index),
      -1,
    );
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      if (line.trim() === "") continue;
      try {
        const parsed = JSON.parse(line) as
          AofEffect | { body: string; checksum: string };
        if (
          parsed &&
          typeof parsed === "object" &&
          "body" in parsed &&
          "checksum" in parsed
        ) {
          const actual = createHash("sha256").update(parsed.body).digest("hex");
          if (actual !== parsed.checksum) throw new Error("checksum mismatch");
          const record = JSON.parse(parsed.body) as {
            v: number;
            effects: AofEffect[];
          };
          if (record.v !== 2 || !Array.isArray(record.effects))
            throw new Error("invalid transaction record");
          effects.push(...record.effects);
        } else {
          // Backward-compatible replay of v0.7 one-effect-per-line logs.
          effects.push(parsed as AofEffect);
        }
      } catch (error) {
        if (index === lastNonEmpty) {
          skipped.push(line);
          continue;
        }
        throw new CorruptDataError(this.#file, error);
      }
    }

    return { effects, skipped };
  }

  async truncate(): Promise<void> {
    await removeFile(this.#file);
    this.#lastSync = 0;
  }

  async size(): Promise<number> {
    try {
      return (await stat(this.#file)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  }
}
