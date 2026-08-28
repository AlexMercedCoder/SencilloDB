# Architecture

How the source is organised and why. For usage, start at the [readme](./readme.md).

## Module map

```
src/
  index.ts               public exports
  db.ts                  the SencilloDB class: transactions, CRUD, queries
  types.ts               shared interfaces and the AOF effect union
  errors.ts              the error hierarchy
  utils.ts               mutex, safe paths, JSON normalization, cloning, sorted-key helpers
  query.ts               filter matching, update operators, index hints
  indexes.ts             secondary index maintenance and lookups
  aof.ts                 the append only log
  cache.ts               LRU bookkeeping
  lock.ts                advisory cross process lock
  resource-manager.ts    schema validation, hooks, quickTx
  persistence/
    adapter.ts           the StorageAdapter interface and its factory
    io.ts                atomic native JSON/gzip read/write
    single-file.ts       whole store in one file
    folder.ts            one file per collection
    sharded.ts           one file per index bucket
```

Until v0.7.0 nearly all of this lived in one 1,187-line file. The split was not cosmetic: most of the bugs that version shipped with were _feature interaction_ bugs — sharding plus a cold shard, folder mode plus the append only log, eviction plus a rollback — and they were hard to see because the combinations were implicit. Behind an adapter interface each one is an explicit, testable object.

## The storage adapter

`db.ts` never branches on file layout. It asks an adapter:

```typescript
interface StorageAdapter {
  readonly lazy: boolean; // collections load on demand
  readonly sharded: boolean; // buckets live in their own files
  readonly aofFile: string;
  readonly lockFile: string;

  init(): void;
  loadDatabase(): Promise<Database | undefined>;
  loadCollection(name: string): Promise<Collection | undefined>;
  loadShard(collection: string, index: string): Promise<any[] | undefined>;
  listCollections(): Promise<string[]>;
  listShards(collection: string): Promise<string[]>;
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
```

`SingleFileAdapter` treats the store as one unit and ignores `dirty`. `FolderAdapter` is lazy and writes only changed collections. `ShardedAdapter` keeps metadata resident and writes only dirty shard payloads.

All file writes go through `persistence/io.ts`: JSON is normalized before mutation, written to a unique temporary file, fsynced, renamed, and followed by a best-effort directory fsync. The package has no runtime dependencies.

## Data model

A collection is a plain object: reserved `__`-prefixed metadata keys plus one array per index bucket.

| Key                   | Purpose                                                     |
| --------------------- | ----------------------------------------------------------- |
| `__stats`             | `inserted` (highest id handed out) and `total` (live count) |
| `__id_map`            | `_id` → bucket, so any document is one lookup away          |
| `__secondary_indexes` | field → `{ unique, values, order }`                         |
| `__ttls`              | field → lifetime in seconds                                 |

`__secondary_indexes` keeps a sorted `order` array beside the value map, which is what lets `$gt`/`$lt` binary-search instead of scanning. Stores written before v0.7.0 used a flat `{ value: ids }` map and are upgraded in place on load.

## Transaction lifecycle

```
transaction(cb)
  └─ mutex.runExclusive
       ├─ lock.acquire()                       (only with lock: true)
       ├─ ensureLoaded()                       load + replay the AOF once
       ├─ cb(tx)                               mutates the in-memory store
       ├─ commit:
       │    ├─ appendAOF() or saveDB()         durability boundary
       │    ├─ flushFileOps()                  queued obsolete-file cleanup
       │    ├─ flushEvictions()                deferred LRU writes
       │    └─ emitPending()                   isolated observers after durability
       └─ before durability, throw → rollback: drop cache, emit "rollback", rethrow
```

Three ordering decisions carry most of the weight:

- **Evictions are deferred to after the commit.** Writing an evicted-but-dirty collection mid transaction would put half of a transaction on disk that no rollback could take back.
- **File deletions are queued, not immediate.** A `dropCollection` in a transaction that later throws must not have already deleted the file.
- **Events are buffered and emitted after the commit.** Observer exceptions become warnings and cannot make durable data appear rolled back.

Rollback drops the whole in-memory cache rather than trying to undo surgically. It is the heavier option, and the only one that is correct in every mode at once.

## The append only log

Each v0.8 line is one checksummed transaction envelope containing resolved effects (`{op:"create", collection, index, doc}`), never the instructions the caller passed. A torn tail can be discarded as a unit; corruption before the tail aborts replay. Legacy v0.7 effect lines remain readable.

Effects are also idempotent: a `create` replaces any document with the same `_id`, a `destroy` on a missing id is a no-op. That is what makes it safe for an evicted collection to be written to disk while its effects are still in the log — replaying over an already-applied prefix cannot duplicate anything.

## Names in file paths

Collection and index names are user input that ends up in paths and cache keys. `encodeSegment` percent-encodes them, which leaves ordinary names untouched (so old stores keep working) while making `../`, path separators and the `::` cache key delimiter impossible to express. Adapters own encoding; `db.ts` deals only in logical names.

## Testing

- `test/sencillo.test.ts` — the original suite, kept as the compatibility check.
- `test/regressions.test.ts` — one test per bug fixed in 0.7.0, each failing against 0.6.0.
- `test/features.test.ts` — the new API surface, plus a randomised operation mix run across all nine mode combinations asserting that what is on disk after a reopen equals what was in memory before.
- `test/audit-enhancements.test.ts` — security, lock leases, event durability, AOF framing, schema patches, shard selectivity, typed collections and integrity operations.
- `bench/bench.js` — insert/read/update/reopen timings and on-disk size per mode.
