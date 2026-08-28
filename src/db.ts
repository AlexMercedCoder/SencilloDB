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
  indexKey,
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
  type CollectionHandle,
  type Collection,
  type DatabaseSchema,
  type DatabaseStats,
  type Database,
  type DropSecondaryIndexInstructions,
  type EnsureIndexInstructions,
  type EnsureTTLInstructions,
  type IndexInstruction,
  type Instructions,
  type IntegrityReport,
  type Migration,
  type Page,
  type QueryPlan,
  type SencilloConfig,
  type Transaction,
} from "./types.js";
import {
  Mutex,
  assertName,
  cacheKey,
  cloneValue,
  encodeSegment,
  normalizeDocument,
  normalizeJsonValue,
  parseCacheKey,
  toTimestamp,
} from "./utils.js";

const MIGRATIONS_COLLECTION = "__migrations";

const emptyCollection = (): Collection => ({
  __stats: { inserted: 0, total: 0 },
  __id_map: {},
});

const resolveCreateIndex = (
  index: IndexInstruction | undefined,
  data: any,
): string => {
  if (index === undefined || index === null) return "default";
  if (typeof index === "string") return index;
  if (typeof index === "function") return String(index(data));
  if (typeof index === "object" && index.new !== undefined) {
    return typeof index.new === "function"
      ? String(index.new(data))
      : index.new;
  }
  return "default";
};

const assertBucketName = (name: string): string => {
  assertName(name, "index");
  if (isMetaKey(name))
    throw new ValidationError(
      `'${name}' is reserved and cannot be used as an index`,
    );
  return name;
};

export class SencilloDB<
  Schema extends DatabaseSchema = DatabaseSchema,
> extends EventEmitter {
  #adapter: StorageAdapter;
  #aof: boolean;
  #aofLog: AofLog;
  #aofReplayed = false;
  #cache: LruCache;
  #clone: boolean;
  #db: Database | undefined;
  #debug: boolean;
  #dirty = new Set<string>();
  #dirtyShards = new Map<string, Set<string>>();
  #mutated = false;
  #lock: FileLock | undefined;
  #mutex = new Mutex();
  #pendingEffects: AofEffect[] = [];
  #pendingEvents: { name: string; payload: ChangeEvent }[] = [];
  #pendingEvictions = new Set<string>();
  #pendingFileOps: (() => Promise<void>)[] = [];
  #replaying = false;
  #suppressEffects = false;
  #autoCompact: false | { maxBytes?: number; maxEffects?: number };
  #aofEffects = 0;

  constructor(config: SencilloConfig = { file: "./sencillo.json" }) {
    super();

    if (config.sharding && !config.folder) {
      throw new ValidationError("Sharding requires folder mode to be enabled.");
    }
    if (config.folder && config.file) {
      throw new ValidationError("Use either 'file' or 'folder', not both.");
    }
    if (config.folder && (config.loadHook || config.saveHook)) {
      throw new ValidationError(
        "loadHook/saveHook are only supported in single file mode.",
      );
    }

    this.#adapter = createAdapter(config);
    this.#adapter.init();

    this.#aof = Boolean(config.aof);
    this.#aofLog = new AofLog(
      this.#adapter.aofFile,
      config.appendfsync || "everysec",
    );
    this.#cache = new LruCache(config.maxCacheSize || 0);
    this.#clone = config.clone !== false;
    this.#debug = Boolean(config.debug);
    this.#autoCompact = config.autoCompact ?? false;

    if (this.#autoCompact && !this.#aof) {
      throw new ValidationError("autoCompact requires aof: true");
    }

    if (
      !Number.isInteger(config.maxCacheSize ?? 0) ||
      (config.maxCacheSize ?? 0) < 0
    ) {
      throw new ValidationError("maxCacheSize must be a non negative integer");
    }
    if (this.#autoCompact) {
      const { maxBytes, maxEffects } = this.#autoCompact;
      if (
        maxBytes !== undefined &&
        (!Number.isFinite(maxBytes) || maxBytes <= 0)
      ) {
        throw new ValidationError(
          "autoCompact.maxBytes must be a positive number",
        );
      }
      if (
        maxEffects !== undefined &&
        (!Number.isInteger(maxEffects) || maxEffects <= 0)
      ) {
        throw new ValidationError(
          "autoCompact.maxEffects must be a positive integer",
        );
      }
      if (maxBytes === undefined && maxEffects === undefined) {
        throw new ValidationError(
          "autoCompact requires maxBytes or maxEffects",
        );
      }
    }

    if (config.lock) {
      this.#lock = new FileLock(
        this.#adapter.lockFile,
        typeof config.lock === "object" ? config.lock : {},
      );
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

        let payload: T;
        try {
          payload = await callback(this.#buildTransaction());
        } catch (error) {
          await this.#rollback(error);
          throw error;
        }

        try {
          await this.#commit();
        } catch (error) {
          await this.#rollback(error);
          throw error;
        }

        // Observers run only after durability and can never turn a committed
        // transaction into a rejected/"rolled back" one.
        this.#emitPending();
        return payload;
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
        if (this.#lock) this.#reset();
        this.#pendingFileOps = [];
        await this.#ensureLoaded();

        if (this.#adapter.lazy) {
          for (const name of await this.#adapter.listCollections())
            await this.#getCollection(name);
          for (const name of Object.keys(this.#db!)) this.#dirty.add(name);
        }

        await this.#purgeExpired();
        await this.#saveDB();
        await this.#flushFileOps();
        await this.#aofLog.truncate();
        this.#aofEffects = 0;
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
      await this.#lock?.acquire();
      try {
        if (this.#db && this.#dirty.size > 0) await this.#saveDB();
        this.#reset();
      } finally {
        await this.#lock?.release();
      }
    });
  }

  // -------------------------------------------------------------- whole store

  /** Loads every collection (and shard) and returns a plain object copy. */
  async export(): Promise<Database> {
    return this.#mutex.runExclusive(async () => {
      await this.#lock?.acquire();
      try {
        if (this.#lock) this.#reset();
        await this.#ensureLoaded();
        await this.#loadEverything();
        return cloneValue(this.#db!);
      } finally {
        await this.#lock?.release();
      }
    });
  }

  /**
   * Replaces (or merges into) the store with a previously exported object.
   * The result is written straight through and the AOF is reset.
   */
  async import(
    data: Database,
    options: { merge?: boolean } = {},
  ): Promise<void> {
    if (!data || typeof data !== "object")
      throw new ValidationError("IMPORT ERROR: data must be an object");
    data = normalizeJsonValue(data, "import") as Database;

    return this.#mutex.runExclusive(async () => {
      await this.#lock?.acquire();
      try {
        if (this.#lock) this.#reset();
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
            if (this.#adapter.sharded)
              this.#queueFileOp(() => this.#adapter.removeCollection(name));
          } else {
            for (const key of Object.keys(collection))
              this.#db![name][key] = collection[key];
          }
          this.#dirty.add(name);
        }

        await this.#saveDB();
        await this.#flushFileOps();
        await this.#aofLog.truncate();
        this.#aofEffects = 0;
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

  /** Operational metrics without exposing mutable internal state. */
  async stats(): Promise<DatabaseStats> {
    return this.#mutex.runExclusive(async () => {
      await this.#lock?.acquire();
      try {
        if (this.#lock) this.#reset();
        await this.#ensureLoaded();
        await this.#loadEverything();
        const collections: DatabaseStats["collections"] = {};
        let totalDocuments = 0;
        for (const [name, collection] of Object.entries(this.#db!)) {
          collections[name] = {
            ...collection.__stats,
            buckets: this.#bucketNames(collection).length,
            secondaryIndexes: Object.keys(collection.__secondary_indexes || {})
              .length,
          };
          totalDocuments += collection.__stats.total;
        }
        return {
          collections,
          totalDocuments,
          cacheEntries: this.#cache.size,
          aofBytes: await this.#aofLog.size(),
        };
      } finally {
        await this.#lock?.release();
      }
    });
  }

  /** Describes the primary access path a query will use. */
  async explain(instructions: Instructions): Promise<QueryPlan> {
    return this.#mutex.runExclusive(async () => {
      await this.#ensureLoaded();
      const collectionName = instructions.collection ?? "default";
      const collection = await this.#getCollection(collectionName);
      if (!collection) throw new CollectionNotFoundError(collectionName);
      if (
        instructions._id !== undefined ||
        equalityTarget(instructions.filter?._id)
      ) {
        return {
          strategy: "id",
          collection: collectionName,
          estimatedCandidates: 1,
          sortInMemory: Boolean(instructions.sort),
        };
      }
      if (typeof instructions.index === "string") {
        const bucket = await this.#getBucket(
          collectionName,
          instructions.index,
        );
        return {
          strategy: "bucket",
          collection: collectionName,
          estimatedCandidates: bucket?.length ?? 0,
          sortInMemory: Boolean(instructions.sort),
        };
      }
      for (const field of Object.keys(instructions.filter || {})) {
        const index = getIndex(collection, field);
        if (!index) continue;
        const ids = this.#candidateIds(collection, {
          [field]: instructions.filter![field],
        });
        return {
          strategy: "secondary-index",
          collection: collectionName,
          field,
          estimatedCandidates: ids?.length,
          sortInMemory: Boolean(instructions.sort),
        };
      }
      return {
        strategy: "collection-scan",
        collection: collectionName,
        estimatedCandidates: collection.__stats.total,
        sortInMemory: true,
      };
    });
  }

  /** Checks metadata and secondary indexes against the stored documents. */
  async validate(): Promise<IntegrityReport> {
    const data = await this.export();
    const issues: IntegrityReport["issues"] = [];
    let checkedDocuments = 0;
    for (const [name, collection] of Object.entries(data)) {
      const seen = new Set<number>();
      for (const bucketName of this.#bucketNames(collection)) {
        for (const document of collection[bucketName] as any[]) {
          checkedDocuments++;
          if (!Number.isInteger(document?._id) || document._id <= 0) {
            issues.push({
              collection: name,
              code: "INVALID_ID",
              message: `bucket '${bucketName}' contains an invalid _id`,
            });
            continue;
          }
          if (seen.has(document._id))
            issues.push({
              collection: name,
              code: "DUPLICATE_ID",
              message: `_id ${document._id} appears more than once`,
            });
          seen.add(document._id);
          if (collection.__id_map[document._id] !== bucketName) {
            issues.push({
              collection: name,
              code: "ID_MAP",
              message: `_id ${document._id} is mapped to the wrong bucket`,
            });
          }
          for (const [field, index] of Object.entries(
            collection.__secondary_indexes || {},
          )) {
            const value = getPath(document, field);
            if (
              value !== undefined &&
              !index.values[indexKey(value)]?.includes(document._id)
            ) {
              issues.push({
                collection: name,
                code: "SECONDARY_INDEX",
                message: `_id ${document._id} is missing from index '${field}'`,
              });
            }
          }
        }
      }
      if (collection.__stats.total !== seen.size) {
        issues.push({
          collection: name,
          code: "TOTAL",
          message: `stats.total is ${collection.__stats.total}, expected ${seen.size}`,
        });
      }
      for (const id of Object.keys(collection.__id_map)) {
        if (!seen.has(Number(id)))
          issues.push({
            collection: name,
            code: "STALE_ID_MAP",
            message: `_id ${id} is mapped but missing`,
          });
      }
    }
    return {
      ok: issues.length === 0,
      checkedCollections: Object.keys(data).length,
      checkedDocuments,
      issues,
    };
  }

  /** Rebuilds stats, id maps, and secondary indexes from document buckets. */
  async repair(): Promise<IntegrityReport> {
    await this.transaction(async () => {
      await this.#loadEverything();
      for (const [name, collection] of Object.entries(this.#db!)) {
        const documents: any[] = [];
        const idMap: Record<number, string> = {};
        let maxId = 0;
        for (const bucketName of this.#bucketNames(collection)) {
          for (const document of collection[bucketName] as any[]) {
            if (
              !Number.isInteger(document?._id) ||
              document._id <= 0 ||
              idMap[document._id] !== undefined
            )
              continue;
            idMap[document._id] = bucketName;
            maxId = Math.max(maxId, document._id);
            documents.push(document);
          }
          this.#markDirty(name, bucketName);
        }
        collection.__id_map = idMap;
        collection.__stats = {
          inserted: Math.max(collection.__stats.inserted, maxId),
          total: documents.length,
        };
        for (const [field, definition] of Object.entries(
          collection.__secondary_indexes || {},
        )) {
          buildIndex(name, collection, field, definition.unique, documents);
        }
        this.#markDirty(name);
        this.#effect({
          op: "replaceCollection",
          collection: name,
          data: cloneValue(collection),
        });
      }
    });
    const report = await this.validate();
    for (const issue of report.issues) issue.repaired = false;
    return report;
  }

  /** Runs any migration whose version has not been recorded yet, in order. */
  async migrate(migrations: Migration[]): Promise<number[]> {
    const applied: number[] = [];

    for (const migration of [...migrations].sort(
      (a, b) => a.version - b.version,
    )) {
      if (
        typeof migration.version !== "number" ||
        typeof migration.up !== "function"
      ) {
        throw new ValidationError(
          "MIGRATION ERROR: each migration needs a numeric version and an up()",
        );
      }

      const ran = await this.transaction(async (tx) => {
        const record = await tx
          .find({
            collection: MIGRATIONS_COLLECTION,
            filter: { version: migration.version },
          })
          .catch((error) => {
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

  /** Typed, transaction-safe operations scoped to one collection. */
  collection<K extends keyof Schema & string>(
    name: K,
  ): CollectionHandle<Schema[K]> {
    assertName(name, "collection");
    const run = <T>(operation: (tx: Transaction) => Promise<T>): Promise<T> =>
      this.transaction(operation);
    const scoped = (instructions: object = {}): Instructions => ({
      ...(instructions as Instructions),
      collection: name,
    });
    const page = async (instructions: any = {}): Promise<Page<Schema[K]>> => {
      if (instructions.sort)
        throw new ValidationError(
          "PAGE ERROR: cursor pagination uses ascending _id order",
        );
      const limit = instructions.limit ?? 100;
      if (!Number.isInteger(limit) || limit <= 0)
        throw new ValidationError("PAGE ERROR: limit must be positive");
      const rows = await run((tx) =>
        tx.findMany(scoped({ ...instructions, limit: limit + 1 })),
      );
      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      return {
        items,
        nextCursor: hasMore ? items[items.length - 1]?._id : undefined,
      } as Page<Schema[K]>;
    };
    const stream = async function* (instructions: any = {}) {
      if (instructions.sort)
        throw new ValidationError(
          "STREAM ERROR: streaming uses ascending _id order",
        );
      const batchSize = instructions.limit ?? 100;
      let cursor = instructions.cursor;
      for (;;) {
        const result = await page({
          ...instructions,
          cursor,
          limit: batchSize,
        });
        for (const item of result.items) yield item;
        if (result.nextCursor === undefined) return;
        cursor = result.nextCursor;
      }
    };
    return {
      create: (instructions) => run((tx) => tx.create(scoped(instructions))),
      createMany: (instructions) =>
        run((tx) => tx.createMany(scoped(instructions))),
      update: (instructions) => run((tx) => tx.update(scoped(instructions))),
      updateMany: (instructions) =>
        run((tx) => tx.updateMany(scoped(instructions))),
      destroy: (instructions) => run((tx) => tx.destroy(scoped(instructions))),
      destroyMany: (instructions) =>
        run((tx) => tx.destroyMany(scoped(instructions))),
      find: (instructions = {}) => run((tx) => tx.find(scoped(instructions))),
      findMany: (instructions = {}) =>
        run((tx) => tx.findMany(scoped(instructions))),
      count: (instructions = {}) => run((tx) => tx.count(scoped(instructions))),
      page,
      stream,
      ensureIndex: (field, options = {}) =>
        run((tx) =>
          tx.ensureIndex({ collection: name, field, unique: options.unique }),
        ),
      ensureTTL: (field, seconds) =>
        run((tx) => tx.ensureTTL({ collection: name, field, seconds })),
    } as CollectionHandle<Schema[K]>;
  }

  // ------------------------------------------------------------------ writing

  async create(instructions: Instructions): Promise<any> {
    const { collection = "default", index, data } = instructions;
    if (data === undefined)
      throw new ValidationError("CREATE ERROR: no data given");
    const normalized = normalizeDocument(data, "create.data");

    const target = await this.#getOrCreateCollection(collection);
    const bucketName = assertBucketName(resolveCreateIndex(index, normalized));
    const document = { ...normalized, _id: target.__stats.inserted + 1 };

    await this.#insert(collection, target, bucketName, document);
    target.__stats.inserted = Math.max(target.__stats.inserted, document._id);

    this.#effect({
      op: "create",
      collection,
      index: bucketName,
      doc: document,
    });
    this.#event("create", {
      collection,
      index: bucketName,
      _id: document._id,
      doc: document,
    });

    return this.#out(document);
  }

  async createMany(instructions: Instructions): Promise<any[]> {
    const { collection = "default", data, index } = instructions;
    if (!Array.isArray(data))
      throw new ValidationError("CREATE MANY ERROR: data must be an array");

    const results = [];
    for (const item of data) {
      results.push(await this.create({ collection, data: item, index }));
    }
    return results;
  }

  async update(instructions: Instructions): Promise<any> {
    const {
      collection = "default",
      data,
      index,
      filter,
      upsert,
    } = instructions;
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
      const candidate = await this.#findOne({
        collection,
        filter,
        index,
        callback: instructions.callback,
      });
      if (candidate) id = candidate._id;
    }

    const located =
      id === undefined ? undefined : await this.#locate(collection, target, id);
    if (!located) {
      if (upsert) return this.#upsert(instructions);
      throw new DocumentNotFoundError(id ?? "filter");
    }

    const previous = located.doc;
    const next =
      data !== undefined
        ? normalizeDocument(data, "update.data")
        : { ...previous };
    if (operators) applyUpdateOperators(next, instructions);
    next._id = previous._id;

    let bucketName = located.index;
    if (index !== undefined)
      bucketName = assertBucketName(resolveCreateIndex(index, next));
    this.#markDirty(collection, located.index);
    this.#markDirty(collection, bucketName);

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

    this.#effect({
      op: "update",
      collection,
      _id: next._id,
      index: bucketName,
      doc: next,
    });
    this.#event("update", {
      collection,
      index: bucketName,
      _id: next._id,
      doc: next,
    });

    return this.#out(next);
  }

  /** Applies the same patch to every document matching `filter`. */
  async updateMany(instructions: Instructions): Promise<any[]> {
    const {
      collection = "default",
      filter,
      callback,
      index,
      data,
    } = instructions;
    const operators = hasUpdateOperators(instructions);

    if (data === undefined && !operators) {
      throw new ValidationError("UPDATE MANY ERROR: no data given");
    }

    const matches = await this.#collect({
      collection,
      filter,
      callback,
      index,
    });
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
        }),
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
      const candidate = await this.#findOne({
        collection,
        filter,
        callback: instructions.callback,
      });
      if (candidate) id = candidate._id;
    }

    const located =
      id === undefined ? undefined : await this.#locate(collection, target, id);
    if (!located) throw new DocumentNotFoundError(id ?? "filter");
    this.#markDirty(collection, located.index);

    (target[located.index] as any[]).splice(located.position, 1);
    target.__stats.total--;
    delete target.__id_map[located.doc._id];
    unindexDocument(target, located.doc);

    this.#effect({ op: "destroy", collection, _id: located.doc._id });
    this.#event("destroy", {
      collection,
      index: located.index,
      _id: located.doc._id,
      doc: located.doc,
    });

    return this.#out(located.doc);
  }

  /** Removes every document matching `filter`. */
  async destroyMany(instructions: Instructions): Promise<any[]> {
    const { collection = "default", filter, callback, index } = instructions;
    const matches = await this.#collect({
      collection,
      filter,
      callback,
      index,
    });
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
    if (instructions.populate)
      return this.#out(await this.#populate(document, instructions.populate));
    return this.#out(document);
  }

  async findMany(instructions: Instructions): Promise<any[]> {
    const { sort, limit, skip, populate } = instructions;
    this.#validatePagination(instructions);
    let results = await this.#collect(instructions);

    results.sort(sort || ((a: any, b: any) => a._id - b._id));

    if (skip || limit !== undefined) {
      const start = skip && skip > 0 ? skip : 0;
      results = results.slice(
        start,
        limit === undefined ? undefined : start + limit,
      );
    }

    if (populate) {
      const populated = [];
      const cache = new Map<string, any>();
      for (const document of results)
        populated.push(await this.#populate(document, populate, cache));
      return this.#out(populated);
    }

    return this.#out(results);
  }

  /** Number of documents matching the query, without materialising them. */
  async count(instructions: Instructions): Promise<number> {
    this.#validatePagination(instructions);
    const {
      collection = "default",
      callback,
      index,
      filter,
      cursor,
    } = instructions;
    const target = await this.#getCollection(collection);
    if (!target) throw new CollectionNotFoundError(collection);
    if (
      !callback &&
      !filter &&
      index === undefined &&
      cursor === undefined &&
      !target.__ttls
    )
      return target.__stats.total;

    const matcher = match(filter, callback);
    const restrictTo = typeof index === "string" ? index : undefined;
    const candidates =
      instructions._id !== undefined
        ? [instructions._id]
        : this.#candidateIds(target, filter);
    let total = 0;
    if (candidates) {
      for (const id of candidates) {
        if (restrictTo !== undefined && target.__id_map[id] !== restrictTo)
          continue;
        const document = await this.#docById(collection, target, id);
        if (
          document &&
          !this.#expired(target, document) &&
          (cursor === undefined || document._id > cursor) &&
          matcher(document)
        )
          total++;
      }
      return total;
    }
    const buckets =
      restrictTo !== undefined
        ? [restrictTo]
        : (await this.#loadAllBuckets(collection), this.#bucketNames(target));
    for (const name of buckets) {
      const bucket = await this.#getBucket(collection, name);
      if (!bucket) {
        if (restrictTo !== undefined) throw new IndexNotFoundError(name);
        continue;
      }
      for (const document of bucket) {
        if (
          !this.#expired(target, document) &&
          (cursor === undefined || document._id > cursor) &&
          matcher(document)
        )
          total++;
      }
    }
    return total;
  }

  #validatePagination(instructions: Instructions): void {
    for (const name of ["limit", "skip", "cursor"] as const) {
      const value = instructions[name];
      if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
        throw new ValidationError(`${name} must be a non negative integer`);
      }
    }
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
    if (typeof index !== "string")
      throw new ValidationError("DROP INDEX ERROR: index must be a string");

    const target = await this.#getCollection(collection);
    if (!target) throw new CollectionNotFoundError(collection);
    this.#markDirty(collection);
    this.#markDirty(collection, index);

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
    if (this.#adapter.sharded)
      this.#queueFileOp(() => this.#adapter.removeShard(collection, index));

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

    const indexSpecs = Object.entries(target.__secondary_indexes || {}).map(
      ([field, definition]) => ({
        field,
        unique: definition.unique,
      }),
    );
    const ttls = target.__ttls ? { ...target.__ttls } : undefined;

    const previousBuckets = new Set(this.#bucketNames(target));
    if (this.#adapter.sharded) {
      for (const name of await this.#adapter.listShards(collection))
        previousBuckets.add(name);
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
        if (!remaining.has(name))
          this.#queueFileOp(() => this.#adapter.removeShard(collection, name));
      }
    }

    this.#effect({
      op: "replaceCollection",
      collection,
      data: cloneValue(fresh),
    });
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

  async dropSecondaryIndex(
    instructions: DropSecondaryIndexInstructions,
  ): Promise<void> {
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
    if (
      typeof seconds !== "number" ||
      !Number.isFinite(seconds) ||
      seconds <= 0
    ) {
      throw new ValidationError(
        "ENSURE TTL ERROR: seconds must be a positive number",
      );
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
      dropSecondaryIndex: (instructions) =>
        this.dropSecondaryIndex(instructions),
      ensureTTL: (instructions) => this.ensureTTL(instructions),
    };
  }

  async #commit(): Promise<void> {
    if (this.#aof) {
      await this.#aofLog.append(this.#pendingEffects);
      this.#aofEffects += this.#pendingEffects.length;
      // The append is the durability boundary. Cleanup/automatic compaction
      // after that point is maintenance and must not make a committed write
      // appear to have rolled back.
      try {
        await this.#flushFileOps();
        if (await this.#shouldAutoCompact()) {
          await this.#saveDB();
          await this.#aofLog.truncate();
          this.#aofEffects = 0;
        }
      } catch (error) {
        this.#warn("post-commit AOF maintenance failed", error);
      }
    } else if (this.#mutated) {
      // First make the replacement state durable, then remove obsolete files.
      // A failed deletion leaves an orphan that current metadata ignores; it
      // never destroys the previously committed data before its replacement.
      await this.#saveDB();
      await this.#flushFileOps();
    }

    this.#mutated = false;
    this.#pendingEffects = [];
    await this.#flushEvictions();
  }

  async #shouldAutoCompact(): Promise<boolean> {
    if (!this.#autoCompact || !this.#aof) return false;
    if (
      this.#autoCompact.maxEffects !== undefined &&
      this.#aofEffects >= this.#autoCompact.maxEffects
    )
      return true;
    return (
      this.#autoCompact.maxBytes !== undefined &&
      (await this.#aofLog.size()) >= this.#autoCompact.maxBytes
    );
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
    this.#safeEmit("rollback", { error });
  }

  #reset(): void {
    this.#db = undefined;
    this.#mutated = false;
    this.#dirty.clear();
    this.#dirtyShards.clear();
    this.#cache.clear();
    this.#pendingEvictions.clear();
    this.#aofReplayed = false;
  }

  async #ensureLoaded(): Promise<void> {
    if (!this.#db) {
      const loaded = this.#adapter.lazy
        ? undefined
        : await this.#adapter.loadDatabase();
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
  #markDirty(collection: string, index?: string): void {
    this.#mutated = true;
    if (this.#adapter.lazy) {
      this.#dirty.add(collection);
      if (this.#adapter.sharded && index !== undefined) {
        let shards = this.#dirtyShards.get(collection);
        if (!shards) this.#dirtyShards.set(collection, (shards = new Set()));
        shards.add(index);
      }
    }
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
    for (const event of events) this.#safeEmit(event.name, event.payload);
    if (events.length > 0) this.#safeEmit("commit", events);
  }

  #warn(message: string, detail?: unknown): void {
    this.#safeEmit("warning", { message, detail });
    if (this.#debug) console.error(`[sencillodb] ${message}`, detail ?? "");
  }

  #safeEmit(name: string, payload: unknown): void {
    for (const listener of this.rawListeners(name)) {
      try {
        listener.call(this, payload);
      } catch (error) {
        if (name !== "warning") {
          for (const warningListener of this.rawListeners("warning")) {
            try {
              warningListener.call(this, {
                message: `listener for '${name}' threw`,
                detail: error,
              });
            } catch {
              // Observer failures are deliberately isolated from persistence.
            }
          }
        }
        if (this.#debug)
          console.error(`[sencillodb] listener for '${name}' threw`, error);
      }
    }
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
    await this.#adapter.saveDatabase(this.#db, this.#dirty, this.#dirtyShards);
    this.#dirty.clear();
    this.#dirtyShards.clear();
  }

  // ------------------------------------------------------------- cache & load

  #touch(key: string): void {
    if (!this.#cache.enabled) return;
    this.#pendingEvictions.delete(key);
    for (const evicted of this.#cache.touch(key))
      this.#pendingEvictions.add(evicted);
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
          await this.#adapter.saveCollection(
            collection,
            target,
            this.#dirtyShards.get(collection),
          );
          this.#dirty.delete(collection);
          this.#dirtyShards.delete(collection);
        }
        delete this.#db![collection];
        this.#cache.deleteCollection(encodeSegment(collection));
      } else {
        const bucket = target[index];
        if (bucket === undefined) continue;
        if (this.#dirty.has(collection)) {
          await this.#adapter.saveCollection(
            collection,
            target,
            new Set([index]),
          );
          this.#dirtyShards.get(collection)?.delete(index);
          if ((this.#dirtyShards.get(collection)?.size ?? 0) === 0) {
            this.#dirty.delete(collection);
            this.#dirtyShards.delete(collection);
          }
        }
        delete target[index];
      }
    }
  }

  async #getCollection(name: string): Promise<Collection | undefined> {
    assertName(name, "collection");
    if (!this.#db) throw new DatabaseNotLoadedError();

    if (!this.#adapter.sharded) this.#touch(cacheKey(name));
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

  async #getBucket(
    collection: string,
    index: string,
  ): Promise<any[] | undefined> {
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

  async #bucketFor(
    collection: string,
    target: Collection,
    index: string,
  ): Promise<any[]> {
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
    const target = this.#db?.[collection];
    const referenced = target
      ? new Set(Object.values(target.__id_map || {}))
      : new Set<string>();
    for (const index of referenced) {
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

  async #insert(
    collection: string,
    target: Collection,
    index: string,
    document: any,
  ): Promise<void> {
    const bucket = await this.#bucketFor(collection, target, index);
    indexDocument(collection, target, document); // throws before any mutation
    bucket.push(document);
    target.__id_map[document._id] = index;
    target.__stats.total++;
    this.#markDirty(collection, index);
  }

  async #upsert(instructions: Instructions): Promise<any> {
    const { collection = "default", index, data } = instructions;
    const seed =
      data !== undefined
        ? applyUpdateOperators(
            normalizeDocument(data, "upsert.data"),
            instructions,
          )
        : upsertSeed(instructions);
    delete seed._id;
    return this.create({ collection, index, data: seed });
  }

  /** Finds a document by id in a single pass and repairs a stale id map. */
  async #locate(
    collection: string,
    target: Collection,
    id: number,
  ): Promise<{ index: string; position: number; doc: any } | undefined> {
    const mapped = target.__id_map?.[id];
    if (mapped !== undefined) {
      const bucket = await this.#getBucket(collection, mapped);
      if (bucket) {
        const position = bucket.findIndex(
          (document: any) => document._id === id,
        );
        if (position !== -1)
          return { index: mapped, position, doc: bucket[position] };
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
    if (!filter) return undefined;

    for (const field of Object.keys(filter)) {
      if (field.startsWith("$")) continue;
      if (field === "_id") {
        const equality = equalityTarget(filter[field]);
        return equality && Number.isInteger(equality.value)
          ? [equality.value]
          : undefined;
      }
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

  async #docById(
    collection: string,
    target: Collection,
    id: number,
  ): Promise<any | undefined> {
    const index = target.__id_map?.[id];
    if (index === undefined) return undefined;
    const bucket = await this.#getBucket(collection, index);
    return bucket?.find((document: any) => document._id === id);
  }

  async #findOne(instructions: Instructions): Promise<any | undefined> {
    const {
      collection = "default",
      callback,
      index,
      filter,
      cursor,
    } = instructions;

    const target = await this.#getCollection(collection);
    if (!target) throw new CollectionNotFoundError(collection);

    const matcher = match(filter, callback);
    const restrictTo = typeof index === "string" ? index : undefined;

    if (instructions._id !== undefined) {
      if (!Number.isInteger(instructions._id) || instructions._id <= 0)
        throw new ValidationError("_id must be a positive integer");
      if (
        restrictTo !== undefined &&
        target.__id_map[instructions._id] !== restrictTo
      )
        return undefined;
      const document = await this.#docById(
        collection,
        target,
        instructions._id,
      );
      if (
        !document ||
        this.#expired(target, document) ||
        (cursor !== undefined && document._id <= cursor)
      )
        return undefined;
      return matcher(document) ? document : undefined;
    }

    const candidates = this.#candidateIds(target, filter);
    if (candidates) {
      for (const id of candidates) {
        // The index spans every bucket, so an explicit `index` must still be
        // honoured or the same query would answer differently with an index.
        if (restrictTo !== undefined && target.__id_map?.[id] !== restrictTo)
          continue;
        const document = await this.#docById(collection, target, id);
        if (
          !document ||
          this.#expired(target, document) ||
          (cursor !== undefined && document._id <= cursor)
        )
          continue;
        if (matcher(document)) return document;
      }
      return undefined;
    }

    if (restrictTo !== undefined) {
      const bucket = await this.#getBucket(collection, restrictTo);
      if (!bucket) throw new IndexNotFoundError(restrictTo);
      return bucket.find(
        (document) =>
          !this.#expired(target, document) &&
          (cursor === undefined || document._id > cursor) &&
          matcher(document),
      );
    }

    await this.#loadAllBuckets(collection);
    for (const name of this.#bucketNames(target)) {
      const found = (target[name] as any[]).find(
        (document) =>
          !this.#expired(target, document) &&
          (cursor === undefined || document._id > cursor) &&
          matcher(document),
      );
      if (found) return found;
    }

    return undefined;
  }

  /** Live (uncloned) documents matching the query, unsorted. */
  async #collect(instructions: Instructions): Promise<any[]> {
    const {
      collection = "default",
      callback,
      index,
      filter,
      cursor,
      limit,
      skip,
    } = instructions;

    const target = await this.#getCollection(collection);
    if (!target) throw new CollectionNotFoundError(collection);

    const matcher = match(filter, callback);
    const restrictTo = typeof index === "string" ? index : undefined;
    const results: any[] = [];

    // Default ordering is ascending _id. Limited/cursor reads can walk the id
    // map in order and stop once the requested window is full.
    if (!instructions.sort && (limit !== undefined || cursor !== undefined)) {
      const needed =
        limit === undefined ? Number.POSITIVE_INFINITY : (skip ?? 0) + limit;
      const ids = Object.keys(target.__id_map)
        .map(Number)
        .filter((id) => cursor === undefined || id > cursor)
        .sort((a, b) => a - b);
      for (const id of ids) {
        if (restrictTo !== undefined && target.__id_map[id] !== restrictTo)
          continue;
        const document = await this.#docById(collection, target, id);
        if (!document || this.#expired(target, document) || !matcher(document))
          continue;
        results.push(document);
        if (results.length >= needed) break;
      }
      return results;
    }

    const candidates = this.#candidateIds(target, filter);
    if (candidates) {
      for (const id of candidates) {
        if (restrictTo !== undefined && target.__id_map?.[id] !== restrictTo)
          continue;
        const document = await this.#docById(collection, target, id);
        if (
          !document ||
          this.#expired(target, document) ||
          (cursor !== undefined && document._id <= cursor)
        )
          continue;
        if (matcher(document)) results.push(document);
      }
      return results;
    }

    if (restrictTo !== undefined) {
      const bucket = await this.#getBucket(collection, restrictTo);
      if (!bucket) throw new IndexNotFoundError(restrictTo);
      for (const document of bucket) {
        if (
          !this.#expired(target, document) &&
          (cursor === undefined || document._id > cursor) &&
          matcher(document)
        )
          results.push(document);
      }
      return results;
    }

    await this.#loadAllBuckets(collection);
    for (const name of this.#bucketNames(target)) {
      for (const document of target[name] as any[]) {
        if (
          !this.#expired(target, document) &&
          (cursor === undefined || document._id > cursor) &&
          matcher(document)
        )
          results.push(document);
      }
    }

    return results;
  }

  async #populate(
    item: any,
    rules: { field: string; collection: string; targetField?: string }[],
    cache = new Map<string, any>(),
  ): Promise<any> {
    if (!item) return item;
    const populated = { ...item };

    for (const rule of rules) {
      const { field, collection, targetField = "_id" } = rule;
      const value = populated[field];
      if (value === undefined || value === null) continue;
      const cacheKey = `${collection}\u0000${targetField}\u0000${JSON.stringify(value)}`;
      if (cache.has(cacheKey)) {
        const cached = cache.get(cacheKey);
        if (cached) populated[field] = cached;
        continue;
      }

      const target = await this.#getCollection(collection);
      if (!target) continue;

      let related: any = null;

      if (targetField === "_id" && typeof value === "number") {
        related = (await this.#docById(collection, target, value)) ?? null;
      } else if (getIndex(target, targetField)) {
        const ids = equalityIds(target, targetField, value) ?? [];
        for (const id of ids) {
          const candidate = await this.#docById(collection, target, id);
          if (candidate && getPath(candidate, targetField) === value) {
            related = candidate;
            break;
          }
        }
      } else {
        await this.#loadAllBuckets(collection);
        for (const name of this.#bucketNames(target)) {
          const found = (target[name] as any[]).find(
            (document) => getPath(document, targetField) === value,
          );
          if (found) {
            related = found;
            break;
          }
        }
      }

      cache.set(cacheKey, related);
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
          this.#markDirty(name, bucketName);
          this.#event("expire", {
            collection: name,
            index: bucketName,
            _id: document._id,
            doc: document,
          });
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
    if (skipped.length > 0)
      this.#warn(`skipped ${skipped.length} unreadable AOF line(s)`, skipped);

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
        target.__stats.inserted = Math.max(
          target.__stats.inserted,
          effect.doc._id,
        );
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
        this.#queueFileOp(() =>
          this.#adapter.removeCollection(effect.collection),
        );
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
          this.#queueFileOp(() =>
            this.#adapter.removeShard(effect.collection, effect.index),
          );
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
          this.#queueFileOp(() =>
            this.#adapter.removeCollection(effect.collection),
          );
        }
        return;
      }
      case "ensureIndex": {
        const target = await this.#getOrCreateCollection(effect.collection);
        const documents = await this.#collect({
          collection: effect.collection,
          callback: () => true,
        });
        buildIndex(
          effect.collection,
          target,
          effect.field,
          effect.unique,
          documents,
        );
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

  async #removeById(
    collection: string,
    target: Collection,
    id: number,
  ): Promise<void> {
    const located = await this.#locate(collection, target, id);
    if (!located) return;
    this.#markDirty(collection, located.index);
    (target[located.index] as any[]).splice(located.position, 1);
    target.__stats.total--;
    delete target.__id_map[id];
    unindexDocument(target, located.doc);
  }
}
