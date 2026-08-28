/**
 * Coverage for everything added in v0.7.0.
 */
import fs from "fs";
import path from "path";
import {
  SencilloDB,
  createResourceManager,
  type Transaction,
} from "../src/index.js";
import { UniqueConstraintError, ValidationError } from "../src/errors.js";

const ROOT = "./test_features";
const FILE = path.join(ROOT, "store.json");
const FOLDER = path.join(ROOT, "folder");

const reset = () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
};

beforeEach(reset);
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const seedProducts = async (db: SencilloDB) =>
  db.transaction(async (tx: Transaction) => {
    await tx.createMany({
      collection: "products",
      data: [
        { name: "Apple", price: 10, category: "fruit", stock: 3 },
        { name: "Banana", price: 5, category: "fruit", stock: 7 },
        { name: "Carrot", price: 3, category: "vegetable", stock: 11 },
        { name: "Steak", price: 20, category: "meat", stock: 2 },
      ],
    });
  });

describe("bulk writes", () => {
  test("updateMany patches every match", async () => {
    const db = new SencilloDB({ file: FILE });
    await seedProducts(db);

    const updated = await db.transaction(async (tx: Transaction) =>
      tx.updateMany({
        collection: "products",
        filter: { category: "fruit" },
        $set: { onSale: true },
      }),
    );

    expect(updated).toHaveLength(2);

    const onSale = await db.transaction(async (tx: Transaction) =>
      tx.findMany({ collection: "products", filter: { onSale: true } }),
    );
    expect(onSale.map((item: any) => item.name).sort()).toEqual([
      "Apple",
      "Banana",
    ]);

    const steak = await db.transaction(async (tx: Transaction) =>
      tx.find({ collection: "products", filter: { name: "Steak" } }),
    );
    expect(steak.onSale).toBeUndefined();
  });

  test("destroyMany removes every match", async () => {
    const db = new SencilloDB({ file: FILE });
    await seedProducts(db);

    const removed = await db.transaction(async (tx: Transaction) =>
      tx.destroyMany({
        collection: "products",
        filter: { price: { $lt: 10 } },
      }),
    );

    expect(removed).toHaveLength(2);
    expect(
      await db.transaction(async (tx: Transaction) =>
        tx.count({ collection: "products" }),
      ),
    ).toBe(2);
  });
});

describe("partial updates and upsert", () => {
  test("$set keeps the untouched fields", async () => {
    const db = new SencilloDB({ file: FILE });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({
        collection: "users",
        data: { name: "Alice", age: 30, city: "NYC" },
      });
    });

    const updated = await db.transaction(async (tx: Transaction) =>
      tx.update({ collection: "users", _id: 1, $set: { age: 31 } }),
    );

    expect(updated).toMatchObject({ name: "Alice", age: 31, city: "NYC" });
  });

  test("$inc and $unset", async () => {
    const db = new SencilloDB({ file: FILE });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({
        collection: "counters",
        data: { name: "hits", value: 5, stale: true },
      });
    });

    const updated = await db.transaction(async (tx: Transaction) =>
      tx.update({
        collection: "counters",
        _id: 1,
        $inc: { value: 3 },
        $unset: ["stale"],
      }),
    );

    expect(updated.value).toBe(8);
    expect(updated.stale).toBeUndefined();
  });

  test("$set writes nested paths", async () => {
    const db = new SencilloDB({ file: FILE });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({
        collection: "users",
        data: { name: "Alice", profile: { theme: "light" } },
      });
    });

    const updated = await db.transaction(async (tx: Transaction) =>
      tx.update({
        collection: "users",
        _id: 1,
        $set: { "profile.theme": "dark" },
      }),
    );
    expect(updated.profile.theme).toBe("dark");

    const found = await db.transaction(async (tx: Transaction) =>
      tx.find({ collection: "users", filter: { "profile.theme": "dark" } }),
    );
    expect(found).toMatchObject({ name: "Alice" });
  });

  test("upsert creates the document when nothing matches", async () => {
    const db = new SencilloDB({ file: FILE });

    const created = await db.transaction(async (tx: Transaction) =>
      tx.update({
        collection: "settings",
        filter: { key: "theme" },
        $set: { value: "dark" },
        upsert: true,
      }),
    );
    expect(created).toMatchObject({ key: "theme", value: "dark", _id: 1 });

    const updated = await db.transaction(async (tx: Transaction) =>
      tx.update({
        collection: "settings",
        filter: { key: "theme" },
        $set: { value: "light" },
        upsert: true,
      }),
    );
    expect(updated).toMatchObject({ key: "theme", value: "light", _id: 1 });
    expect(
      await db.transaction(async (tx: Transaction) =>
        tx.count({ collection: "settings" }),
      ),
    ).toBe(1);
  });
});

describe("count, limit and skip", () => {
  test("count respects the filter", async () => {
    const db = new SencilloDB({ file: FILE });
    await seedProducts(db);

    const fruit = await db.transaction(async (tx: Transaction) =>
      tx.count({ collection: "products", filter: { category: "fruit" } }),
    );
    expect(fruit).toBe(2);
    expect(
      await db.transaction(async (tx: Transaction) =>
        tx.count({ collection: "products" }),
      ),
    ).toBe(4);
  });

  test("limit and skip paginate a sorted result", async () => {
    const db = new SencilloDB({ file: FILE });
    await seedProducts(db);

    const page = await db.transaction(async (tx: Transaction) =>
      tx.findMany({
        collection: "products",
        filter: {},
        sort: (a: any, b: any) => a.price - b.price,
        skip: 1,
        limit: 2,
      }),
    );

    expect(page.map((item: any) => item.name)).toEqual(["Banana", "Apple"]);
  });
});

describe("unique constraints", () => {
  test("duplicate inserts are rejected", async () => {
    const db = new SencilloDB({ file: FILE });
    await db.transaction(async (tx: Transaction) => {
      await tx.ensureIndex({
        collection: "users",
        field: "email",
        unique: true,
      });
      await tx.create({
        collection: "users",
        data: { name: "Alice", email: "a@example.com" },
      });
    });

    await expect(
      db.transaction(async (tx: Transaction) =>
        tx.create({
          collection: "users",
          data: { name: "Impostor", email: "a@example.com" },
        }),
      ),
    ).rejects.toBeInstanceOf(UniqueConstraintError);

    expect(
      await db.transaction(async (tx: Transaction) =>
        tx.count({ collection: "users" }),
      ),
    ).toBe(1);
  });

  test("an update may not collide either, and leaves the document untouched", async () => {
    const db = new SencilloDB({ file: FILE });
    await db.transaction(async (tx: Transaction) => {
      await tx.ensureIndex({
        collection: "users",
        field: "email",
        unique: true,
      });
      await tx.create({
        collection: "users",
        data: { name: "Alice", email: "a@example.com" },
      });
      await tx.create({
        collection: "users",
        data: { name: "Bob", email: "b@example.com" },
      });
    });

    await expect(
      db.transaction(async (tx: Transaction) =>
        tx.update({
          collection: "users",
          _id: 2,
          $set: { email: "a@example.com" },
        }),
      ),
    ).rejects.toBeInstanceOf(UniqueConstraintError);

    const bob = await db.transaction(async (tx: Transaction) =>
      tx.find({ collection: "users", filter: { _id: 2 } }),
    );
    expect(bob.email).toBe("b@example.com");
  });

  test("building a unique index over duplicate data fails loudly", async () => {
    const db = new SencilloDB({ file: FILE });
    await db.transaction(async (tx: Transaction) => {
      await tx.createMany({
        collection: "users",
        data: [{ email: "same@example.com" }, { email: "same@example.com" }],
      });
    });

    await expect(
      db.transaction(async (tx: Transaction) =>
        tx.ensureIndex({ collection: "users", field: "email", unique: true }),
      ),
    ).rejects.toBeInstanceOf(UniqueConstraintError);
  });
});

describe("range queries against secondary indexes", () => {
  test("indexed and unindexed range queries agree", async () => {
    const db = new SencilloDB({ file: FILE });
    await db.transaction(async (tx: Transaction) => {
      await tx.createMany({
        collection: "people",
        data: Array.from({ length: 40 }, (_, i) => ({ name: `p${i}`, age: i })),
      });
    });

    const scan = await db.transaction(async (tx: Transaction) =>
      tx.findMany({
        collection: "people",
        filter: { age: { $gte: 30, $lt: 35 } },
      }),
    );

    await db.transaction(async (tx: Transaction) => {
      await tx.ensureIndex({ collection: "people", field: "age" });
    });

    const indexed = await db.transaction(async (tx: Transaction) =>
      tx.findMany({
        collection: "people",
        filter: { age: { $gte: 30, $lt: 35 } },
      }),
    );

    expect(indexed.map((item: any) => item.age)).toEqual([30, 31, 32, 33, 34]);
    expect(indexed).toEqual(scan);
  });

  test("numeric keys sort numerically, not as strings", async () => {
    const db = new SencilloDB({ file: FILE });
    await db.transaction(async (tx: Transaction) => {
      await tx.ensureIndex({ collection: "items", field: "size" });
      await tx.createMany({
        collection: "items",
        data: [{ size: 9 }, { size: 10 }, { size: 100 }, { size: 2 }],
      });
    });

    const large = await db.transaction(async (tx: Transaction) =>
      tx.findMany({ collection: "items", filter: { size: { $gt: 9 } } }),
    );
    expect(
      large.map((item: any) => item.size).sort((a: number, b: number) => a - b),
    ).toEqual([10, 100]);
  });

  test("$in uses the index", async () => {
    const db = new SencilloDB({ file: FILE });
    await db.transaction(async (tx: Transaction) => {
      await tx.ensureIndex({ collection: "products", field: "category" });
    });
    await seedProducts(db);

    const some = await db.transaction(async (tx: Transaction) =>
      tx.findMany({
        collection: "products",
        filter: { category: { $in: ["fruit", "meat"] } },
      }),
    );
    expect(some).toHaveLength(3);
  });
});

describe("change events", () => {
  test("events fire once the transaction commits", async () => {
    const db = new SencilloDB({ file: FILE });
    const seen: string[] = [];
    db.on("create", (event) =>
      seen.push(`create:${event.collection}:${event._id}`),
    );
    db.on("update", (event) => seen.push(`update:${event._id}`));
    db.on("destroy", (event) => seen.push(`destroy:${event._id}`));

    await db.transaction(async (tx: Transaction) => {
      await tx.create({ collection: "users", data: { name: "Alice" } });
      await tx.update({
        collection: "users",
        _id: 1,
        $set: { name: "Alicia" },
      });
    });
    await db.transaction(async (tx: Transaction) => {
      await tx.destroy({ collection: "users", _id: 1 });
    });

    expect(seen).toEqual(["create:users:1", "update:1", "destroy:1"]);
  });

  test("a rolled back transaction emits no change events", async () => {
    const db = new SencilloDB({ file: FILE });
    const seen: string[] = [];
    db.on("create", () => seen.push("create"));
    db.on("rollback", () => seen.push("rollback"));

    await expect(
      db.transaction(async (tx: Transaction) => {
        await tx.create({ collection: "users", data: { name: "Ghost" } });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(seen).toEqual(["rollback"]);
  });
});

describe("export, import and snapshot", () => {
  test("a sharded store round trips through export/import", async () => {
    const source = new SencilloDB({ folder: FOLDER, sharding: true });
    await source.transaction(async (tx: Transaction) => {
      await tx.ensureIndex({ collection: "users", field: "email" });
      await tx.create({
        collection: "users",
        index: "a",
        data: { name: "Alice", email: "a@x.com" },
      });
      await tx.create({
        collection: "users",
        index: "b",
        data: { name: "Bob", email: "b@x.com" },
      });
      await tx.create({ collection: "posts", data: { title: "Hello" } });
    });

    const dump = await source.export();
    expect(Object.keys(dump).sort()).toEqual(["posts", "users"]);

    const targetFolder = path.join(ROOT, "restored");
    const target = new SencilloDB({ folder: targetFolder });
    await target.import(dump);

    const restored = new SencilloDB({ folder: targetFolder });
    const users = await restored.transaction(async (tx: Transaction) =>
      tx.findMany({ collection: "users", filter: {} }),
    );
    expect(users.map((item: any) => item.name).sort()).toEqual([
      "Alice",
      "Bob",
    ]);

    const byEmail = await restored.transaction(async (tx: Transaction) =>
      tx.find({ collection: "users", filter: { email: "b@x.com" } }),
    );
    expect(byEmail).toMatchObject({ name: "Bob" });
  });

  test("snapshot writes a readable copy", async () => {
    const db = new SencilloDB({ file: FILE });
    await seedProducts(db);

    const snapshotFile = path.join(ROOT, "snapshot.json");
    await db.snapshot(snapshotFile);

    const contents = JSON.parse(fs.readFileSync(snapshotFile, "utf-8"));
    expect(contents.products.default).toHaveLength(4);
  });

  test("import replaces collections that are no longer present", async () => {
    const db = new SencilloDB({ folder: FOLDER });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({ collection: "keep", data: { value: 1 } });
      await tx.create({ collection: "drop", data: { value: 2 } });
    });

    const dump = await db.export();
    delete dump.drop;
    await db.import(dump);

    expect(fs.existsSync(path.join(FOLDER, "drop.json"))).toBe(false);
    expect(fs.existsSync(path.join(FOLDER, "keep.json"))).toBe(true);
  });
});

describe("document expiration", () => {
  test("expired documents disappear from reads and are purged by compact", async () => {
    const db = new SencilloDB({ file: FILE });
    const old = new Date(Date.now() - 60_000).toISOString();

    await db.transaction(async (tx: Transaction) => {
      await tx.ensureTTL({
        collection: "sessions",
        field: "createdAt",
        seconds: 30,
      });
      await tx.create({
        collection: "sessions",
        data: { token: "stale", createdAt: old },
      });
      await tx.create({
        collection: "sessions",
        data: { token: "fresh", createdAt: new Date().toISOString() },
      });
    });

    const visible = await db.transaction(async (tx: Transaction) =>
      tx.findMany({ collection: "sessions", filter: {} }),
    );
    expect(visible.map((item: any) => item.token)).toEqual(["fresh"]);

    await db.compact();

    const stored = JSON.parse(fs.readFileSync(FILE, "utf-8"));
    expect(stored.sessions.default).toHaveLength(1);
    expect(stored.sessions.__stats.total).toBe(1);
  });
});

describe("schema v2 and lifecycle hooks", () => {
  test("optional fields, defaults, nested shapes and custom validators", async () => {
    const db = new SencilloDB({ file: FILE });

    const User = createResourceManager({
      db,
      collection: "users",
      schema: {
        name: String,
        nickname: { type: String, required: false },
        role: { type: String, default: "member", enum: ["member", "admin"] },
        tags: { type: Array, of: String, required: false },
        address: {
          type: Object,
          required: false,
          shape: { city: String, zip: { type: String, required: false } },
        },
        age: {
          type: Number,
          validate: (value: number) => value >= 18 || "must be an adult",
        },
        deletedAt: { type: Date, required: false, nullable: true },
      },
    });

    const created = await User.execute("create", {
      data: { name: "Alice", age: 30 },
    });
    expect(created).toMatchObject({ name: "Alice", role: "member" });

    await expect(
      User.execute("create", { data: { name: "Kid", age: 10 } }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      User.execute("create", {
        data: { name: "Bad", age: 30, role: "wizard" },
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      User.execute("create", { data: { name: "Bad", age: 30, tags: [1, 2] } }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      User.execute("create", {
        data: { name: "Bad", age: 30, address: { zip: "10001" } },
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(
      User.execute("create", {
        data: {
          name: "Ok",
          age: 30,
          tags: ["a"],
          address: { city: "NYC" },
          deletedAt: null,
        },
      }),
    ).resolves.toMatchObject({ name: "Ok" });
  });

  test("hooks run around the operation", async () => {
    const db = new SencilloDB({ file: FILE });
    const calls: string[] = [];

    const User = createResourceManager({
      db,
      collection: "users",
      schema: { name: String },
      hooks: {
        beforeCreate: (document) => {
          calls.push("beforeCreate");
          return { ...document, createdAt: "2026-08-10" };
        },
        afterCreate: () => calls.push("afterCreate"),
        beforeDestroy: () => calls.push("beforeDestroy"),
        afterDestroy: () => calls.push("afterDestroy"),
      },
    });

    const created = await User.execute("create", { data: { name: "Alice" } });
    expect(created.createdAt).toBe("2026-08-10");

    await User.execute("destroy", { _id: 1 });
    expect(calls).toEqual([
      "beforeCreate",
      "afterCreate",
      "beforeDestroy",
      "afterDestroy",
    ]);
  });
});

describe("migrations", () => {
  test("each migration runs exactly once, in version order", async () => {
    const db = new SencilloDB({ file: FILE });
    const order: number[] = [];

    const migrations = [
      {
        version: 2,
        name: "add-role",
        up: async (tx: Transaction) => {
          order.push(2);
          await tx.updateMany({
            collection: "users",
            filter: {},
            $set: { role: "member" },
          });
        },
      },
      {
        version: 1,
        name: "seed",
        up: async (tx: Transaction) => {
          order.push(1);
          await tx.create({ collection: "users", data: { name: "Alice" } });
        },
      },
    ];

    expect(await db.migrate(migrations)).toEqual([1, 2]);
    expect(order).toEqual([1, 2]);

    expect(await db.migrate(migrations)).toEqual([]);

    const alice = await db.transaction(async (tx: Transaction) =>
      tx.find({ collection: "users", filter: { name: "Alice" } }),
    );
    expect(alice.role).toBe("member");
  });

  test("a failing migration is not recorded", async () => {
    const db = new SencilloDB({ file: FILE });

    await expect(
      db.migrate([
        {
          version: 1,
          up: async () => {
            throw new Error("bad migration");
          },
        },
      ]),
    ).rejects.toThrow("bad migration");

    const applied = await db.migrate([
      { version: 1, up: async () => undefined },
    ]);
    expect(applied).toEqual([1]);
  });
});

describe("cross process lock", () => {
  test("two instances sharing a store see each other's writes", async () => {
    const first = new SencilloDB({ file: FILE, lock: true });
    const second = new SencilloDB({ file: FILE, lock: true });

    await Promise.all([
      first.transaction(async (tx: Transaction) => {
        await tx.create({ collection: "users", data: { name: "from-first" } });
      }),
      second.transaction(async (tx: Transaction) => {
        await tx.create({ collection: "users", data: { name: "from-second" } });
      }),
    ]);

    const stored = JSON.parse(fs.readFileSync(FILE, "utf-8"));
    expect(stored.users.default).toHaveLength(2);
    expect(fs.existsSync(`${FILE}.lock`)).toBe(false);
  });

  test("an abandoned lock file is broken after it goes stale", async () => {
    fs.writeFileSync(
      `${FILE}.lock`,
      JSON.stringify({ pid: 999999, at: "1999-01-01" }),
    );
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(`${FILE}.lock`, past, past);

    const db = new SencilloDB({
      file: FILE,
      lock: { staleMs: 1_000, timeoutMs: 2_000 },
    });
    await db.transaction(async (tx: Transaction) => {
      await tx.create({ collection: "users", data: { name: "recovered" } });
    });

    const stored = JSON.parse(fs.readFileSync(FILE, "utf-8"));
    expect(stored.users.default).toHaveLength(1);
  });
});

describe("persistence round trips", () => {
  const modes: [string, () => SencilloDB][] = [
    ["single file", () => new SencilloDB({ file: FILE })],
    [
      "single file + compression",
      () => new SencilloDB({ file: FILE, compression: true }),
    ],
    ["single file + aof", () => new SencilloDB({ file: FILE, aof: true })],
    ["folder", () => new SencilloDB({ folder: FOLDER })],
    [
      "folder + compression",
      () => new SencilloDB({ folder: FOLDER, compression: true }),
    ],
    ["folder + aof", () => new SencilloDB({ folder: FOLDER, aof: true })],
    ["sharded", () => new SencilloDB({ folder: FOLDER, sharding: true })],
    [
      "sharded + cache",
      () => new SencilloDB({ folder: FOLDER, sharding: true, maxCacheSize: 2 }),
    ],
    [
      "sharded + aof + compression",
      () =>
        new SencilloDB({
          folder: FOLDER,
          sharding: true,
          aof: true,
          compression: true,
        }),
    ],
  ];

  test.each(modes)(
    "%s: what is on disk matches what was in memory",
    async (_label, open) => {
      reset();

      // Deterministic pseudo random operation mix.
      let seed = 12345;
      const random = () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed / 2147483648;
      };

      const db = open();
      await db.transaction(async (tx: Transaction) => {
        await tx.ensureIndex({ collection: "items", field: "kind" });
      });

      for (let round = 0; round < 12; round++) {
        await db.transaction(async (tx: Transaction) => {
          const operation = random();
          if (operation < 0.6) {
            await tx.create({
              collection: "items",
              index: (item: any) => item.kind,
              data: {
                kind: `k${Math.floor(random() * 3)}`,
                value: Math.floor(random() * 100),
              },
            });
          } else if (operation < 0.8) {
            const all = await tx.findMany({ collection: "items", filter: {} });
            if (all.length > 0) {
              const victim = all[Math.floor(random() * all.length)];
              await tx.update({
                collection: "items",
                _id: victim._id,
                $inc: { value: 1 },
              });
            }
          } else {
            const all = await tx.findMany({ collection: "items", filter: {} });
            if (all.length > 0) {
              const victim = all[Math.floor(random() * all.length)];
              await tx.destroy({ collection: "items", _id: victim._id });
            }
          }
        });
      }

      const before = await db.transaction(async (tx: Transaction) =>
        tx.findMany({ collection: "items", filter: {} }),
      );
      const countBefore = await db.transaction(async (tx: Transaction) =>
        tx.count({ collection: "items" }),
      );
      await db.close();

      const reopened = open();
      const after = await reopened.transaction(async (tx: Transaction) =>
        tx.findMany({ collection: "items", filter: {} }),
      );

      expect(after).toEqual(before);
      expect(after).toHaveLength(countBefore);

      // The index survives the round trip too.
      if (before.length > 0) {
        const kind = before[0].kind;
        const expected = before.filter((item: any) => item.kind === kind);
        const byIndex = await reopened.transaction(async (tx: Transaction) =>
          tx.findMany({ collection: "items", filter: { kind } }),
        );
        expect(byIndex).toEqual(expected);
      }
    },
  );
});
