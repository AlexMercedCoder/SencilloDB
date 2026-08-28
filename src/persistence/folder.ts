import { existsSync, mkdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Collection, Database } from "../types.js";
import { decodeSegment, encodeSegment } from "../utils.js";
import type { StorageAdapter } from "./adapter.js";
import { readJson, removeFile, writeJson } from "./io.js";

/** One file per collection, loaded on demand. */
export class FolderAdapter implements StorageAdapter {
  readonly lazy: boolean = true;
  readonly sharded: boolean = false;
  readonly aofFile: string;
  readonly lockFile: string;

  protected folder: string;
  protected compression: boolean;

  constructor(folder: string, compression: boolean) {
    this.folder = folder;
    this.compression = compression;
    this.aofFile = join(folder, "log.aof");
    this.lockFile = join(folder, "store.lock");
  }

  init(): void {
    if (!existsSync(this.folder)) mkdirSync(this.folder, { recursive: true });
  }

  protected collectionFile(name: string): string {
    const fileName = this.compression
      ? `${encodeSegment(name)}.json.gz`
      : `${encodeSegment(name)}.json`;
    return join(this.folder, fileName);
  }

  async loadDatabase(): Promise<undefined> {
    return undefined;
  }

  async loadCollection(name: string): Promise<Collection | undefined> {
    const file = this.collectionFile(name);
    if (!existsSync(file)) return undefined;
    return (await readJson(file, this.compression)) as Collection;
  }

  async loadShard(
    _collection: string,
    _index: string,
  ): Promise<any[] | undefined> {
    return undefined;
  }

  async listCollections(): Promise<string[]> {
    if (!existsSync(this.folder)) return [];
    const suffix = this.compression ? ".json.gz" : ".json";
    const entries = await readdir(this.folder, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
      .map((entry) => decodeSegment(entry.name.slice(0, -suffix.length)));
  }

  async listShards(_collection: string): Promise<string[]> {
    return [];
  }

  async saveDatabase(
    db: Database,
    dirty: Set<string>,
    _dirtyShards: Map<string, Set<string>>,
  ): Promise<void> {
    for (const name of dirty) {
      const collection = db[name];
      if (collection) await this.saveCollection(name, collection);
    }
  }

  async saveCollection(
    name: string,
    collection: Collection,
    _dirtyShards?: Set<string>,
  ): Promise<void> {
    this.init();
    await writeJson(this.collectionFile(name), collection, this.compression);
  }

  async saveShard(
    _collection: string,
    _index: string,
    _data: any[],
  ): Promise<void> {
    /* no shards in plain folder mode */
  }

  async removeCollection(name: string): Promise<void> {
    await removeFile(this.collectionFile(name));
  }

  async removeShard(_collection: string, _index: string): Promise<void> {
    /* no shards in plain folder mode */
  }
}
