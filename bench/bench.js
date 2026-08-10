/**
 * Compares the persistence modes across dataset sizes.
 *
 *   npm run bench                 # default sizes
 *   node bench/bench.js 500 5000  # custom sizes
 *
 * Run `npm run build` first (the script imports the compiled output).
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { SencilloDB } from "../dist/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = path.join(HERE, "tmp");

const SIZES = process.argv.slice(2).map(Number).filter(Boolean);
const DATASET_SIZES = SIZES.length > 0 ? SIZES : [1_000, 10_000];

const MODES = [
  ["single file", (dir) => ({ file: path.join(dir, "store.json") })],
  ["single file + gzip", (dir) => ({ file: path.join(dir, "store.json"), compression: true })],
  ["single file + aof", (dir) => ({ file: path.join(dir, "store.json"), aof: true })],
  ["folder", (dir) => ({ folder: dir })],
  ["folder + gzip", (dir) => ({ folder: dir, compression: true })],
  ["sharded", (dir) => ({ folder: dir, sharding: true })],
  ["sharded + cache 4", (dir) => ({ folder: dir, sharding: true, maxCacheSize: 4 })],
];

const BUCKETS = 8;

const record = (index) => ({
  name: `user_${index}`,
  email: `user_${index}@example.com`,
  age: 18 + (index % 60),
  group: `g${index % BUCKETS}`,
  active: index % 3 === 0,
});

const time = async (label, work) => {
  const started = process.hrtime.bigint();
  const result = await work();
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  return { label, ms, result };
};

const fresh = (name) => {
  const dir = path.join(TMP, name.replace(/[^a-z0-9]+/gi, "_"));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const folderSize = (target) => {
  let total = 0;
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    const full = path.join(target, entry.name);
    total += entry.isDirectory() ? folderSize(full) : fs.statSync(full).size;
  }
  return total;
};

const run = async (size) => {
  console.log(`\n=== ${size.toLocaleString()} documents ===`);
  console.log(
    ["mode", "bulk insert", "point read", "index read", "scan", "update", "reopen", "on disk"]
      .map((column, position) => (position === 0 ? column.padEnd(20) : column.padStart(12)))
      .join("")
  );

  for (const [label, configure] of MODES) {
    const dir = fresh(`${label}_${size}`);
    const config = configure(dir);
    const db = new SencilloDB(config);

    const insert = await time("insert", () =>
      db.transaction(async (tx) => {
        await tx.ensureIndex({ collection: "users", field: "email" });
        await tx.createMany({
          collection: "users",
          index: (item) => item.group,
          data: Array.from({ length: size }, (_, index) => record(index)),
        });
      })
    );

    const target = Math.floor(size / 2);

    const pointRead = await time("point", () =>
      db.transaction((tx) => tx.find({ collection: "users", _id: target + 1, filter: { _id: target + 1 } }))
    );

    const indexRead = await time("index", () =>
      db.transaction((tx) => tx.find({ collection: "users", filter: { email: `user_${target}@example.com` } }))
    );

    const scan = await time("scan", () =>
      db.transaction((tx) => tx.findMany({ collection: "users", filter: { age: { $gt: 60 } } }))
    );

    const update = await time("update", () =>
      db.transaction((tx) => tx.update({ collection: "users", _id: target + 1, $inc: { age: 1 } }))
    );

    await db.close();

    const reopen = await time("reopen", async () => {
      const reopened = new SencilloDB(config);
      return reopened.transaction((tx) => tx.count({ collection: "users" }));
    });

    if (reopen.result !== size) {
      throw new Error(`${label}: reopened store has ${reopen.result} documents, expected ${size}`);
    }

    const bytes = folderSize(dir);
    console.log(
      [
        label.padEnd(20),
        `${insert.ms.toFixed(1)}ms`.padStart(12),
        `${pointRead.ms.toFixed(2)}ms`.padStart(12),
        `${indexRead.ms.toFixed(2)}ms`.padStart(12),
        `${scan.ms.toFixed(1)}ms`.padStart(12),
        `${update.ms.toFixed(2)}ms`.padStart(12),
        `${reopen.ms.toFixed(1)}ms`.padStart(12),
        `${(bytes / 1024 / 1024).toFixed(2)}MB`.padStart(12),
      ].join("")
    );

    fs.rmSync(dir, { recursive: true, force: true });
  }
};

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

for (const size of DATASET_SIZES) await run(size);

fs.rmSync(TMP, { recursive: true, force: true });
console.log("\ndone");
