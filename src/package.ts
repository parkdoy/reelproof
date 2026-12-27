import { createHash } from "node:crypto";
import type { EvidenceValues } from "./agent.js";
import { type CaptionLanguage, type Track, trackFile, writeTrack } from "./captions.js";
import type { EvidenceRow } from "./db.js";
import { renderReport } from "./report.js";
import type { Asset, CheckResult, Finding, Status } from "./rules/schema.js";
import type { Signer } from "./signing.js";
import { writeZip, type ZipEntry } from "./zip.js";

export interface Manifest {
  format: "reelproof-manifest/1";
  package_id: string;
  signing_key_id: string;
  project: { title: string; commercial: boolean; platforms: ("youtube" | "tiktok")[]; region: string | null; locale: "ko" | "en" };
  video: { sha256: string; size: number; seconds: number };
  approved_at: string;
  approved_via: "review_link";
  rule_set_version: string;
  status: Status;
  assets: Asset[];
  findings: Finding[];
  licence_not_checked: string[];
  evidence: { type: EvidenceRow["type"]; asset_id: string | null; level: "document"; values: EvidenceValues; sha256: string; file: string | null }[];
  /** Captions made by a machine, if the person chose to include them. */
  captions: { language: CaptionLanguage; machine_translated: boolean; files: string[] }[];
  /** Everything in the ZIP except this manifest and its signature. */
  files: { path: string; sha256: string; size: number }[];
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const EXTENSION: Record<string, string> = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg" };

export interface PackageInput {
  id: string;
  project: Manifest["project"];
  video: Manifest["video"];
  assets: Asset[];
  result: CheckResult;
  /** Confirmed evidence. `data` is present only for files the person chose to include. */
  evidence: { row: EvidenceRow; data: Buffer | null }[];
  captions: Track[] | null;
  approvedAt: Date;
}

export function buildPackage(input: PackageInput, signer: Signer): Buffer {
  const attached: ZipEntry[] = [];
  const evidence = input.evidence.map(({ row, data }) => {
    let file: string | null = null;
    if (data) {
      file = `evidence/${String(attached.length + 1).padStart(2, "0")}-${row.type.replaceAll("_", "-")}.${EXTENSION[row.mime]}`;
      attached.push({ path: file, data });
    }
    return { type: row.type, asset_id: row.asset_id, level: "document" as const, values: JSON.parse(row.confirmed_json!), sha256: row.sha256, file };
  });
  const captions = (input.captions ?? []).map((track) => {
    const files = (["srt", "vtt"] as const).map((format) => ({ path: `captions/${trackFile(track, format)}`, data: Buffer.from(writeTrack(track, format)) }));
    attached.push(...files);
    return { language: track.language, machine_translated: track.machine_translated, files: files.map((file) => file.path) };
  });
  const summary: Omit<Manifest, "files"> = {
    format: "reelproof-manifest/1",
    package_id: input.id,
    signing_key_id: signer.keyId,
    project: input.project,
    video: input.video,
    approved_at: input.approvedAt.toISOString(),
    approved_via: "review_link",
    rule_set_version: input.result.rule_set_version,
    status: input.result.status,
    assets: input.assets,
    findings: input.result.findings,
    licence_not_checked: input.result.licence_not_checked,
    evidence,
    captions,
  };
  const files: ZipEntry[] = [{ path: "report.html", data: Buffer.from(renderReport(summary, signer.keyId)) }, ...attached];
  const manifest: Manifest = { ...summary, files: files.map(({ path, data }) => ({ path, sha256: sha256(data), size: data.length })) };
  const manifestData = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const signature = Buffer.from(`${signer.sign(manifestData).toString("base64")}\n`);
  return writeZip(
    [files[0]!, { path: "manifest.json", data: manifestData }, { path: "manifest.sig", data: signature }, ...attached],
    input.approvedAt,
  );
}
