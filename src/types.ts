/**
 * Shared type definitions for SencilloDB.
 */

export type FsyncPolicy = "always" | "everysec" | "no";

export interface LockOptions {
  /** How long a lock file may sit untouched before it is considered abandoned. */
  staleMs?: number;
  /** How long to wait for a held lock before giving up. */
  timeoutMs?: number;
  /** Delay between acquisition attempts. */
  retryMs?: number;
}

export interface SencilloConfig {
  /** Single file mode: path of the json file. Defaults to "./sencillo.json". */
  file?: string;
  /** Folder mode: one file per collection, lazily loaded. */
  folder?: string;
  /** Custom loader (single file mode only). */
  loadHook?: () => Promise<string>;
  /** Custom writer (single file mode only). */
  saveHook?: (json: string) => Promise<void>;
  /** Append only file mode: writes are logged instead of rewriting the store. */
  aof?: boolean;
  /** How aggressively the AOF is flushed to disk. Defaults to "everysec". */
  appendfsync?: FsyncPolicy;
  /** gzip the persisted files. */
  compression?: boolean;
  /** Folder mode only: one file per index bucket. */
  sharding?: boolean;
  /** Maximum number of collections/shards kept in memory. 0 disables eviction. */
  maxCacheSize?: number;
  /** Return copies instead of live references. Defaults to true. */
  clone?: boolean;
  /** Advisory cross process lock file. */
  lock?: boolean | LockOptions;
  /** Emit internal warnings on the "warning" event instead of staying silent. */
  debug?: boolean;
}

export interface Populate {
  field: string;
  collection: string;
  targetField?: string;
}

export type IndexInstruction =
  | string
  | ((data: any) => string)
  | { current?: string; new: string | ((data: any) => string) };

export interface Filter {
  [field: string]: any;
}

export interface Instructions {
  collection?: string;
  index?: IndexInstruction;
  data?: any;
  _id?: number;
  callback?: (item: any) => boolean;
  filter?: Filter;
  sort?: (a: any, b: any) => number;
  populate?: Populate[];
  /** findMany/count: maximum number of documents returned. */
  limit?: number;
  /** findMany: number of documents skipped before collecting results. */
  skip?: number;
  /** update/updateMany: merge these fields into the existing document. */
  $set?: { [field: string]: any };
  /** update/updateMany: increment numeric fields. */
  $inc?: { [field: string]: number };
  /** update/updateMany: remove these fields. */
  $unset?: string[] | { [field: string]: any };
  /** update: create the document when nothing matches. */
  upsert?: boolean;
}

export interface EnsureIndexInstructions {
  collection: string;
  field: string;
  /** Reject documents that repeat an existing value for this field. */
  unique?: boolean;
}

export interface DropSecondaryIndexInstructions {
  collection: string;
  field: string;
}

export interface EnsureTTLInstructions {
  collection: string;
  /** Field holding the reference date (Date, ISO string or epoch millis). */
  field: string;
  /** Lifetime in seconds after the value in `field`. */
  seconds: number;
}

export interface Transaction {
  create: (instructions: Instructions) => Promise<any>;
  createMany: (instructions: Instructions) => Promise<any[]>;
  update: (instructions: Instructions) => Promise<any>;
  updateMany: (instructions: Instructions) => Promise<any[]>;
  destroy: (instructions: Instructions) => Promise<any>;
  destroyMany: (instructions: Instructions) => Promise<any[]>;
  find: (instructions: Instructions) => Promise<any>;
  findMany: (instructions: Instructions) => Promise<any[]>;
  count: (instructions: Instructions) => Promise<number>;
  dropCollection: (instructions: Instructions) => Promise<void>;
  dropIndex: (instructions: Instructions) => Promise<void>;
  rewriteCollection: (instructions: Instructions) => Promise<void>;
  ensureIndex: (instructions: EnsureIndexInstructions) => Promise<void>;
  dropSecondaryIndex: (instructions: DropSecondaryIndexInstructions) => Promise<void>;
  ensureTTL: (instructions: EnsureTTLInstructions) => Promise<void>;
}

export interface CollectionStats {
  inserted: number;
  total: number;
}

/** Secondary index, version 2: keeps a sorted key list so ranges can use it. */
export interface SecondaryIndex {
  __v: 2;
  unique: boolean;
  values: { [value: string]: number[] };
  order: string[];
}

export interface Collection {
  [bucket: string]: any;
  __stats: CollectionStats;
  __id_map: { [id: number]: string };
  __secondary_indexes?: { [field: string]: SecondaryIndex };
  __ttls?: { [field: string]: number };
}

export interface Database {
  [collection: string]: Collection;
}

export const META_KEYS = ["__stats", "__id_map", "__secondary_indexes", "__ttls"] as const;

export const isMetaKey = (key: string): boolean =>
  key === "__stats" || key === "__id_map" || key === "__secondary_indexes" || key === "__ttls";

/**
 * AOF entries record *resolved effects*, never raw instructions, so nothing that
 * cannot survive JSON.stringify (index functions, sort functions, callbacks) can
 * ever be lost between write and replay.
 */
export type AofEffect =
  | { op: "create"; collection: string; index: string; doc: any }
  | { op: "update"; collection: string; _id: number; index: string; doc: any }
  | { op: "destroy"; collection: string; _id: number }
  | { op: "dropCollection"; collection: string }
  | { op: "dropIndex"; collection: string; index: string }
  | { op: "replaceCollection"; collection: string; data: Collection }
  | { op: "ensureIndex"; collection: string; field: string; unique: boolean }
  | { op: "dropSecondaryIndex"; collection: string; field: string }
  | { op: "ensureTTL"; collection: string; field: string; seconds: number };

export interface Migration {
  version: number;
  name?: string;
  up: (tx: Transaction) => Promise<void> | void;
}

export interface ChangeEvent {
  collection: string;
  index?: string;
  _id?: number;
  doc?: any;
}
