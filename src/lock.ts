import { open, readFile, stat } from "node:fs/promises";
import { LockError } from "./errors.js";
import { removeFile } from "./persistence/io.js";
import { sleep } from "./utils.js";
import type { LockOptions } from "./types.js";

const DEFAULTS: Required<LockOptions> = {
  staleMs: 30_000,
  timeoutMs: 10_000,
  retryMs: 25,
};

/**
 * Advisory cross process lock. The in-process mutex only serialises one Node
 * process; with `lock: true` a second process writing the same store waits here
 * instead of clobbering the first one.
 *
 * Exclusive create (`wx`) is the atomic primitive. A lock whose file has not
 * been touched for `staleMs` is treated as abandoned (the holder crashed) and
 * broken.
 */
export class FileLock {
  #file: string;
  #options: Required<LockOptions>;
  #held = false;

  constructor(file: string, options: LockOptions = {}) {
    this.#file = file;
    this.#options = { ...DEFAULTS, ...options };
  }

  get held(): boolean {
    return this.#held;
  }

  async acquire(): Promise<void> {
    const deadline = Date.now() + this.#options.timeoutMs;

    for (;;) {
      try {
        const handle = await open(this.#file, "wx");
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
        } finally {
          await handle.close();
        }
        this.#held = true;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (await this.#breakIfStale()) continue;
        if (Date.now() >= deadline) throw new LockError(this.#file);
        await sleep(this.#options.retryMs);
      }
    }
  }

  async #breakIfStale(): Promise<boolean> {
    try {
      const stats = await stat(this.#file);
      if (Date.now() - stats.mtimeMs < this.#options.staleMs) return false;
      await removeFile(this.#file);
      return true;
    } catch (error) {
      // Gone between the failed create and the stat: retry immediately.
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  async release(): Promise<void> {
    if (!this.#held) return;
    this.#held = false;
    await removeFile(this.#file);
  }

  /** Who currently holds the lock, if anyone. Useful for diagnostics. */
  async holder(): Promise<{ pid: number; at: string } | undefined> {
    try {
      return JSON.parse(await readFile(this.#file, "utf-8"));
    } catch {
      return undefined;
    }
  }
}
