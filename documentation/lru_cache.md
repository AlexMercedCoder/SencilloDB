# LRU Cache

Folder and sharded modes load data on demand and, by default, keep everything they have touched in memory. `maxCacheSize` puts a ceiling on that:

```javascript
const db = new SencilloDB({
  folder: "./data",
  sharding: true,
  maxCacheSize: 20, // at most 20 collections/shards resident
});
```

`0` (the default) means no limit.

## What counts as an entry

- In folder mode, one entry per loaded collection.
- In sharded mode, one entry per loaded collection _and_ one per loaded shard.

Every access moves an entry to the front. When the count goes over the limit, the least recently used entries are selected to leave.

## Eviction happens after the commit

Selected entries are not dropped immediately. They are queued and processed once the transaction commits:

1. If the collection has unsaved changes, it is written to disk.
2. It is removed from memory.

Doing this during a transaction would write a dirty, uncommitted collection to disk — and a later rollback could not take it back. Deferring keeps a failed transaction from leaving anything behind:

```javascript
const db = new SencilloDB({ folder: "./data", maxCacheSize: 1 });

await db
  .transaction(async (tx) => {
    await tx.create({ collection: "col1", data: { name: "uncommitted" } });
    await tx.create({ collection: "col2", data: { name: "also uncommitted" } }); // col1 is now over the limit
    throw new Error("boom");
  })
  .catch(() => {});

// neither col1.json nor col2.json exists
```

The trade-off is that a single transaction touching more collections than `maxCacheSize` holds them all until it finishes. The limit bounds steady-state memory, not the peak inside one transaction.

An entry queued for eviction that gets touched again before the commit stays resident.

## Choosing a size

Start from how much you are willing to hold: a collection or shard costs roughly its file size in memory, usually a bit more once parsed. A limit that is too low turns repeated access into repeated disk reads; a limit around your working set is right.

```javascript
// large sharded store, only a few buckets hot at a time
new SencilloDB({ folder: "./data", sharding: true, maxCacheSize: 10 });
```

Single file mode ignores `maxCacheSize` — the whole store is one unit and always resident.

In sharded mode, lightweight collection metadata stays resident while the limit applies to shard payloads. Metadata cannot evict an entire hot collection or compete with its buckets. Dirty state is also tracked per shard, so updating one bucket rewrites its metadata and that bucket only.

## Interaction with the append only log

With `aof: true`, evicting a collection with unsaved changes writes it out even though a `compact()` has not happened. That is safe: logged effects are idempotent, so replaying a log over a store that already contains some of them does not duplicate anything.
