import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { z } from "zod";
import { advise, EvidenceValues, extractEvidence, fallbackGuidance, openProblems, toRuleEvidence, withOffset } from "./agent.js";
import { CAPTION_LANGUAGES, CaptionFormat, toCues, type Track, trackFile, translateCues, writeTrack } from "./captions.js";
import { type CaptionRow, type CheckRow, type EvidenceRow, openDb, type PackageRow, type ProjectRow } from "./db.js";
import { HttpError } from "./errors.js";
import { discard, EVIDENCE_LIMIT, ffprobe, MAX_SECONDS, type Probe, ProjectFiles, sniff, VIDEO_LIMIT } from "./files.js";
import { type Model, ModelError } from "./model.js";
import { type SourceStatus, sourceStatuses } from "./monitor.js";
import { buildPackage, type Manifest } from "./package.js";
import { Queue, type QueueOptions } from "./queue.js";
import { RULE_SET_VERSION } from "./rules/catalog.js";
import { applyChangedSources, checkProject } from "./rules/check.js";
import { compareChecks } from "./rules/compare.js";
import { Asset, type CheckResult, Platform, ProjectInput } from "./rules/schema.js";
import { type AudioReader, deepgram, ffmpegAudio, type Transcriber } from "./speech.js";
import { DEFAULT_LIMITS, Usage, type UsageLimits, type Visitor } from "./usage.js";
import { openSigner, type Signer } from "./signing.js";

const LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const LIMITS = { assets: 20, evidence: 30, uploads: 60, checks: 50, packages: 20, captions: 5 };
// The ZIP is built in memory.
const PACKAGE_EVIDENCE_LIMIT = 45 * 1024 * 1024;

export const ProjectSettings = z.strictObject({
  title: z.string().trim().min(1).max(120),
  commercial: z.boolean(),
  platforms: z.array(Platform).max(2).refine((list) => new Set(list).size === list.length, "duplicate platform"),
  region: z.enum(["eea", "uk", "ch", "other"]).nullable().default(null),
  locale: z.enum(["ko", "en"]).default("ko"),
});

export const AssetBody = Asset.omit({ id: true }).extend({ tool: z.string().trim().min(1).max(60), plan: z.string().trim().min(1).max(60).nullable().default(null) });

export const EvidenceQuery = z.strictObject({
  type: z.enum(["subscription", "generation_record", "download_record", "youtube_ai_use", "tiktok_ai_label"]),
  asset_id: z.string().max(40).optional(),
});

export const ConfirmBody = z.strictObject({
  values: EvidenceValues,
  /** The zone the document's dates are shown in, if the person knows it. */
  utc_offset: z.string().regex(/^(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/).nullable().default(null),
});

export const PackageBody = z.strictObject({ check_id: z.string() });

export const ApproveBody = z.strictObject({
  evidence_ids: z.array(z.string()).max(LIMITS.evidence),
  /** Must be true to issue a package whose status is not evidence_present. */
  accept_open_items: z.boolean().default(false),
  include_captions: z.boolean().default(false),
});

export const OpinionBody = z.strictObject({
  would_pay: z.boolean(),
  /** What the person would pay for one package. An opinion, not an order. */
  price: z.number().min(0).max(10_000_000).nullable().default(null),
  currency: z.enum(["KRW", "USD"]).nullable().default(null),
});

/** Set by the browser if it has started a project before. It says nothing about who. */
export const CreateBody = ProjectSettings.extend({ returning: z.boolean().default(false) });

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
  audio?: AudioReader;
  transcribe?: Transcriber;
  now?: () => number;
  queue?: QueueOptions;
  limits?: Partial<UsageLimits>;
}

/** Everything the REST API does. The MCP server calls the same methods. */
export class Service {
  private readonly db: DatabaseSync;
  private readonly files: ProjectFiles;
  private readonly queue: Queue;
  private readonly now: () => number;
  private readonly probe: Probe;
  readonly signer: Signer;
  readonly usage: Usage;
  private readonly model: Model;

  constructor(private readonly options: ServiceOptions) {
    mkdirSync(options.dataDir, { recursive: true });
    this.db = openDb(join(options.dataDir, "reelproof.db"));
    this.files = new ProjectFiles(options.dataDir);
    this.signer = openSigner(options.dataDir);
    this.now = options.now ?? Date.now;
    this.probe = options.probe ?? ffprobe;
    this.usage = new Usage(this.db, options.dataDir, this.now, { ...DEFAULT_LIMITS, ...options.limits });
    this.model = this.usage.budgeted(options.model);
    this.queue = new Queue(
      this.db,
      {
        extract: { run: (id, signal) => this.runExtract(id, signal), failed: (id, code) => this.extractFailed(id, code) },
        advise: { run: (id, signal) => this.runAdvise(id, signal), failed: (id) => this.adviseFailed(id) },
        captions: { run: (id, signal) => this.runCaptions(id, signal), failed: (id, code) => this.captionsFailed(id, code) },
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

  createProject(body: unknown, visitor: Visitor) {
    const { returning, ...settings } = CreateBody.parse(body);
    this.usage.takeProject(visitor);
    const counted = visitor !== null && !/sample/i.test(settings.title);
    const id = newId("prj");
    const token = newToken("rpa");
    const reviewToken = newToken("rpr");
    const created = this.now();
    this.db
      .prepare(
        `INSERT INTO projects (id, agent_token_hash, review_token_hash, title, commercial, platforms_json, region, locale, created_at, expires_at, counted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, sha256(token), sha256(reviewToken), settings.title, Number(settings.commercial), JSON.stringify(settings.platforms),
        settings.region, settings.locale, created, created + LIFETIME_MS, Number(counted),
      );
    if (counted) {
      this.usage.count("projects");
      if (returning) this.usage.count("returning");
    }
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
      packages: this.packageRows(project.id).map((row) => this.describePackage(project, row)),
      captions: this.describeCaptions(project),
      latest_check: latest ? { id: latest.id, status: this.resultNow(latest).status } : null,
      opinion_given: project.opinion_given === 1,
      expires_at: new Date(project.expires_at).toISOString(),
    };
  }

  /** Kept apart from the project, so an answer cannot be traced back to it. */
  giveOpinion(project: ProjectRow, scope: Scope, body: unknown): void {
    if (scope !== "review") throw new HttpError(403, "human_review_required", "Only a person can answer this, through the review link.");
    const { would_pay, price, currency } = OpinionBody.parse(body);
    const saved = this.db.prepare("UPDATE projects SET opinion_given = 1 WHERE id = ? AND opinion_given = 0").run(project.id);
    if (saved.changes !== 1) throw new HttpError(409, "already_answered", "This project has already been answered for.");
    if (!project.counted) return;
    this.usage.count(would_pay ? "would_pay_yes" : "would_pay_no");
    const priced = would_pay && price !== null && currency !== null;
    this.db.prepare("INSERT INTO opinions (would_pay, price, currency) VALUES (?, ?, ?)").run(Number(would_pay), priced ? price : null, priced ? currency : null);
  }

  async deleteProject(projectId: string): Promise<void> {
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
    // Removes the deleted rows from the write-ahead log as well.
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    await this.files.removeProject(projectId);
  }

  async purgeExpired(): Promise<number> {
    this.usage.forgetEarlierDays();
    const expired = this.db.prepare("SELECT id FROM projects WHERE expires_at <= ?").all(this.now()) as unknown as { id: string }[];
    for (const { id } of expired) await this.deleteProject(id);
    return expired.length;
  }

  // --- video ---

  async putVideo(project: ProjectRow, body: Readable, length: number) {
    await this.usage.mustHaveRoom();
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

  // --- captions ---

  /** Starts captions for the current video. Asking again returns the ones that are there. */
  makeCaptions(project: ProjectRow) {
    if (!project.video_json) throw new HttpError(409, "no_video", "Upload the video before making captions.");
    const { sha256: video } = JSON.parse(project.video_json) as Manifest["video"];
    const current = this.captionRow(project.id);
    if (current && current.video_sha256 === video && current.state !== "failed") return this.describeCaptions(project)!;
    if (project.caption_seq >= LIMITS.captions) throw new HttpError(409, "too_many_captions", `Captions can be made ${LIMITS.captions} times for a project.`);
    // If only the translation failed, the speech does not have to be read again.
    const original = current?.video_sha256 === video ? current.original_json : null;
    const id = newId("cap");
    this.db.prepare("DELETE FROM captions WHERE project_id = ?").run(project.id);
    this.db.prepare("INSERT INTO captions (id, project_id, video_sha256, state, original_json) VALUES (?, ?, ?, 'working', ?)").run(id, project.id, video, original);
    this.db.prepare("UPDATE projects SET caption_seq = caption_seq + 1 WHERE id = ?").run(project.id);
    this.queue.add(project.id, "captions", id);
    return this.describeCaptions(project)!;
  }

  /** One caption file, named like "ko.srt". */
  captionFile(project: ProjectRow, name: string) {
    const [language, extension, ...rest] = name.split(".");
    const format = CaptionFormat.safeParse(extension);
    const track = this.captionTracks(project)?.find((item) => item.language === language);
    if (!track || !format.success || rest.length > 0) throw new HttpError(404, "captions_not_found", "No such captions for the current video.");
    return { name: trackFile(track, format.data), type: format.data === "srt" ? "application/x-subrip" : "text/vtt", text: writeTrack(track, format.data) };
  }

  private captionRow(projectId: string): CaptionRow | undefined {
    return this.db.prepare("SELECT * FROM captions WHERE project_id = ?").get(projectId) as unknown as CaptionRow | undefined;
  }

  /** Finished captions, but only if they belong to the video that is there now. */
  private captionTracks(project: ProjectRow): Track[] | null {
    const row = this.captionRow(project.id);
    const video = project.video_json ? (JSON.parse(project.video_json) as Manifest["video"]).sha256 : null;
    return row?.state === "ready" && row.video_sha256 === video ? JSON.parse(row.tracks_json!) : null;
  }

  private describeCaptions(project: ProjectRow) {
    const row = this.captionRow(project.id);
    if (!row) return null;
    const video = project.video_json ? (JSON.parse(project.video_json) as Manifest["video"]).sha256 : null;
    return {
      state: row.state,
      error: row.error,
      /** The video was replaced, so these no longer match it. */
      stale: row.video_sha256 !== video,
      tracks: ((row.tracks_json ? JSON.parse(row.tracks_json) : []) as Track[]).map(({ language, machine_translated, cues }) => ({ language, machine_translated, cues })),
    };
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
    if (project.evidence_seq >= LIMITS.uploads) throw new HttpError(409, "too_many_uploads", `A project can receive ${LIMITS.uploads} files in all, including deleted ones.`);
    await this.usage.mustHaveRoom();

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
      this.db.prepare("UPDATE projects SET evidence_seq = evidence_seq + 1 WHERE id = ?").run(project.id);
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

  /** The original file, so a person can compare it with the extracted values. */
  evidenceFile(project: ProjectRow, scope: Scope, evidenceId: string) {
    if (scope !== "review") throw new HttpError(403, "human_review_required", "Files can only be opened through the review link.");
    const row = this.evidence(project.id, evidenceId);
    return { path: this.files.evidence(project.id, row.id), mime: row.mime, size: row.size };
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
    const previous = this.db.prepare("SELECT * FROM checks WHERE project_id = ? ORDER BY seq DESC LIMIT 1").get(project.id) as unknown as CheckRow | undefined;
    const seq = (previous?.seq ?? 0) + 1;
    if (seq > LIMITS.checks) throw new HttpError(409, "too_many_checks", `A project can be checked ${LIMITS.checks} times.`);

    const result = checkProject(this.ruleInput(project), this.changedSources());
    const comparison = previous ? compareChecks(JSON.parse(previous.result_json), result, assets.map((asset) => asset.id)) : null;
    const id = newId("chk");
    const problems = openProblems(result).length > 0;
    this.db
      .prepare(
        `INSERT INTO checks (id, project_id, seq, rule_set_version, input_hash, result_json, comparison_json, guidance_state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, project.id, seq, RULE_SET_VERSION, this.inputHash(project), JSON.stringify(result),
        comparison && JSON.stringify(comparison), problems ? "pending" : "not_needed", this.now(),
      );
    if (problems) this.queue.add(project.id, "advise", id);
    if (seq === 1 && project.counted) this.usage.count("projects_checked");
    return this.getCheck(project, id);
  }

  getCheck(project: ProjectRow, checkId: string) {
    const row = this.checkRow(project.id, checkId);
    const result = this.resultNow(row);
    const urls = new Set(result.findings.map((item) => item.source_url));
    const sources = this.sources().filter((source) => urls.has(source.url));
    const current = this.isCurrent(project, row);
    return {
      id: row.id,
      number: row.seq,
      ...result,
      /** What the daily reading of each official page found. */
      sources,
      // The comparison was made before the page changed, so it no longer matches these findings.
      comparison: row.comparison_json && (current || !sources.some((source) => source.state === "changed")) ? JSON.parse(row.comparison_json) : null,
      guidance_state: row.guidance_state,
      guidance: row.guidance_json ? JSON.parse(row.guidance_json) : null,
      /** False once an answer, a file or a rule has changed. */
      current,
      /** Files that did not count because nobody has confirmed their values yet. */
      unconfirmed_evidence: this.evidenceRows(project.id).filter((item) => item.state !== "confirmed").map((item) => item.id),
      created_at: new Date(row.created_at).toISOString(),
    };
  }

  private ruleInput(project: ProjectRow): ProjectInput {
    const settings = this.settings(project);
    return ProjectInput.parse({
      commercial: settings.commercial,
      platforms: [...settings.platforms].sort(),
      region: settings.region,
      assets: this.assets(project.id),
      evidence: this.evidenceRows(project.id).flatMap((row) => toRuleEvidence(row) ?? []),
    });
  }

  sources(): SourceStatus[] {
    return sourceStatuses(this.db, this.now());
  }

  private changedSources(): string[] {
    return this.sources().filter((source) => source.state === "changed").map((source) => source.url);
  }

  /** The stored result, marked if a page behind it has changed since. */
  private resultNow(row: CheckRow): CheckResult {
    return applyChangedSources(JSON.parse(row.result_json), this.changedSources());
  }

  /** Covers the answers, the confirmed evidence and any changed page that matters to this project. */
  private inputHash(project: ProjectRow): string {
    const input = this.ruleInput(project);
    const changed = this.changedSources();
    if (changed.length === 0) return sha256(JSON.stringify(input));
    const used = new Set(checkProject(input).findings.map((item) => item.source_url));
    const relevant = changed.filter((url) => used.has(url));
    return sha256(JSON.stringify(relevant.length === 0 ? input : [input, relevant]));
  }

  private isCurrent(project: ProjectRow, check: CheckRow): boolean {
    return check.rule_set_version === RULE_SET_VERSION && check.input_hash === this.inputHash(project);
  }

  // --- packages ---

  /** An agent may ask for a package. Only a person can approve it. */
  requestPackage(project: ProjectRow, body: unknown) {
    const { check_id } = PackageBody.parse(body);
    const check = this.checkRow(project.id, check_id);
    if (!project.video_json) throw new HttpError(409, "no_video", "Upload the video before making a package.");
    if (!this.isCurrent(project, check)) throw new HttpError(409, "check_outdated", "Something changed after this check. Run a new one.");
    const rows = this.packageRows(project.id);
    const waiting = rows.find((row) => row.check_id === check_id && row.state === "awaiting_approval");
    if (waiting) return this.describePackage(project, waiting);
    if (rows.length >= LIMITS.packages) throw new HttpError(409, "too_many_packages", `A project can have ${LIMITS.packages} packages.`);
    const id = newId("pkg");
    this.db
      .prepare("INSERT INTO packages (id, project_id, check_id, state, created_at) VALUES (?, ?, ?, 'awaiting_approval', ?)")
      .run(id, project.id, check_id, this.now());
    return this.getPackage(project, id);
  }

  async approvePackage(project: ProjectRow, scope: Scope, packageId: string, body: unknown) {
    if (scope !== "review") throw new HttpError(403, "human_review_required", "Packages can only be approved through the review link.");
    const { evidence_ids, accept_open_items, include_captions } = ApproveBody.parse(body);
    const row = this.packageRow(project.id, packageId);
    if (row.state === "ready") throw new HttpError(409, "already_approved", "This package has already been approved.");
    const check = this.checkRow(project.id, row.check_id);
    if (!project.video_json) throw new HttpError(409, "no_video", "Upload the video before making a package.");
    if (!this.isCurrent(project, check)) throw new HttpError(409, "check_outdated", "Something changed after this check. Run a new one.");
    const result = JSON.parse(check.result_json) as CheckResult;
    if (result.status !== "evidence_present" && !accept_open_items) {
      throw new HttpError(409, "open_items", "This check still has open items. Accept them to continue.");
    }

    const confirmed = this.evidenceRows(project.id).filter((item) => item.state === "confirmed");
    const wanted = new Set(evidence_ids);
    const chosen = confirmed.filter((item) => wanted.has(item.id));
    if (chosen.length !== wanted.size) throw new HttpError(400, "unknown_evidence", "Only confirmed evidence can be included.");
    if (chosen.reduce((sum, item) => sum + item.size, 0) > PACKAGE_EVIDENCE_LIMIT) {
      throw new HttpError(413, "package_too_large", "The chosen files add up to more than 45 MiB.");
    }
    await this.usage.mustHaveRoom();
    const settings = this.settings(project);
    const video = JSON.parse(project.video_json) as Manifest["video"];
    const assets = this.assets(project.id);
    const data = new Map<string, Buffer>();
    for (const item of chosen) {
      const file = await readFile(this.files.evidence(project.id, item.id));
      if (createHash("sha256").update(file).digest("hex") !== item.sha256) throw new Error("stored evidence does not match its hash");
      data.set(item.id, file);
    }

    const captions = include_captions ? this.captionTracks(project) : null;
    if (include_captions && !captions) throw new HttpError(409, "no_captions", "There are no finished captions for this video.");
    const approvedAt = new Date(this.now());
    const zip = buildPackage(
      {
        id: packageId, project: settings, video, assets, result, approvedAt, captions,
        evidence: confirmed.map((item) => ({ row: item, data: data.get(item.id) ?? null })),
      },
      this.signer,
    );
    await this.mustExist(project.id);
    const temporary = `${this.files.package(project.id, packageId)}.${randomUUID()}.part`;
    await writeFile(temporary, zip, { flag: "wx" });
    const saved = this.db
      .prepare("UPDATE packages SET state = 'ready', video_sha256 = ?, sha256 = ?, size = ?, approved_at = ? WHERE id = ? AND state = 'awaiting_approval'")
      .run(video.sha256, createHash("sha256").update(zip).digest("hex"), zip.length, approvedAt.getTime(), packageId);
    if (saved.changes !== 1) {
      await discard(temporary);
      await this.mustExist(project.id);
      throw new HttpError(409, "already_approved", "This package has already been approved.");
    }
    await rename(temporary, this.files.package(project.id, packageId));
    if (project.counted) this.usage.count("packages_approved");
    return this.getPackage(project, packageId);
  }

  getPackage(project: ProjectRow, packageId: string) {
    return this.describePackage(project, this.packageRow(project.id, packageId));
  }

  packageFile(project: ProjectRow, packageId: string) {
    const row = this.packageRow(project.id, packageId);
    if (row.state !== "ready") throw new HttpError(409, "not_approved", "A person has to approve this package first.");
    return { path: this.files.package(project.id, packageId), size: row.size! };
  }

  private describePackage(project: ProjectRow, row: PackageRow) {
    const check = this.checkRow(project.id, row.check_id);
    const videoNow = project.video_json ? (JSON.parse(project.video_json) as Manifest["video"]).sha256 : null;
    return {
      id: row.id,
      check_id: row.check_id,
      state: row.state,
      status: (JSON.parse(check.result_json) as CheckResult).status,
      /** The project has changed since, so this no longer describes it. */
      stale: !this.isCurrent(project, check) || (row.state === "ready" && row.video_sha256 !== videoNow),
      sha256: row.sha256,
      size: row.size,
      approved_at: row.approved_at ? new Date(row.approved_at).toISOString() : null,
    };
  }

  private packageRows(projectId: string): PackageRow[] {
    return this.db.prepare("SELECT * FROM packages WHERE project_id = ? ORDER BY rowid").all(projectId) as unknown as PackageRow[];
  }

  private packageRow(projectId: string, packageId: string): PackageRow {
    const row = this.packageRows(projectId).find((item) => item.id === packageId);
    if (!row) throw new HttpError(404, "package_not_found", "No such package.");
    return row;
  }

  // --- jobs ---

  private async runExtract(id: string, signal: AbortSignal): Promise<void> {
    const row = this.db.prepare("SELECT * FROM evidence WHERE id = ?").get(id) as unknown as EvidenceRow | undefined;
    if (row?.state !== "extracting") return;
    const values = await extractEvidence(this.model, this.files.evidence(row.project_id, id), row.mime, signal);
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
    const guidance = await advise(this.model, check.problems, this.assets(check.project_id), check.locale, signal);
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

  private async runCaptions(id: string, signal: AbortSignal): Promise<void> {
    const read = () => this.db
      .prepare("SELECT captions.*, projects.video_json FROM captions JOIN projects ON projects.id = captions.project_id WHERE captions.id = ? AND state = 'working'")
      .get(id) as unknown as (CaptionRow & { video_json: string }) | undefined;
    const row = read();
    if (!row) return;
    const video = JSON.parse(row.video_json) as Manifest["video"];
    let original = row.original_json ? (JSON.parse(row.original_json) as Track) : null;
    if (!original) {
      const audio = await (this.options.audio ?? ffmpegAudio)(this.files.video(row.project_id), signal);
      const now = read();
      if (!now) return;
      if ((JSON.parse(now.video_json) as Manifest["video"]).sha256 !== row.video_sha256) throw new ModelError("video_changed", false);
      this.usage.takeSpeech(video.seconds);
      const { language, words } = await (this.options.transcribe ?? deepgram(undefined))(audio, signal);
      const cues = toCues(words, language, video.seconds);
      if (cues.length === 0) throw new ModelError("no_speech", false);
      if (signal.aborted) return;
      original = { language, machine_translated: false, cues };
      this.db.prepare("UPDATE captions SET original_json = ? WHERE id = ?").run(JSON.stringify(original), id);
    }
    const { language, cues } = original;
    const translated = await Promise.all(
      CAPTION_LANGUAGES.filter((to) => to !== language).map(async (to) => ({ language: to, machine_translated: true, cues: await translateCues(this.model, cues, language, to, signal) })),
    );
    if (signal.aborted) return;
    this.db.prepare("UPDATE captions SET state = 'ready', tracks_json = ? WHERE id = ?").run(JSON.stringify([original, ...translated]), id);
  }

  private captionsFailed(id: string, code: string): void {
    this.db.prepare("UPDATE captions SET state = 'failed', error = ? WHERE id = ? AND state = 'working'").run(code, id);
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

  private checkRow(projectId: string, checkId: string): CheckRow {
    const row = this.db.prepare("SELECT * FROM checks WHERE project_id = ? AND id = ?").get(projectId, checkId) as unknown as CheckRow | undefined;
    if (!row) throw new HttpError(404, "check_not_found", "No such check.");
    return row;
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
