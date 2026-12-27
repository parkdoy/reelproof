import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { z } from "zod";
import { advise, EvidenceValues, extractEvidence, fallbackGuidance, openProblems, toRuleEvidence, withOffset } from "./agent.js";
import { type CheckRow, type EvidenceRow, openDb, type ProjectRow } from "./db.js";
import { HttpError } from "./errors.js";
import { discard, EVIDENCE_LIMIT, ffprobe, MAX_SECONDS, type Probe, ProjectFiles, sniff, VIDEO_LIMIT } from "./files.js";
import type { Model } from "./model.js";
import { Queue, type QueueOptions } from "./queue.js";
import { RULE_SET_VERSION } from "./rules/catalog.js";
import { checkProject } from "./rules/check.js";
import { compareChecks } from "./rules/compare.js";
import { Asset, type CheckResult, Platform, ProjectInput } from "./rules/schema.js";

const LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const LIMITS = { assets: 20, evidence: 30, checks: 50 };

const ProjectSettings = z.strictObject({
  title: z.string().trim().min(1).max(120),
  commercial: z.boolean(),
  platforms: z.array(Platform).max(2).refine((list) => new Set(list).size === list.length, "duplicate platform"),
  region: z.enum(["eea", "uk", "ch", "other"]).nullable().default(null),
  locale: z.enum(["ko", "en"]).default("ko"),
});

const AssetBody = Asset.omit({ id: true }).extend({ tool: z.string().trim().min(1).max(60), plan: z.string().trim().min(1).max(60).nullable().default(null) });

const EvidenceQuery = z.strictObject({
  type: z.enum(["subscription", "generation_record", "download_record", "youtube_ai_use", "tiktok_ai_label"]),
  asset_id: z.string().max(40).optional(),
});

const ConfirmBody = z.strictObject({
  values: EvidenceValues,
  /** The zone the document's dates are shown in, if the person knows it. */
  utc_offset: z.string().regex(/^(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/).nullable().default(null),
});

const Patch = z.record(z.string(), z.unknown());

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const newId = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;
const newToken = (prefix: string) => `${prefix}_${randomBytes(32).toString("base64url")}`;
const sameHash = (a: string, b: string) => timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

export type Scope = "agent" | "review";

export interface ServiceOptions {
  dataDir: string;
  model: Model;
  publicUrl: string;
  probe?: Probe;
  now?: () => number;
  queue?: QueueOptions;
}

/** Everything the REST API does. The MCP server will call the same methods. */
export class Service {
  private readonly db: DatabaseSync;
  private readonly files: ProjectFiles;
  private readonly queue: Queue;
  private readonly now: () => number;
  private readonly probe: Probe;

  constructor(private readonly options: ServiceOptions) {
    mkdirSync(options.dataDir, { recursive: true });
    this.db = openDb(join(options.dataDir, "reelproof.db"));
    this.files = new ProjectFiles(options.dataDir);
    this.now = options.now ?? Date.now;
    this.probe = options.probe ?? ffprobe;
    this.queue = new Queue(
      this.db,
      {
        extract: { run: (id, signal) => this.runExtract(id, signal), failed: (id, code) => this.extractFailed(id, code) },
        advise: { run: (id, signal) => this.runAdvise(id, signal), failed: (id) => this.adviseFailed(id) },
      },
      options.queue,
    );
  }

  async start(): Promise<void> {
    await this.purgeExpired();
    this.queue.start();
  }

  stop(): void {
    this.queue.stop();
    this.db.close();
  }

  // --- access ---

  /** Finds the project a token belongs to. A wrong token looks the same as a missing project. */
  access(projectId: string, authorization: string | undefined): { project: ProjectRow; scope: Scope } {
    const token = /^Bearer (\S{20,100})$/.exec(authorization ?? "")?.[1];
    if (!token) throw new HttpError(401, "token_required", "Send the project token as a Bearer token.");
    const project = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as unknown as ProjectRow | undefined;
    const hash = sha256(token);
    const scope: Scope | null = !project || project.expires_at <= this.now()
      ? null
      : sameHash(hash, project.review_token_hash)
        ? "review"
        : sameHash(hash, project.agent_token_hash)
          ? "agent"
          : null;
    if (!project || !scope) throw new HttpError(404, "project_not_found", "No project matches this token.");
    return { project, scope };
  }

  // --- projects ---

  createProject(body: unknown) {
    const settings = ProjectSettings.parse(body);
    const id = newId("prj");
    const token = newToken("rpa");
    const reviewToken = newToken("rpr");
    const created = this.now();
    this.db
      .prepare(
        `INSERT INTO projects (id, agent_token_hash, review_token_hash, title, commercial, platforms_json, region, locale, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, sha256(token), sha256(reviewToken), settings.title, Number(settings.commercial), JSON.stringify(settings.platforms),
        settings.region, settings.locale, created, created + LIFETIME_MS,
      );
    return {
      id,
      token,
      // After "#", so the review token never reaches server logs.
      review_url: `${this.options.publicUrl}/review/${id}#${reviewToken}`,
      expires_at: new Date(created + LIFETIME_MS).toISOString(),
    };
  }

  updateProject(project: ProjectRow, body: unknown) {
    const settings = ProjectSettings.parse({ ...this.settings(project), ...Patch.parse(body) });
    this.db
      .prepare("UPDATE projects SET title = ?, commercial = ?, platforms_json = ?, region = ?, locale = ? WHERE id = ?")
      .run(settings.title, Number(settings.commercial), JSON.stringify(settings.platforms), settings.region, settings.locale, project.id);
    return settings;
  }

  describe(project: ProjectRow) {
    const latest = this.db.prepare("SELECT * FROM checks WHERE project_id = ? ORDER BY seq DESC LIMIT 1").get(project.id) as unknown as CheckRow | undefined;
    return {
      id: project.id,
      ...this.settings(project),
      video: project.video_json ? JSON.parse(project.video_json) : null,
      assets: this.assets(project.id),
      evidence: this.evidenceRows(project.id).map((row) => this.describeEvidence(row)),
      latest_check: latest ? { id: latest.id, status: (JSON.parse(latest.result_json) as CheckResult).status } : null,
      expires_at: new Date(project.expires_at).toISOString(),
    };
  }

  async deleteProject(projectId: string): Promise<void> {
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
    // Removes the deleted rows from the write-ahead log as well.
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    await this.files.removeProject(projectId);
  }

  async purgeExpired(): Promise<number> {
    const expired = this.db.prepare("SELECT id FROM projects WHERE expires_at <= ?").all(this.now()) as unknown as { id: string }[];
    for (const { id } of expired) await this.deleteProject(id);
    return expired.length;
  }

  // --- video ---

  async putVideo(project: ProjectRow, body: Readable, length: number) {
    const upload = await this.files.receive(project.id, body, length, VIDEO_LIMIT);
    try {
      if ((await sniff(upload.path)) !== "video/mp4") throw new HttpError(415, "not_mp4", "The file is not an MP4 video.");
      const { seconds } = await this.probe(upload.path);
      if (seconds > MAX_SECONDS) throw new HttpError(422, "video_too_long", `The video is longer than ${MAX_SECONDS} seconds.`);
      await this.mustExist(project.id);
      await rename(upload.path, this.files.video(project.id));
      const video = { sha256: upload.sha256, size: upload.size, seconds: Math.round(seconds * 100) / 100 };
      this.db.prepare("UPDATE projects SET video_json = ? WHERE id = ?").run(JSON.stringify(video), project.id);
      return video;
    } catch (error) {
      await discard(upload.path);
      throw error;
    }
  }

  // --- assets ---

  addAsset(project: ProjectRow, body: unknown): Asset {
    if (this.assets(project.id).length >= LIMITS.assets) throw new HttpError(409, "too_many_assets", `A project can have ${LIMITS.assets} assets.`);
    const data = AssetBody.parse(body);
    // Ids are never reused, so a replaced song is not mistaken for a fixed one.
    const { asset_seq } = this.db
      .prepare("UPDATE projects SET asset_seq = asset_seq + 1 WHERE id = ? RETURNING asset_seq")
      .get(project.id) as unknown as { asset_seq: number };
    const asset: Asset = { id: `${data.kind}_${asset_seq}`, ...data };
    this.db.prepare("INSERT INTO assets (project_id, id, data_json) VALUES (?, ?, ?)").run(project.id, asset.id, JSON.stringify(asset));
    return asset;
  }

  updateAsset(project: ProjectRow, assetId: string, body: unknown): Asset {
    const { id, ...current } = this.asset(project.id, assetId);
    const asset: Asset = { id, ...AssetBody.parse({ ...current, ...Patch.parse(body) }) };
    if (asset.kind !== current.kind || asset.tool !== current.tool) {
      throw new HttpError(409, "replace_instead", "To change the tool or kind, delete this asset and add a new one.");
    }
    this.db.prepare("UPDATE assets SET data_json = ? WHERE project_id = ? AND id = ?").run(JSON.stringify(asset), project.id, id);
    return asset;
  }

  async deleteAsset(project: ProjectRow, assetId: string): Promise<void> {
    this.asset(project.id, assetId);
    const files = this.evidenceRows(project.id).filter((row) => row.asset_id === assetId);
    this.db.prepare("DELETE FROM assets WHERE project_id = ? AND id = ?").run(project.id, assetId);
    for (const row of files) await discard(this.files.evidence(project.id, row.id));
  }

  // --- evidence ---

  async addEvidence(project: ProjectRow, query: unknown, body: Readable, length: number) {
    const { type, asset_id } = EvidenceQuery.parse(query);
    if (type === "generation_record" || type === "download_record") {
      if (!asset_id) throw new HttpError(400, "asset_required", "This kind of evidence needs asset_id.");
    }
    if (asset_id) this.asset(project.id, asset_id);
    if (this.evidenceRows(project.id).length >= LIMITS.evidence) throw new HttpError(409, "too_much_evidence", `A project can have ${LIMITS.evidence} evidence files.`);

    const upload = await this.files.receive(project.id, body, length, EVIDENCE_LIMIT);
    try {
      const mime = await sniff(upload.path);
      if (mime === null || mime === "video/mp4") throw new HttpError(415, "unsupported_file", "Use a PDF, PNG or JPEG file.");
      await this.mustExist(project.id);
      if (asset_id) this.asset(project.id, asset_id);
      const id = newId("ev");
      await rename(upload.path, this.files.evidence(project.id, id));
      try {
        this.db
          .prepare("INSERT INTO evidence (id, project_id, asset_id, type, state, mime, size, sha256, created_at) VALUES (?, ?, ?, ?, 'extracting', ?, ?, ?, ?)")
          .run(id, project.id, asset_id ?? null, type, mime, upload.size, upload.sha256, this.now());
      } catch (error) {
        // The project or asset was deleted while the file was being saved.
        await discard(this.files.evidence(project.id, id));
        throw error;
      }
      this.queue.add(project.id, "extract", id);
      return this.describeEvidence(this.evidence(project.id, id));
    } catch (error) {
      await discard(upload.path);
      throw error;
    }
  }

  getEvidence(project: ProjectRow, evidenceId: string) {
    return this.describeEvidence(this.evidence(project.id, evidenceId));
  }

  confirmEvidence(project: ProjectRow, scope: Scope, evidenceId: string, body: unknown) {
    if (scope !== "review") throw new HttpError(403, "human_review_required", "Values can only be confirmed through the review link.");
    const row = this.evidence(project.id, evidenceId);
    const { values, utc_offset } = ConfirmBody.parse(body);
    const confirmed = withOffset(values, utc_offset);
    this.db
      .prepare("UPDATE evidence SET state = 'confirmed', confirmed_json = ?, confirmed_at = ? WHERE id = ?")
      .run(JSON.stringify(confirmed), this.now(), row.id);
    return this.describeEvidence(this.evidence(project.id, evidenceId));
  }

  async deleteEvidence(project: ProjectRow, evidenceId: string): Promise<void> {
    this.evidence(project.id, evidenceId);
    this.db.prepare("DELETE FROM evidence WHERE id = ?").run(evidenceId);
    await discard(this.files.evidence(project.id, evidenceId));
  }

  // --- checks ---

  runCheck(project: ProjectRow) {
    const assets = this.assets(project.id);
    if (assets.length === 0) throw new HttpError(409, "no_assets", "Add at least one asset before checking.");
    const settings = this.settings(project);
    const input = ProjectInput.parse({
      commercial: settings.commercial,
      platforms: [...settings.platforms].sort(),
      region: settings.region,
      assets,
      evidence: this.evidenceRows(project.id).flatMap((row) => toRuleEvidence(row) ?? []),
    });
    const previous = this.db.prepare("SELECT * FROM checks WHERE project_id = ? ORDER BY seq DESC LIMIT 1").get(project.id) as unknown as CheckRow | undefined;
    const seq = (previous?.seq ?? 0) + 1;
    if (seq > LIMITS.checks) throw new HttpError(409, "too_many_checks", `A project can be checked ${LIMITS.checks} times.`);

    const result = checkProject(input);
    const comparison = previous ? compareChecks(JSON.parse(previous.result_json), result, assets.map((asset) => asset.id)) : null;
    const id = newId("chk");
    const problems = openProblems(result).length > 0;
    this.db
      .prepare(
        `INSERT INTO checks (id, project_id, seq, rule_set_version, input_hash, result_json, comparison_json, guidance_state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, project.id, seq, RULE_SET_VERSION, sha256(JSON.stringify(input)), JSON.stringify(result),
        comparison && JSON.stringify(comparison), problems ? "pending" : "not_needed", this.now(),
      );
    if (problems) this.queue.add(project.id, "advise", id);
    return this.getCheck(project, id);
  }

  getCheck(project: ProjectRow, checkId: string) {
    const row = this.db.prepare("SELECT * FROM checks WHERE project_id = ? AND id = ?").get(project.id, checkId) as unknown as CheckRow | undefined;
    if (!row) throw new HttpError(404, "check_not_found", "No such check.");
    return {
      id: row.id,
      number: row.seq,
      ...(JSON.parse(row.result_json) as CheckResult),
      comparison: row.comparison_json ? JSON.parse(row.comparison_json) : null,
      guidance_state: row.guidance_state,
      guidance: row.guidance_json ? JSON.parse(row.guidance_json) : null,
      /** Files that did not count because nobody has confirmed their values yet. */
      unconfirmed_evidence: this.evidenceRows(project.id).filter((item) => item.state !== "confirmed").map((item) => item.id),
      created_at: new Date(row.created_at).toISOString(),
    };
  }

  // --- jobs ---

  private async runExtract(id: string, signal: AbortSignal): Promise<void> {
    const row = this.db.prepare("SELECT * FROM evidence WHERE id = ?").get(id) as unknown as EvidenceRow | undefined;
    if (row?.state !== "extracting") return;
    const values = await extractEvidence(this.options.model, this.files.evidence(row.project_id, id), row.mime, signal);
    if (signal.aborted) return;
    // A person may have confirmed the values by hand in the meantime.
    this.db
      .prepare("UPDATE evidence SET extracted_json = ?, state = CASE state WHEN 'extracting' THEN 'awaiting_confirmation' ELSE state END WHERE id = ?")
      .run(JSON.stringify(values), id);
  }

  private extractFailed(id: string, code: string): void {
    this.db.prepare("UPDATE evidence SET state = 'extraction_failed', error = ? WHERE id = ? AND state = 'extracting'").run(code, id);
  }

  private checkForAdvice(id: string) {
    const row = this.db
      .prepare("SELECT checks.result_json, checks.project_id, projects.locale FROM checks JOIN projects ON projects.id = checks.project_id WHERE checks.id = ? AND guidance_state = 'pending'")
      .get(id) as unknown as { result_json: string; project_id: string; locale: "ko" | "en" } | undefined;
    return row && { ...row, problems: openProblems(JSON.parse(row.result_json)) };
  }

  private async runAdvise(id: string, signal: AbortSignal): Promise<void> {
    const check = this.checkForAdvice(id);
    if (!check) return;
    const guidance = await advise(this.options.model, check.problems, this.assets(check.project_id), check.locale, signal);
    if (!signal.aborted) this.saveGuidance(id, guidance);
  }

  private adviseFailed(id: string): void {
    const check = this.checkForAdvice(id);
    if (check) this.saveGuidance(id, fallbackGuidance(check.problems, check.locale));
  }

  /** Writes only the guidance columns. Nothing a model returns can reach result_json. */
  private saveGuidance(id: string, guidance: unknown): void {
    this.db.prepare("UPDATE checks SET guidance_json = ?, guidance_state = 'ready' WHERE id = ?").run(JSON.stringify(guidance), id);
  }

  // --- reading rows ---

  private async mustExist(projectId: string): Promise<void> {
    if (this.db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)) return;
    // Deleted during the upload: remove the folder the upload recreated.
    await this.files.removeProject(projectId);
    throw new HttpError(404, "project_not_found", "No project matches this token.");
  }

  private settings(project: ProjectRow) {
    return ProjectSettings.parse({
      title: project.title,
      commercial: project.commercial === 1,
      platforms: JSON.parse(project.platforms_json),
      region: project.region,
      locale: project.locale,
    });
  }

  private assets(projectId: string): Asset[] {
    const rows = this.db.prepare("SELECT data_json FROM assets WHERE project_id = ? ORDER BY rowid").all(projectId) as unknown as { data_json: string }[];
    return rows.map((row) => JSON.parse(row.data_json));
  }

  private asset(projectId: string, assetId: string): Asset {
    const asset = this.assets(projectId).find((item) => item.id === assetId);
    if (!asset) throw new HttpError(404, "asset_not_found", "No such asset.");
    return asset;
  }

  private evidenceRows(projectId: string): EvidenceRow[] {
    return this.db.prepare("SELECT * FROM evidence WHERE project_id = ? ORDER BY rowid").all(projectId) as unknown as EvidenceRow[];
  }

  private evidence(projectId: string, evidenceId: string): EvidenceRow {
    const row = this.db.prepare("SELECT * FROM evidence WHERE project_id = ? AND id = ?").get(projectId, evidenceId) as unknown as EvidenceRow | undefined;
    if (!row) throw new HttpError(404, "evidence_not_found", "No such evidence.");
    return row;
  }

  private describeEvidence(row: EvidenceRow) {
    return {
      id: row.id,
      asset_id: row.asset_id,
      type: row.type,
      state: row.state,
      mime: row.mime,
      size: row.size,
      sha256: row.sha256,
      extracted: row.extracted_json ? JSON.parse(row.extracted_json) : null,
      confirmed: row.confirmed_json ? JSON.parse(row.confirmed_json) : null,
      confirmed_at: row.confirmed_at ? new Date(row.confirmed_at).toISOString() : null,
      error: row.error,
    };
  }
}
