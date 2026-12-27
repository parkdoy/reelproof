import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  agent_token_hash TEXT NOT NULL,
  review_token_hash TEXT NOT NULL,
  title TEXT NOT NULL,
  commercial INTEGER NOT NULL,
  platforms_json TEXT NOT NULL,
  region TEXT,
  locale TEXT NOT NULL,
  is_owner INTEGER NOT NULL DEFAULT 0,
  asset_seq INTEGER NOT NULL DEFAULT 0,
  video_json TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS assets (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  data_json TEXT NOT NULL,
  PRIMARY KEY (project_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  asset_id TEXT,
  type TEXT NOT NULL,
  state TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  extracted_json TEXT,
  confirmed_json TEXT,
  confirmed_at INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (project_id, asset_id) REFERENCES assets(project_id, id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS checks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  rule_set_version TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  comparison_json TEXT,
  guidance_state TEXT NOT NULL,
  guidance_json TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (project_id, seq)
) STRICT;
CREATE TABLE IF NOT EXISTS packages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  check_id TEXT NOT NULL REFERENCES checks(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  video_sha256 TEXT,
  sha256 TEXT,
  size INTEGER,
  approved_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS captions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
  video_sha256 TEXT NOT NULL,
  state TEXT NOT NULL,
  original_json TEXT,
  tracks_json TEXT,
  error TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  not_before INTEGER NOT NULL DEFAULT 0,
  error TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS sources (
  url TEXT PRIMARY KEY,
  last_sha256 TEXT,
  last_text TEXT,
  last_read_at INTEGER,
  last_checked_at INTEGER NOT NULL,
  error TEXT,
  reviewed_sha256 TEXT,
  reviewed_text TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS allowance (key TEXT PRIMARY KEY, day TEXT NOT NULL, count INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS day_salt (day TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS daily_numbers (day TEXT NOT NULL, name TEXT NOT NULL, value INTEGER NOT NULL, PRIMARY KEY (day, name)) STRICT;
CREATE TABLE IF NOT EXISTS opinions (would_pay INTEGER NOT NULL, price REAL, currency TEXT) STRICT;
CREATE INDEX IF NOT EXISTS jobs_state ON jobs(state, id);
CREATE INDEX IF NOT EXISTS evidence_project ON evidence(project_id);
`;

/** Columns that came after the first version of the projects table. */
const ADDED = {
  /** 1 when the project counts in the daily numbers: made from outside, and not a SAMPLE. */
  counted: "INTEGER NOT NULL DEFAULT 0",
  /** Every upload ever made, so deleting a file does not earn another model call. */
  evidence_seq: "INTEGER NOT NULL DEFAULT 0",
  opinion_given: "INTEGER NOT NULL DEFAULT 0",
  /** Every time captions were made, because each one costs money. */
  caption_seq: "INTEGER NOT NULL DEFAULT 0",
};

export function openDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  // secure_delete overwrites removed rows, so deleting a project really removes its data.
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  const columns = new Set((db.prepare("PRAGMA table_info(projects)").all() as { name: string }[]).map((column) => column.name));
  for (const [name, type] of Object.entries(ADDED)) if (!columns.has(name)) db.exec(`ALTER TABLE projects ADD COLUMN ${name} ${type}`);
  return db;
}

export interface ProjectRow {
  id: string;
  agent_token_hash: string;
  review_token_hash: string;
  title: string;
  commercial: number;
  platforms_json: string;
  region: string | null;
  locale: "ko" | "en";
  asset_seq: number;
  counted: number;
  evidence_seq: number;
  opinion_given: number;
  caption_seq: number;
  video_json: string | null;
  created_at: number;
  expires_at: number;
}

export interface EvidenceRow {
  id: string;
  project_id: string;
  asset_id: string | null;
  type: "subscription" | "generation_record" | "download_record" | "youtube_ai_use" | "tiktok_ai_label";
  state: "extracting" | "awaiting_confirmation" | "extraction_failed" | "confirmed";
  mime: string;
  size: number;
  sha256: string;
  extracted_json: string | null;
  confirmed_json: string | null;
  confirmed_at: number | null;
  error: string | null;
}

export interface CaptionRow {
  id: string;
  project_id: string;
  video_sha256: string;
  state: "working" | "ready" | "failed";
  /** The transcribed track, kept so a failed translation does not pay for the speech again. */
  original_json: string | null;
  tracks_json: string | null;
  error: string | null;
}

export interface PackageRow {
  id: string;
  project_id: string;
  check_id: string;
  state: "awaiting_approval" | "ready";
  video_sha256: string | null;
  sha256: string | null;
  size: number | null;
  approved_at: number | null;
}

export interface CheckRow {
  id: string;
  project_id: string;
  seq: number;
  rule_set_version: string;
  input_hash: string;
  result_json: string;
  comparison_json: string | null;
  guidance_state: "pending" | "ready" | "not_needed";
  guidance_json: string | null;
  created_at: number;
}
