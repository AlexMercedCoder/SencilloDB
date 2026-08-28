# Use Cases and Limits

SencilloDB is an embedded document store for Node.js. It keeps your data in ordinary JSON files and gives you a transactional API over them: collections, queries, secondary indexes, TTL, migrations, backups and optional append only logging.

The sweet spot is "more disciplined than hand-editing a JSON file, much lighter than running a database server."

## Good use cases

| Use case                   | Why SencilloDB fits                                                                                                 | Starting config                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| CLI state                  | Installs with the package, stores data beside the project or in a user config folder, and can be inspected by hand. | `{ file: "./state.json" }`                                            |
| Desktop app data           | No daemon or network dependency; the app can snapshot, migrate and compact its own store.                           | `{ folder: "./data", aof: true }`                                     |
| Prototypes and demos       | Document-shaped API, migrations, indexes and queries without choosing infrastructure first.                         | `{ file: "./app.json" }`                                              |
| Small internal tools       | Works well with a single writer process and modest data sizes.                                                      | `{ folder: "./data", lock: true }` if more than one process may write |
| Test fixtures              | Real persistence behaviour without Docker, ports or global services.                                                | Use a temporary `file` or `folder` per test                           |
| Build tools and automation | Durable caches, logs, manifests and task state with simple backup/export paths.                                     | `{ folder: "./cache", aof: true }`                                    |

## Benefits in those cases

- **Simple deployment** — shipping a Node package and a writable path is enough.
- **Readable data** — the primary storage format is JSON, so debugging and manual recovery are approachable.
- **Transactional writes** — related changes commit together inside one process, and failed transactions roll back.
- **Practical querying** — filters, pagination, sorting, dot paths and secondary indexes cover common app state queries.
- **Mode-independent backups** — `export()`, `import()` and `snapshot()` work the same across single-file, folder and sharded layouts.
- **Growth path inside the library** — start with one file, move to folder mode, add AOF, add indexes, then shard hot collections when the shape justifies it.

## Use something else when

- Many users or processes need to write at high frequency.
- You need server-side access control, row-level permissions, replication or remote sync.
- Queries need joins, aggregations, full-text search, analytics or query planning across many fields.
- The database is too large to scan, export or back up comfortably as JSON.
- You require hard durability guarantees across several files after power loss.
- The data sits on NFS, SMB or another network filesystem where atomic rename and lock files are not dependable.

For those cases, SQLite, Postgres, MongoDB or a hosted database will usually be the better foundation.

## How to choose a storage mode

| If your store looks like this                        | Prefer                  | Why                                                                              |
| ---------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------- |
| Small, one app, easy to copy and inspect             | Single file             | One file is the simplest mental model and gives all-or-nothing file replacement. |
| Many collections, requests touch only a few          | Folder                  | Only touched collections load and save.                                          |
| One or two collections are much larger than the rest | Sharded folder          | Bucket files load on demand when reads include `index`.                          |
| Writes are frequent compared with store size         | Add `aof: true`         | Commits append effects instead of rewriting the store every time.                |
| More than one process can write                      | Add `lock: true`        | Transactions acquire an advisory lock and reload state before writing.           |
| Disk space matters more than CPU                     | Add `compression: true` | Persisted JSON files are gzipped.                                                |

You can move between layouts with `export()` and `import()`:

```javascript
const source = new SencilloDB({ file: "./app.json" });
const target = new SencilloDB({ folder: "./data", sharding: true });

await target.import(await source.export());
```

## Data size guidance

There is no fixed row-count limit, because performance depends on document size, storage mode, indexing and workload. A useful rule of thumb:

- Use **single file** while the whole store comfortably fits in memory and full rewrites are fast enough for your write rate.
- Use **folder mode** when separate collections have different access patterns.
- Use **sharded mode** when a collection has a natural bucket key, such as tenant, country, project, account or date partition.
- Use **secondary indexes** for fields you actually filter or range over often.
- Use **AOF** when appending a small change to a large store is more important than keeping the base JSON file current after every commit.

Measure with your documents, not synthetic row counts. `npm run bench` in the repository is a starting point for comparing persistence modes.

## Concurrency model

Inside one Node process, transactions are queued and run one at a time. That makes read-modify-write operations safe as long as every write goes through `db.transaction`.

Across processes, turn on `lock: true`. The lock is advisory: every writer must use it. It also has a cost because the instance reloads from disk before each locked transaction. If you have a web service, the simplest shape is one long-lived database instance inside one Node process.

See [Concurrency and Crash Safety](./concurrency.md) for the exact guarantees.

## Operational checklist

- Create secondary indexes before relying on uniqueness or fast lookup.
- Keep slow network calls outside transaction callbacks.
- Use `snapshot()` for backups instead of copying live store files.
- If `aof: true`, run `compact()` on a schedule or when the log grows past your threshold.
- If TTL collections churn quickly, run `compact()` periodically to remove expired documents from disk.
- Keep `clone: true` unless you have a measured reason to accept live references.

## A short decision test

SencilloDB is probably a good fit if you can say: "My app owns this local data, one writer is normal, JSON backups are acceptable, and I want deployment to stay simple."

It is probably the wrong fit if you can say: "This is shared production data with many concurrent writers, complex reporting needs, strict durability requirements and permissions enforced by the database."
