import { existsSync, mkdirSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Collection, Database } from "../types.js";
import { isMetaKey } from "../types.js";
import { decodeSegment, encodeSegment } from "../utils.js";
import { FolderAdapter } from "./folder.js";
import { readJson, removeFile, writeJson } from "./io.js";

const SHARD_PREFIX = "shard_";

/**
 * One directory per collection: `meta.json` holds the stats/id map/indexes and
 * every index bucket gets its own `shard_<index>.json` file.
 *
 * The meta file is deliberately never gzipped — it is small, read on every
 * collection open, and stores written by older versions expect plain json.
 */
export class ShardedAdapter extends FolderAdapter {
  override readonly sharded: boolean = true;

  #collectionDir(collection: string): string {
    return join(this.folder, encodeSegment(collection));
  }

  #metaFile(collection: string): string {
    return join(this.#collectionDir(collection), "meta.json");
  }

  #shardFile(collection: string, index: string, compressed: boolean): string {
    const suffix = compressed ? ".json.gz" : ".json";
    return join(
      this.#collectionDir(collection),
      `${SHARD_PREFIX}${encodeSegment(index)}${suffix}`,
    );
  }

  override async loadCollection(name: string): Promise<Collection | undefined> {
    const metaFile = this.#metaFile(name);
    if (!existsSync(metaFile)) return undefined;
    return (await readJson(metaFile, false)) as Collection;
  }

  override async loadShard(
    collection: string,
    index: string,
  ): Promise<any[] | undefined> {
    const file = this.#shardFile(collection, index, this.compression);
    if (!existsSync(file)) return undefined;
    return (await readJson(file, this.compression)) as any[];
  }

  override async listCollections(): Promise<string[]> {
    if (!existsSync(this.folder)) return [];
    const entries = await readdir(this.folder, { withFileTypes: true });
    const collections: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (existsSync(join(this.folder, entry.name, "meta.json"))) {
        collections.push(decodeSegment(entry.name));
      }
    }
    return collections;
  }

  override async listShards(collection: string): Promise<string[]> {
    const dir = this.#collectionDir(collection);
    if (!existsSync(dir)) return [];
    const suffix = this.compression ? ".json.gz" : ".json";
    const files = await readdir(dir);
    return files
      .filter((file) => file.startsWith(SHARD_PREFIX) && file.endsWith(suffix))
      .map((file) =>
        decodeSegment(file.slice(SHARD_PREFIX.length, -suffix.length)),
      );
  }

  override async saveDatabase(
    db: Database,
    dirty: Set<string>,
    dirtyShards: Map<string, Set<string>>,
  ): Promise<void> {
    for (const name of dirty) {
      const collection = db[name];
      if (collection)
        await this.saveCollection(
          name,
          collection,
          dirtyShards.get(name) ?? new Set(),
        );
    }
  }

  override async saveCollection(
    name: string,
    collection: Collection,
    dirtyShards?: Set<string>,
  ): Promise<void> {
    const dir = this.#collectionDir(name);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    await writeJson(
      this.#metaFile(name),
      {
        __stats: collection.__stats,
        __id_map: collection.__id_map,
        __secondary_indexes: collection.__secondary_indexes,
        __ttls: collection.__ttls,
      },
      false,
    );

    const shards =
      dirtyShards ??
      new Set(Object.keys(collection).filter((key) => !isMetaKey(key)));
    for (const key of shards) {
      if (isMetaKey(key)) continue;
      if (collection[key] !== undefined)
        await this.saveShard(name, key, collection[key] as any[]);
    }
  }

  override async saveShard(
    collection: string,
    index: string,
    data: any[],
  ): Promise<void> {
    const dir = this.#collectionDir(collection);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    await writeJson(
      this.#shardFile(collection, index, this.compression),
      data,
      this.compression,
    );
  }

  override async removeCollection(name: string): Promise<void> {
    const dir = this.#collectionDir(name);
    if (existsSync(dir)) await rm(dir, { recursive: true, force: true });
  }

  /** Removes both the plain and gzipped variants so no bucket can resurrect. */
  override async removeShard(collection: string, index: string): Promise<void> {
    await removeFile(this.#shardFile(collection, index, false));
    await removeFile(this.#shardFile(collection, index, true));
  }
}
