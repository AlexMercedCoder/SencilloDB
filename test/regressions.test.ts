/**
 * One test per bug listed in roadmap_aug10.md. Each of these fails against
 * v0.6.0.
 */
import fs from "fs";
import path from "path";
import zlib from "zlib";
import {
  SencilloDB,
  createResourceManager,
  type Transaction,
} from "../src/index.js";
import {
  CorruptDataError,
  DocumentNotFoundError,
  ValidationError,
} from "../src/errors.js";

const ROOT = "./test_regressions";
const FILE = path.join(ROOT, "store.json");
const FOLDER = path.join(ROOT, "folder");

const reset = () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
};

beforeEach(reset);
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

describe("bug 1/2 — cold shards", () => {
  const seed = async () => {
    const db = new SencilloDB({ folder: FOLDER, sharding: true });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({
        collection: "users",
        index: "groupA",
        data: { name: "Alice" },
      });
      await tx.create({
        collection: "users",
        index: "groupB",
        data: { name: "Bob" },
      });
    });
  };

  test("update reaches a document in a shard that is not loaded yet", async () => {
    await seed();

    const fresh = new SencilloDB({ folder: FOLDER, sharding: true });
    const updated = await fresh.transaction(async (tx: Transaction) =>
      tx.update({ collection: "users", _id: 2, data: { name: "Bobby" } }),
    );

    expect(updated).toMatchObject({ name: "Bobby", _id: 2 });

    const reopened = new SencilloDB({ folder: FOLDER, sharding: true });
    const bob = await reopened.transaction(async (tx: Transaction) =>
      tx.find({ collection: "users", filter: { _id: 2 } }),
    );
    expect(bob.name).toBe("Bobby");
  });

  test("destroy reaches a document in a shard that is not loaded yet", async () => {
    await seed();

    const fresh = new SencilloDB({ folder: FOLDER, sharding: true });
    const removed = await fresh.transaction(async (tx: Transaction) =>
      tx.destroy({ collection: "users", _id: 1 }),
    );
    expect(removed).toMatchObject({ name: "Alice" });

    const reopened = new SencilloDB({ folder: FOLDER, sharding: true });
    const all = await reopened.transaction(async (tx: Transaction) =>
      tx.findMany({ collection: "users", filter: {} }),
    );
    expect(all).toHaveLength(1);
    expect(all[0].name).toBe("Bob");
  });

  test("update on a missing _id still reports it as missing", async () => {
    await seed();
    const fresh = new SencilloDB({ folder: FOLDER, sharding: true });
    await expect(
      fresh.transaction(async (tx: Transaction) =>
        tx.update({ collection: "users", _id: 99, data: {} }),
      ),
    ).rejects.toBeInstanceOf(DocumentNotFoundError);
  });
});

describe("bug 3 — folder mode with an append only log", () => {
  test("the log is replayed on the next open", async () => {
    const db = new SencilloDB({ folder: FOLDER, aof: true });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({ collection: "users", data: { name: "Dave" } });
    });

    expect(fs.existsSync(path.join(FOLDER, "log.aof"))).toBe(true);

    const reopened = new SencilloDB({ folder: FOLDER, aof: true });
    const dave = await reopened.transaction(async (tx: Transaction) =>
      tx.find({ collection: "users", filter: { name: "Dave" } }),
    );
    expect(dave).toMatchObject({ name: "Dave" });
  });

  test("compact folds the log into the collection files instead of dropping it", async () => {
    const db = new SencilloDB({ folder: FOLDER, aof: true });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({ collection: "users", data: { name: "Erin" } });
    });

    await db.compact();

    expect(fs.existsSync(path.join(FOLDER, "log.aof"))).toBe(false);
    expect(fs.existsSync(path.join(FOLDER, "users.json"))).toBe(true);

    const plain = new SencilloDB({ folder: FOLDER });
    const erin = await plain.transaction(async (tx: Transaction) =>
      tx.find({ collection: "users", filter: { name: "Erin" } }),
    );
    expect(erin).toMatchObject({ name: "Erin" });
  });

  test("replaying over an already saved collection does not duplicate documents", async () => {
    const db = new SencilloDB({ folder: FOLDER, aof: true, maxCacheSize: 1 });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({ collection: "one", data: { name: "a" } });
    });
    // Touching a second collection evicts (and therefore writes out) the first.
    await db.transaction(async (tx: Transaction) => {
      await tx.create({ collection: "two", data: { name: "b" } });
    });

    const reopened = new SencilloDB({ folder: FOLDER, aof: true });
    const all = await reopened.transaction(async (tx: Transaction) =>
      tx.findMany({ collection: "one", filter: {} }),
    );
    expect(all).toHaveLength(1);
  });
});

describe("bug 4 — function valued instructions in the log", () => {
  test("a dynamic index survives a replay", async () => {
    const db = new SencilloDB({ file: FILE, aof: true });
    await db.transaction(async (tx: Transaction) => {
      await tx.createMany({
        collection: "people",
        index: (item: any) => item.group,
        data: [
          { name: "Alice", group: "alpha" },
          { name: "Bob", group: "beta" },
        ],
      });
    });

    const reopened = new SencilloDB({ file: FILE, aof: true });
    const alphas = await reopened.transaction(async (tx: Transaction) =>
      tx.findMany({ collection: "people", index: "alpha" }),
    );

    expect(alphas).toHaveLength(1);
    expect(alphas[0].name).toBe("Alice");
  });

  test("a sorted rewrite survives a replay", async () => {
    const db = new SencilloDB({ file: FILE, aof: true });
    await db.transaction(async (tx: Transaction) => {
      await tx.createMany({
        collection: "nums",
        data: [{ val: 3 }, { val: 1 }, { val: 2 }],
      });
    });
    await db.transaction(async (tx: Transaction) => {
      await tx.rewriteCollection({
        collection: "nums",
        sort: (a: any, b: any) => a.val - b.val,
      });
    });

    const reopened = new SencilloDB({ file: FILE, aof: true });
    const values = await reopened.transaction(async (tx: Transaction) =>
      tx.findMany({ collection: "nums", filter: {} }),
    );
    expect(values.map((item: any) => item.val)).toEqual([1, 2, 3]);
  });
});

describe("bug 5 — dropIndex under sharding", () => {
  test("the shard file is removed so the documents cannot come back", async () => {
    const db = new SencilloDB({ folder: FOLDER, sharding: true });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({
        collection: "users",
        index: "groupA",
        data: { name: "Alice" },
      });
      await tx.create({
        collection: "users",
        index: "groupB",
        data: { name: "Bob" },
      });
    });

    await db.transaction(async (tx: Transaction) => {
      await tx.dropIndex({ collection: "users", index: "groupA" });
    });

    expect(fs.existsSync(path.join(FOLDER, "users", "shard_groupA.json"))).toBe(
      false,
    );

    const reopened = new SencilloDB({ folder: FOLDER, sharding: true });
    const all = await reopened.transaction(async (tx: Transaction) =>
      tx.findMany({ collection: "users", filter: {} }),
    );
    expect(all).toHaveLength(1);
    expect(all[0].name).toBe("Bob");
  });
});

describe("bug 6 — rewriteCollection", () => {
  test("secondary indexes survive the rewrite", async () => {
    const db = new SencilloDB({ file: FILE });
    await db.transaction(async (tx: Transaction) => {
      await tx.ensureIndex({ collection: "users", field: "email" });
      await tx.createMany({
        collection: "users",
        data: [
          { name: "Alice", email: "a@example.com" },
          { name: "Bob", email: "b@example.com" },
        ],
      });
    });

    await db.transaction(async (tx: Transaction) => {
      await tx.rewriteCollection({ collection: "users" });
    });

    const stored = JSON.parse(fs.readFileSync(FILE, "utf-8"));
    expect(Object.keys(stored.users.__secondary_indexes)).toContain("email");

    const bob = await db.transaction(async (tx: Transaction) =>
      tx.find({ collection: "users", filter: { email: "b@example.com" } }),
    );
    expect(bob).toMatchObject({ name: "Bob" });
  });

  test("stale shard files are cleaned up", async () => {
    const db = new SencilloDB({ folder: FOLDER, sharding: true });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({
        collection: "users",
        index: "old",
        data: { name: "Alice" },
      });
    });

    await db.transaction(async (tx: Transaction) => {
      await tx.rewriteCollection({ collection: "users", index: "fresh" });
    });

    expect(fs.existsSync(path.join(FOLDER, "users", "shard_old.json"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(FOLDER, "users", "shard_fresh.json"))).toBe(
      true,
    );

    const reopened = new SencilloDB({ folder: FOLDER, sharding: true });
    const all = await reopened.transaction(async (tx: Transaction) =>
      tx.findMany({ collection: "users", filter: {} }),
    );
    expect(all).toHaveLength(1);
  });
});

describe("bug 7 — eviction during a transaction", () => {
  test("a failed transaction leaves nothing behind, even when the cache overflows", async () => {
    const db = new SencilloDB({ folder: FOLDER, maxCacheSize: 1 });

    await expect(
      db.transaction(async (tx: Transaction) => {
        await tx.create({ collection: "col1", data: { name: "uncommitted" } });
        await tx.create({
          collection: "col2",
          data: { name: "also uncommitted" },
        });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(fs.existsSync(path.join(FOLDER, "col1.json"))).toBe(false);
    expect(fs.existsSync(path.join(FOLDER, "col2.json"))).toBe(false);
  });

  test("a rollback in single file mode restores the committed state", async () => {
    const db = new SencilloDB({ file: FILE });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({ collection: "users", data: { name: "Alice" } });
    });

    await expect(
      db.transaction(async (tx: Transaction) => {
        await tx.create({ collection: "users", data: { name: "Never" } });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const users = await db.transaction(async (tx: Transaction) =>
      tx.findMany({ collection: "users", filter: {} }),
    );
    expect(users).toHaveLength(1);
    expect(users[0].name).toBe("Alice");
  });

  test("a rollback in folder mode restores the committed state", async () => {
    const db = new SencilloDB({ folder: FOLDER });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({ collection: "users", data: { name: "Alice" } });
    });

    await expect(
      db.transaction(async (tx: Transaction) => {
        await tx.create({ collection: "users", data: { name: "Never" } });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const users = await db.transaction(async (tx: Transaction) =>
      tx.findMany({ collection: "users", filter: {} }),
    );
    expect(users).toHaveLength(1);
  });
});

describe("bug 8 — update without data", () => {
  test("it is rejected instead of blanking the document", async () => {
    const db = new SencilloDB({ file: FILE });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({
        collection: "users",
        data: { name: "Alice", age: 30 },
      });
    });

    await expect(
      db.transaction(async (tx: Transaction) =>
        tx.update({ collection: "users", _id: 1 } as any),
      ),
    ).rejects.toBeInstanceOf(ValidationError);

    const alice = await db.transaction(async (tx: Transaction) =>
      tx.find({ collection: "users", filter: { _id: 1 } }),
    );
    expect(alice).toMatchObject({ name: "Alice", age: 30 });
  });
});

describe("bug 9/10 — unreadable files", () => {
  test("a corrupt gzip file rejects rather than hanging", async () => {
    fs.writeFileSync(
      FILE,
      Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff]),
    );
    const db = new SencilloDB({ file: FILE, compression: true });

    await expect(db.transaction(async () => undefined)).rejects.toBeInstanceOf(
      CorruptDataError,
    );
  }, 10_000);

  test("a corrupt json file throws a real Error with the friendly message", async () => {
    fs.writeFileSync(FILE, "{ not json");
    const db = new SencilloDB({ file: FILE });

    const error = await db
      .transaction(async () => undefined)
      .catch((caught) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(CorruptDataError);
    expect(String(error.message)).toContain("does not contain valid data");
  });

  test("a valid compressed store round trips", async () => {
    const db = new SencilloDB({ file: FILE, compression: true });
    await db.transaction(async (tx: Transaction) => {
      await tx.createMany({
        collection: "users",
        data: Array.from({ length: 200 }, (_, i) => ({ name: `user${i}` })),
      });
    });

    expect(zlib.gunzipSync(fs.readFileSync(FILE)).length).toBeGreaterThan(0);

    const reopened = new SencilloDB({ file: FILE, compression: true });
    expect(
      await reopened.transaction(async (tx: Transaction) =>
        tx.count({ collection: "users" }),
      ),
    ).toBe(200);
  });
});

describe("bug 11 — index restriction with a secondary index", () => {
  test("the fast path only returns documents from the requested bucket", async () => {
    const db = new SencilloDB({ file: FILE });
    await db.transaction(async (tx: Transaction) => {
      await tx.ensureIndex({ collection: "users", field: "role" });
      await tx.create({
        collection: "users",
        index: "bucketA",
        data: { name: "Alice", role: "admin" },
      });
      await tx.create({
        collection: "users",
        index: "bucketB",
        data: { name: "Bob", role: "admin" },
      });
    });

    const inA = await db.transaction(async (tx: Transaction) =>
      tx.findMany({
        collection: "users",
        index: "bucketA",
        filter: { role: "admin" },
      }),
    );
    expect(inA).toHaveLength(1);
    expect(inA[0].name).toBe("Alice");

    const oneInB = await db.transaction(async (tx: Transaction) =>
      tx.find({
        collection: "users",
        index: "bucketB",
        filter: { role: "admin" },
      }),
    );
    expect(oneInB.name).toBe("Bob");
  });
});

describe("bug 12/13 — resource manager", () => {
  test("a null value is a validation error, not a TypeError", async () => {
    const db = new SencilloDB({ file: FILE });
    const User = createResourceManager({
      db,
      collection: "users",
      schema: [
        ["name", String],
        ["age", Number],
      ],
    });

    await expect(
      User.execute("create", { data: { name: null, age: 30 } }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("destroy is routed correctly", async () => {
    const db = new SencilloDB({ file: FILE });
    const User = createResourceManager({
      db,
      collection: "users",
      index: (item: any) => item.group,
      schema: [
        ["name", String],
        ["group", String],
      ],
    });

    await User.execute("create", { data: { name: "Alice", group: "alpha" } });
    const removed = await User.execute("destroy", { _id: 1 });

    expect(removed).toMatchObject({ name: "Alice" });
    expect(await User.execute("count", {})).toBe(0);
  });
});

describe("bug 14 — names used in file paths", () => {
  test("a traversing collection name stays inside the store folder", async () => {
    const db = new SencilloDB({ folder: FOLDER });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({ collection: "../escape", data: { name: "contained" } });
    });

    expect(fs.existsSync(path.join(ROOT, "escape.json"))).toBe(false);
    expect(fs.readdirSync(FOLDER)).toHaveLength(1);

    const reopened = new SencilloDB({ folder: FOLDER });
    const found = await reopened.transaction(async (tx: Transaction) =>
      tx.find({ collection: "../escape", filter: { name: "contained" } }),
    );
    expect(found).toMatchObject({ name: "contained" });
  });

  test("a shard name containing a separator is safe", async () => {
    const db = new SencilloDB({ folder: FOLDER, sharding: true });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({
        collection: "users",
        index: "a/b",
        data: { name: "slashy" },
      });
    });

    const reopened = new SencilloDB({ folder: FOLDER, sharding: true });
    const found = await reopened.transaction(async (tx: Transaction) =>
      tx.find({ collection: "users", index: "a/b", filter: {} }),
    );
    expect(found).toMatchObject({ name: "slashy" });
  });

  test("names containing the cache delimiter do not collide", async () => {
    const db = new SencilloDB({
      folder: FOLDER,
      sharding: true,
      maxCacheSize: 2,
    });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({
        collection: "a::b",
        index: "c",
        data: { name: "first" },
      });
      await tx.create({
        collection: "a",
        index: "b::c",
        data: { name: "second" },
      });
    });

    const reopened = new SencilloDB({ folder: FOLDER, sharding: true });
    const first = await reopened.transaction(async (tx: Transaction) =>
      tx.find({ collection: "a::b", filter: {} }),
    );
    const second = await reopened.transaction(async (tx: Transaction) =>
      tx.find({ collection: "a", filter: {} }),
    );

    expect(first.name).toBe("first");
    expect(second.name).toBe("second");
  });
});

describe("bug 17 — library silence", () => {
  test("a failing transaction does not write to stdout", async () => {
    const db = new SencilloDB({ file: FILE });
    const written: unknown[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args: unknown[]) => written.push(args);
    console.error = (...args: unknown[]) => written.push(args);

    try {
      await expect(
        db.transaction(async () => {
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }

    expect(written).toEqual([]);
  });
});

describe("roadmap test gaps", () => {
  test("update with the { current, new } index form moves the document", async () => {
    const db = new SencilloDB({ folder: FOLDER, sharding: true });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({
        collection: "users",
        index: "old",
        data: { name: "Alice" },
      });
    });

    await db.transaction(async (tx: Transaction) => {
      await tx.update({
        collection: "users",
        _id: 1,
        data: { name: "Alice" },
        index: { current: "old", new: "new" },
      });
    });

    const reopened = new SencilloDB({ folder: FOLDER, sharding: true });
    const moved = await reopened.transaction(async (tx: Transaction) =>
      tx.find({ collection: "users", index: "new", filter: {} }),
    );
    expect(moved).toMatchObject({ name: "Alice" });
    expect(fs.existsSync(path.join(FOLDER, "users", "shard_new.json"))).toBe(
      true,
    );
  });

  test("populate honours a custom targetField", async () => {
    const db = new SencilloDB({ file: FILE });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({
        collection: "users",
        data: { name: "Alice", handle: "alice" },
      });
      await tx.create({
        collection: "posts",
        data: { title: "Hello", author: "alice" },
      });
    });

    const posts = await db.transaction(async (tx: Transaction) =>
      tx.findMany({
        collection: "posts",
        filter: {},
        populate: [
          { field: "author", collection: "users", targetField: "handle" },
        ],
      }),
    );

    expect(posts[0].author).toMatchObject({ name: "Alice" });
  });

  test("returned documents are copies, so mutating them cannot corrupt the store", async () => {
    const db = new SencilloDB({ file: FILE });
    await db.transaction(async (tx: Transaction) => {
      await tx.ensureIndex({ collection: "users", field: "email" });
      await tx.create({
        collection: "users",
        data: { name: "Alice", email: "a@example.com" },
      });
    });

    const alice = await db.transaction(async (tx: Transaction) =>
      tx.find({ collection: "users", filter: { email: "a@example.com" } }),
    );
    alice.email = "hacked@example.com";

    const stored = await db.transaction(async (tx: Transaction) =>
      tx.find({ collection: "users", filter: { email: "a@example.com" } }),
    );
    expect(stored).toMatchObject({ email: "a@example.com" });
  });
});
