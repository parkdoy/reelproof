// Writes the SAMPLE evidence files used for browser checks and demos.
// Usage: node scripts/make-samples.mjs <folder>
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { samplePdf } from "./lib/sample-pdf.mjs";

const folder = process.argv[2];
if (!folder) throw new Error("Usage: node scripts/make-samples.mjs <folder>");
mkdirSync(folder, { recursive: true });
const files = {
  "receipt.pdf": ["SAMPLE - NOT A REAL RECEIPT", "Suno subscription receipt", "Plan: Pro (monthly)", "Billing period: Oct 5, 2026 - Nov 5, 2026", "Paid on: Oct 5, 2026"],
  "created.pdf": ["SAMPLE - NOT A REAL RECORD", "Suno library", "Song: Winter Ad", "Created: Oct 10, 2026"],
  "downloaded-late.pdf": ["SAMPLE - NOT A REAL RECORD", "Suno download history", "Song: Winter Ad", "Downloaded: Nov 20, 2026"],
  "downloaded-in-time.pdf": ["SAMPLE - NOT A REAL RECORD", "Suno download history", "Song: Winter Ad", "Downloaded: Oct 12, 2026"],
};
for (const [name, lines] of Object.entries(files)) writeFileSync(join(folder, name), samplePdf(lines));
