import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { openDb } from "./db.js";
import { checkSources, difference, fetchPage, readText, sampleFlag, sources, textHash } from "./monitor.js";

// Runs once a day as a Sprite Automation, in its own process next to the server.
const { values } = parseArgs({
  options: {
    /** Prints the hash and length of each page for sources.json, after a person has reviewed the rules. */
    hashes: { type: "boolean", default: false },
    /** Changes or restores only the SAMPLE page, then checks only that page. */
    sample: { type: "string" },
  },
});
const dataDir = process.env.DATA_DIR;
if (!dataDir) throw new Error("Set DATA_DIR.");
if (values.sample !== undefined && !["change", "restore"].includes(values.sample)) throw new Error("Use --sample change or --sample restore.");

const own = `http://127.0.0.1:${process.env.PORT ?? 8080}/sample/terms`;
const fetcher = (url: string) => fetchPage(sources.find((source) => source.url === url)?.sample ? own : url);

if (values.hashes) {
  for (const source of sources) {
    if (!source.text) continue;
    try {
      const text = readText(await fetcher(source.url), source.text.from, source.text.to);
      console.log(JSON.stringify({ url: source.url, sha256: textHash(text), length: text.length, start: text.slice(0, 90) }));
    } catch (error) {
      console.log(JSON.stringify({ url: source.url, error: (error as Error).message }));
    }
  }
} else {
  if (values.sample === "change") writeFileSync(sampleFlag(dataDir), "");
  if (values.sample === "restore") rmSync(sampleFlag(dataDir), { force: true });
  const db = openDb(join(dataDir, "reelproof.db"));
  const statuses = await checkSources(db, { fetcher, list: values.sample ? sources.filter((source) => source.sample) : sources });
  for (const { url, state, error } of statuses) {
    console.log(JSON.stringify({ url, state, error }));
    if (state === "changed") console.log(JSON.stringify(difference(db, url), null, 2));
  }
  db.close();
  // A failed run shows up as failed in the Automation's history.
  if (statuses.some((status) => status.error)) process.exitCode = 1;
}
