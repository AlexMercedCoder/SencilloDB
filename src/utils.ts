import { ValidationError } from "./errors.js";

const UNSAFE_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

/** Rejects path segments that can escape a document and mutate an object's prototype. */
export const assertSafePath = (path: unknown, label = "field"): string[] => {
  if (typeof path !== "string" || path.length === 0) {
    throw new ValidationError(`${label} must be a non empty string`);
  }
  const parts = path.split(".");
  if (
    parts.some((part) => part.length === 0 || UNSAFE_PATH_SEGMENTS.has(part))
  ) {
    throw new ValidationError(`${label} contains an unsafe path segment`);
  }
  return parts;
};

/** Normalizes a value to the durable JSON model and rejects silent data loss. */
export const normalizeJsonValue = (
  value: unknown,
  label = "value",
  seen = new WeakSet<object>(),
): any => {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new ValidationError(`${label} must not contain NaN or Infinity`);
    return value;
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime()))
      throw new ValidationError(`${label} contains an invalid Date`);
    return value.toISOString();
  }
  if (typeof value !== "object")
    throw new ValidationError(
      `${label} contains a value that JSON cannot store`,
    );
  if (seen.has(value))
    throw new ValidationError(`${label} contains a circular reference`);
  seen.add(value);
  try {
    if (Array.isArray(value))
      return value.map((item, index) =>
        normalizeJsonValue(item, `${label}[${index}]`, seen),
      );
    const output: Record<string, any> = {};
    for (const [key, item] of Object.entries(value)) {
      if (UNSAFE_PATH_SEGMENTS.has(key))
        throw new ValidationError(`${label} contains unsafe key '${key}'`);
      output[key] = normalizeJsonValue(item, `${label}.${key}`, seen);
    }
    return output;
  } finally {
    seen.delete(value);
  }
};

export const normalizeDocument = (
  value: unknown,
  label = "document",
): Record<string, any> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError(`${label} must be an object`);
  }
  return normalizeJsonValue(value, label);
};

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
  index === undefined
    ? encodeSegment(collection)
    : `${encodeSegment(collection)}::${encodeSegment(index)}`;

export const parseCacheKey = (
  key: string,
): { collection: string; index?: string } => {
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

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Accepts Date objects, epoch millis and parseable date strings. */
export const toTimestamp = (value: unknown): number | undefined => {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number")
    return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  return undefined;
};
