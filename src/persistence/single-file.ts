import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import zlib from "node:zlib";
import type { Collection, Database } from "../types.js";
import type { StorageAdapter } from "./adapter.js";
import { readJson, writeJson } from "./io.js";

/** The whole database lives in one json file (optionally gzipped). */
export class SingleFileAdapter implements StorageAdapter {
  readonly lazy: boolean = false;
  readonly sharded: boolean = false;
  readonly aofFile: string;
  readonly lockFile: string;

  #file: string;
  #compression: boolean;
  #loadHook?: () => Promise<string>;
  #saveHook?: (json: string) => Promise<void>;

  constructor(
    file: string,
    compression: boolean,
    loadHook?: () => Promise<string>,
    saveHook?: (json: string) => Promise<void>,
  ) {
    this.#file = file;
    this.#compression = compression;
    this.#loadHook = loadHook;
    this.#saveHook = saveHook;
    this.aofFile = `${file}.aof`;
    this.lockFile = `${file}.lock`;
  }

  init(): void {
    if (this.#loadHook || existsSync(this.#file)) return;
    const folder = dirname(this.#file);
    if (folder && !existsSync(folder)) mkdirSync(folder, { recursive: true });
    writeFileSync(this.#file, this.#compression ? zlib.gzipSync("{}") : "{}");
  }

  async loadDatabase(): Promise<Database> {
    if (this.#loadHook) return JSON.parse(await this.#loadHook()) as Database;
    return (await readJson(this.#file, this.#compression)) as Database;
  }

  async loadCollection(_name: string): Promise<Collection | undefined> {
    return undefined;
  }

  async loadShard(
    _collection: string,
    _index: string,
  ): Promise<any[] | undefined> {
    return undefined;
  }

  async listCollections(): Promise<string[]> {
    return [];
  }

  async listShards(_collection: string): Promise<string[]> {
    return [];
  }

  async saveDatabase(
    db: Database,
    _dirty?: Set<string>,
    _dirtyShards?: Map<string, Set<string>>,
  ): Promise<void> {
    if (this.#saveHook) {
      await this.#saveHook(JSON.stringify(db));
      return;
    }
    await writeJson(this.#file, db, this.#compression);
  }

  async saveCollection(
    _name: string,
    _collection: Collection,
    _dirtyShards?: Set<string>,
  ): Promise<void> {
    /* single file mode always writes the whole store */
  }

  async saveShard(
    _collection: string,
    _index: string,
    _data: any[],
  ): Promise<void> {
    /* no shards in single file mode */
  }

  async removeCollection(_name: string): Promise<void> {
    /* the collection disappears with the next full write */
  }

  async removeShard(_collection: string, _index: string): Promise<void> {
    /* no shards in single file mode */
  }
}
