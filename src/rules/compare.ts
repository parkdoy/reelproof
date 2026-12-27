import type { CheckResult, Finding } from "./schema.js";

export interface Comparison {
  resolved: { finding: Finding; how: "fixed" | "asset_removed" }[];
  /** previous_reason_code is set when the same rule failed before for another reason. */
  new_problems: { finding: Finding; previous_reason_code: string | null }[];
  unchanged: Finding[];
}

const key = (item: Finding) => JSON.stringify([item.asset_id, item.rule_id]);
const problems = (result: CheckResult) => result.findings.filter((item) => item.status !== "evidence_present");

/** Compares open problems only. currentAssetIds tells a fix from a removed asset. */
export function compareChecks(previous: CheckResult, current: CheckResult, currentAssetIds: readonly string[]): Comparison {
  const before = new Map(problems(previous).map((item) => [key(item), item]));
  const now = new Set(problems(current).map(key));
  const comparison: Comparison = { resolved: [], new_problems: [], unchanged: [] };

  for (const item of problems(current)) {
    const old = before.get(key(item));
    if (old && old.reason_code === item.reason_code && old.status === item.status) comparison.unchanged.push(item);
    else comparison.new_problems.push({ finding: item, previous_reason_code: old?.reason_code ?? null });
  }
  for (const item of before.values()) {
    if (!now.has(key(item))) {
      comparison.resolved.push({ finding: item, how: currentAssetIds.includes(item.asset_id) ? "fixed" : "asset_removed" });
    }
  }
  return comparison;
}
