// Run `npm run build` first — the examples import the compiled output.
//
// Partial updates, upsert, pagination and counting.
import { SencilloDB } from "../dist/index.js";

const db = new SencilloDB({ file: "./examples/tmp/app5.json" });

await db.transaction(async (tx) => {
  await tx.createMany({
    collection: "people",
    data: [
      { name: "Alex Merced", age: 24 },
      { name: "Alex Merced 1", age: 25 },
      { name: "Alex Merced 2", age: 26 },
      { name: "Alex Merced 3", age: 27 },
    ],
  });
});

const report = await db.transaction(async (tx) => {
  // patch one field, leave the rest alone
  await tx.update({ collection: "people", _id: 1, $set: { nickname: "Alex" } });

  // bump everyone's age
  await tx.updateMany({ collection: "people", filter: {}, $inc: { age: 1 } });

  // create it if it isn't there yet
  await tx.update({
    collection: "settings",
    filter: { key: "theme" },
    $set: { value: "dark" },
    upsert: true,
  });

  return {
    total: await tx.count({ collection: "people" }),
    adults: await tx.count({
      collection: "people",
      filter: { age: { $gte: 26 } },
    }),
    firstPage: await tx.findMany({
      collection: "people",
      sort: (a, b) => a.age - b.age,
      limit: 2,
    }),
    theme: await tx.find({ collection: "settings", filter: { key: "theme" } }),
  };
});

console.log(report);
