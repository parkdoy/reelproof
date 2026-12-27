import { finding } from "./catalog.js";
import { classifyPlan, normalizeTool } from "./plans.js";
import type { Asset, Evidence, Finding, ProjectInput } from "./schema.js";
import { disagree, mergePeriods, overlap, position, type Period, type Span, toSpan } from "./time.js";

const SUNO_TERMS_EFFECTIVE = "2026-09-03";

interface Subscription {
  state: "paid" | "free" | "none" | "unknown_plan" | "conflict";
  periods: Period[];
}

function readSubscription(asset: Asset, evidence: Evidence[]): Subscription {
  const tool = normalizeTool(asset.tool);
  const documents = evidence.filter(
    (item) => item.type === "subscription" && item.level === "document" && item.tool !== null && normalizeTool(item.tool) === tool,
  );
  const ofClass = (wanted: string) => documents.filter((item) => classifyPlan(tool, item.plan) === wanted);
  const paid = mergePeriods(ofClass("paid"));
  const free = mergePeriods(ofClass("free"));
  if (paid.some((a) => free.some((b) => overlap(a, b)))) return { state: "conflict", periods: [] };
  if (paid.length > 0) return { state: "paid", periods: paid };
  if (ofClass("unknown").length > 0) return { state: "unknown_plan", periods: [] };
  if (ofClass("free").length > 0 || classifyPlan(tool, asset.plan) === "free") return { state: "free", periods: [] };
  return { state: "none", periods: [] };
}

interface AssetDate {
  value: Span | null;
  documented: boolean;
  conflict: boolean;
}

/** Documents win over statements, but a contradiction always goes to a person. */
function readDate(asset: Asset, evidence: Evidence[], field: "generated_at" | "downloaded_at"): AssetDate {
  const own = evidence.filter((item) => item.asset_id === asset.id && item[field] !== null);
  const spans = (level: Evidence["level"]) => own.filter((item) => item.level === level).map((item) => toSpan(item[field]!));
  const documents = spans("document");
  const statements = spans("self_declared");
  const declared = asset[field];
  if (declared) statements.push(toSpan(declared));
  const all = [...documents, ...statements];
  const narrowest = (list: Span[]) => [...list].sort((a, b) => a.hi - a.lo - (b.hi - b.lo) || a.lo - b.lo)[0] ?? null;
  return {
    value: narrowest(documents) ?? narrowest(statements),
    documented: documents.length > 0,
    conflict: all.some((a) => all.some((b) => disagree(a, b))),
  };
}

function suno(asset: Asset, evidence: Evidence[]): Finding[] {
  const found: Finding[] = [];
  const add = (rule: string, reason: string) => void found.push(finding(asset.id, rule, reason));

  if (asset.remix === "other_creator") add("SUNO-04", "remix_noncommercial");
  else if (asset.remix === "own_song") add("SUNO-04", "own_remix_unclear");
  else if (asset.remix === null) add("SUNO-04", "remix_unknown");

  const generated = readDate(asset, evidence, "generated_at");
  const downloaded = readDate(asset, evidence, "downloaded_at");

  if (generated.value && !generated.conflict && generated.value.lo < toSpan(SUNO_TERMS_EFFECTIVE).hi) {
    add("SUNO-06", "made_before_current_terms");
  }

  const subscription = readSubscription(asset, evidence);
  if (subscription.state !== "paid") {
    if (subscription.state === "free") add("SUNO-01", "free_plan_noncommercial");
    else if (subscription.state === "unknown_plan") add("SUNO-02", "unknown_plan");
    else if (subscription.state === "conflict") add("SUNO-02", "conflicting_plan");
    else add("SUNO-02", "document_required");
    return found;
  }

  if (generated.conflict) add("SUNO-03", "conflicting_generation_date");
  else if (!generated.value) add("SUNO-03", "generation_record_required");
  else {
    const where = position(generated.value, subscription.periods);
    if (where === "unclear") add("SUNO-03", "boundary_date");
    else if (where !== "inside") add("SUNO-03", "made_outside_paid_period");
    else if (!generated.documented) add("SUNO-03", "generation_record_required");
  }

  const downloadedBeforeMade =
    generated.value !== null && downloaded.value !== null && downloaded.value.hi < generated.value.lo;
  if (downloaded.conflict || downloadedBeforeMade) add("SUNO-02", "conflicting_download_date");
  else if (!downloaded.value) add("SUNO-02", "download_record_required");
  else {
    const where = position(downloaded.value, subscription.periods);
    if (where === "unclear") add("SUNO-02", "boundary_date");
    else if (where !== "inside") add("SUNO-02", "downloaded_outside_paid_period");
    else if (!downloaded.documented) add("SUNO-02", "download_record_required");
  }

  if (found.length === 0) add("SUNO-05", "documents_match");
  return found;
}

function elevenlabs(asset: Asset, evidence: Evidence[], region: ProjectInput["region"]): Finding[] {
  const one = (rule: string, reason: string) => [finding(asset.id, rule, reason)];
  // The checked terms are the non-EEA version, so nothing else can be judged elsewhere.
  if (region === null) return one("ELEVEN-04", "region_unknown");
  if (region !== "other") return one("ELEVEN-04", "separate_regional_terms");

  const music = asset.kind === "music" ? one("ELEVEN-05", "separate_music_terms") : [];
  const plan = (): Finding[] => {
    const subscription = readSubscription(asset, evidence);
    if (subscription.state === "free") return one("ELEVEN-01", "free_plan_noncommercial");
    if (subscription.state === "none") return one("ELEVEN-02", "document_required");
    if (subscription.state === "unknown_plan") return one("ELEVEN-02", "unknown_plan");
    if (subscription.state === "conflict") return one("ELEVEN-02", "conflicting_plan");

    const generated = readDate(asset, evidence, "generated_at");
    if (generated.conflict) return one("ELEVEN-02", "conflicting_generation_date");
    if (!generated.value) return one("ELEVEN-02", "generation_record_required");
    switch (position(generated.value, subscription.periods)) {
      case "unclear":
        return one("ELEVEN-02", "boundary_date");
      case "after":
        return one("ELEVEN-01", "made_after_paid_period");
      case "before":
      case "gap":
        return one("ELEVEN-03", "made_before_upgrade");
      case "inside":
        return one("ELEVEN-02", generated.documented ? "documents_match" : "generation_record_required");
    }
  };
  return [...music, ...plan()];
}

function hasGenerationRecord(asset: Asset, evidence: Evidence[]): boolean {
  return evidence.some(
    (item) =>
      item.type === "generation_record" &&
      item.level === "document" &&
      item.asset_id === asset.id &&
      item.tool !== null &&
      normalizeTool(item.tool) === normalizeTool(asset.tool),
  );
}

function runway(asset: Asset, evidence: Evidence[]): Finding[] {
  const recorded = hasGenerationRecord(asset, evidence);
  return [recorded ? finding(asset.id, "RUNWAY-01", "documents_match") : finding(asset.id, "RUNWAY-02", "generation_record_required")];
}

/** Returns null when no licence rule exists for the tool. */
export function checkLicence(asset: Asset, evidence: Evidence[], region: ProjectInput["region"]): Finding[] | null {
  switch (normalizeTool(asset.tool)) {
    case "suno":
      return suno(asset, evidence);
    case "elevenlabs":
      return elevenlabs(asset, evidence, region);
    case "runway":
      return runway(asset, evidence);
    // A made-up tool, so a change of terms can be shown without inventing one for a real company.
    case "samplemusic":
      return [finding(asset.id, "SAMPLE-01", hasGenerationRecord(asset, evidence) ? "documents_match" : "generation_record_required")];
    default:
      return null;
  }
}
