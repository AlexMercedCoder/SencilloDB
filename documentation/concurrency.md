# Concurrency and Crash Safety

## Within one process

Transactions are serialized by a mutex. Concurrent calls queue and run one at a time, so a read-modify-write inside a transaction cannot interleave with another transaction:

```javascript
await Promise.all([
  db.transaction((tx) =>
    tx.update({ collection: "stats", _id: 1, $inc: { hits: 1 } }),
  ),
  db.transaction((tx) =>
    tx.update({ collection: "stats", _id: 1, $inc: { hits: 1 } }),
  ),
]);
// hits increased by exactly 2
```

Because they queue, a slow transaction blocks everything behind it. Keep network calls and other long waits outside the callback.

## Across processes

The mutex is per process. Two Node processes pointing at the same store will clobber each other unless you turn on the advisory lock:

```javascript
const db = new SencilloDB({ file: "./app.json", lock: true });
```

With `lock: true`:

1. A transaction (and `compact`, and `import`) acquires a lock file before doing anything — `app.json.lock`, or `store.lock` inside the folder.
2. The in-memory cache is dropped on entry, so the transaction reads what the other process just wrote instead of trusting stale state.
3. The lock is released when the transaction finishes, successfully or not.

The holder refreshes the lock file while work is active. A lock whose heartbeat has not changed for `staleMs` is treated as abandoned and broken. Every acquisition has a random ownership token; release removes the file only when that token still matches, so an old holder cannot delete a successor's lock. If the lock cannot be acquired within `timeoutMs`, a `LockError` is thrown.

```javascript
new SencilloDB({
  file: "./app.json",
  lock: { staleMs: 30_000, timeoutMs: 10_000, retryMs: 25 },
});
```

The cost is real: dropping the cache on every transaction means re-reading from disk, which in single file mode is the whole store. Use it when more than one process genuinely writes; otherwise keep a single writer.

The lock is advisory. A process that opens the same store without `lock: true` ignores it.

## What is actually atomic

- **Store files** are written to a temp file and renamed into place. A crash mid-write leaves the previous file intact, never a truncated one.
- **A transaction** is atomic in memory: on failure, the cached state is discarded and reloaded from the last commit.
- **A multi-file commit is not atomic across files.** In folder or sharded mode a commit touching three collections writes three files in turn; a crash between them can leave one written and two not. Each individual file is still valid JSON. If you need all-or-nothing across collections, keep them in single file mode, or use `aof: true` where the whole commit is one append.
- **AOF appends** are flushed according to `appendfsync` — see [Append Only Log](./aof.md). With the default `"everysec"`, a power loss can cost up to a second of commits.
- **AOF transactions** are one checksummed record per commit. A torn final record is ignored with a warning; corruption before the tail aborts loading.

## Failure boundaries

| Failure                                          | Result                                                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| Transaction callback throws                      | No persistence; cache is discarded; `rollback` fires.                                      |
| Store write/AOF append fails                     | Transaction rejects and cache is discarded.                                                |
| Change listener throws                           | Commit stays successful; other listeners continue; a `warning` is emitted.                 |
| Process exits during an AOF append               | The complete record replays, or an incomplete final record is skipped.                     |
| Process exits during a multi-file non-AOF commit | Individual files remain valid, but the documented cross-file atomicity limitation applies. |

## Eviction and transactions

With `maxCacheSize` set, collections pushed out of the cache are written and dropped _after_ the commit, never during it. A transaction that overflows the cache and then fails leaves nothing on disk. See [LRU Cache](./lru_cache.md).

## Practical guidance

- One writer process is the simplest correct setup; readers can open the same store freely.
- Turn on `lock: true` the moment a second writer appears.
- Use `snapshot()` for backups rather than copying files while the process is running.
- SencilloDB is not built for network filesystems: `rename` atomicity and lock file semantics on NFS or SMB are not dependable.
