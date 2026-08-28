# Backups and Migrations

## export / import / snapshot

`export()` loads every collection and every shard and returns a plain object — the whole store in one value, whatever the storage mode:

```javascript
const dump = await db.export();
```

`import()` puts one back:

```javascript
await db.import(dump); // replaces the store
await db.import(dump, { merge: true }); // keeps collections not present in the dump
```

`snapshot()` is `export()` written straight to a file, gzipped when the path ends in `.gz`:

```javascript
await db.snapshot(`./backups/${new Date().toISOString()}.json.gz`);
```

Prefer `snapshot()` over copying store files while the process is running: it reflects the merged state including anything still only in the append only log.

### Moving between storage modes

Because the exported shape is mode-independent, this is how you change layout:

```javascript
const source = new SencilloDB({ file: "./app.json" });
const target = new SencilloDB({ folder: "./data", sharding: true });

await target.import(await source.export());
```

The same trick turns compression on or off, or restores a backup into a fresh location.

## Migrations

```javascript
await db.migrate([
  {
    version: 1,
    name: "seed-admin",
    up: async (tx) => {
      await tx.create({
        collection: "users",
        data: { name: "root", role: "admin" },
      });
    },
  },
  {
    version: 2,
    name: "add-role",
    up: async (tx) => {
      await tx.updateMany({
        collection: "users",
        filter: { role: { $exists: false } },
        $set: { role: "member" },
      });
    },
  },
  {
    version: 3,
    name: "index-email",
    up: async (tx) => {
      await tx.ensureIndex({
        collection: "users",
        field: "email",
        unique: true,
      });
    },
  },
]);
```

- Migrations run in ascending `version` order, each in its own transaction.
- Applied versions are recorded in the `__migrations` collection, so each runs at most once.
- A migration that throws is not recorded and the whole transaction rolls back — fix it and run again.
- `migrate` resolves to the versions applied by that call, so `[]` means everything was already up to date.

Call it at startup, before serving traffic:

```javascript
const db = new SencilloDB({ folder: "./data" });
await db.migrate(migrations);
```

`rewriteCollection` is the natural partner for a shape change that needs a full pass — it renumbers ids, re-sorts and re-buckets while preserving secondary indexes and TTL rules:

```javascript
{
  version: 4,
  name: "rebucket-by-country",
  up: async (tx) => {
    await tx.rewriteCollection({ collection: "users", index: (user) => user.country });
  },
}
```

## A backup routine

```javascript
import { SencilloDB } from "sencillodb";

const db = new SencilloDB({ folder: "./data", aof: true });

setInterval(
  async () => {
    await db.compact(); // fold the log back in
    await db.snapshot(`./backups/${Date.now()}.json.gz`); // then take the copy
  },
  60 * 60 * 1000,
);
```
