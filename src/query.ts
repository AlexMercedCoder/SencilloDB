import { ValidationError } from "./errors.js";
import type { Filter, Instructions } from "./types.js";
import { assertSafePath, normalizeJsonValue } from "./utils.js";

/**
 * Reads `field` from `item`. A literal key always wins so documents that really
 * do contain dots in their keys keep working; otherwise "a.b" walks the path.
 */
export const getPath = (item: any, field: string): any => {
  const parts = assertSafePath(field);
  if (item == null) return undefined;
  if (Object.prototype.hasOwnProperty.call(item, field)) return item[field];
  if (!field.includes(".")) return undefined;

  let current = item;
  for (const part of parts) {
    if (current == null || typeof current !== "object") return undefined;
    current = current[part];
  }
  return current;
};

const setPath = (item: any, field: string, value: any): void => {
  const parts = assertSafePath(field);
  if (!field.includes(".")) {
    item[field] = value;
    return;
  }
  let current = item;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (current[part] == null || typeof current[part] !== "object")
      current[part] = {};
    current = current[part];
  }
  current[parts[parts.length - 1]] = value;
};

const unsetPath = (item: any, field: string): void => {
  const parts = assertSafePath(field);
  if (!field.includes(".")) {
    delete item[field];
    return;
  }
  let current = item;
  for (let i = 0; i < parts.length - 1; i++) {
    current = current?.[parts[i]];
    if (current == null || typeof current !== "object") return;
  }
  delete current[parts[parts.length - 1]];
};

export const COMPARISON_OPERATORS = [
  "$eq",
  "$ne",
  "$gt",
  "$gte",
  "$lt",
  "$lte",
  "$in",
  "$nin",
  "$regex",
  "$exists",
] as const;

const isOperatorObject = (condition: any): boolean =>
  condition !== null &&
  typeof condition === "object" &&
  !Array.isArray(condition) &&
  Object.keys(condition).some((key) => key.startsWith("$"));

const matchCondition = (value: any, condition: any): boolean => {
  if (!isOperatorObject(condition)) {
    if (condition !== null && typeof condition === "object") {
      return JSON.stringify(value) === JSON.stringify(condition);
    }
    return value === condition;
  }

  for (const operator in condition) {
    const target = condition[operator];
    switch (operator) {
      case "$eq":
        if (value !== target) return false;
        break;
      case "$ne":
        if (value === target) return false;
        break;
      case "$gt":
        if (!(value > target)) return false;
        break;
      case "$gte":
        if (!(value >= target)) return false;
        break;
      case "$lt":
        if (!(value < target)) return false;
        break;
      case "$lte":
        if (!(value <= target)) return false;
        break;
      case "$in":
        if (!Array.isArray(target) || !target.includes(value)) return false;
        break;
      case "$nin":
        if (!Array.isArray(target) || target.includes(value)) return false;
        break;
      case "$regex":
        try {
          if (typeof value !== "string" || !new RegExp(target).test(value))
            return false;
        } catch (error) {
          throw new ValidationError(
            `QUERY ERROR: invalid $regex: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        break;
      case "$exists":
        if ((value !== undefined) !== Boolean(target)) return false;
        break;
      case "$not":
        if (matchCondition(value, target)) return false;
        break;
      default:
        throw new ValidationError(
          `QUERY ERROR: unsupported operator '${operator}'`,
        );
    }
  }
  return true;
};

export const matchesFilter = (
  item: any,
  filter: Filter | undefined,
): boolean => {
  if (!filter) return true;
  if (typeof filter !== "object" || Array.isArray(filter)) {
    throw new ValidationError("QUERY ERROR: filter must be an object");
  }

  for (const key in filter) {
    const condition = filter[key];

    if (key === "$and") {
      if (
        !Array.isArray(condition) ||
        !condition.every((sub) => matchesFilter(item, sub))
      )
        return false;
      continue;
    }
    if (key === "$or") {
      if (
        !Array.isArray(condition) ||
        !condition.some((sub) => matchesFilter(item, sub))
      )
        return false;
      continue;
    }
    if (key === "$nor") {
      if (
        !Array.isArray(condition) ||
        condition.some((sub) => matchesFilter(item, sub))
      )
        return false;
      continue;
    }
    if (key === "$not") {
      if (matchesFilter(item, condition)) return false;
      continue;
    }

    if (key.startsWith("$"))
      throw new ValidationError(`QUERY ERROR: unsupported operator '${key}'`);

    if (!matchCondition(getPath(item, key), condition)) return false;
  }

  return true;
};

export const match = (
  filter: Filter | undefined,
  callback?: (item: any) => boolean,
) => {
  return (item: any, _index?: number): boolean => {
    if (!matchesFilter(item, filter)) return false;
    if (callback && !callback(item)) return false;
    return true;
  };
};

/** True when `condition` is a plain equality (used to pick the index fast path). */
export const equalityTarget = (condition: any): { value: any } | undefined => {
  if (condition === null || typeof condition !== "object")
    return { value: condition };
  if (
    isOperatorObject(condition) &&
    "$eq" in condition &&
    Object.keys(condition).length === 1
  ) {
    return { value: condition.$eq };
  }
  return undefined;
};

export interface RangeBounds {
  gt?: any;
  gte?: any;
  lt?: any;
  lte?: any;
}

/** Extracts the range portion of a condition, if it is range-only. */
export const rangeTarget = (condition: any): RangeBounds | undefined => {
  if (!isOperatorObject(condition)) return undefined;
  const keys = Object.keys(condition);
  if (
    !keys.every(
      (key) =>
        key === "$gt" || key === "$gte" || key === "$lt" || key === "$lte",
    )
  ) {
    return undefined;
  }
  if (keys.length === 0) return undefined;
  return {
    gt: condition.$gt,
    gte: condition.$gte,
    lt: condition.$lt,
    lte: condition.$lte,
  };
};

export const inTarget = (condition: any): any[] | undefined => {
  if (!isOperatorObject(condition)) return undefined;
  const keys = Object.keys(condition);
  if (keys.length === 1 && keys[0] === "$in" && Array.isArray(condition.$in))
    return condition.$in;
  return undefined;
};

export const hasUpdateOperators = (instructions: Instructions): boolean =>
  Boolean(instructions.$set || instructions.$inc || instructions.$unset);

/** Applies $set / $inc / $unset in place and returns the same object. */
export const applyUpdateOperators = (
  target: any,
  instructions: Instructions,
): any => {
  const { $set, $inc, $unset } = instructions;

  if ($set) {
    if (typeof $set !== "object" || Array.isArray($set)) {
      throw new ValidationError("UPDATE ERROR: $set must be an object");
    }
    for (const field in $set)
      setPath(target, field, normalizeJsonValue($set[field], `$set.${field}`));
  }

  if ($inc) {
    if (typeof $inc !== "object" || Array.isArray($inc)) {
      throw new ValidationError("UPDATE ERROR: $inc must be an object");
    }
    for (const field in $inc) {
      const amount = $inc[field];
      if (typeof amount !== "number" || Number.isNaN(amount)) {
        throw new ValidationError(
          `UPDATE ERROR: $inc.${field} must be a number`,
        );
      }
      const current = getPath(target, field);
      if (current !== undefined && typeof current !== "number") {
        throw new ValidationError(
          `UPDATE ERROR: cannot $inc non numeric field '${field}'`,
        );
      }
      const result = (current ?? 0) + amount;
      if (!Number.isFinite(result))
        throw new ValidationError(
          `UPDATE ERROR: $inc.${field} produced a non finite number`,
        );
      setPath(target, field, result);
    }
  }

  if ($unset) {
    const fields = Array.isArray($unset) ? $unset : Object.keys($unset);
    for (const field of fields) unsetPath(target, field);
  }

  return target;
};

/** Seed document for an upsert: the equality parts of the filter plus $set. */
export const upsertSeed = (instructions: Instructions): any => {
  const seed: any = {};
  const { filter } = instructions;
  if (filter) {
    for (const key in filter) {
      if (key.startsWith("$")) continue;
      const equality = equalityTarget(filter[key]);
      if (equality)
        setPath(seed, key, normalizeJsonValue(equality.value, `filter.${key}`));
    }
  }
  return applyUpdateOperators(seed, instructions);
};
