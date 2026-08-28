import { DatabaseNotLoadedError, ValidationError } from "./errors.js";
import { getPath } from "./query.js";
import type { SencilloDB } from "./db.js";
import type { IndexInstruction, Instructions, Transaction } from "./types.js";

/**
 * Schema v2.
 *
 * The original schema was a list of `[name, Constructor]` pairs, which could not
 * express "optional", had no defaults, could not describe nested shapes, and
 * threw a raw `TypeError` on a null value. Both forms are accepted: a pair list
 * is read exactly as before, an object map unlocks everything below.
 */
export interface FieldSchema {
  /** Constructor to check the value against (String, Number, Boolean, Date, Array, Object...). */
  type?: any;
  /** Defaults to true. An absent optional field is simply skipped. */
  required?: boolean;
  /** Used when the field is absent. A function is called per document. */
  default?: any;
  /** Allow an explicit null (independent of `required`). */
  nullable?: boolean;
  /** Restrict to a fixed set of values. */
  enum?: any[];
  /** Element schema for arrays. */
  of?: FieldSchema | any;
  /** Property schemas for nested objects. */
  shape?: SchemaMap;
  /** Return true, or a string describing the problem. */
  validate?: (value: any, document: any) => boolean | string;
}

export interface SchemaMap {
  [field: string]: FieldSchema | any;
}

export type Schema = SchemaMap | [string, any][];

export interface ResourceHooks {
  beforeCreate?: (data: any) => any | Promise<any>;
  afterCreate?: (document: any) => void | Promise<void>;
  beforeUpdate?: (data: any) => any | Promise<any>;
  afterUpdate?: (document: any) => void | Promise<void>;
  beforeDestroy?: (instructions: Instructions) => void | Promise<void>;
  afterDestroy?: (document: any) => void | Promise<void>;
}

export interface ResourceManagerConfig {
  schema?: Schema;
  db?: SencilloDB;
  index?: IndexInstruction;
  collection?: string;
  hooks?: ResourceHooks;
}

/** Aliases kept so the public entry point can name these however it likes. */
export type FieldSpec = FieldSchema;
export type SchemaV2 = SchemaMap;
export type LegacySchema = [string, any][];
export type ResourceSchema = Schema;

/**
 * One-liner for single-operation transactions.
 *
 * `quickTx(db)("create", { ... })` is exactly `db.transaction(tx => tx.create({ ... }))`.
 * The return type follows the operation, so `count` gives a number and
 * `findMany` an array without a cast.
 */
export const quickTx = (db: SencilloDB) => {
  return <K extends keyof Transaction>(
    operation: K,
    instructions: Parameters<Transaction[K]>[0],
  ): ReturnType<Transaction[K]> => {
    return db.transaction((tx) => {
      const method = tx[operation] as (
        given: typeof instructions,
      ) => ReturnType<Transaction[K]>;
      return method(instructions);
    }) as ReturnType<Transaction[K]>;
  };
};

/** Operations that address existing documents, where the resource index is a filter, not a target. */
const LOOKUP_OPERATIONS = [
  "destroy",
  "destroyMany",
  "update",
  "updateMany",
  "find",
  "findMany",
  "count",
  "dropIndex",
];

const WRITE_OPERATIONS = ["create", "createMany", "update", "updateMany"];

const normalizeField = (definition: FieldSchema | any): FieldSchema => {
  if (definition === null || definition === undefined) return {};
  if (typeof definition === "function") return { type: definition };
  if (Array.isArray(definition)) return { type: Array, of: definition[0] };
  if (
    typeof definition === "object" &&
    !("type" in definition) &&
    !("shape" in definition) &&
    !("validate" in definition)
  ) {
    // A bare object literal is read as a nested shape: { address: { city: String } }
    return { type: Object, shape: definition as SchemaMap };
  }
  return definition as FieldSchema;
};

const normalizeSchema = (schema: Schema | undefined): SchemaMap => {
  if (!schema) return {};
  if (Array.isArray(schema)) {
    const map: SchemaMap = {};
    for (const entry of schema) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string") {
        throw new ValidationError(
          "SCHEMA ERROR: pair schemas must be [name, Type] entries",
        );
      }
      map[entry[0]] = { type: entry[1] };
    }
    return map;
  }
  if (typeof schema !== "object")
    throw new ValidationError(
      "SCHEMA ERROR: schema must be an object or a pair list",
    );
  return schema;
};

const typeName = (type: any): string =>
  typeof type === "function" && type.name ? type.name : String(type);

/**
 * Constructor check that survives values the old `value.constructor` lookup
 * crashed on, and that treats subclasses as instances of their base type.
 */
const matchesType = (value: any, type: any): boolean => {
  if (type === undefined || type === null) return true;
  if (type === Object)
    return typeof value === "object" && value !== null && !Array.isArray(value);
  if (type === Array) return Array.isArray(value);
  if (type === String)
    return typeof value === "string" || value instanceof String;
  if (type === Number)
    return typeof value === "number" || value instanceof Number;
  if (type === Boolean)
    return typeof value === "boolean" || value instanceof Boolean;
  if (type === Date)
    return (
      value instanceof Date ||
      (typeof value === "string" && !Number.isNaN(Date.parse(value)))
    );
  if (typeof type === "function") {
    if (value instanceof type) return true;
    return value !== null && value !== undefined && value.constructor === type;
  }
  return true;
};

const checkValue = (
  path: string,
  value: any,
  definition: FieldSchema,
  document: any,
): void => {
  const field = normalizeField(definition);

  if (value === null) {
    if (field.nullable) return;
    throw new ValidationError(
      `RESOURCE VALIDATION ERROR: ${path} may not be null`,
    );
  }

  if (!matchesType(value, field.type)) {
    throw new ValidationError(
      `RESOURCE VALIDATION ERROR: ${path} is not of type ${typeName(field.type)}`,
    );
  }

  if (field.enum && !field.enum.includes(value)) {
    throw new ValidationError(
      `RESOURCE VALIDATION ERROR: ${path} must be one of ${field.enum.map((option) => String(option)).join(", ")}`,
    );
  }

  if (field.of && Array.isArray(value)) {
    value.forEach((element, position) =>
      checkValue(`${path}[${position}]`, element, field.of, document),
    );
  }

  if (field.shape && value !== null && typeof value === "object") {
    checkShape(path, value, field.shape, document);
  }

  if (field.validate) {
    const outcome = field.validate(value, document);
    if (outcome !== true) {
      throw new ValidationError(
        typeof outcome === "string"
          ? `RESOURCE VALIDATION ERROR: ${path} ${outcome}`
          : `RESOURCE VALIDATION ERROR: ${path} failed validation`,
      );
    }
  }
};

const checkShape = (
  prefix: string,
  target: any,
  shape: SchemaMap,
  document: any,
): void => {
  for (const name of Object.keys(shape)) {
    const field = normalizeField(shape[name]);
    const path = prefix ? `${prefix}.${name}` : name;
    const present = Object.prototype.hasOwnProperty.call(target, name);
    const value = present ? target[name] : undefined;

    if (!present || value === undefined) {
      if (field.required === false) continue;
      throw new ValidationError(
        `RESOURCE VALIDATION ERROR: ${path} missing in some of the data presented`,
      );
    }

    checkValue(path, value, field, document);
  }
};

/** Fills in `default` values for absent optional fields, in place. */
const applyDefaults = (target: any, shape: SchemaMap): any => {
  for (const name of Object.keys(shape)) {
    const field = normalizeField(shape[name]);

    if (
      field.default !== undefined &&
      (target[name] === undefined || !(name in target))
    ) {
      target[name] =
        typeof field.default === "function" ? field.default() : field.default;
    }

    if (
      field.shape &&
      target[name] !== null &&
      typeof target[name] === "object"
    ) {
      applyDefaults(target[name], field.shape);
    }
  }
  return target;
};

/**
 * A schema-validating, hook-aware wrapper around one collection. Every call runs
 * in its own transaction.
 */
export const createResourceManager = (config: ResourceManagerConfig) => {
  const {
    db,
    index = () => "default",
    collection = "default",
    hooks = {},
  } = config;

  if (!db) throw new DatabaseNotLoadedError();

  const shape = normalizeSchema(config.schema);

  const manager = {
    /** The normalized schema, handy for introspection and for building forms. */
    schema: shape,

    /** Throws a ValidationError describing the first problem it finds. */
    validate(document: any): boolean {
      if (
        document === null ||
        typeof document !== "object" ||
        Array.isArray(document)
      ) {
        throw new ValidationError(
          "RESOURCE VALIDATION ERROR: document must be an object",
        );
      }
      checkShape("", document, shape, document);
      return true;
    },

    /** Returns the list of problems instead of throwing on the first one. */
    errors(document: any): string[] {
      const problems: string[] = [];
      for (const name of Object.keys(shape)) {
        try {
          checkShape(
            "",
            { [name]: getPath(document, name) },
            { [name]: shape[name] },
            document,
          );
        } catch (error) {
          problems.push(error instanceof Error ? error.message : String(error));
        }
      }
      return problems;
    },

    /** Applies schema defaults to a copy of `document`. */
    withDefaults(document: any): any {
      return applyDefaults({ ...document }, shape);
    },

    async execute(
      operation: keyof Transaction,
      instructions: Instructions = {},
    ): Promise<any> {
      const payload: Instructions = { collection, ...instructions };

      // A resource-level index is a *placement* rule. For operations that look
      // documents up it would silently restrict the search, so it only applies
      // when the caller did not pass one explicitly.
      if (LOOKUP_OPERATIONS.includes(operation)) {
        if (!instructions.index) delete payload.index;
      } else if (payload.index === undefined) {
        payload.index = index;
      }

      if (WRITE_OPERATIONS.includes(operation)) {
        const isCreate = operation === "create" || operation === "createMany";
        const before = isCreate ? hooks.beforeCreate : hooks.beforeUpdate;

        if (Array.isArray(payload.data)) {
          const items = [];
          for (const item of payload.data) {
            const prepared = before
              ? await before(manager.withDefaults(item))
              : manager.withDefaults(item);
            manager.validate(prepared);
            items.push(prepared);
          }
          payload.data = items;
        } else if (payload.data !== undefined) {
          if (typeof payload.data !== "object" || payload.data === null) {
            throw new ValidationError(
              "EXECUTE ERROR: data is not object or array",
            );
          }
          const prepared = before
            ? await before(manager.withDefaults(payload.data))
            : manager.withDefaults(payload.data);
          manager.validate(prepared);
          payload.data = prepared;
        } else if (operation === "create" || operation === "createMany") {
          throw new ValidationError(
            "EXECUTE ERROR: data is not object or array",
          );
        }
        // update/updateMany with only $set/$inc/$unset carry no full document,
        // so there is nothing to validate against the schema up front.
      }

      if (operation === "destroy" || operation === "destroyMany") {
        await hooks.beforeDestroy?.(payload);
      }

      const result = await db.transaction(async (tx) => {
        const method = tx[operation] as (given: any) => Promise<any>;
        const value = await method(payload);
        if (operation === "update" || operation === "updateMany") {
          for (const document of Array.isArray(value) ? value : [value]) {
            if (document !== undefined) manager.validate(document);
          }
        }
        return value;
      });

      const after =
        operation === "create" || operation === "createMany"
          ? hooks.afterCreate
          : operation === "update" || operation === "updateMany"
            ? hooks.afterUpdate
            : operation === "destroy" || operation === "destroyMany"
              ? hooks.afterDestroy
              : undefined;

      if (after && result !== undefined) {
        for (const document of Array.isArray(result) ? result : [result])
          await after(document);
      }

      return result;
    },

    // Thin, typed shorthands for the operations people actually reach for.
    create: (instructions: Instructions) =>
      manager.execute("create", instructions),
    createMany: (instructions: Instructions) =>
      manager.execute("createMany", instructions),
    update: (instructions: Instructions) =>
      manager.execute("update", instructions),
    updateMany: (instructions: Instructions) =>
      manager.execute("updateMany", instructions),
    destroy: (instructions: Instructions) =>
      manager.execute("destroy", instructions),
    destroyMany: (instructions: Instructions) =>
      manager.execute("destroyMany", instructions),
    find: (instructions: Instructions) => manager.execute("find", instructions),
    findMany: (instructions: Instructions) =>
      manager.execute("findMany", instructions),
    count: (instructions: Instructions): Promise<number> =>
      manager.execute("count", instructions),
  };

  return manager;
};
