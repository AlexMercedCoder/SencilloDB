import type { Collection, Database, SencilloConfig } from "../types.js";
import { SingleFileAdapter } from "./single-file.js";
import { FolderAdapter } from "./folder.js";
import { ShardedAdapter } from "./sharded.js";

/**
 * Every persistence mode (single file, folder, sharded folder) implements the
 * same contract, so the database core never branches on layout again.
 */
export interface StorageAdapter {
  /** Collections are loaded on demand rather than all at once. */
  readonly lazy: boolean;
  /** Index buckets live in their own files. */
  readonly sharded: boolean;
  /** Where the append only log is kept. */
  readonly aofFile: string;
  /** Where the advisory lock file is kept. */
  readonly lockFile: string;

  init(): void;
  /** Whole store (single file mode). Lazy adapters return undefined. */
  loadDatabase(): Promise<Database | undefined>;
  loadCollection(name: string): Promise<Collection | undefined>;
  loadShard(collection: string, index: string): Promise<any[] | undefined>;
  listCollections(): Promise<string[]>;
  listShards(collection: string): Promise<string[]>;
  /** Persists everything a commit needs; `dirty` is meaningful for lazy adapters. */
  saveDatabase(
    db: Database,
    dirty: Set<string>,
    dirtyShards: Map<string, Set<string>>,
  ): Promise<void>;
  saveCollection(
    name: string,
    collection: Collection,
    dirtyShards?: Set<string>,
  ): Promise<void>;
  saveShard(collection: string, index: string, data: any[]): Promise<void>;
  removeCollection(name: string): Promise<void>;
  removeShard(collection: string, index: string): Promise<void>;
}

export const createAdapter = (config: SencilloConfig): StorageAdapter => {
  const compression = Boolean(config.compression);

  if (config.folder) {
    return config.sharding
      ? new ShardedAdapter(config.folder, compression)
      : new FolderAdapter(config.folder, compression);
  }

  return new SingleFileAdapter(
    config.file || "./sencillo.json",
    compression,
    config.loadHook,
    config.saveHook,
  );
};
