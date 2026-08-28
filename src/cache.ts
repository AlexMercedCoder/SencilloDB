/**
 * Least-recently-used bookkeeping for lazily loaded collections and shards.
 *
 * The cache only decides *what* should leave memory; the database decides
 * *when* to act on it. That separation is what keeps eviction from writing a
 * half finished transaction to disk — candidates are collected during the
 * transaction and flushed only after the commit.
 */
export class LruCache {
  #entries = new Map<string, number>();
  #max: number;

  constructor(max: number) {
    this.#max = max > 0 ? max : 0;
  }

  get enabled(): boolean {
    return this.#max > 0;
  }

  get size(): number {
    return this.#entries.size;
  }

  has(key: string): boolean {
    return this.#entries.has(key);
  }

  keys(): string[] {
    return [...this.#entries.keys()];
  }

  /** Marks `key` as most recently used and returns any keys pushed out. */
  touch(key: string): string[] {
    if (!this.enabled) return [];

    this.#entries.delete(key);
    this.#entries.set(key, Date.now());

    const evicted: string[] = [];
    while (this.#entries.size > this.#max) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
      evicted.push(oldest);
    }
    return evicted;
  }

  delete(key: string): void {
    this.#entries.delete(key);
  }

  /** Drops every entry whose key belongs to `collection` (including its shards). */
  deleteCollection(encodedCollection: string): void {
    for (const key of [...this.#entries.keys()]) {
      if (
        key === encodedCollection ||
        key.startsWith(`${encodedCollection}::`)
      ) {
        this.#entries.delete(key);
      }
    }
  }

  clear(): void {
    this.#entries.clear();
  }
}
