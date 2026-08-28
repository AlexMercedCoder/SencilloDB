import { SencilloDB, type Stored } from "../src/index.js";

type AppSchema = {
  users: { name: string; active: boolean };
  settings: { key: string; value: string };
};

const db = new SencilloDB<AppSchema>({ file: "types-only.json" });
const users = db.collection("users");

const created: Promise<Stored<AppSchema["users"]>> = users.create({
  data: { name: "Alice", active: true },
});
void created;

users.findMany({ filter: { active: true }, callback: (user) => user.name.length > 0 });
users.update({ _id: 1, $set: { active: false } });

// @ts-expect-error required fields are enforced on create
users.create({ data: { name: "Missing active" } });
// @ts-expect-error collection names come from AppSchema
db.collection("posts");
// @ts-expect-error result fields retain their declared types
users.find({}).then((user) => user && user.active.toUpperCase());
