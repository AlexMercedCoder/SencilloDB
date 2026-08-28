# Persistence Modes

Every mode is exposed through the same API; only the file layout and what a commit rewrites change.

## Single file

```javascript
new SencilloDB({ file: "./app.json" });
```

The whole store is one JSON file. A commit rewrites all of it, atomically: the new contents go to `app.json.tmp` and are then renamed over `app.json`, so a crash leaves either the old file or the new one, never a half written one.

Read-only transactions skip the write entirely.

Best for stores that comfortably fit in memory and that you want to be able to open in an editor.

### Custom load and save

Single file mode can read and write somewhere else entirely:

```javascript
new SencilloDB({
  loadHook: async () => fetchJsonFromS3(),
  saveHook: async (json) => uploadJsonToS3(json),
});
```

## Folder

```javascript
new SencilloDB({ folder: "./data" });
```

One file per collection (`data/users.json`), loaded the first time it is touched and rewritten only when it changed. A store with fifty collections where a request touches two will read and write two files.

Collection names are percent-encoded before they reach the filesystem, so a name containing `/` or `..` is stored as an ordinary file inside the folder and can never escape it.

## Sharded

```javascript
new SencilloDB({ folder: "./data", sharding: true });
```

Folder mode plus one file per index bucket:

```
data/
  users/
    meta.json          stats, id map, secondary indexes, TTL rules
    shard_us.json
    shard_jp.json
```

`meta.json` is small and always read when the collection opens; bucket files load only when a query touches them. A query restricted with `index: "jp"` reads one shard; a query without one reads them all.

Pick bucket keys with reasonable cardinality — a handful to a few hundred. One bucket per document turns into one file per document.

Sharding requires `folder` and throws a `ValidationError` without it. See [Sharding](./sharding.md).

## Append only log

```javascript
new SencilloDB({ file: "./app.json", aof: true });
```

Commits append their effects to a log instead of rewriting the store, which makes writes cheap and roughly constant time regardless of store size. `compact()` folds the log back in. Works with every layout above. See [Append Only Log](./aof.md).

## Compression

Add `compression: true` to any mode to gzip the persisted files. See [Compression](./compression.md).

## Memory ceiling

Folder and sharded modes can cap how much stays resident:

```javascript
new SencilloDB({ folder: "./data", sharding: true, maxCacheSize: 20 });
```

See [LRU Cache](./lru_cache.md).

## Choosing

|                 | Single file         | Folder                       | Sharded                     |
| --------------- | ------------------- | ---------------------------- | --------------------------- |
| Files           | 1                   | 1 per collection             | 1 per bucket + metadata     |
| Startup cost    | reads everything    | reads nothing until used     | reads metadata on first use |
| Commit cost     | rewrites everything | rewrites touched collections | rewrites touched collection |
| Memory          | whole store         | touched collections          | touched buckets             |
| Easy to inspect | very                | yes                          | less so                     |

You can move between modes at any time with `export()` and `import()` — see [Backups and Migrations](./migrations-and-backups.md).

## Practical recommendations

- Start with **single file** for CLIs, tests, prototypes and small app state. It has the fewest moving parts and the clearest crash behaviour.
- Move to **folder mode** when collections have different access patterns and rewriting the whole store becomes wasteful.
- Move to **sharded mode** only when you have a natural bucket key and most reads can pass `index`. Without an index restriction, a sharded query still has to load every bucket.
- Add **AOF** when write frequency makes full rewrites expensive. Plan a compaction schedule because the log becomes part of the live store.
- Add **compression** for large mostly-read stores where smaller files matter more than CPU.
- Add **lock** when more than one process can write. Prefer one writer process when you control the architecture.

See [Use Cases and Limits](./use-cases-and-limits.md) for workload guidance.
