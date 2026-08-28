# Append Only Log

```javascript
const db = new SencilloDB({ file: "./app.json", aof: true });
```

With `aof: true` a commit appends one checksummed transaction record to a log instead of rewriting the store. Write cost stops depending on how big the store is, which is the point: inserting one document into a 50 MB store costs a few hundred bytes of appended text rather than a 50 MB rewrite.

The log lives next to the store — `app.json.aof` in single file mode, `log.aof` inside the folder in folder and sharded modes.

## What gets logged

Resolved **effects**, not the instructions you passed:

```json
{"op":"create","collection":"users","index":"us","doc":{"name":"Alice","_id":1}}
{"op":"update","collection":"users","_id":1,"index":"us","doc":{"name":"Alicia","_id":1}}
{"op":"destroy","collection":"users","_id":1}
```

This matters because instructions can hold functions — a dynamic `index`, a `sort` for `rewriteCollection`, a `callback` — and `JSON.stringify` drops those silently. Logging the resolved bucket and the finished document means a replay reproduces exactly what the original transaction did.

Every effect is also idempotent: replaying a log over a store that already contains some of its effects cannot duplicate or double-count anything.

## Replay

The log is replayed the first time a store is opened, before your first transaction sees anything. In folder and sharded modes the replay pulls in whichever collections and buckets the log mentions.

A v0.8 record contains every resolved effect in one transaction envelope plus a SHA-256 checksum. A torn final record is skipped and reported on the `warning` event. An invalid checksum or malformed record before the tail throws `CorruptDataError`; SencilloDB does not silently apply later transactions over an unexplained hole. Legacy v0.7 effect lines remain readable.

```javascript
db.on("warning", ({ message, detail }) => logger.warn(message, detail));
```

## Compacting

```javascript
await db.compact();
```

`compact()` writes the current state to the store files, deletes the log and purges expired documents. Do it on a schedule, at shutdown, or when the log grows past a size you care about:

```javascript
import { statSync } from "fs";

if (statSync("./app.json.aof").size > 5_000_000) await db.compact();
```

Without compaction the log keeps growing and startup gets slower, but nothing is lost.

Set `autoCompact: { maxBytes, maxEffects }` to compact after either threshold. Automatic compaction runs after the AOF append is durable; a maintenance failure is reported as a warning and does not turn the committed transaction into a rejection.

## Durability: appendfsync

| Value                  | Behaviour                                                                  |
| ---------------------- | -------------------------------------------------------------------------- |
| `"always"`             | `fsync` after every commit. Safest, slowest.                               |
| `"everysec"` (default) | `fsync` at most once a second. A crash can lose up to a second of commits. |
| `"no"`                 | Never `fsync` explicitly; the OS decides. Fastest.                         |

```javascript
new SencilloDB({ file: "./app.json", aof: true, appendfsync: "always" });
```

The store files themselves are always written atomically (temp file plus rename) regardless of this setting.

## Trade-offs

- Startup pays for the log length; compaction keeps it short.
- The store file on disk is stale between compactions — the log is the truth. Copy both, or use `snapshot()`, which reflects the merged state.
- A commit is one appended transaction line; a `rewriteCollection` snapshots the whole collection inside that record, so it is not a cheap operation in AOF mode.
