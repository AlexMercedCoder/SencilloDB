import { ValidationError } from "./errors.js";

export class Mutex {
  #queue: (() => void)[] = [];
  #locked = false;

  async runExclusive<T>(callback: () => Promise<T> | T): Promise<T> {
    if (this.#locked) {
      await new Promise<void>((resolve) => this.#queue.push(resolve));
    }

    this.#locked = true;

    try {
      return await callback();
    } finally {
      const next = this.#queue.shift();
      if (next) {
        next();
      } else {
        this.#locked = false;
      }
    }
  }
}

/**
 * Collection and index names are user supplied but end up in file paths and in
 * cache keys. Percent encoding keeps ordinary names untouched (so existing
 * stores keep working) while making traversal (`../foo`), separators and the
 * `::` cache key delimiter impossible to express.
 */
export const encodeSegment = (name: string): string => {
  const encoded = encodeURIComponent(name);
  if (encoded === "." || encoded === "..") {
    return encoded.replace(/\./g, "%2E");
  }
  return encoded;
};

export const decodeSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

export const assertName = (name: unknown, label: string): string => {
  if (typeof name !== "string" || name.length === 0) {
    throw new ValidationError(`${label} must be a non empty string`);
  }
  return name;
};

/** Cache key for the LRU. Encoded segments can never contain ":" themselves. */
export const cacheKey = (collection: string, index?: string): string =>
  index === undefined ? encodeSegment(collection) : `${encodeSegment(collection)}::${encodeSegment(index)}`;

export const parseCacheKey = (key: string): { collection: string; index?: string } => {
  const separator = key.indexOf("::");
  if (separator === -1) return { collection: decodeSegment(key) };
  return {
    collection: decodeSegment(key.slice(0, separator)),
    index: decodeSegment(key.slice(separator + 2)),
  };
};

const structured: (<T>(value: T) => T) | undefined =
  typeof structuredClone === "function" ? structuredClone : undefined;

export const cloneValue = <T>(value: T): T => {
  if (value === null || typeof value !== "object") return value;
  if (structured) {
    try {
      return structured(value);
    } catch {
      /* falls through to the JSON clone below (e.g. functions in the document) */
    }
  }
  return JSON.parse(JSON.stringify(value)) as T;
};

const numeric = (value: string): number | undefined => {
  if (value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

/**
 * Index keys are stored as strings but should sort naturally when they hold
 * numbers, otherwise "10" would come before "9".
 */
export const compareKeys = (a: string, b: string): number => {
  const numA = numeric(a);
  const numB = numeric(b);
  if (numA !== undefined && numB !== undefined) {
    return numA === numB ? 0 : numA < numB ? -1 : 1;
  }
  return a === b ? 0 : a < b ? -1 : 1;
};

/** First position in `sorted` whose key is >= `key`. */
export const lowerBound = (sorted: string[], key: string): number => {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (compareKeys(sorted[mid], key) < 0) low = mid + 1;
    else high = mid;
  }
  return low;
};

/** First position in `sorted` whose key is > `key`. */
export const upperBound = (sorted: string[], key: string): number => {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (compareKeys(sorted[mid], key) <= 0) low = mid + 1;
    else high = mid;
  }
  return low;
};

export const sortedInsert = (sorted: string[], key: string): void => {
  const position = lowerBound(sorted, key);
  if (sorted[position] === key) return;
  sorted.splice(position, 0, key);
};

export const sortedRemove = (sorted: string[], key: string): void => {
  const position = lowerBound(sorted, key);
  if (sorted[position] === key) sorted.splice(position, 1);
};

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Accepts Date objects, epoch millis and parseable date strings. */
export const toTimestamp = (value: unknown): number | undefined => {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  return undefined;
};
