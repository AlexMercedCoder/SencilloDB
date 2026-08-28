# Indexes, Unique Constraints and TTL

SencilloDB has two different things called an index. **Index buckets** partition a collection into arrays (and, when sharded, into files) — see [Core Concepts](./core-concepts.md). **Secondary indexes** map a field's values to document ids so queries can skip the scan. This page is about the second kind.

## Creating a secondary index

```javascript
await db.transaction(async (tx) => {
  await tx.ensureIndex({ collection: "users", field: "email" });
});
```

`ensureIndex` builds the index over the documents already in the collection and keeps it current from then on: every `create`, `update`, `destroy`, `dropIndex` and `rewriteCollection` maintains it. It is idempotent — calling it again with the same options does nothing.

Indexes live in the collection's `__secondary_indexes` and are persisted with it, so they survive a restart.

To remove one:

```javascript
await tx.dropSecondaryIndex({ collection: "users", field: "email" });
```

## Which queries use it

| Filter                                | Uses the index                         |
| ------------------------------------- | -------------------------------------- |
| `{ email: "a@example.com" }`          | yes, direct lookup                     |
| `{ email: { $eq: "a@example.com" } }` | yes                                    |
| `{ age: { $in: [30, 40] } }`          | yes, one lookup per value              |
| `{ age: { $gte: 30, $lt: 40 } }`      | yes, a range walk over the sorted keys |
| `{ email: { $regex: "^a" } }`         | no, full scan                          |
| `callback: (user) => …`               | no, full scan                          |

Index keys are stored as strings but compared numerically when both sides parse as numbers, so `9 < 10 < 100` orders correctly.

Only one index is used per query; any remaining conditions are checked against the candidates it produced.

## Unique constraints

```javascript
await tx.ensureIndex({ collection: "users", field: "email", unique: true });
```

A `create` or `update` that would repeat an existing value throws `UniqueConstraintError`, and the check runs _before_ anything is modified, so the failed write leaves no trace. Because the whole transaction rolls back, a violation anywhere in it discards the rest too.

Building a unique index over data that already contains duplicates throws immediately — clean the data (or `rewriteCollection`) first.

Documents where the field is `undefined` are not indexed and are exempt from the constraint.

## TTL: expiring documents

```javascript
await db.transaction(async (tx) => {
  await tx.ensureTTL({
    collection: "sessions",
    field: "createdAt",
    seconds: 3600,
  });
  await tx.create({
    collection: "sessions",
    data: { token: "…", createdAt: new Date().toISOString() },
  });
});
```

A document expires `seconds` after the timestamp in `field`. `Date` objects, ISO strings and epoch milliseconds all work; a document whose field is missing or unparseable never expires.

Expiry is **lazy**: expired documents stop appearing in `find`, `findMany` and `count` as soon as they are due, but they stay on disk until `compact()` removes them and updates the stats.

```javascript
await db.compact(); // purges expired documents in every collection
```

Run `compact()` on a schedule, or at startup, if a collection turns over quickly. Several TTL fields per collection are allowed; the earliest one wins.

## Cost

Each index adds work to every write on that collection and grows the stored file. Index the fields you actually filter on — usually a natural key (email, slug, external id) and one or two fields you sort or range over.
