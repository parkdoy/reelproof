import { join } from "node:path";
import { openDb } from "./db.js";

// Prints the daily numbers for the operator. They hold no addresses, tokens, project ids or file contents.
const dataDir = process.env.DATA_DIR;
if (!dataDir) throw new Error("Set DATA_DIR.");
const db = openDb(join(dataDir, "reelproof.db"));
const rows = db.prepare("SELECT day, name, value FROM daily_numbers ORDER BY day, name").all() as { day: string; name: string; value: number }[];
const days: Record<string, Record<string, number>> = {};
const total: Record<string, number> = {};
for (const { day, name, value } of rows) {
  (days[day] ??= {})[name] = value;
  total[name] = (total[name] ?? 0) + value;
}
console.table(days);
console.log("total", total);
console.log("prices", db.prepare("SELECT currency, price, COUNT(*) AS answers FROM opinions WHERE price IS NOT NULL GROUP BY currency, price ORDER BY currency, price").all());
db.close();
