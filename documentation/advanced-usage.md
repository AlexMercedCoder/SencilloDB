# Advanced Usage

For guidance on whether these features fit your workload, start with [Use Cases and Limits](./use-cases-and-limits.md). This page is about API patterns once SencilloDB is the right tool.

## Quick transactions

For a single operation, skip the callback:

```javascript
import { SencilloDB, quickTx } from "sencillodb";

const db = new SencilloDB({ file: "./app.json" });
const qtx = quickTx(db);

await qtx("create", { collection: "users", data: { name: "Bob" } });
const bob = await qtx("find", { collection: "users", filter: { name: "Bob" } });
```

Each call is still its own transaction — batch related writes in a real transaction so they commit together.

## Resource managers

`createResourceManager` binds a schema, hooks and a default index rule to one collection. See [Schemas and Resource Managers](./schemas.md).

## Bulk operations

```javascript
await db.transaction(async (tx) => {
  await tx.updateMany({
    collection: "orders",
    filter: { status: "pending" },
    $set: { status: "cancelled" },
  });
  await tx.destroyMany({
    collection: "sessions",
    filter: { lastSeen: { $lt: cutoff } },
  });
});
```

Both resolve to the affected documents, so you can log or forward them.

## Upsert

```javascript
await tx.update({
  collection: "settings",
  filter: { key: "theme" },
  $set: { value: "dark" },
  upsert: true,
});
```

When nothing matches, the equality parts of the filter plus the `$set` fields become the new document.

## Custom load and save

Single file mode can live somewhere other than the local disk:

```javascript
const db = new SencilloDB({
  loadHook: async () => (await redis.get("store")) ?? "{}",
  saveHook: async (json) => {
    await redis.set("store", json);
  },
});
```

The hooks replace file reads and writes entirely. They are not supported in folder mode, where the layout is the point.

## Live references

By default every returned document is a deep copy. If you are streaming a very large result set and never mutate what you read, you can turn that off:

```javascript
const db = new SencilloDB({ file: "./app.json", clone: false });
```

Now `find`/`findMany` hand back references into the in-memory store. Mutating one changes the store without going through a transaction — nothing is persisted, and secondary indexes silently drift out of sync. Treat results as read-only.

## Reacting to changes

```javascript
db.on("create", ({ collection, doc }) => cache.invalidate(collection));
```

See [Events and Hooks](./events-and-hooks.md).

## Housekeeping

```javascript
await db.compact(); // fold the append only log back in, purge expired documents
await db.close(); // flush and drop the in-memory cache
```

`close()` does not make the instance unusable — the next transaction reloads from disk. It is the right thing to call on shutdown, and useful in tests between cases.

If `aof: true`, compact based on log size or time. If TTL is active on high-turnover collections, compact regularly even without AOF so expired documents are removed from disk.

## Error handling

```javascript
import { UniqueConstraintError, DocumentNotFoundError } from "sencillodb";

try {
  await db.transaction((tx) =>
    tx.create({ collection: "users", data: { email } }),
  );
} catch (error) {
  if (error instanceof UniqueConstraintError) return respond(409);
  if (error instanceof DocumentNotFoundError) return respond(404);
  throw error;
}
```

Every error extends `SencilloDBError`, which extends `Error` — full stack traces, and `instanceof` works.

## Escape hatch

If you need something the API does not cover, `export()` gives you the whole store as a plain object and `import()` puts a modified copy back:

```javascript
const dump = await db.export();
for (const doc of dump.users.default) doc.migrated = true;
await db.import(dump);
```
