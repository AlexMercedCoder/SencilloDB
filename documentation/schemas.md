# Schemas and Resource Managers

A resource manager wraps one collection with a schema, lifecycle hooks and a default index rule. Every call runs in its own transaction.

```javascript
import { SencilloDB, createResourceManager } from "sencillodb";

const db = new SencilloDB({ file: "./app.json" });

const User = createResourceManager({
  db,
  collection: "users",
  index: (user) => user.country,
  schema: {
    name: String,
    email: String,
    age: {
      type: Number,
      validate: (value) => value >= 18 || "must be an adult",
    },
    role: { type: String, default: "member", enum: ["member", "admin"] },
    country: { type: String, default: "us" },
  },
});

await User.create({
  data: { name: "Alice", email: "alice@example.com", age: 30 },
});
const adults = await User.findMany({ filter: { age: { $gte: 18 } } });
```

## Schema fields

A field is either a constructor (shorthand for `{ type: … }`, required) or a spec:

| Key        | Meaning                                                                                               |
| ---------- | ----------------------------------------------------------------------------------------------------- |
| `type`     | `String`, `Number`, `Boolean`, `Array`, `Object`, `Date` or any constructor. Subclasses are accepted. |
| `required` | Defaults to `true`. `false` skips the field when absent.                                              |
| `default`  | Value, or a function called per document. Filled in before validation.                                |
| `nullable` | Allow an explicit `null`.                                                                             |
| `enum`     | Restrict to a fixed set of values.                                                                    |
| `of`       | Element spec for arrays.                                                                              |
| `shape`    | Nested object schema.                                                                                 |
| `validate` | `(value, document) => true \| string`. A string becomes the error message.                            |

```javascript
schema: {
  name: String,
  nickname: { type: String, required: false },
  tags: { type: Array, of: String, required: false },
  address: { city: String, zip: { type: String, required: false } }, // bare object = nested shape
  deletedAt: { type: Date, required: false, nullable: true },
}
```

A missing field, a wrong type, a value outside `enum`, a failed `validate` or an unexpected `null` all throw `ValidationError`.

### The original pair form still works

```javascript
createResourceManager({
  db,
  collection: "users",
  schema: [
    ["name", String],
    ["age", Number],
  ],
});
```

Both entries are required and type-checked, exactly as before — except that a `null` value now raises a `ValidationError` instead of crashing with a `TypeError`.

## Methods

| Method                                                | Notes                                                                                                  |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `create`, `createMany`                                | Validates, applies defaults, runs `beforeCreate`/`afterCreate`, uses the manager's `index`.            |
| `update`, `updateMany`                                | Validates the final stored document, including `$set`, `$inc` and `$unset`; invalid patches roll back. |
| `destroy`, `destroyMany`, `find`, `findMany`, `count` | Look documents up; the manager's `index` is _not_ applied, so it cannot silently narrow a search.      |
| `execute(operation, instructions)`                    | Any transaction operation by name.                                                                     |
| `validate(document)`                                  | Throws on the first problem.                                                                           |
| `errors(document)`                                    | Returns every problem as a list of strings — handy for forms.                                          |
| `withDefaults(document)`                              | Returns a copy with schema defaults filled in.                                                         |
| `schema`                                              | The normalized schema, for introspection.                                                              |

## Hooks

```javascript
const Post = createResourceManager({
  db,
  collection: "posts",
  schema: { title: String, slug: String },
  hooks: {
    beforeCreate: (data) => ({
      ...data,
      slug: slugify(data.title),
      createdAt: Date.now(),
    }),
    afterCreate: (post) => search.index(post),
    beforeUpdate: (data) => ({ ...data, updatedAt: Date.now() }),
    afterUpdate: (post) => search.index(post),
    beforeDestroy: (instructions) => audit.log("delete", instructions._id),
    afterDestroy: (post) => search.remove(post._id),
  },
});
```

`beforeCreate` and `beforeUpdate` receive the document (after defaults, before validation) and may return a replacement. The `after*` hooks receive each resulting document and may be async. Hooks run inside `execute`, around the transaction — for reacting to writes from anywhere in the application, use [events](./events-and-hooks.md) instead.

## Uniqueness

A schema cannot express uniqueness; that belongs to the store:

```javascript
await db.transaction((tx) =>
  tx.ensureIndex({ collection: "users", field: "email", unique: true }),
);
```

See [Indexes](./indexes.md).
