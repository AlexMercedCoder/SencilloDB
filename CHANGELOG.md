# Changelog

## 0.8.0 — 2026-08-28

Audit hardening, performance work, typed UX, operational diagnostics and release automation.

### Breaking

- Documents are normalized to the durable JSON model before mutation. Dates become ISO strings; circular references, bigint, functions, symbols, `undefined`, non-finite numbers, top-level arrays and prototype-control keys are rejected with `ValidationError`.
- Unknown query operators and invalid regular expressions now throw instead of silently failing to match.
- AOF writes use one checksummed transaction envelope per commit. v0.7 logs remain readable, but v0.8 log records are not understood by older versions.
- Synchronous change-listener exceptions no longer reject a transaction after its persistence has succeeded. They emit `warning` and other listeners continue.
- The `bfj` runtime dependency was removed. Individual JSON files or shards must fit comfortably in memory during parse/stringify.

### Fixed and hardened

- Blocked prototype pollution through `$set`, `$inc`, `$unset`, filters, schemas and imported JSON paths.
- Added lock ownership tokens, heartbeats and owner-checked release so a long transaction cannot lose its lock or delete a successor's lock.
- Resource managers validate the final document after operator updates, inside the transaction, so invalid patches roll back.
- Mid-log AOF corruption now throws `CorruptDataError`; only an incomplete final record is recoverable.
- Persistence completes before obsolete-file cleanup, and AOF maintenance after its durability boundary cannot turn a committed write into a rejection.
- File writes use unique temporary names, fsync file contents, rename atomically and attempt a directory fsync.
- Configuration and pagination values receive explicit validation.

### Performance

- Sharded stores track dirty buckets separately and rewrite only affected shard files.
- Sharded collection metadata no longer competes with shard payloads in the LRU cache.
- `_id` reads use `__id_map` directly.
- `count()` no longer materializes matching documents and returns `__stats.total` for unrestricted, non-TTL counts.
- Populate reuses related lookups within a result set and uses a secondary index when available.
- Native persistence removes the previous parser dependency overhead.

### Added

- Generic `SencilloDB<AppSchema>` and transaction-safe `db.collection("name")` handles.
- Cursor `page()` and async-iterable `stream()` collection methods.
- `stats()`, `explain()`, `validate()` and transactional `repair()` operations.
- Optional AOF `autoCompact: { maxBytes?, maxEffects? }` thresholds.
- JSON value normalization and explicit stored-value documentation.
- Security/failure regression tests, shard-write-selectivity tests and typed-API tests (102 tests total).
- ESLint, Prettier, coverage thresholds, production audit, package dry-run, Dependabot and expanded CI gates.
- `SECURITY.md`, `CONTRIBUTING.md` and a release checklist.

### Packaging

- Version set to 0.8.0 and all linked documentation, architecture and changelog files are included in the package.
- Production dependency audit reports zero vulnerabilities and the package has zero runtime dependencies.

## 0.7.0 — 2026-08-10

The August 10 audit, implemented: every bug fixed, the source split into modules, and the twelve features the roadmap asked for.

### Breaking

- **Returned documents are copies.** `find`, `findMany`, `create` and `update` used to hand back live references into the in-memory store; mutating one silently corrupted state and desynchronised indexes. Pass `clone: false` to restore the old behaviour.
- **`sharding` without `folder`** now throws a `ValidationError` instead of a bare `Error`. Passing `file` and `folder` together, or hooks together with `folder`, is likewise rejected.
- **Corrupt files** throw `CorruptDataError` (an `Error` subclass) instead of a bare string.
- **`types/types.d.ts` was deleted.** It was stale and not valid TypeScript; `package.json` has always pointed at `dist/index.d.ts`.
- Stores written by 0.6.x are read and upgraded in place. Stores written by 0.7.0 are not readable by 0.6.x, because secondary indexes gained a sorted key list.

### Fixed

1. `update()` no longer crashes on a document in a shard that is not loaded (`TypeError: … reading 'findIndex'`).
2. `destroy()` had the same crash; also fixed.
3. Folder mode with `aof: true` wrote a log it never replayed — a fresh instance saw an empty store, and `compact()` deleted the log without applying it. The log is now replayed on load in every mode.
4. The log recorded raw instructions, so `JSON.stringify` dropped function-valued `index` and `sort` and a replay reorganised the data. It now records resolved effects, which are plain JSON by construction and idempotent on replay.
5. `dropIndex()` under sharding left the shard file on disk, and the next full scan resurrected the deleted documents. The file is removed.
6. `rewriteCollection()` wiped secondary indexes and leaked stale shard files. Indexes and TTL rules are preserved and rebuilt; orphaned shard files are removed.
7. LRU eviction could write a dirty, uncommitted collection to disk mid transaction, which a rollback could not undo. Evictions are queued and applied after the commit.
8. `update()` with no `data` replaced the document with `{ _id }`. It now throws a `ValidationError`.
9. The four gzip write paths only handled errors on the final stream, so a failure earlier in the chain left the promise pending forever and held the mutex. All writes go through one `pipeline`-based helper; reads reject on a corrupt archive instead of hanging.
10. `#loadDB` parsed outside its own `try`, making the friendly corrupt-file message unreachable, and threw a string. Parsing is inside the guard and throws `CorruptDataError`.
11. The secondary index fast path ignored an explicit `index`, so the same query answered differently depending on whether an index existed. The bucket restriction is honoured on both paths.
12. Resource manager `validate()` threw a `TypeError` on a `null` value. It throws `ValidationError`.
13. The resource manager checked for a `"delete"` operation that does not exist; the operation is `"destroy"`.
14. Collection and index names went into file paths unsanitised (`../foo` escaped the store folder) and the `::` cache key delimiter collided with names containing it. Names are percent-encoded for paths and cache keys.
15. The examples imported `../index.js`, which has not existed since the TypeScript migration.
16. `types/types.d.ts` was stale and syntactically invalid — removed.
17. `console.log(error)` in the rollback path is gone; recoverable problems are reported on the `warning` event.
18. Removed the empty `if` block in the constructor and replaced it with real config validation.

### Added

- **`updateMany` / `destroyMany`** by filter.
- **Partial updates** with `$set`, `$inc` and `$unset` (dot paths supported), plus **`upsert`** on `update`.
- **`count`**, and **`limit`/`skip`** on `findMany`.
- **Unique constraints**: `ensureIndex({ collection, field, unique: true })`, checked before any mutation.
- **Range queries against secondary indexes** — indexes keep a sorted key list, so `$gt`/`$gte`/`$lt`/`$lte` and `$in` use the index instead of scanning. Numeric keys sort numerically.
- **Multi-process locking**: `lock: true` (or `{ staleMs, timeoutMs, retryMs }`) takes an advisory lock file and re-reads the store on entry, with stale lock recovery.
- **Change events**: `SencilloDB` extends `EventEmitter` and emits `create`, `update`, `destroy`, `dropCollection`, `dropIndex`, `rewriteCollection`, `ensureIndex`, `dropSecondaryIndex`, `ensureTTL`, `expire`, `commit`, `rollback` and `warning` — buffered during the transaction and emitted after it commits.
- **Backup and transfer**: `export()`, `import(data, { merge })` and `snapshot(path)`, all mode-independent, so moving between single file, folder and sharded layouts is a two-liner.
- **TTL**: `ensureTTL({ collection, field, seconds })` with lazy expiry on reads and a purge during `compact()`.
- **Schema v2** for the resource manager: optional fields, defaults, `enum`, `nullable`, array element specs, nested shapes and custom validators; plus `errors()`, `withDefaults()` and typed shorthands. The original `[name, Constructor]` pair form still works.
- **Migrations**: `db.migrate([{ version, name, up }])`, each in its own transaction, recorded in `__migrations`.
- **`appendfsync`** policy for the log: `"always" | "everysec" | "no"`.
- **`dropSecondaryIndex`**, **`close()`**, and `$exists` / `$and` / `$or` / `$nor` / `$not` query operators with dot-path field access.
- **`bench/bench.js`** comparing every persistence mode across dataset sizes (`npm run bench`).
- **CI** on Node 18/20/22, a `LICENSE` file, a `.gitignore`, an `exports` map, `engines` and keywords.

### Changed

- `src/index.ts` (1,187 lines) is now twelve focused modules behind a `StorageAdapter` interface — see [architecture.md](./architecture.md).
- Read-only transactions no longer rewrite the store. A point read in single file mode went from ~85 ms to ~0.8 ms on a 1,000 document store.
- `findMany` accumulates with `push` instead of rebuilding the array per bucket (was quadratic across buckets), and the `update`/`destroy` fallback scan is a single pass.
- All three copies of the shard-directory scan and all four copies of the gzip write are single helpers.
- The `@ts-ignore`s are gone: `bfj` has an ambient declaration and the log replay dispatches through a typed switch.
- Single file mode creates missing parent folders.
- Documentation rewritten: the readme is a short pitch that links into `documentation/`, which gained pages on indexes, persistence modes, the append only log, schemas, events, backups/migrations and concurrency.

### Tests

93 tests, up from 30: the original suite unchanged as a compatibility check, one regression test per bug above, and coverage for the new API including a randomised operation mix run across all nine mode combinations that asserts on-disk state after a reopen equals in-memory state before.

## 0.6.0

LRU cache, gzip compression, stream processing, sharding.
