import { finding } from "./catalog.js";
import type { Asset, Evidence, Finding } from "./schema.js";

const recorded = (evidence: Evidence[], type: Evidence["type"], asset: Asset) =>
  evidence.some(
    (item) => item.type === type && item.level === "document" && (item.asset_id === null || item.asset_id === asset.id),
  );

export function checkYouTube(asset: Asset, evidence: Evidence[]): Finding[] {
  const disclosed = recorded(evidence, "youtube_ai_use", asset);
  const one = (rule: string, reason: string) => [finding(asset.id, rule, reason)];

  if (asset.kind === "music") {
    if (disclosed) return one("YT-02", "disclosure_recorded");
    if (asset.is_main_focus === null) return one("YT-02", "main_focus_unknown");
    return one("YT-02", asset.is_main_focus ? "disclosure_required" : "background_music_unclear");
  }
  const exempt =
    asset.realistic === false ||
    asset.disclosure_exemption === "minor_edit" ||
    asset.disclosure_exemption === "captions" ||
    (asset.disclosure_exemption === "own_voice" && asset.kind === "voice" && asset.person_type === "self");
  if (exempt) return one("YT-03", "disclosure_exempt");
  if (disclosed) return one("YT-01", "disclosure_recorded");
  return one("YT-01", asset.realistic === null ? "realism_unknown" : "disclosure_required");
}

const RESTRICTED = new Set(["minor", "private_adult_no_permission", "public_figure"]);

export function checkTikTok(asset: Asset, evidence: Evidence[]): Finding[] {
  const found: Finding[] = [];
  if (recorded(evidence, "tiktok_ai_label", asset)) found.push(finding(asset.id, "TT-01", "label_recorded"));
  else if (asset.realistic === null) found.push(finding(asset.id, "TT-01", "realism_unknown"));
  else if (asset.realistic) found.push(finding(asset.id, "TT-01", "label_required"));
  else found.push(finding(asset.id, "TT-02", "label_recommended"));

  if (asset.person_type !== null && RESTRICTED.has(asset.person_type)) {
    found.push(finding(asset.id, "TT-03", "restricted_likeness"));
  } else if (asset.person_type === null && asset.kind !== "music") {
    found.push(finding(asset.id, "TT-03", "person_unknown"));
  }
  return found;
}
