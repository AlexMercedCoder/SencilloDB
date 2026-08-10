import { EventEmitter } from "node:events";
import { AofLog } from "./aof.js";
import { LruCache } from "./cache.js";
import {
  CollectionNotFoundError,
  DatabaseNotLoadedError,
  DocumentNotFoundError,
  IndexNotFoundError,
  ValidationError,
} from "./errors.js";
import {
  buildIndex,
  createIndex,
  dropIndexField,
  equalityIds,
  getIndex,
  indexDocument,
  normalizeSecondaryIndexes,
  rangeIds,
  reindexDocument,
  unindexDocument,
  unionIds,
} from "./indexes.js";
import { FileLock } from "./lock.js";
import { createAdapter, type StorageAdapter } from "./persistence/adapter.js";
import { writeJson } from "./persistence/io.js";
import {
  applyUpdateOperators,
  equalityTarget,
  getPath,
  hasUpdateOperators,
  inTarget,
  match,
  rangeTarget,
  upsertSeed,
} from "./query.js";
import {
  isMetaKey,
  type AofEffect,
  type ChangeEvent,
  type Collection,
  type Database,
  type DropSecondaryIndexInstructions,
  type EnsureIndexInstructions,
  type EnsureTTLInstructions,
  type IndexInstruction,
  type Instructions,
  type Migration,
  type SencilloConfig,
  type Transaction,
} from "./types.js";
import { Mutex, assertName, cacheKey, cloneValue, encodeSegment, parseCacheKey, toTimestamp } from "./utils.js";

const MIGRATIONS_COLLECTION = "__migrations";

const emptyCollection = (): Collection => ({ __stats: { inserted: 0, total: 0 }, __id_map: {} });

const resolveCreateIndex = (index: IndexInstruction | undefined, data: any): string => {
  if (index === undefined || index === null) return "default";
  if (typeof index === "string") return index;
  if (typeof index === "function") return String(index(data));
  if (typeof index === "object" && index.new !== undefined) {
    return typeof index.new === "function" ? String(index.new(data)) : index.new;
  }
  return "default";
};

const assertBucketName = (name: string): string => {
  assertName(name, "index");
  if (isMetaKey(name)) throw new ValidationError(`'${name}' is reserved and cannot be used as an index`);
  return name;
};

export class SencilloDB extends EventEmitter {
  #adapter: StorageAdapter;
  #aof: boolean;
  #aofLog: AofLog;
  #aofReplayed = false;
  #cache: LruCache;
  #clone: boolean;
  #db: Database | undefined;
  #debug: boolean;
  #dirty = new Set<string>();
  #mutated = false;
  #lock: FileLock | undefined;
  #mutex = new Mutex();
  #pendingEffects: AofEffect[] = [];
  #pendingEvents: { name: string; payload: ChangeEvent }[] = [];
  #pendingEvictions = new Set<string>();
  #pendingFileOps: (() => Promise<void>)[] = [];
  #replaying = false;
  #suppressEffects = false;

  constructor(config: SencilloConfig = { file: "./sencillo.json" }) {
    super();

    if (config.sharding && !config.folder) {
      throw new ValidationError("Sharding requires folder mode to be enabled.");
    }
    if (config.folder && config.file) {
      throw new ValidationError("Use either 'file' or 'folder', not both.");
    }
    if (config.folder && (config.loadHook || config.saveHook)) {
      throw new ValidationError("loadHook/saveHook are only supported in single file mode.");
    }

    this.#adapter = createAdapter(config);
    this.#adapter.init();

    this.#aof = Boolean(config.aof);
    this.#aofLog = new AofLog(this.#adapter.aofFile, config.appendfsync || "everysec");
    this.#cache = new LruCache(config.maxCacheSize || 0);
    this.#clone = config.clone !== false;
    this.#debug = Boolean(config.debug);

    if (config.lock) {
      this.#lock = new FileLock(this.#adapter.lockFile, typeof config.lock === "object" ? config.lock : {});
    }
  }

  // ---------------------------------------------------------------- lifecycle

  /**
   * Runs `callback` with a transaction handle. Everything the callback writes
   * is persisted together on success and discarded on failure.
   */
  async transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.#mutex.runExclusive(async () => {
      await this.#lock?.acquire();
      try {
        // A cross process lock is only meaningful if we also re-read what the
        // other process wrote, so the cache is dropped on every entry.
        if (this.#lock) this.#reset();

        await this.#ensureLoaded();
        this.#pendingEffects = [];
        this.#pendingEvents = [];
        this.#pendingFileOps = [];

        try {
          const payload = await callback(this.#buildTransaction());
          await this.#commit();
          return payload;
        } catch (error) {
          await this.#rollback(error);
          throw error;
        }
      } finally {
        await this.#lock?.release();
      }
    });
  }

  /** Folds the append only log back into the store and deletes it. */
  async compact(): Promise<void> {
    return this.#mutex.runExclusive(async () => {
      await this.#lock?.acquire();
      try {
        this.#pendingFileOps = [];
        await this.#ensureLoaded();

        if (this.#adapter.lazy) {
          for (const name of await this.#adapter.listCollections()) await this.#getCollection(name);
          for (const name of Object.keys(this.#db!)) this.#dirty.add(name);
        }

        await this.#purgeExpired();
        await this.#flushFileOps();
        await this.#saveDB();
        await this.#aofLog.truncate();
        await this.#flushEvictions();
        this.#emitPending();
      } finally {
        await this.#lock?.release();
      }
    });
  }

  /** Writes anything still held in memory and forgets the cached state. */
  async close(): Promise<void> {
    return this.#mutex.runExclusive(async () => {
      if (this.#db && this.#dirty.size > 0) await this.#saveDB();
      this.#reset();
    });
  }

  // -------------------------------------------------------------- whole store

  /** Loads every collection (and shard) and returns a plain object copy. */
  async export(): Promise<Database> {
    return this.#mutex.runExclusive(async () => {
      await this.#ensureLoaded();
      await this.#loadEverything();
      return cloneValue(this.#db!);
    });
  }

  /**
   * Replaces (or merges into) the store with a previously exported object.
   * The result is written straight through and the AOF is reset.
   */
  async import(data: Database, options: { merge?: boolean } = {}): Promise<void> {
    if (!data || typeof data !== "object") throw new ValidationError("IMPORT ERROR: data must be an object");

    return this.#mutex.runExclusive(async () => {
      await this.#lock?.acquire();
      try {
        this.#pendingFileOps = [];
        await this.#ensureLoaded();

        if (!options.merge) {
          await this.#loadEverything();
          for (const name of Object.keys(this.#db!)) {
            if (data[name]) continue;
            delete this.#db![name];
            this.#dirty.delete(name);
            this.#cache.deleteCollection(encodeSegment(name));
            this.#queueFileOp(() => this.#adapter.removeCollection(name));
          }
        }

        for (const name of Object.keys(data)) {
          const collection = cloneValue(data[name]);
          this.#normalize(collection);
          if (!options.merge || !this.#db![name]) {
            this.#db![name] = collection;
            this.#cache.deleteCollection(encodeSegment(name));
            if (this.#adapter.sharded) this.#queueFileOp(() => this.#adapter.removeCollection(name));
          } else {
            for (const key of Object.keys(collection)) this.#db![name][key] = collection[key];
          }
          this.#dirty.add(name);
        }

        await this.#flushFileOps();
        await this.#saveDB();
        await this.#aofLog.truncate();
      } finally {
        await this.#lock?.release();
      }
    });
  }

  /** Writes a full copy of the store to `path` (gzipped when it ends in .gz). */
  async snapshot(path: string): Promise<void> {
    const data = await this.export();
    await writeJson(path, data, path.endsWith(".gz"));
  }

  /** Runs any migration whose version has not been recorded yet, in order. */
  async migrate(migrations: Migration[]): Promise<number[]> {
    const applied: number[] = [];

    for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
      if (typeof migration.version !== "number" || typeof migration.up !== "function") {
        throw new ValidationError("MIGRATION ERROR: each migration needs a numeric version and an up()");
      }

      const ran = await this.transaction(async (tx) => {
        const record = await tx.find({
          collection: MIGRATIONS_COLLECTION,
          filter: { version: migration.version },
        }).catch((error) => {
          if (error instanceof CollectionNotFoundError) return undefined;
          throw error;
        });
        if (record) return false;

        await migration.up(tx);
        await tx.create({
          collection: MIGRATIONS_COLLECTION,
          data: {
            version: migration.version,
            name: migration.name || `migration_${migration.version}`,
            appliedAt: new Date().toISOString(),
          },
        });
        return true;
      });

      if (ran) applied.push(migration.version);
    }

    return applied;
  }

  // ------------------------------------------------------------------ writing

  async create(instructions: Instructions): Promise<any> {
    const { collection = "default", index, data } = instructions;
    if (!data) throw new ValidationError("CREATE ERROR: no data given");

    const target = await this.#getOrCreateCollection(collection);
    const bucketName = assertBucketName(resolveCreateIndex(index, data));
    const document = { ...data, _id: target.__stats.inserted + 1 };

    await this.#insert(collection, target, bucketName, document);
    target.__stats.inserted = Math.max(target.__stats.inserted, document._id);

    this.#effect({ op: "create", collection, index: bucketName, doc: document });
    this.#event("create", { collection, index: bucketName, _id: document._id, doc: document });

    return this.#out(document);
  }

  async createMany(instructions: Instructions): Promise<any[]> {
    const { collection = "default", data, index } = instructions;
    if (!Array.isArray(data)) throw new ValidationError("CREATE MANY ERROR: data must be an array");

    const results = [];
    for (const item of data) {
      results.push(await this.create({ collection, data: item, index }));
    }
    return results;
  }

  async update(instructions: Instructions): Promise<any> {
    const { collection = "default", data, index, filter, upsert } = instructions;
    const operators = hasUpdateOperators(instructions);

    if (data === undefined && !operators) {
      throw new ValidationError("UPDATE ERROR: no data given");
    }
    if (instructions._id === undefined && !filter) {
      throw new ValidationError("UPDATE ERROR: no _id given");
    }

    const target = await this.#getCollection(collection);
    if (!target) {
      if (upsert) return this.#upsert(instructions);
      throw new CollectionNotFoundError(collection);
    }
    this.#markDirty(collection);

    let id = instructions._id;
    if (id === undefined) {
      const candidate = await this.#findOne({ collection, filter, index, callback: instructions.callback });
      if (candidate) id = candidate._id;
    }

    const located = id === undefined ? undefined : await this.#locate(collection, target, id);
    if (!located) {
      if (upsert) return this.#upsert(instructions);
      throw new DocumentNotFoundError(id ?? "filter");
    }

    const previous = located.doc;
    const next = data !== undefined ? { ...data } : { ...previous };
    if (operators) applyUpdateOperators(next, instructions);
    next._id = previous._id;

    let bucketName = located.index;
    if (index !== undefined) bucketName = assertBucketName(resolveCreateIndex(index, next));

    // Index maintenance first: a unique violation must not leave the bucket
    // half updated.
    reindexDocument(collection, target, previous, next);

    if (bucketName !== located.index) {
      (target[located.index] as any[]).splice(located.position, 1);
      const bucket = await this.#bucketFor(collection, target, bucketName);
      bucket.push(next);
      target.__id_map[next._id] = bucketName;
    } else {
      (target[located.index] as any[])[located.position] = next;
    }

    this.#effect({ op: "update", collection, _id: next._id, index: bucketName, doc: next });
    this.#event("update", { collection, index: bucketName, _id: next._id, doc: next });

    return this.#out(next);
  }

  /** Applies the same patch to every document matching `filter`. */
  async updateMany(instructions: Instructions): Promise<any[]> {
    const { collection = "default", filter, callback, index, data } = instructions;
    const operators = hasUpdateOperators(instructions);

    if (data === undefined && !operators) {
      throw new ValidationError("UPDATE MANY ERROR: no data given");
    }

    const matches = await this.#collect({ collection, filter, callback, index });
    const ids = matches.map((document) => document._id);

    const updated = [];
    for (const id of ids) {
      updated.push(
        await this.update({
          collection,
          _id: id,
          data,
          $set: instructions.$set,
          $inc: instructions.$inc,
          $unset: instructions.$unset,
          index: typeof index === "string" ? undefined : index,
        })
      );
    }
    return updated;
  }

  async destroy(instructions: Instructions): Promise<any> {
    const { collection = "default", filter } = instructions;
    if (instructions._id === undefined && !filter) {
      throw new ValidationError("DESTROY ERROR: no _id given");
    }

    const target = await this.#getCollection(collection);
    if (!target) throw new CollectionNotFoundError(collection);
    this.#markDirty(collection);

    let id = instructions._id;
    if (id === undefined) {
      const candidate = await this.#findOne({ collection, filter, callback: instructions.callback });
      if (candidate) id = candidate._id;
    }

    const located = id === undefined ? undefined : await this.#locate(collection, target, id);
    if (!located) throw new DocumentNotFoundError(id ?? "filter");

    (target[located.index] as any[]).splice(located.position, 1);
    target.__stats.total--;
    delete target.__id_map[located.doc._id];
    unindexDocument(target, located.doc);

    this.#effect({ op: "destroy", collection, _id: located.doc._id });
    this.#event("destroy", { collection, index: located.index, _id: located.doc._id, doc: located.doc });

    return this.#out(located.doc);
  }

  /** Removes every document matching `filter`. */
  async destroyMany(instructions: Instructions): Promise<any[]> {
    const { collection = "default", filter, callback, index } = instructions;
    const matches = await this.#collect({ collection, filter, callback, index });
    const ids = matches.map((document) => document._id);

    const removed = [];
    for (const id of ids) {
      removed.push(await this.destroy({ collection, _id: id }));
    }
    return removed;
  }

  // ------------------------------------------------------------------ reading

  async find(instructions: Instructions): Promise<any> {
    const document = await this.#findOne(instructions);
    if (!document) return undefined;
    if (instructions.populate) return this.#out(await this.#populate(document, instructions.populate));
    return this.#out(document);
  }

  async findMany(instructions: Instructions): Promise<any[]> {
    const { sort, limit, skip, populate } = instructions;
    let results = await this.#collect(instructions);

    results.sort(sort || ((a: any, b: any) => a._id - b._id));

    if (skip || limit !== undefined) {
      const start = skip && skip > 0 ? skip : 0;
      results = results.slice(start, limit === undefined ? undefined : start + limit);
    }

    if (populate) {
      const populated = [];
      for (const document of results) populated.push(await this.#populate(document, populate));
      return this.#out(populated);
    }

    return this.#out(results);
  }

  /** Number of documents matching the query, without materialising them. */
  async count(instructions: Instructions): Promise<number> {
    const results = await this.#collect(instructions);
    return results.length;
  }

  // ----------------------------------------------------------------- structure

  async dropCollection(instructions: Instructions): Promise<void> {
    const { collection = "default" } = instructions;
    const target = await this.#getCollection(collection);
    if (!target) throw new CollectionNotFoundError(collection);

    this.#mutated = true;
    delete this.#db![collection];
    this.#dirty.delete(collection);
    this.#cache.deleteCollection(encodeSegment(collection));
    this.#queueFileOp(() => this.#adapter.removeCollection(collection));

    this.#effect({ op: "dropCollection", collection });
    this.#event("dropCollection", { collection });
  }

  async dropIndex(instructions: Instructions): Promise<void> {
    const { collection = "default", index } = instructions;
    if (typeof index !== "string") throw new ValidationError("DROP INDEX ERROR: index must be a string");

    const target = await this.#getCollection(collection);
    if (!target) throw new CollectionNotFoundError(collection);
    this.#markDirty(collection);

    const bucket = await this.#getBucket(collection, index);
    if (!bucket) throw new IndexNotFoundError(index);

    delete target[index];
    target.__stats.total -= bucket.length;

    for (const document of bucket) {
      delete target.__id_map[document._id];
      unindexDocument(target, document);
    }

    this.#cache.delete(cacheKey(collection, index));
    // Without this the shard file survives on disk and the scan-all paths
    // happily reload every "deleted" document.
    if (this.#adapter.sharded) this.#queueFileOp(() => this.#adapter.removeShard(collection, index));

    this.#effect({ op: "dropIndex", collection, index });
    this.#event("dropIndex", { collection, index });
  }

  /**
   * Rebuilds a collection from its own contents: renumbers ids, optionally
   * re-sorts and re-buckets. Secondary indexes and TTL rules are preserved and
   * stale shard files are removed.
   */
  async rewriteCollection(instructions: Instructions): Promise<void> {
    const { collection = "default", index, sort } = instructions;

    const target = await this.#getCollection(collection);
    if (!target) throw new CollectionNotFoundError(collection);
    this.#markDirty(collection);

    const documents = await this.#collect({ collection, callback: () => true });
    documents.sort(sort || ((a: any, b: any) => a._id - b._id));

    const indexSpecs = Object.entries(target.__secondary_indexes || {}).map(([field, definition]) => ({
      field,
      unique: definition.unique,
    }));
    const ttls = target.__ttls ? { ...target.__ttls } : undefined;

    const previousBuckets = new Set(this.#bucketNames(target));
    if (this.#adapter.sharded) {
      for (const name of await this.#adapter.listShards(collection)) previousBuckets.add(name);
    }

    const fresh = emptyCollection();
    if (ttls) fresh.__ttls = ttls;
    for (const spec of indexSpecs) createIndex(fresh, spec.field, spec.unique);
    this.#db![collection] = fresh;
    this.#cache.deleteCollection(encodeSegment(collection));
    this.#touch(cacheKey(collection));

    const previousSuppress = this.#suppressEffects;
    this.#suppressEffects = true;
    try {
      for (const document of documents) {
        const { _id, ...rest } = document;
        await this.create({ collection, data: rest, index });
      }
    } finally {
      this.#suppressEffects = previousSuppress;
    }

    if (this.#adapter.sharded) {
      const remaining = new Set(this.#bucketNames(fresh));
      for (const name of previousBuckets) {
        if (!remaining.has(name)) this.#queueFileOp(() => this.#adapter.removeShard(collection, name));
      }
    }

    this.#effect({ op: "replaceCollection", collection, data: cloneValue(fresh) });
    this.#event("rewriteCollection", { collection });
  }

  async ensureIndex(instructions: EnsureIndexInstructions): Promise<void> {
    const { collection, field, unique = false } = instructions;
    assertName(collection, "collection");
    assertName(field, "field");

    const target = await this.#getOrCreateCollection(collection);
    const existing = getIndex(target, field);
    if (existing && existing.unique === unique) return;

    const documents = await this.#collect({ collection, callback: () => true });
    buildIndex(collection, target, field, unique, documents);

    this.#effect({ op: "ensureIndex", collection, field, unique });
    this.#event("ensureIndex", { collection });
  }

  async dropSecondaryIndex(instructions: DropSecondaryIndexInstructions): Promise<void> {
    const { collection, field } = instructions;
    const target = await this.#getCollection(collection);
    if (!target) throw new CollectionNotFoundError(collection);
    this.#markDirty(collection);

    if (!dropIndexField(target, field)) return;

    this.#effect({ op: "dropSecondaryIndex", collection, field });
    this.#event("dropSecondaryIndex", { collection });
  }

  /** Documents expire `seconds` after the date stored in `field`. */
  async ensureTTL(instructions: EnsureTTLInstructions): Promise<void> {
    const { collection, field, seconds } = instructions;
    assertName(collection, "collection");
    assertName(field, "field");
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
      throw new ValidationError("ENSURE TTL ERROR: seconds must be a positive number");
    }

    const target = await this.#getOrCreateCollection(collection);
    if (!target.__ttls) target.__ttls = {};
    target.__ttls[field] = seconds;

    this.#effect({ op: "ensureTTL", collection, field, seconds });
    this.#event("ensureTTL", { collection });
  }

  // ------------------------------------------------------------------ internals

  #buildTransaction(): Transaction {
    return {
      create: (instructions) => this.create(instructions),
      createMany: (instructions) => this.createMany(instructions),
      update: (instructions) => this.update(instructions),
      updateMany: (instructions) => this.updateMany(instructions),
      destroy: (instructions) => this.destroy(instructions),
      destroyMany: (instructions) => this.destroyMany(instructions),
      find: (instructions) => this.find(instructions),
      findMany: (instructions) => this.findMany(instructions),
      count: (instructions) => this.count(instructions),
      dropCollection: (instructions) => this.dropCollection(instructions),
      dropIndex: (instructions) => this.dropIndex(instructions),
      rewriteCollection: (instructions) => this.rewriteCollection(instructions),
      ensureIndex: (instructions) => this.ensureIndex(instructions),
      dropSecondaryIndex: (instructions) => this.dropSecondaryIndex(instructions),
      ensureTTL: (instructions) => this.ensureTTL(instructions),
    };
  }

  async #commit(): Promise<void> {
    await this.#flushFileOps();

    if (this.#aof) await this.#aofLog.append(this.#pendingEffects);
    else if (this.#mutated) await this.#saveDB();

    this.#mutated = false;
    this.#pendingEffects = [];
    await this.#flushEvictions();
    this.#emitPending();
  }

  /**
   * Restores the last committed state. Dropping the cache entirely is heavier
   * than surgical undo but it is the only approach that is correct in every
   * mode: single file, folder, sharded, with or without an AOF.
   */
  async #rollback(error: unknown): Promise<void> {
    this.#pendingEffects = [];
    this.#pendingEvents = [];
    this.#pendingFileOps = [];
    this.#reset();
    this.emit("rollback", { error });
  }

  #reset(): void {
    this.#db = undefined;
    this.#mutated = false;
    this.#dirty.clear();
    this.#cache.clear();
    this.#pendingEvictions.clear();
    this.#aofReplayed = false;
  }

  async #ensureLoaded(): Promise<void> {
    if (!this.#db) {
      const loaded = this.#adapter.lazy ? undefined : await this.#adapter.loadDatabase();
      this.#db = loaded && typeof loaded === "object" ? loaded : {};
      for (const name of Object.keys(this.#db)) this.#normalize(this.#db[name]);
    }

    if (this.#aof && !this.#aofReplayed) {
      this.#aofReplayed = true;
      await this.#replayAof();
    }
  }

  #normalize(collection: Collection): Collection {
    if (!collection.__stats) collection.__stats = { inserted: 0, total: 0 };
    if (!collection.__id_map) collection.__id_map = {};
    normalizeSecondaryIndexes(collection);
    return collection;
  }

  /**
   * Records that a write happened. `dirty` drives which collection files a lazy
   * adapter rewrites; `mutated` keeps a read-only transaction from rewriting a
   * single file store for nothing.
   */
  #markDirty(collection: string): void {
    this.#mutated = true;
    if (this.#adapter.lazy) this.#dirty.add(collection);
  }

  #out<T>(value: T): T {
    return this.#clone ? cloneValue(value) : value;
  }

  #effect(effect: AofEffect): void {
    if (!this.#aof || this.#replaying || this.#suppressEffects) return;
    this.#pendingEffects.push(effect);
  }

  #event(name: string, payload: ChangeEvent): void {
    if (this.#replaying || this.#suppressEffects) return;
    this.#pendingEvents.push({ name, payload });
  }

  #emitPending(): void {
    const events = this.#pendingEvents;
    this.#pendingEvents = [];
    for (const event of events) this.emit(event.name, event.payload);
    if (events.length > 0) this.emit("commit", events);
  }

  #warn(message: string, detail?: unknown): void {
    this.emit("warning", { message, detail });
    if (this.#debug) console.error(`[sencillodb] ${message}`, detail ?? "");
  }

  #queueFileOp(operation: () => Promise<void>): void {
    this.#pendingFileOps.push(operation);
  }

  async #flushFileOps(): Promise<void> {
    const operations = this.#pendingFileOps;
    this.#pendingFileOps = [];
    for (const operation of operations) await operation();
  }

  async #saveDB(): Promise<void> {
    if (!this.#db) return;
    await this.#adapter.saveDatabase(this.#db, this.#dirty);
    this.#dirty.clear();
  }

  // ------------------------------------------------------------- cache & load

  #touch(key: string): void {
    if (!this.#cache.enabled) return;
    this.#pendingEvictions.delete(key);
    for (const evicted of this.#cache.touch(key)) this.#pendingEvictions.add(evicted);
  }

  /**
   * Evictions are applied only after a commit. Writing a dirty collection out
   * mid transaction would leave half of an aborted transaction on disk.
   */
  async #flushEvictions(): Promise<void> {
    if (this.#pendingEvictions.size === 0) return;

    const keys = [...this.#pendingEvictions];
    this.#pendingEvictions.clear();

    for (const key of keys) {
      if (this.#cache.has(key)) continue; // touched again before the flush
      const { collection, index } = parseCacheKey(key);
      const target = this.#db?.[collection];
      if (!target) continue;

      if (index === undefined) {
        if (this.#dirty.has(collection)) {
          await this.#adapter.saveCollection(collection, target);
          this.#dirty.delete(collection);
        }
        delete this.#db![collection];
        this.#cache.deleteCollection(encodeSegment(collection));
      } else {
        const bucket = target[index];
        if (bucket === undefined) continue;
        if (this.#dirty.has(collection)) {
          await this.#adapter.saveCollection(collection, target);
          this.#dirty.delete(collection);
        }
        delete target[index];
      }
    }
  }

  async #getCollection(name: string): Promise<Collection | undefined> {
    assertName(name, "collection");
    if (!this.#db) throw new DatabaseNotLoadedError();

    this.#touch(cacheKey(name));
    if (this.#db[name]) return this.#db[name];

    if (this.#adapter.lazy) {
      const loaded = await this.#adapter.loadCollection(name);
      if (loaded) this.#db[name] = this.#normalize(loaded);
    }

    return this.#db[name];
  }

  async #getOrCreateCollection(name: string): Promise<Collection> {
    const existing = await this.#getCollection(name);
    this.#markDirty(name);
    if (existing) return existing;

    const created = emptyCollection();
    this.#db![name] = created;
    return created;
  }

  async #getBucket(collection: string, index: string): Promise<any[] | undefined> {
    const target = this.#db?.[collection];
    if (!target) return undefined;

    if (!this.#adapter.sharded) return target[index] as any[] | undefined;

    const key = cacheKey(collection, index);
    if (target[index] !== undefined) {
      this.#touch(key);
      return target[index] as any[];
    }

    const loaded = await this.#adapter.loadShard(collection, index);
    if (loaded) {
      target[index] = loaded;
      this.#touch(key);
    }
    return target[index] as any[] | undefined;
  }

  async #bucketFor(collection: string, target: Collection, index: string): Promise<any[]> {
    const existing = await this.#getBucket(collection, index);
    if (existing) return existing;
    target[index] = [];
    if (this.#adapter.sharded) this.#touch(cacheKey(collection, index));
    return target[index] as any[];
  }

  #bucketNames(collection: Collection): string[] {
    return Object.keys(collection).filter((key) => !isMetaKey(key));
  }

  /** Brings every bucket of a sharded collection into memory. */
  async #loadAllBuckets(collection: string): Promise<void> {
    if (!this.#adapter.sharded) return;
    for (const index of await this.#adapter.listShards(collection)) {
      await this.#getBucket(collection, index);
    }
  }

  async #loadEverything(): Promise<void> {
    if (!this.#adapter.lazy) return;
    for (const name of await this.#adapter.listCollections()) {
      await this.#getCollection(name);
      await this.#loadAllBuckets(name);
    }
  }

  async #insert(collection: string, target: Collection, index: string, document: any): Promise<void> {
    const bucket = await this.#bucketFor(collection, target, index);
    indexDocument(collection, target, document); // throws before any mutation
    bucket.push(document);
    target.__id_map[document._id] = index;
    target.__stats.total++;
  }

  async #upsert(instructions: Instructions): Promise<any> {
    const { collection = "default", index, data } = instructions;
    const seed = data !== undefined ? applyUpdateOperators({ ...data }, instructions) : upsertSeed(instructions);
    delete seed._id;
    return this.create({ collection, index, data: seed });
  }

  /** Finds a document by id in a single pass and repairs a stale id map. */
  async #locate(
    collection: string,
    target: Collection,
    id: number
  ): Promise<{ index: string; position: number; doc: any } | undefined> {
    const mapped = target.__id_map?.[id];
    if (mapped !== undefined) {
      const bucket = await this.#getBucket(collection, mapped);
      if (bucket) {
        const position = bucket.findIndex((document: any) => document._id === id);
        if (position !== -1) return { index: mapped, position, doc: bucket[position] };
      }
    }

    await this.#loadAllBuckets(collection);
    for (const name of this.#bucketNames(target)) {
      const bucket = target[name] as any[];
      const position = bucket.findIndex((document: any) => document._id === id);
      if (position !== -1) {
        target.__id_map[id] = name;
        return { index: name, position, doc: bucket[position] };
      }
    }

    if (mapped !== undefined) delete target.__id_map[id];
    return undefined;
  }

  // ---------------------------------------------------------------- queries

  #expired(collection: Collection, document: any): boolean {
    const ttls = collection.__ttls;
    if (!ttls) return false;

    const now = Date.now();
    for (const field of Object.keys(ttls)) {
      const stamp = toTimestamp(getPath(document, field));
      if (stamp === undefined) continue;
      if (stamp + ttls[field] * 1000 <= now) return true;
    }
    return false;
  }

  /** Ids a secondary index can supply for this filter, if any. */
  #candidateIds(collection: Collection, filter: any): number[] | undefined {
    if (!filter || !collection.__secondary_indexes) return undefined;

    for (const field of Object.keys(filter)) {
      if (field.startsWith("$")) continue;
      if (!getIndex(collection, field)) continue;

      const condition = filter[field];

      const equality = equalityTarget(condition);
      if (equality) {
        if (equality.value === undefined) continue;
        return equalityIds(collection, field, equality.value);
      }

      const values = inTarget(condition);
      if (values) return [...new Set(unionIds(collection, field, values))];

      const bounds = rangeTarget(condition);
      if (bounds) return rangeIds(collection, field, bounds);
    }

    return undefined;
  }

  async #docById(collection: string, target: Collection, id: number): Promise<any | undefined> {
    const index = target.__id_map?.[id];
    if (index === undefined) return undefined;
    const bucket = await this.#getBucket(collection, index);
    return bucket?.find((document: any) => document._id === id);
  }

  async #findOne(instructions: Instructions): Promise<any | undefined> {
    const { collection = "default", callback, index, filter } = instructions;

    const target = await this.#getCollection(collection);
    if (!target) throw new CollectionNotFoundError(collection);

    const matcher = match(filter, callback);
    const restrictTo = typeof index === "string" ? index : undefined;

    const candidates = this.#candidateIds(target, filter);
    if (candidates) {
      for (const id of candidates) {
        // The index spans every bucket, so an explicit `index` must still be
        // honoured or the same query would answer differently with an index.
        if (restrictTo !== undefined && target.__id_map?.[id] !== restrictTo) continue;
        const document = await this.#docById(collection, target, id);
        if (!document || this.#expired(target, document)) continue;
        if (matcher(document)) return document;
      }
      return undefined;
    }

    if (restrictTo !== undefined) {
      const bucket = await this.#getBucket(collection, restrictTo);
      if (!bucket) throw new IndexNotFoundError(restrictTo);
      return bucket.find((document) => !this.#expired(target, document) && matcher(document));
    }

    await this.#loadAllBuckets(collection);
    for (const name of this.#bucketNames(target)) {
      const found = (target[name] as any[]).find(
        (document) => !this.#expired(target, document) && matcher(document)
      );
      if (found) return found;
    }

    return undefined;
  }

  /** Live (uncloned) documents matching the query, unsorted. */
  async #collect(instructions: Instructions): Promise<any[]> {
    const { collection = "default", callback, index, filter } = instructions;

    const target = await this.#getCollection(collection);
    if (!target) throw new CollectionNotFoundError(collection);

    const matcher = match(filter, callback);
    const restrictTo = typeof index === "string" ? index : undefined;
    const results: any[] = [];

    const candidates = this.#candidateIds(target, filter);
    if (candidates) {
      for (const id of candidates) {
        if (restrictTo !== undefined && target.__id_map?.[id] !== restrictTo) continue;
        const document = await this.#docById(collection, target, id);
        if (!document || this.#expired(target, document)) continue;
        if (matcher(document)) results.push(document);
      }
      return results;
    }

    if (restrictTo !== undefined) {
      const bucket = await this.#getBucket(collection, restrictTo);
      if (!bucket) throw new IndexNotFoundError(restrictTo);
      for (const document of bucket) {
        if (!this.#expired(target, document) && matcher(document)) results.push(document);
      }
      return results;
    }

    await this.#loadAllBuckets(collection);
    for (const name of this.#bucketNames(target)) {
      for (const document of target[name] as any[]) {
        if (!this.#expired(target, document) && matcher(document)) results.push(document);
      }
    }

    return results;
  }

  async #populate(item: any, rules: { field: string; collection: string; targetField?: string }[]): Promise<any> {
    if (!item) return item;
    const populated = { ...item };

    for (const rule of rules) {
      const { field, collection, targetField = "_id" } = rule;
      const value = populated[field];
      if (!value) continue;

      const target = await this.#getCollection(collection);
      if (!target) continue;

      let related: any = null;

      if (targetField === "_id" && typeof value === "number") {
        related = (await this.#docById(collection, target, value)) ?? null;
      } else {
        await this.#loadAllBuckets(collection);
        for (const name of this.#bucketNames(target)) {
          const found = (target[name] as any[]).find((document) => getPath(document, targetField) === value);
          if (found) {
            related = found;
            break;
          }
        }
      }

      if (related) populated[field] = related;
    }

    return populated;
  }

  async #purgeExpired(): Promise<void> {
    if (!this.#db) return;

    for (const name of Object.keys(this.#db)) {
      const target = this.#db[name];
      if (!target.__ttls) continue;
      await this.#loadAllBuckets(name);

      let removed = 0;
      for (const bucketName of this.#bucketNames(target)) {
        const bucket = target[bucketName] as any[];
        for (let position = bucket.length - 1; position >= 0; position--) {
          const document = bucket[position];
          if (!this.#expired(target, document)) continue;
          bucket.splice(position, 1);
          delete target.__id_map[document._id];
          unindexDocument(target, document);
          removed++;
          this.#event("expire", { collection: name, index: bucketName, _id: document._id, doc: document });
        }
      }

      if (removed > 0) {
        target.__stats.total -= removed;
        this.#markDirty(name);
      }
    }
  }

  // -------------------------------------------------------------------- AOF

  /**
   * Replays logged effects. Every effect is idempotent, so replaying over a
   * store that already contains some of them (for example after an evicted
   * collection was written out) cannot duplicate data.
   */
  async #replayAof(): Promise<void> {
    if (!this.#aofLog.exists()) return;

    const { effects, skipped } = await this.#aofLog.read();
    if (skipped.length > 0) this.#warn(`skipped ${skipped.length} unreadable AOF line(s)`, skipped);

    this.#replaying = true;
    try {
      for (const effect of effects) {
        try {
          await this.#applyEffect(effect);
        } catch (error) {
          this.#warn("failed to replay AOF entry", { effect, error });
        }
      }
    } finally {
      this.#replaying = false;
    }
  }

  async #applyEffect(effect: AofEffect): Promise<void> {
    switch (effect.op) {
      case "create":
      case "update": {
        const target = await this.#getOrCreateCollection(effect.collection);
        await this.#removeById(effect.collection, target, effect.doc._id);
        await this.#insert(effect.collection, target, effect.index, effect.doc);
        target.__stats.inserted = Math.max(target.__stats.inserted, effect.doc._id);
        return;
      }
      case "destroy": {
        const target = await this.#getCollection(effect.collection);
        if (!target) return;
        this.#markDirty(effect.collection);
        await this.#removeById(effect.collection, target, effect._id);
        return;
      }
      case "dropCollection": {
        const target = await this.#getCollection(effect.collection);
        if (!target) return;
        delete this.#db![effect.collection];
        this.#dirty.delete(effect.collection);
        this.#cache.deleteCollection(encodeSegment(effect.collection));
        this.#queueFileOp(() => this.#adapter.removeCollection(effect.collection));
        return;
      }
      case "dropIndex": {
        const target = await this.#getCollection(effect.collection);
        if (!target) return;
        const bucket = await this.#getBucket(effect.collection, effect.index);
        if (!bucket) return;
        this.#markDirty(effect.collection);
        delete target[effect.index];
        target.__stats.total -= bucket.length;
        for (const document of bucket) {
          delete target.__id_map[document._id];
          unindexDocument(target, document);
        }
        this.#cache.delete(cacheKey(effect.collection, effect.index));
        if (this.#adapter.sharded) {
          this.#queueFileOp(() => this.#adapter.removeShard(effect.collection, effect.index));
        }
        return;
      }
      case "replaceCollection": {
        await this.#getCollection(effect.collection);
        this.#db![effect.collection] = this.#normalize(cloneValue(effect.data));
        this.#markDirty(effect.collection);
        this.#cache.deleteCollection(encodeSegment(effect.collection));
        this.#touch(cacheKey(effect.collection));
        if (this.#adapter.sharded) {
          this.#queueFileOp(() => this.#adapter.removeCollection(effect.collection));
        }
        return;
      }
      case "ensureIndex": {
        const target = await this.#getOrCreateCollection(effect.collection);
        const documents = await this.#collect({ collection: effect.collection, callback: () => true });
        buildIndex(effect.collection, target, effect.field, effect.unique, documents);
        return;
      }
      case "dropSecondaryIndex": {
        const target = await this.#getCollection(effect.collection);
        if (!target) return;
        this.#markDirty(effect.collection);
        dropIndexField(target, effect.field);
        return;
      }
      case "ensureTTL": {
        const target = await this.#getOrCreateCollection(effect.collection);
        if (!target.__ttls) target.__ttls = {};
        target.__ttls[effect.field] = effect.seconds;
        return;
      }
    }
  }

  async #removeById(collection: string, target: Collection, id: number): Promise<void> {
    const located = await this.#locate(collection, target, id);
    if (!located) return;
    (target[located.index] as any[]).splice(located.position, 1);
    target.__stats.total--;
    delete target.__id_map[id];
    unindexDocument(target, located.doc);
  }
}
