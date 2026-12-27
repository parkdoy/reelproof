import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import data from "./rules/data/sources.json" with { type: "json" };
import { rules } from "./rules/catalog.js";

/**
 * The page a rule was written from, and the hash of its text when a person last reviewed the rule.
 * After reviewing a changed page, update the rule and this hash together and deploy both.
 */
const Source = z.strictObject({
  url: z.url({ protocol: /^https$/ }),
  name: z.string().min(1),
  /** A made-up page that this service hosts itself, for demonstrations. */
  sample: z.boolean().default(false),
  reviewed_at: z.iso.date(),
  /** null means the page cannot be read automatically and a person has to look at it. */
  text: z
    .strictObject({ from: z.string().min(1), to: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/), length: z.number().int().positive() })
    .nullable(),
});
export type Source = z.infer<typeof Source>;

export const sources: readonly Source[] = z.array(Source).parse(data);

const known = new Set(sources.map((source) => source.url));
if (known.size !== sources.length) throw new Error("duplicate source");
for (const rule of rules) if (!known.has(rule.source_url)) throw new Error(`no source entry for ${rule.id}`);

export type SourceState = "unchanged" | "changed" | "check_failed" | "not_checked" | "manual";

export interface SourceStatus {
  url: string;
  name: string;
  sample: boolean;
  state: SourceState;
  reviewed_at: string;
  last_checked_at: string | null;
  last_read_at: string | null;
  error: string | null;
}

interface Row {
  url: string;
  last_sha256: string | null;
  last_text: string | null;
  last_read_at: number | null;
  last_checked_at: number;
  error: string | null;
  reviewed_sha256: string | null;
  reviewed_text: string | null;
}

// Without a successful reading for this long, "unchanged" is no longer a fair claim.
const FRESH_MS = 3 * 24 * 60 * 60 * 1000;
const BODY_LIMIT = 8 * 1024 * 1024;

const iso = (time: number | null) => (time === null ? null : new Date(time).toISOString());

export function sourceStatuses(db: DatabaseSync, now: number, list: readonly Source[] = sources): SourceStatus[] {
  const rows = new Map((db.prepare("SELECT * FROM sources").all() as unknown as Row[]).map((row) => [row.url, row]));
  return list.map((source) => {
    const row = rows.get(source.url);
    const state = (): SourceState => {
      if (!source.text) return "manual";
      if (!row) return "not_checked";
      // A failed reading never hides a change that was already seen.
      if (row.last_sha256 !== null && row.last_sha256 !== source.text.sha256) return "changed";
      if (row.error) return "check_failed";
      return row.last_read_at !== null && now - row.last_read_at <= FRESH_MS ? "unchanged" : "not_checked";
    };
    return {
      url: source.url, name: source.name, sample: source.sample, state: state(), reviewed_at: source.reviewed_at,
      last_checked_at: iso(row?.last_checked_at ?? null), last_read_at: iso(row?.last_read_at ?? null), error: row?.error ?? null,
    };
  });
}

// --- reading a page ---

export class SourceError extends Error {}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&nbsp;": " ", "&quot;": '"', "&#39;": "'", "&apos;": "'", "&lt;": "<", "&gt;": ">" };

/** Keeps only the wording between two fixed phrases, so menus, banners and page numbers do not count as changes. */
export function readText(html: string, from: string, to: string): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|head)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(?:amp|nbsp|quot|#39|apos|lt|gt);/g, (entity) => ENTITIES[entity]!)
    .replace(/\s+/g, " ");
  if (text.trim() === "") throw new SourceError("empty_page");
  const start = text.indexOf(from);
  const end = start < 0 ? -1 : text.indexOf(to, start + from.length);
  if (end < 0) throw new SourceError("text_not_found");
  return text.slice(start, end).trim();
}

export const textHash = (text: string) => createHash("sha256").update(text).digest("hex");

export type FetchPage = (url: string) => Promise<string>;

export const fetchPage: FetchPage = async (url) => {
  let response: Response;
  try {
    response = await fetch(url, { headers: { "user-agent": "terms-monitor/1.0", "accept-language": "en-US,en;q=0.9" }, signal: AbortSignal.timeout(25_000) });
  } catch {
    throw new SourceError("unreachable");
  }
  // The server only opens the listed pages. A redirect must not lead it anywhere else.
  if (new URL(response.url).host !== new URL(url).host) {
    await response.body?.cancel();
    throw new SourceError("redirected_elsewhere");
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SourceError(`http_${response.status}`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > BODY_LIMIT) throw new SourceError("page_too_large");
      chunks.push(chunk);
    }
  } catch (error) {
    throw error instanceof SourceError ? error : new SourceError("unreachable");
  }
  return Buffer.concat(chunks).toString("utf8");
};

async function readSource(source: Source, fetcher: FetchPage, retryDelayMs: number): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      const text = readText(await fetcher(source.url), source.text!.from, source.text!.to);
      // Half the wording gone is far more likely a broken page than a new policy.
      if (text.length < source.text!.length / 2) throw new SourceError("text_too_short");
      return text;
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
      if (attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
    }
  }
}

export interface MonitorOptions {
  fetcher?: FetchPage;
  now?: () => number;
  retryDelayMs?: number;
  list?: readonly Source[];
}

/** Reads each page once and records what was found. It never touches a rule or a stored result. */
export async function checkSources(db: DatabaseSync, options: MonitorOptions = {}): Promise<SourceStatus[]> {
  const { fetcher = fetchPage, now = Date.now, retryDelayMs = 2_000, list = sources } = options;
  const read = db.prepare(`
    INSERT INTO sources (url, last_sha256, last_text, last_read_at, last_checked_at, error) VALUES (?, ?, ?, ?, ?, NULL)
    ON CONFLICT (url) DO UPDATE SET last_sha256 = excluded.last_sha256, last_text = excluded.last_text,
      last_read_at = excluded.last_read_at, last_checked_at = excluded.last_checked_at, error = NULL`);
  const reviewed = db.prepare("UPDATE sources SET reviewed_sha256 = last_sha256, reviewed_text = last_text WHERE url = ?");
  const failed = db.prepare(`
    INSERT INTO sources (url, last_checked_at, error) VALUES (?, ?, ?)
    ON CONFLICT (url) DO UPDATE SET last_checked_at = excluded.last_checked_at, error = excluded.error`);
  await Promise.all(
    list.filter((source) => source.text).map(async (source) => {
      try {
        const text = await readSource(source, fetcher, retryDelayMs);
        const sha256 = textHash(text);
        const time = now();
        read.run(source.url, sha256, text, time, time);
        if (sha256 === source.text!.sha256) reviewed.run(source.url);
      } catch (error) {
        if (!(error instanceof SourceError)) throw error;
        failed.run(source.url, now(), error.message);
      }
    }),
  );
  return sourceStatuses(db, now(), list);
}

/** The wording that differs, for the person who reviews the rule. Never served publicly. */
export function difference(db: DatabaseSync, url: string): { removed: string[]; added: string[] } | null {
  const row = db.prepare("SELECT * FROM sources WHERE url = ?").get(url) as unknown as Row | undefined;
  if (!row?.reviewed_text || !row.last_text || row.reviewed_sha256 === row.last_sha256) return null;
  const sentences = (text: string) => text.split(/(?<=[.!?])\s+/);
  const [before, after] = [sentences(row.reviewed_text), sentences(row.last_text)];
  const without = (list: string[], other: string[]) => {
    const seen = new Set(other);
    return list.filter((sentence) => !seen.has(sentence)).slice(0, 20).map((sentence) => sentence.slice(0, 300));
  };
  return { removed: without(before, after), added: without(after, before) };
}

// --- the SAMPLE page ---

/** While this file exists, the SAMPLE page shows its second version. */
export const sampleFlag = (dataDir: string) => join(dataDir, "sample-terms-v2");

export function samplePage(dataDir: string): string {
  const downloads = existsSync(sampleFlag(dataDir))
    ? "Commercial use is allowed only for songs downloaded within 30 days of creation."
    : "Commercial use is allowed for every song that has a creation record.";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>SAMPLE Music terms</title></head>
<body><p>SAMPLE. This company does not exist. The page shows how ReelProof reacts when terms change.</p>
<h1>SAMPLE Music terms of use</h1>
<p>Keep the creation record of every song you make. ${downloads}</p>
<p>End of SAMPLE terms</p></body></html>
`;
}
