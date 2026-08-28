# Sharding

Sharding gives each index bucket of a collection its own file, so a query that names a bucket reads only that file.

```javascript
const db = new SencilloDB({ folder: "./data", sharding: true });
```

Sharding requires `folder`; combining it with `file` throws a `ValidationError`.

## Layout

```
data/
  users/
    meta.json            stats, id map, secondary indexes, TTL rules
    shard_us.json
    shard_jp.json
  posts/
    meta.json
    shard_default.json
```

`meta.json` is read whenever the collection is opened; it is small and deliberately never gzipped. Shard files load only when something touches them.

Bucket names are percent-encoded on the way to the filesystem, so `a/b` becomes an ordinary file name and cannot escape the folder.

## Writing into buckets

```javascript
await db.transaction(async (tx) => {
  await tx.create({
    collection: "users",
    index: "us",
    data: { name: "Alice" },
  });

  await tx.createMany({
    collection: "users",
    index: (user) => user.country, // one bucket per country
    data: [
      { name: "Yuki", country: "jp" },
      { name: "Ana", country: "es" },
    ],
  });
});
```

## Reading

```javascript
// one file read
await tx.findMany({ collection: "users", index: "jp" });

// every shard is loaded
await tx.findMany({ collection: "users", filter: { active: true } });

// one file read: the id map says which bucket holds _id 7
await tx.find({ collection: "users", filter: { _id: 7 } });
```

Lookups by `_id`, and lookups through a secondary index, go straight to the right shard through the collection's id map — including when that shard is not loaded yet.

## Moving a document between shards

```javascript
await tx.update({
  collection: "users",
  _id: 7,
  $set: { country: "jp" },
  index: { current: "us", new: (user) => user.country },
});
```

The document is removed from the old bucket, added to the new one, and the id map and secondary indexes follow.

## Dropping and rewriting

```javascript
await tx.dropIndex({ collection: "users", index: "us" });
```

This removes the bucket, its documents, their id map and secondary index entries, **and the `shard_us.json` file**. (Before v0.7.0 the file survived, and the next full scan reloaded the deleted documents.)

```javascript
await tx.rewriteCollection({
  collection: "users",
  index: (user) => user.country,
});
```

A rewrite re-buckets everything and deletes any shard file that no longer has a bucket. Secondary indexes and TTL rules are preserved and rebuilt.

## Choosing bucket keys

- Aim for a handful to a few hundred buckets. One per document means one file per document.
- Bucket on what you filter by: country, tenant, month, first letter.
- Very uneven buckets are fine as long as the big one is not read on every request.

## With compression and the cache

```javascript
new SencilloDB({
  folder: "./data",
  sharding: true,
  compression: true,
  maxCacheSize: 10,
});
```

Shard files become `shard_us.json.gz`; `meta.json` stays plain. `maxCacheSize` counts collections and shards together — see [LRU Cache](./lru_cache.md).
