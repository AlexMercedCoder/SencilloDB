import fs from "node:fs";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  CorruptDataError,
  LockError,
  SencilloDB,
  ValidationError,
  createResourceManager,
} from "../src/index.js";
import { AofLog } from "../src/aof.js";
import { FileLock } from "../src/lock.js";

const ROOT = "./test_audit_enhancements";
const file = (name: string) => path.join(ROOT, name);

beforeEach(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
  delete (Object.prototype as Record<string, unknown>).polluted;
});

afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

describe("security and commit semantics", () => {
  test("prototype paths and non JSON values are rejected", async () => {
    const db = new SencilloDB({ file: file("security.json") });
    const created = await db.transaction((tx) =>
      tx.create({ data: { safe: true } }),
    );
    await expect(
      db.transaction((tx) =>
        tx.update({ _id: created._id, $set: { "__proto__.polluted": "yes" } }),
      ),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      db.transaction((tx) => tx.create({ data: { value: Number.NaN } })),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("a throwing observer cannot reject or roll back a durable commit", async () => {
    const db = new SencilloDB({ file: file("events.json") });
    const warnings: string[] = [];
    db.on("warning", ({ message }) => warnings.push(message));
    db.on("create", () => {
      throw new Error("observer failed");
    });
    await expect(
      db.transaction((tx) => tx.create({ data: { persisted: true } })),
    ).resolves.toMatchObject({
      persisted: true,
    });
    expect(warnings).toContain("listener for 'create' threw");
    const reopened = new SencilloDB({ file: file("events.json") });
    await expect(reopened.transaction((tx) => tx.count({}))).resolves.toBe(1);
  });

  test("a live lock is heartbeated and cannot be stolen", async () => {
    const lockFile = file("store.lock");
    const first = new FileLock(lockFile, {
      staleMs: 30,
      timeoutMs: 100,
      retryMs: 5,
    });
    const second = new FileLock(lockFile, {
      staleMs: 30,
      timeoutMs: 40,
      retryMs: 5,
    });
    await first.acquire();
    await wait(80);
    await expect(second.acquire()).rejects.toBeInstanceOf(LockError);
    await first.release();
    await expect(second.acquire()).resolves.toBeUndefined();
    await second.release();
  });

  test("AOF frames whole transactions and rejects corruption before the tail", async () => {
    const target = file("framed.aof");
    const log = new AofLog(target, "always");
    await log.append([
      { op: "destroy", collection: "a", _id: 1 },
      { op: "destroy", collection: "b", _id: 2 },
    ]);
    expect(fs.readFileSync(target, "utf8").trim().split("\n")).toHaveLength(1);
    fs.appendFileSync(
      target,
      'BROKEN\n{"op":"destroy","collection":"c","_id":3}\n',
    );
    await expect(log.read()).rejects.toBeInstanceOf(CorruptDataError);
  });

  test("resource update operators validate the final document and roll back", async () => {
    const db = new SencilloDB({ file: file("schema.json") });
    const users = createResourceManager({
      db,
      collection: "users",
      schema: { age: Number },
    });
    const user = await users.create({ data: { age: 1 } });
    await expect(
      users.update({ _id: user._id, $set: { age: "invalid" } }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(users.find({ _id: user._id })).resolves.toMatchObject({
      age: 1,
    });
  });
});

describe("performance paths and developer UX", () => {
  test("sharded updates rewrite only the affected shard", async () => {
    const folder = file("shards");
    const db = new SencilloDB({ folder, sharding: true });
    const [a] = await db.transaction((tx) =>
      tx.createMany({
        collection: "users",
        index: (item) => item.group,
        data: [{ group: "a" }, { group: "b" }],
      }),
    );
    const untouched = path.join(folder, "users", "shard_b.json");
    const before = fs.statSync(untouched).mtimeMs;
    await wait(20);
    await db.transaction((tx) =>
      tx.update({ collection: "users", _id: a._id, $set: { changed: true } }),
    );
    expect(fs.statSync(untouched).mtimeMs).toBe(before);
  });

  test("typed collection handles provide paging, streaming, explain, and stats", async () => {
    type Schema = { users: { name: string; active: boolean } };
    const db = new SencilloDB<Schema>({ file: file("typed.json") });
    const users = db.collection("users");
    await users.createMany({
      data: Array.from({ length: 5 }, (_, i) => ({
        name: `u${i}`,
        active: true,
      })),
    });
    const first = await users.page({ limit: 2 });
    const second = await users.page({ limit: 2, cursor: first.nextCursor });
    expect(first.items.map((row) => row._id)).toEqual([1, 2]);
    expect(second.items.map((row) => row._id)).toEqual([3, 4]);
    await expect(users.findMany({ limit: 2, skip: 1 })).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ _id: 2 }),
        expect.objectContaining({ _id: 3 }),
      ]),
    );
    await expect(users.find({ _id: 3, cursor: 3 })).resolves.toBeUndefined();
    const streamed = [];
    for await (const row of users.stream({ limit: 2 })) streamed.push(row._id);
    expect(streamed).toEqual([1, 2, 3, 4, 5]);
    await expect(
      db.explain({ collection: "users", _id: 3 }),
    ).resolves.toMatchObject({ strategy: "id" });
    await expect(db.stats()).resolves.toMatchObject({ totalDocuments: 5 });
    await expect(users.count()).resolves.toBe(5);
  });

  test("validate detects corrupt metadata and repair rebuilds it", async () => {
    const target = file("repair.json");
    const db = new SencilloDB({ file: target });
    await db.transaction((tx) =>
      tx.create({ collection: "users", data: { email: "a@example.com" } }),
    );
    const raw = JSON.parse(fs.readFileSync(target, "utf8"));
    raw.users.__stats.total = 99;
    fs.writeFileSync(target, JSON.stringify(raw));
    const reopened = new SencilloDB({ file: target });
    await expect(reopened.validate()).resolves.toMatchObject({ ok: false });
    await expect(reopened.repair()).resolves.toMatchObject({ ok: true });
  });

  test("automatic compaction bounds the AOF", async () => {
    const target = file("compact.json");
    const db = new SencilloDB({
      file: target,
      aof: true,
      autoCompact: { maxEffects: 2 },
    });
    await db.transaction((tx) => tx.create({ data: { n: 1 } }));
    await db.transaction((tx) => tx.create({ data: { n: 2 } }));
    expect(fs.existsSync(`${target}.aof`)).toBe(false);
    const reopened = new SencilloDB({ file: target, aof: true });
    await expect(reopened.transaction((tx) => tx.count({}))).resolves.toBe(2);
  });
});
