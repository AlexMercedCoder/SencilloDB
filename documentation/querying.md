# Querying

## filter

`filter` is an object of field conditions. Every condition must hold (AND).

```javascript
await tx.findMany({
  collection: "products",
  filter: { category: "fruit", price: { $lt: 10 } },
});
```

### Comparison operators

| Operator                     | Matches                                        |
| ---------------------------- | ---------------------------------------------- |
| `$eq`                        | equal (the default when you pass a bare value) |
| `$ne`                        | not equal                                      |
| `$gt`, `$gte`, `$lt`, `$lte` | ordered comparison                             |
| `$in`                        | value is in the given array                    |
| `$nin`                       | value is not in the given array                |
| `$regex`                     | string matches the pattern                     |
| `$exists`                    | field is present (`true`) or absent (`false`)  |

```javascript
{ price: { $gte: 10, $lte: 50 } }
{ category: { $in: ["fruit", "meat"] } }
{ name: { $regex: "^C" } }
{ deletedAt: { $exists: false } }
```

### Logical operators

| Operator | Matches                         |
| -------- | ------------------------------- |
| `$and`   | every sub-filter matches        |
| `$or`    | at least one sub-filter matches |
| `$nor`   | no sub-filter matches           |
| `$not`   | the sub-filter does not match   |

```javascript
{
  $or: [{ category: "meat" }, { price: { $lt: 5 } }],
  $not: { discontinued: true },
}
```

### Nested fields

Dot paths read into nested objects. A literal key wins over a path, so documents that really contain dots in their keys keep working.

```javascript
{ "profile.theme": "dark" }
```

### callback

For anything a filter cannot express, pass a predicate. It is ANDed with `filter`.

```javascript
await tx.findMany({
  collection: "users",
  filter: { active: true },
  callback: (user) => user.tags.length > 3,
});
```

A `callback` disables the index fast path for the fields it touches — filters are preferable when you have an index.

## Sorting and pagination

```javascript
await tx.findMany({
  collection: "products",
  filter: {},
  sort: (a, b) => a.price - b.price, // defaults to ascending _id
  skip: 20,
  limit: 10,
});
```

`skip`/`limit` are applied after sorting, so pages are stable.

## Counting

```javascript
const cheap = await tx.count({
  collection: "products",
  filter: { price: { $lt: 10 } },
});
```

`count` matches exactly like `findMany` but never materialises or copies the documents.

## Restricting to one index bucket

```javascript
await tx.findMany({
  collection: "users",
  index: "jp",
  filter: { active: true },
});
```

In sharded mode this loads only that bucket's file. The restriction is honoured whether or not a secondary index is available for the filter.

## Relations: populate

```javascript
const posts = await tx.findMany({
  collection: "posts",
  filter: {},
  populate: [{ field: "authorId", collection: "users" }],
});
// posts[0].authorId is now the full user document
```

`targetField` matches against a field other than `_id`:

```javascript
populate: [{ field: "author", collection: "users", targetField: "handle" }];
```

Matching on `_id` is a direct lookup. Matching on any other field scans the target collection, so index it or keep it small.

## When an index is used

If a filtered field has a secondary index, the query resolves candidate ids from the index instead of scanning:

- equality (`{ email: "a@example.com" }` or `{ $eq: … }`)
- `$in`
- ranges (`$gt`, `$gte`, `$lt`, `$lte`), via the index's sorted key list

Other conditions on the same query are then checked against the candidates. See [Indexes](./indexes.md).
