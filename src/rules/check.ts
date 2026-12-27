import type { z } from "zod";
import { RULE_SET_VERSION } from "./catalog.js";
import { checkLicence } from "./licence.js";
import { checkTikTok, checkYouTube } from "./platform.js";
import { type CheckResult, type Finding, ProjectInput, type Status } from "./schema.js";

export function worstStatus(findings: Pick<Finding, "status">[]): Status {
  if (findings.some((item) => item.status === "evidence_missing")) return "evidence_missing";
  // Nothing checked is not the same as nothing missing.
  if (findings.length === 0 || findings.some((item) => item.status === "needs_review")) return "needs_review";
  return "evidence_present";
}

function unsupportedTool(assetId: string): Finding {
  return {
    asset_id: assetId,
    rule_id: "COMMON-01",
    rule_version: "1",
    status: "needs_review",
    reason_code: "unsupported_tool",
    message: {
      ko: "아직 규칙을 확인하지 않은 도구입니다. 해당 도구의 약관을 직접 확인하세요.",
      en: "This tool's rules have not been checked. Review its terms yourself.",
    },
    next_actions: ["check_tool_terms", "replace_asset"],
    source_url: null,
    source_revised_at: null,
    checked_at: null,
    superseded: null,
  };
}

function markChanged(item: Finding, changed: ReadonlySet<string>): Finding {
  if (item.source_url === null || !changed.has(item.source_url) || item.reason_code === "source_changed") return item;
  return {
    ...item,
    status: "needs_review",
    reason_code: "source_changed",
    message: {
      ko: "규칙의 출처 페이지가 바뀌었습니다. 규칙을 다시 확인하기 전에는 이 결과를 쓰지 마세요.",
      en: "The source page for this rule has changed. Do not rely on this result until the rule is reviewed.",
    },
    next_actions: ["wait_for_rule_review"],
    superseded: { status: item.status, reason_code: item.reason_code },
  };
}

/** Marks a stored result after the fact, when a page behind it has changed since. */
export function applyChangedSources(result: CheckResult, changedSources: readonly string[]): CheckResult {
  const changed = new Set(changedSources);
  const findings = result.findings.map((item) => markChanged(item, changed));
  return { ...result, findings, status: worstStatus(findings) };
}

/**
 * Pure: the same input, rule set and changed sources always give the same result.
 * It never reads the clock, the network or a model.
 */
export function checkProject(input: z.input<typeof ProjectInput>, changedSources: readonly string[] = []): CheckResult {
  const project = ProjectInput.parse(input);
  const evidence = project.evidence.filter((item) => item.confirmed);
  const changed = new Set(changedSources);
  const findings: Finding[] = [];
  const licence_not_checked: string[] = [];

  for (const asset of project.assets) {
    if (project.commercial) findings.push(...(checkLicence(asset, evidence, project.region) ?? [unsupportedTool(asset.id)]));
    else licence_not_checked.push(asset.id);
    if (project.platforms.includes("youtube")) findings.push(...checkYouTube(asset, evidence));
    if (project.platforms.includes("tiktok")) findings.push(...checkTikTok(asset, evidence));
  }

  const final = findings.map((item) => markChanged(item, changed));
  return { rule_set_version: RULE_SET_VERSION, status: worstStatus(final), findings: final, licence_not_checked };
}
