# SencilloDB Roadmap — Audit of August 10, 2026

## Overview

SencilloDB (v0.6.0) is a TypeScript/ESM, JSON-file-backed object store with a transaction API. The core is in good shape: 30 Jest tests pass, `tsc --noEmit` is clean, and the feature set has grown well beyond the original design — single-file and folder (lazy-load) persistence, sharding, gzip compression, an append-only file (AOF) mode, an LRU cache with eviction, secondary indexes, Mongo-style query operators, populate (relations), a mutex-serialized transaction layer, `quickTx`, and a schema-validating resource manager.

The weak spot is **feature interaction**: the newer subsystems (sharding, AOF, folder mode, LRU) work in isolation but break when combined. Four of the bugs below were confirmed with failing reproduction tests (marked **[confirmed by repro]**); the rest were verified by code reading. Almost all source lives in one 1,187-line file (`src/index.ts`), which is a big part of why these interactions slip through.

Note: `recommendations.md` and `recommendations1.md` in the repo root are stale — nearly everything they propose (AOF, secondary indexes, query operators) has since been implemented. This document supersedes them.

---

## Bugs

### Critical

**1. `update()` crashes on a lazily-unloaded shard** — `src/index.ts:659`
In sharding mode, `update()` resolves the bucket via `__id_map` (line 641) but never calls `#getShard()` before accessing `this.#db[collection][idx]`. If the shard isn't in memory (fresh instance, or evicted by the LRU), line 659 throws `TypeError: Cannot read properties of undefined (reading 'findIndex')`. **[confirmed by repro]**
_Fix:_ after resolving `idx` from the ID map, add `if (this.#sharding) await this.#getShard(collection, idx);` and throw `DocumentNotFoundError` if the bucket is still missing.

**2. `destroy()` has the identical crash** — `src/index.ts:762`
Same pattern as bug 1: ID-map lookup at line 744, then unguarded `findIndex` at line 762. Same fix.

**3. Folder mode + AOF: the log is written but never replayed — silent data loss** — `src/index.ts:128-130` and `src/index.ts:440-443`
`#loadDB()` early-returns for folder mode (line 130), but the AOF replay logic lives inside `#loadDB()` (lines 147-161). `transaction()` initializes folder mode with `this.#db = {}` (line 442) and never replays. So with `{ folder, aof: true }`, writes go only to `log.aof`, collection files are never written (AOF skips `#saveDB`, line 471-474), and a new instance sees an empty database. Worse, `compact()` (lines 416-433) deletes the AOF without having applied it — permanent data loss. **[confirmed by repro]**
_Fix:_ replay the AOF on first load in folder mode (e.g., in `transaction()`/`compact()` after `#db` init), or throw in the constructor when `folder` and `aof` are combined until it's supported.

**4. AOF serialization silently drops function-valued instructions** — `src/index.ts:412`
`#appendAOF` uses `JSON.stringify(o)`, which discards function properties. A `create`/`createMany` with `index: (item) => ...`, or a `rewriteCollection` with a `sort` function, is logged without them; on replay the documents land in the `"default"` bucket instead of their real index. Data is silently reorganized (and `find({ index })` fails). **[confirmed by repro]**
_Fix:_ log resolved effects instead of raw instructions — e.g., for creates, record the resolved bucket string and assigned `_id`; for `rewriteCollection`, either forbid it in AOF mode or snapshot the result. At minimum, throw a `ValidationError` when a non-serializable instruction is used with `aof: true`.

**5. `dropIndex()` in sharding mode leaves the shard file on disk — deleted data resurrects** — `src/index.ts:1017-1058`
`dropIndex` removes the bucket from memory only. The `shard_<index>.json(.gz)` file remains, and the scan-all paths in `find` (lines 854-866) and `findMany` (lines 935-947) rediscover it via `readdir` and reload the "deleted" documents. **[confirmed by repro]**
_Fix:_ in sharding mode, `unlink` the shard file (both `.json` and `.json.gz` variants) inside `dropIndex`. The same cleanup is needed in `rewriteCollection` (see bug 6).

### High

**6. `rewriteCollection()` destroys secondary indexes and leaks stale shard files** — `src/index.ts:1076`
The collection is reset to `{ __stats, __id_map }`, wiping `__secondary_indexes`. Since `create` only maintains indexes that already exist, all secondary indexes are silently gone after a rewrite and are never rebuilt (`ensureIndex` won't rebuild either, because the field entry must be missing for it to repopulate — it is, so a manual re-`ensureIndex` works, but nothing tells the user). In sharding mode, buckets that no longer exist after the rewrite also leave stale `shard_*.json` files that resurrect via the scan-all path (same mechanism as bug 5).
_Fix:_ capture `Object.keys(__secondary_indexes)` before the reset, rebuild each after `createMany`; in sharding mode, delete shard files not present in the rewritten collection.

**7. LRU eviction mid-transaction breaks atomicity** — `src/index.ts:242-284`
`#evict()` calls `#saveShard`/`#saveCollection`, persisting a _dirty, uncommitted_ collection to disk in the middle of a transaction. If the transaction later throws, the rollback (lines 480-490) drops in-memory state but cannot undo the eviction write — the file now contains half a transaction. This contradicts the README's "ACID Transactions" claim whenever `maxCacheSize > 0`.
_Fix:_ queue eviction candidates during a transaction and run evictions after commit (in `transaction()` right after `#saveDB`/`#appendAOF`), or refuse to evict collections currently in `#dirtyCollections` and evict the next-oldest clean entry instead.

**8. `update()` with missing `data` silently erases the document** — `src/index.ts:666`
`const newItem = { ...data, _id }` with `data === undefined` produces `{ _id }`, replacing the document with an empty shell. `create` validates `data` (line 569); `update` doesn't.
_Fix:_ at the top of `update`, `if (!data) throw new ValidationError("UPDATE ERROR: no data given");`

**9. Compression write promises never reject — potential permanent hang** — `src/index.ts:304-307, 348-351, 368-371, 398-401`
All four gzip write sites only attach an `error` handler to the final `writeStream`. An error in `bfj.streamify` or the gzip transform never propagates, so the `await new Promise(...)` hangs forever, holding the mutex and freezing every future transaction.
_Fix:_ replace the manual `.pipe()` chains with `pipeline` from `node:stream/promises` — it wires error propagation across all stages and returns a promise. This also lets you collapse the four near-identical blocks into one `#writeCompressed(path, data)` helper.

### Medium

**10. Misplaced try/catch in `#loadDB` — friendly corrupt-JSON message is dead code, and a string is thrown** — `src/index.ts:132-164`
Parsing (`JSON.parse`/`bfj.read`/`bfj.parse`, lines 132-141) happens _before_ the `try` block at line 144, so a corrupt file surfaces as a raw bfj/JSON error and the "file exists and doesn't contain valid json" message at line 163 can never fire for its intended case. Additionally, line 163 throws a bare string (no stack, breaks `instanceof Error` handling).
_Fix:_ move the parse calls inside the `try`, and `throw new SencilloDBError(...)` instead of a string.

**11. Secondary-index fast path ignores the `index` (bucket) restriction** — `src/index.ts:803-841` (find), `src/index.ts:894-926` (findMany)
When a query passes both `index: "bucketA"` and a filter on a secondarily-indexed field, the fast path returns matches from _any_ bucket, whereas the non-indexed path (lines 845-851 / 929-932) correctly restricts to the named bucket. Same query, different results depending on whether an index exists.
_Fix:_ in the fast path, after resolving the doc's bucket from `__id_map`, skip docs whose bucket doesn't match the requested `index`.

**12. Resource manager `validate()` throws `TypeError` on `null` values** — `src/index.ts:1155`
`obj[property[0]].constructor` throws `TypeError: Cannot read properties of null` when a schema field is present but `null` (or `undefined` with the key present). Callers catching `ValidationError` will miss it.
_Fix:_ check `obj[property[0]] == null` first and throw a `ValidationError` for it.

**13. Resource manager checks the nonexistent operation `"delete"`** — `src/index.ts:1178`
The list `["delete", "update", "find", "findMany", "dropIndex"]` uses `"delete"`, but the actual operation is `"destroy"`. As a result, `execute("destroy", {...})` keeps the manager's create-oriented index function in the instructions (harmless today only because `destroy` ignores `index`, but it's a landmine).
_Fix:_ replace `"delete"` with `"destroy"`.

**14. Collection/index names are used unsanitized in file paths** — `src/index.ts:185-186, 213-214, 296, 339-340, 1008`
A collection named `../foo` or an index containing `/` escapes the data folder (path traversal) or produces invalid filenames. The LRU key delimiter `::` (lines 207, 252-253) also collides with names containing `::`, corrupting eviction bookkeeping.
_Fix:_ validate names against a safe pattern (e.g., `/^[A-Za-z0-9_-]+$/`) or `encodeURIComponent` them for file paths and LRU keys.

### Low

**15. Examples are all broken** — `examples/example.js:1` (and example2-5)
They import `"../index.js"`, which no longer exists since the TypeScript migration (source is `src/index.ts`, build output `dist/index.js`).
_Fix:_ update imports to `"../dist/index.js"` (and add a note to run `npm run build` first), or convert examples to import the package name.

**16. `types/types.d.ts` is stale and syntactically invalid** — `types/types.d.ts:2,6`
`{ [key: any]: any }` is not valid TS (index signature keys can't be `any`), and the whole file describes the pre-TypeScript API (no `aof`, `folder`, `filter`, `populate`, `ensureIndex`). `package.json` correctly points `types` at `dist/index.d.ts`, so this file is dead weight that will confuse contributors.
_Fix:_ delete `types/types.d.ts`.

**17. `console.log(error)` in the transaction rollback path** — `src/index.ts:481`
A library shouldn't write to stdout; the error is re-thrown anyway, so this double-reports.
_Fix:_ remove it (or gate behind an opt-in `debug` config flag).

**18. Dead code: empty `if` in the constructor** — `src/index.ts:92-94`
The config-validation `if` has an empty body and a comment. Either enforce the intended rule or delete the block.

---

## Recommended Improvements

### Code structure

- **Split `src/index.ts` (1,187 lines) into modules**: `persistence/` (single-file, folder, sharded adapters behind one interface), `indexes.ts` (secondary-index maintenance — the add/remove/update logic is currently duplicated across `create`/`update`/`destroy`/`dropIndex`), `transaction.ts`, `resource-manager.ts`. Most bugs above are feature-interaction bugs; a storage-adapter interface makes each combination explicit and testable.
- **Deduplicate the gzip write logic** (four copies) and the shard-directory scan logic (three copies: `find`, `findMany`, `#populate`) into private helpers.
- **Remove the `@ts-ignore`s** (`src/index.ts:4, 154, 1122`): write a minimal `bfj.d.ts` declaration file for the untyped dependency; replace the `this[op]` dynamic dispatch in AOF replay with an explicit `switch` or a typed method map.
- **Return defensive copies**: `find`/`findMany`/`create`/`update` return live references into the in-memory store; mutating a returned doc outside a transaction silently corrupts state and desynchronizes secondary indexes. Use `structuredClone` on return values (or document the hazard prominently).

### Testing

- Add tests for the combinations that broke: sharding + `update`/`destroy` on cold shards, folder + AOF restart, AOF with function indexes, `dropIndex`/`rewriteCollection` under sharding, transaction rollback (single-file _and_ folder), LRU eviction during a failing transaction, `update` with the `{current, new}` index-swap form, `populate` with a custom `targetField`, and resource-manager `destroy`.
- Add a GitHub Actions workflow running `npm run build` + `npm test` on Node 18/20/22.
- Consider property-based or randomized-operation tests that assert on-disk state after reopen equals in-memory state before close — this class of test catches every persistence bug found here.

### Docs & DX

- **README is out of date**: it doesn't mention `filter` operators, `populate`, `compression`, `sharding`, `maxCacheSize`, or `ensureIndex` in the constructor/instructions sections (the "All properties are optional" list stops at `saveHook`, line 115-120); `collect` should be `collection` (readme.md:150); the default sort is described as `x._id - y.id` (readme.md:172, typo). The `documentation/` folder is good — make the README a short pitch that links into it.
- **Repo hygiene**: add a `.gitignore` (`node_modules/`, `dist/`, `*.aof`, `test_db*`, `app*.json`); delete the stale `recommendations.md`, `recommendations1.md`, `scratch.js` (contains only a broken `Date.toString()` line), `test_bfj_compression.ts`, and the committed example output `app.json`.
- **package.json**: add an `exports` map (`"." : { "types": ..., "import": ... }`), `"engines"`, keywords, and a `LICENSE` file matching the declared ISC license. Consider `"sideEffects": false`.
- Document crash-safety semantics honestly: writes are atomic via temp-file + rename, but AOF appends are not fsynced and the mutex only serializes within one process (see multi-process locking under New Features).

### Performance

- `findMany` concatenates via `results = [...results, ...bucket.filter(...)]` (`src/index.ts:953`) — O(n²) across buckets; use `results.push(...filtered)` or collect and `flat()`.
- The `update`/`destroy` fallback scan (when `__id_map` misses) re-`find`s the bucket then `findIndex`es it again — do a single pass.
- In AOF mode, consider batching/fsync policy options (`appendfsync`-style: always / everysec / no) like Redis.

---

## Recommended New Features

1. **`updateMany` / `destroyMany` by filter** — currently only single-doc, by `_id`. A filter-driven bulk update (with `$set`-style partial patches instead of full replacement) is the most common missing operation.
2. **Partial updates (`$set` semantics) and `upsert`** — full-document replacement on `update` is error-prone (see bug 8); `{ $set: { age: 38 } }` plus an `upsert: true` flag would round out the CRUD story.
3. **`count` and pagination** — `count(instructions)`, plus `limit`/`skip` on `findMany` so callers don't materialize whole collections.
4. **Unique constraints** — `ensureIndex({ field, unique: true })` that rejects duplicate inserts; trivially cheap given the secondary-index structure already maps value → ids.
5. **Range queries against secondary indexes** — indexes are equality-only today; keeping the value keys in a sorted array (or B-tree) would let `$gt`/`$lt` filters use them instead of full scans.
6. **Multi-process file locking** — the mutex is per-process; two Node processes on the same file will clobber each other. An advisory lockfile (e.g., `proper-lockfile`) or documented single-writer constraint would prevent silent corruption.
7. **Change events / hooks** — an `EventEmitter` (`db.on("create", ...)`) or per-resource-manager lifecycle hooks (beforeCreate/afterUpdate) enables cache invalidation, audit logs, and reactive UIs cheaply.
8. **Backup/export API** — `db.export()` / `db.import(json)` and a `snapshot(path)` that works across all persistence modes (folder/sharded data currently has no one-call export).
9. **TTL / document expiration** — `ensureTTL({ collection, field, seconds })` with lazy expiry on read plus cleanup during `compact()`.
10. **Schema v2 for the resource manager** — optional fields, defaults, nested object/array element validation, and custom validator functions; the current `[name, Constructor]` pairs can't express optionality (and crash on `null`, bug 12).
11. **Migrations helper** — versioned migration functions run inside a transaction on open (`db.migrate([{version, up}])`), a natural companion to `rewriteCollection`.
12. **Benchmark suite** — a `bench/` script comparing single-file vs folder vs sharded vs AOF across dataset sizes would validate the performance claims in `documentation/` and catch regressions.
