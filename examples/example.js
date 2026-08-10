// Run `npm run build` first — the examples import the compiled output.
//
// Basic transaction: bulk insert into dynamic index buckets, move a document
// between buckets, delete one, and read the rest back.
import { SencilloDB } from "../dist/index.js";

const db = new SencilloDB({ file: "./examples/tmp/app.json" });

const people = await db.transaction(async (tx) => {
  await tx.createMany({
    data: [
      { name: "Alex Merced", age: 24 },
      { name: "Alex Merced 1", age: 25 },
      { name: "Alex Merced 2", age: 26 },
      { name: "Alex Merced 3", age: 27 },
    ],
    collection: "people",
    index: (person) => person.age,
  });

  // Changing the age also changes the bucket the document belongs in.
  await tx.update({
    _id: 4,
    data: { name: "Alex Merced three", age: 37 },
    collection: "people",
    index: { current: "27", new: (person) => person.age },
  });

  await tx.destroy({ _id: 3, collection: "people" });

  return tx.findMany({ collection: "people" });
});

console.log(people);
