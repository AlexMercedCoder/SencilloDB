# Events and Hooks

There are two ways to react to changes: **events** on the database (global, fire after a commit) and **hooks** on a resource manager (local to one collection, wrap the call). Use events for cache invalidation, audit logs and reactive UIs; use hooks for per-resource concerns like slugs and timestamps.

## Events

`SencilloDB` extends Node's `EventEmitter`.

```javascript
db.on("create", ({ collection, index, _id, doc }) => {
  cache.invalidate(collection);
});

db.on("commit", (events) => {
  logger.info(`${events.length} change(s) committed`);
});

db.on("rollback", ({ error }) => {
  logger.warn("transaction rolled back", error);
});
```

| Event                                              | Payload                                                |
| -------------------------------------------------- | ------------------------------------------------------ |
| `create`, `update`, `destroy`                      | `{ collection, index, _id, doc }`                      |
| `dropCollection`, `dropIndex`, `rewriteCollection` | `{ collection, index? }`                               |
| `ensureIndex`, `dropSecondaryIndex`, `ensureTTL`   | `{ collection }`                                       |
| `expire`                                           | `{ collection, index, _id, doc }` — during `compact()` |
| `commit`                                           | the array of events just emitted                       |
| `rollback`                                         | `{ error }`                                            |
| `warning`                                          | `{ message, detail }`                                  |

### They fire after the commit

Change events are buffered during the transaction and emitted once the data is durable. A transaction that throws emits `rollback` and no change events at all, so a listener never sees a write that did not happen.

```javascript
const seen = [];
db.on("create", (event) => seen.push(event._id));

await db
  .transaction(async (tx) => {
    await tx.create({ collection: "users", data: { name: "Ghost" } });
    throw new Error("nope");
  })
  .catch(() => {});

seen; // []
```

Events are not emitted while an append only log is replayed — a restart is not a change.

### warning

Recoverable problems are reported here instead of being printed. The library never writes to stdout or stderr on its own unless you pass `debug: true`.

```javascript
db.on("warning", ({ message, detail }) =>
  logger.warn(`[sencillodb] ${message}`, detail),
);
```

You will see this for an unreadable line in the append only log (a torn write after a crash) or an effect that could not be replayed.

### Listeners are synchronous and isolated

Listeners run after durability. A listener that throws cannot reject or roll back the committed transaction; SencilloDB continues through the remaining listeners and emits a `warning` describing the observer failure. Returned promises are not awaited. Do slow work outside:

```javascript
db.on("create", (event) => {
  queue.push(event);
});
```

## Resource manager hooks

See [Schemas and Resource Managers](./schemas.md) for `beforeCreate`, `afterCreate`, `beforeUpdate`, `afterUpdate`, `beforeDestroy` and `afterDestroy`. Unlike events, hooks can _change_ the document on its way in, and only apply to calls made through that manager.
