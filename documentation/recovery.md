# Recovery and Integrity

Make a copy of the store, its AOF and any lock file before manual recovery.

## Integrity check and repair

```javascript
const report = await db.validate();
if (!report.ok) console.error(report.issues);

await db.snapshot("./before-repair.json");
const repaired = await db.repair();
```

`validate()` checks totals, IDs, ID maps and secondary-index entries. `repair()` rebuilds those structures from document buckets in one transaction. It does not invent missing documents, choose between duplicate IDs, or repair malformed JSON; restore a backup or edit an offline copy for those cases.

## Corrupt store files

`CorruptDataError` identifies the unreadable path. Do not overwrite it. Restore a snapshot, or validate an offline manually repaired copy before replacing the original. A `.tmp` file is never selected as the store automatically.

## AOF recovery

A partial final record is ignored with a `warning`; the last transaction may be lost according to `appendfsync`. Corruption or checksum failure before the final record aborts replay. Keep the original log for investigation. Restore a known-good copy or remove only the proven corrupt suffix from an offline duplicate.

## Stale locks

Active lock holders heartbeat and own a random token. A genuinely abandoned lock is recovered after `staleMs`. Before deleting a lock manually, confirm that no process still writes the store. Every process must use `lock: true`; advisory locks cannot protect against an uncooperative writer.

## Interrupted compaction

Base files are replaced atomically one file at a time. The AOF is removed only after the merged base is written and obsolete-file cleanup succeeds. On restart, an existing AOF replays idempotently. Folder and sharded modes retain their documented lack of crash atomicity across several base files.
