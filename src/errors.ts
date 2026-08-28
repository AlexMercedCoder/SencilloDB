export class SencilloDBError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SencilloDBError";
  }
}

export class CollectionNotFoundError extends SencilloDBError {
  constructor(collection: string) {
    super(`Collection '${collection}' not found`);
    this.name = "CollectionNotFoundError";
  }
}

export class IndexNotFoundError extends SencilloDBError {
  constructor(index: string) {
    super(`Index '${index}' not found`);
    this.name = "IndexNotFoundError";
  }
}

export class DocumentNotFoundError extends SencilloDBError {
  constructor(id: number | string) {
    super(`Document with _id '${id}' not found`);
    this.name = "DocumentNotFoundError";
  }
}

export class ValidationError extends SencilloDBError {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export class DatabaseNotLoadedError extends SencilloDBError {
  constructor() {
    super("Database not loaded");
    this.name = "DatabaseNotLoadedError";
  }
}

export class UniqueConstraintError extends SencilloDBError {
  constructor(collection: string, field: string, value: unknown) {
    super(
      `Unique constraint violated on ${collection}.${field}: '${String(value)}' already exists`,
    );
    this.name = "UniqueConstraintError";
  }
}

export class CorruptDataError extends SencilloDBError {
  constructor(file: string, cause?: unknown) {
    super(
      `'${file}' exists and does not contain valid data, fix the file or delete it to start a new store` +
        (cause instanceof Error ? ` (${cause.message})` : ""),
    );
    this.name = "CorruptDataError";
    if (cause !== undefined) (this as any).cause = cause;
  }
}

export class LockError extends SencilloDBError {
  constructor(file: string) {
    super(
      `Could not acquire the lock at '${file}' — another process is holding it`,
    );
    this.name = "LockError";
  }
}
