import { UniqueConstraintError } from "./errors.js";
import { getPath, type RangeBounds } from "./query.js";
import type { Collection, SecondaryIndex } from "./types.js";
import {
  compareKeys,
  lowerBound,
  sortedInsert,
  sortedRemove,
  upperBound,
} from "./utils.js";

export const indexKey = (value: unknown): string => String(value);

const emptyIndex = (unique: boolean): SecondaryIndex => ({
  __v: 2,
  unique,
  values: {},
  order: [],
});

/**
 * Stores written before v0.7 kept secondary indexes as a flat
 * `{ [value]: ids[] }` map. Upgrade them in place on load so the sorted key
 * list (which range lookups need) exists for every index.
 */
export const normalizeSecondaryIndexes = (collection: Collection): void => {
  const indexes = collection.__secondary_indexes;
  if (!indexes) return;

  for (const field of Object.keys(indexes)) {
    const current = indexes[field] as any;
    if (
      current &&
      current.__v === 2 &&
      current.values &&
      Array.isArray(current.order)
    )
      continue;

    const upgraded = emptyIndex(false);
    for (const key of Object.keys(current || {})) {
      upgraded.values[key] = Array.isArray(current[key])
        ? [...current[key]]
        : [];
      upgraded.order.push(key);
    }
    upgraded.order.sort(compareKeys);
    indexes[field] = upgraded;
  }
};

export const getIndex = (
  collection: Collection,
  field: string,
): SecondaryIndex | undefined => collection.__secondary_indexes?.[field];

export const createIndex = (
  collection: Collection,
  field: string,
  unique: boolean,
): SecondaryIndex => {
  if (!collection.__secondary_indexes) collection.__secondary_indexes = {};
  const existing = collection.__secondary_indexes[field];
  if (existing) {
    if (unique && !existing.unique) existing.unique = true;
    return existing;
  }
  const index = emptyIndex(unique);
  collection.__secondary_indexes[field] = index;
  return index;
};

export const dropIndexField = (
  collection: Collection,
  field: string,
): boolean => {
  if (!collection.__secondary_indexes?.[field]) return false;
  delete collection.__secondary_indexes[field];
  if (Object.keys(collection.__secondary_indexes).length === 0)
    delete collection.__secondary_indexes;
  return true;
};

const addEntry = (index: SecondaryIndex, key: string, id: number): void => {
  if (!index.values[key]) {
    index.values[key] = [];
    sortedInsert(index.order, key);
  }
  if (!index.values[key].includes(id)) index.values[key].push(id);
};

const removeEntry = (index: SecondaryIndex, key: string, id: number): void => {
  const ids = index.values[key];
  if (!ids) return;
  const position = ids.indexOf(id);
  if (position !== -1) ids.splice(position, 1);
  if (ids.length === 0) {
    delete index.values[key];
    sortedRemove(index.order, key);
  }
};

/** Throws when `document` would duplicate a value on a unique index. */
export const assertUnique = (
  collectionName: string,
  collection: Collection,
  document: any,
): void => {
  const indexes = collection.__secondary_indexes;
  if (!indexes) return;

  for (const field of Object.keys(indexes)) {
    const index = indexes[field];
    if (!index.unique) continue;
    const value = getPath(document, field);
    if (value === undefined) continue;
    const ids = index.values[indexKey(value)];
    if (ids && ids.some((id) => id !== document._id)) {
      throw new UniqueConstraintError(collectionName, field, value);
    }
  }
};

export const indexDocument = (
  collectionName: string,
  collection: Collection,
  document: any,
): void => {
  const indexes = collection.__secondary_indexes;
  if (!indexes) return;

  assertUnique(collectionName, collection, document);

  for (const field of Object.keys(indexes)) {
    const value = getPath(document, field);
    if (value === undefined) continue;
    addEntry(indexes[field], indexKey(value), document._id);
  }
};

export const unindexDocument = (
  collection: Collection,
  document: any,
): void => {
  const indexes = collection.__secondary_indexes;
  if (!indexes) return;

  for (const field of Object.keys(indexes)) {
    const value = getPath(document, field);
    if (value === undefined) continue;
    removeEntry(indexes[field], indexKey(value), document._id);
  }
};

export const reindexDocument = (
  collectionName: string,
  collection: Collection,
  previous: any,
  next: any,
): void => {
  const indexes = collection.__secondary_indexes;
  if (!indexes) return;

  assertUnique(collectionName, collection, next);

  for (const field of Object.keys(indexes)) {
    const oldValue = getPath(previous, field);
    const newValue = getPath(next, field);
    if (oldValue === newValue) continue;
    if (oldValue !== undefined)
      removeEntry(indexes[field], indexKey(oldValue), previous._id);
    if (newValue !== undefined)
      addEntry(indexes[field], indexKey(newValue), next._id);
  }
};

/** Rebuilds one index from scratch over `documents`. */
export const buildIndex = (
  collectionName: string,
  collection: Collection,
  field: string,
  unique: boolean,
  documents: any[],
): void => {
  const index = createIndex(collection, field, unique);
  index.values = {};
  index.order = [];
  index.unique = unique;

  for (const document of documents) {
    const value = getPath(document, field);
    if (value === undefined) continue;
    const key = indexKey(value);
    if (unique && index.values[key]?.length) {
      throw new UniqueConstraintError(collectionName, field, value);
    }
    addEntry(index, key, document._id);
  }
};

export const equalityIds = (
  collection: Collection,
  field: string,
  value: unknown,
): number[] | undefined => {
  const index = getIndex(collection, field);
  if (!index) return undefined;
  return index.values[indexKey(value)] ?? [];
};

export const unionIds = (
  collection: Collection,
  field: string,
  values: unknown[],
): number[] | undefined => {
  const index = getIndex(collection, field);
  if (!index) return undefined;
  const ids: number[] = [];
  for (const value of values) {
    const bucket = index.values[indexKey(value)];
    if (bucket) ids.push(...bucket);
  }
  return ids;
};

/**
 * Range lookup over the sorted key list — this is what makes `$gt`/`$lt`
 * filters cheaper than a full scan once the field is indexed.
 */
export const rangeIds = (
  collection: Collection,
  field: string,
  bounds: RangeBounds,
): number[] | undefined => {
  const index = getIndex(collection, field);
  if (!index) return undefined;

  const order = index.order;
  let start = 0;
  let end = order.length;

  if (bounds.gte !== undefined)
    start = Math.max(start, lowerBound(order, indexKey(bounds.gte)));
  if (bounds.gt !== undefined)
    start = Math.max(start, upperBound(order, indexKey(bounds.gt)));
  if (bounds.lte !== undefined)
    end = Math.min(end, upperBound(order, indexKey(bounds.lte)));
  if (bounds.lt !== undefined)
    end = Math.min(end, lowerBound(order, indexKey(bounds.lt)));

  const ids: number[] = [];
  for (let position = start; position < end; position++) {
    const bucket = index.values[order[position]];
    if (bucket) ids.push(...bucket);
  }
  return ids;
};
