import { open, readFile, stat, utimes } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { LockError, ValidationError } from "./errors.js";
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
  #token: string | undefined;
  #heartbeat: NodeJS.Timeout | undefined;

  constructor(file: string, options: LockOptions = {}) {
    this.#file = file;
    this.#options = { ...DEFAULTS, ...options };
    for (const [name, value] of Object.entries(this.#options)) {
      if (!Number.isFinite(value) || value <= 0)
        throw new ValidationError(`lock.${name} must be a positive number`);
    }
  }

  get held(): boolean {
    return this.#held;
  }

  async acquire(): Promise<void> {
    const deadline = Date.now() + this.#options.timeoutMs;

    for (;;) {
      try {
        const handle = await open(this.#file, "wx");
        const token = randomUUID();
        try {
          await handle.writeFile(
            JSON.stringify({
              pid: process.pid,
              host: hostname(),
              at: new Date().toISOString(),
              token,
            }),
          );
          await handle.sync();
        } finally {
          await handle.close();
        }
        this.#token = token;
        this.#held = true;
        this.#startHeartbeat();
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
      const holder = await this.holder();
      if (holder?.host === hostname() && this.#processAlive(holder.pid))
        return false;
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
    this.#stopHeartbeat();
    const holder = await this.holder();
    if (holder?.token === this.#token) await removeFile(this.#file);
    this.#token = undefined;
  }

  /** Who currently holds the lock, if anyone. Useful for diagnostics. */
  async holder(): Promise<
    { pid: number; host?: string; at: string; token?: string } | undefined
  > {
    try {
      return JSON.parse(await readFile(this.#file, "utf-8"));
    } catch {
      return undefined;
    }
  }

  #processAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  #startHeartbeat(): void {
    this.#stopHeartbeat();
    const interval = Math.max(1, Math.floor(this.#options.staleMs / 3));
    let updating = false;
    this.#heartbeat = setInterval(async () => {
      if (updating || !this.#held) return;
      updating = true;
      try {
        const holder = await this.holder();
        if (holder?.token !== this.#token) {
          this.#held = false;
          this.#stopHeartbeat();
          return;
        }
        const now = new Date();
        await utimes(this.#file, now, now);
      } catch {
        // Acquisition/release paths verify ownership; a missed heartbeat is retried.
      } finally {
        updating = false;
      }
    }, interval);
    this.#heartbeat.unref();
  }

  #stopHeartbeat(): void {
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
  }
}
