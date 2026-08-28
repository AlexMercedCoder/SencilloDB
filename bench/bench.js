/**
 * Repeatable persistence benchmark. Set BENCH_SAMPLES (default 3) and optionally
 * BENCH_JSON to save machine-readable results for before/after comparisons.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SencilloDB } from "../dist/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = path.join(HERE, "tmp");
const DATASET_SIZES = process.argv.slice(2).map(Number).filter(Boolean);
const SIZES = DATASET_SIZES.length ? DATASET_SIZES : [1_000, 10_000];
const SAMPLES = Math.max(
  1,
  Number.parseInt(process.env.BENCH_SAMPLES || "3", 10),
);
const BUCKETS = 8;

const MODES = [
  ["single file", (dir) => ({ file: path.join(dir, "store.json") })],
  [
    "single file + gzip",
    (dir) => ({ file: path.join(dir, "store.json"), compression: true }),
  ],
  [
    "single file + aof",
    (dir) => ({ file: path.join(dir, "store.json"), aof: true }),
  ],
  ["folder", (dir) => ({ folder: dir })],
  ["folder + gzip", (dir) => ({ folder: dir, compression: true })],
  ["sharded", (dir) => ({ folder: dir, sharding: true })],
  [
    "sharded + cache 4",
    (dir) => ({ folder: dir, sharding: true, maxCacheSize: 4 }),
  ],
];

const record = (index) => ({
  name: `user_${index}`,
  email: `user_${index}@example.com`,
  age: 18 + (index % 60),
  group: `g${index % BUCKETS}`,
  active: index % 3 === 0,
});

const time = async (work) => {
  const started = process.hrtime.bigint();
  const result = await work();
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, result };
};

const percentile = (values, fraction) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[
    Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)
  ];
};

const folderSize = (target) =>
  fs.readdirSync(target, { withFileTypes: true }).reduce((total, entry) => {
    const full = path.join(target, entry.name);
    return (
      total + (entry.isDirectory() ? folderSize(full) : fs.statSync(full).size)
    );
  }, 0);

const runSample = async (label, configure, size, sample) => {
  const dir = path.join(
    TMP,
    `${label}_${size}_${sample}`.replace(/[^a-z0-9]+/gi, "_"),
  );
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const config = configure(dir);
  const db = new SencilloDB(config);

  const insert = await time(() =>
    db.transaction(async (tx) => {
      await tx.ensureIndex({ collection: "users", field: "email" });
      await tx.createMany({
        collection: "users",
        index: (item) => item.group,
        data: Array.from({ length: size }, (_, index) => record(index)),
      });
    }),
  );
  const target = Math.floor(size / 2);

  // Warm the exact paths that are measured; reopen remains intentionally cold.
  await db.transaction((tx) =>
    tx.find({ collection: "users", _id: target + 1 }),
  );
  await db.transaction((tx) =>
    tx.find({
      collection: "users",
      filter: { email: `user_${target}@example.com` },
    }),
  );

  const pointRead = await time(() =>
    db.transaction((tx) => tx.find({ collection: "users", _id: target + 1 })),
  );
  const indexRead = await time(() =>
    db.transaction((tx) =>
      tx.find({
        collection: "users",
        filter: { email: `user_${target}@example.com` },
      }),
    ),
  );
  const scan = await time(() =>
    db.transaction((tx) =>
      tx.findMany({ collection: "users", filter: { age: { $gt: 60 } } }),
    ),
  );
  const update = await time(() =>
    db.transaction((tx) =>
      tx.update({ collection: "users", _id: target + 1, $inc: { age: 1 } }),
    ),
  );
  await db.close();
  const reopen = await time(async () => {
    const reopened = new SencilloDB(config);
    return reopened.transaction((tx) => tx.count({ collection: "users" }));
  });
  if (reopen.result !== size)
    throw new Error(`${label}: reopened ${reopen.result}, expected ${size}`);

  const result = {
    insert: insert.ms,
    pointRead: pointRead.ms,
    indexRead: indexRead.ms,
    scan: scan.ms,
    update: update.ms,
    reopen: reopen.ms,
    bytes: folderSize(dir),
  };
  fs.rmSync(dir, { recursive: true, force: true });
  return result;
};

const report = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform}/${process.arch}`,
  samples: SAMPLES,
  results: [],
};

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

for (const size of SIZES) {
  console.log(
    `\n=== ${size.toLocaleString()} documents (${SAMPLES} samples; p50/p95 ms) ===`,
  );
  for (const [label, configure] of MODES) {
    const samples = [];
    for (let sample = 0; sample < SAMPLES; sample++)
      samples.push(await runSample(label, configure, size, sample));
    const summary = { size, mode: label, metrics: {} };
    for (const metric of [
      "insert",
      "pointRead",
      "indexRead",
      "scan",
      "update",
      "reopen",
    ]) {
      const values = samples.map((sample) => sample[metric]);
      summary.metrics[metric] = {
        p50: percentile(values, 0.5),
        p95: percentile(values, 0.95),
      };
    }
    summary.bytes = percentile(
      samples.map((sample) => sample.bytes),
      0.5,
    );
    report.results.push(summary);
    const format = (metric) =>
      `${summary.metrics[metric].p50.toFixed(2)}/${summary.metrics[metric].p95.toFixed(2)}`;
    console.log(
      `${label.padEnd(20)} insert ${format("insert").padStart(16)}  point ${format("pointRead").padStart(12)}  ` +
        `index ${format("indexRead").padStart(12)}  scan ${format("scan").padStart(12)}  update ${format("update").padStart(14)}  ` +
        `reopen ${format("reopen").padStart(14)}  ${(summary.bytes / 1024 / 1024).toFixed(2)}MB`,
    );
  }
}

fs.rmSync(TMP, { recursive: true, force: true });
if (process.env.BENCH_JSON)
  fs.writeFileSync(
    process.env.BENCH_JSON,
    `${JSON.stringify(report, null, 2)}\n`,
  );
