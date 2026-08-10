/**
 * SencilloDB — a small json file backed object store with transactions.
 *
 * The implementation is split into focused modules:
 *   persistence/  single file, folder and sharded storage behind one interface
 *   indexes.ts    secondary index maintenance and lookups
 *   query.ts      filter matching and update operators
 *   aof.ts        the append only log
 *   cache.ts      LRU bookkeeping for lazily loaded data
 *   lock.ts       advisory cross process lock
 *   db.ts         the database itself
 */

export { SencilloDB } from "./db.js";
export { quickTx, createResourceManager } from "./resource-manager.js";
export type {
  FieldSchema,
  SchemaMap,
  Schema,
  ResourceHooks,
  ResourceManagerConfig,
  // aliases kept so existing imports keep resolving
  FieldSpec,
  SchemaV2,
  LegacySchema,
  ResourceSchema,
} from "./resource-manager.js";

export {
  SencilloDBError,
  CollectionNotFoundError,
  IndexNotFoundError,
  DocumentNotFoundError,
  ValidationError,
  DatabaseNotLoadedError,
  UniqueConstraintError,
  CorruptDataError,
  LockError,
} from "./errors.js";

export type {
  AofEffect,
  ChangeEvent,
  Collection,
  CollectionStats,
  Database,
  DropSecondaryIndexInstructions,
  EnsureIndexInstructions,
  EnsureTTLInstructions,
  Filter,
  FsyncPolicy,
  IndexInstruction,
  Instructions,
  LockOptions,
  Migration,
  Populate,
  SecondaryIndex,
  SencilloConfig,
  Transaction,
} from "./types.js";

export { match, matchesFilter } from "./query.js";
export { Mutex } from "./utils.js";
