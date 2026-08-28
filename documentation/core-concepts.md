# Core Concepts

## The shape of a store

Everything lives in plain JSON. A collection is an object holding metadata keys plus one array per **index bucket**:

```json
{
  "users": {
    "__stats": { "inserted": 3, "total": 2 },
    "__id_map": { "1": "default", "3": "default" },
    "__secondary_indexes": {
      "email": {
        "__v": 2,
        "unique": true,
        "values": { "alice@example.com": [1] },
        "order": ["alice@example.com"]
      }
    },
    "__ttls": { "createdAt": 86400 },
    "default": [{ "_id": 1, "name": "Alice", "email": "alice@example.com" }]
  }
}
```

| Key                   | Meaning                                                          |
| --------------------- | ---------------------------------------------------------------- |
| `__stats.inserted`    | Highest `_id` handed out so far (ids are never reused)           |
| `__stats.total`       | Live document count                                              |
| `__id_map`            | `_id` → bucket name, so a document can be found without scanning |
| `__secondary_indexes` | Value → ids, with a sorted key list so ranges can use it         |
| `__ttls`              | Field → lifetime in seconds                                      |

Names beginning with `__` are reserved; an index bucket may not use one.

## Collections

A collection is a logical group of documents — `users`, `posts`, `sessions`. Collections are created implicitly by the first write.

## Index buckets

Within a collection, documents are partitioned into buckets. The default bucket is `"default"`. A bucket is chosen per document:

```javascript
await tx.createMany({
  collection: "users",
  index: (user) => user.country, // one bucket per country
  data: [
    { name: "Alice", country: "us" },
    { name: "Yuki", country: "jp" },
  ],
});

// reads restricted to one bucket never touch the others
await tx.findMany({ collection: "users", index: "jp" });
```

Buckets matter most in sharded mode, where each one is a separate file that loads only when touched. In single file mode they are still a cheap way to narrow a query.

To move a document between buckets during an update, pass an object:

```javascript
await tx.update({
  collection: "users",
  _id: 4,
  data: { name: "Steve", age: 37 },
  index: { current: "B", new: (user) => user.name[0] },
});
```

Only `new` decides where the document lands; `current` is documentation for the reader.

## Documents and `_id`

Every document gets an auto-incrementing numeric `_id`, unique within its collection. Ids are not reused after a delete. `rewriteCollection` renumbers them from 1.

## Transactions

Every operation runs inside a transaction:

```javascript
const result = await db.transaction(async (tx) => {
  await tx.create({ collection: "users", data: { name: "Alice" } });
  await tx.update({ collection: "stats", _id: 1, $inc: { users: 1 } });
  return "done";
});
```

- The callback receives a `tx` handle with every operation on it.
- `transaction` resolves to whatever the callback returns.
- If the callback throws, nothing is written and the in-memory state is restored from the last commit. The error is re-thrown to you.
- Transactions are serialized by an in-process mutex, so concurrent calls queue rather than interleave. Add `lock: true` to extend that guarantee across processes — see [Concurrency and Crash Safety](./concurrency.md).
- Read-only transactions do not rewrite the store.

## Returned documents are copies

`find`, `findMany`, `create` and `update` return deep copies by default, so mutating a result cannot corrupt the in-memory store or desynchronise an index. If you are reading large result sets in a hot loop and know what you are doing, `clone: false` returns live references instead.

## Persistence

Data is written at the end of a successful transaction:

- **Single file** — the whole store is rewritten (atomically, via a temp file and rename).
- **Folder** — only the collections you touched are rewritten.
- **Sharded** — only the touched collection's metadata and buckets are rewritten.
- **AOF** — nothing is rewritten; the resolved effects are appended to a log, folded back in by `compact()`.

More in [Persistence Modes](./persistence.md).
