import { z } from "zod";
import eleven from "./data/elevenlabs.json" with { type: "json" };
import runway from "./data/runway.json" with { type: "json" };
import sample from "./data/sample.json" with { type: "json" };
import suno from "./data/suno.json" with { type: "json" };
import tiktok from "./data/tiktok.json" with { type: "json" };
import youtube from "./data/youtube.json" with { type: "json" };
import { type Finding, Rule } from "./schema.js";

/** Change this whenever a rule, message or condition changes. */
export const RULE_SET_VERSION = "2026.12.27-3";

export const rules: readonly Rule[] = z.array(Rule).parse([...suno, ...eleven, ...runway, ...youtube, ...tiktok, ...sample]);

const byId = new Map(rules.map((rule) => [rule.id, rule]));
if (byId.size !== rules.length) throw new Error("duplicate rule id");

export function finding(assetId: string, ruleId: string, reasonCode: string): Finding {
  const rule = byId.get(ruleId);
  const reason = rule?.reasons[reasonCode];
  if (!rule || !reason) throw new Error(`no reason ${ruleId}/${reasonCode}`);
  return {
    asset_id: assetId,
    rule_id: rule.id,
    rule_version: rule.version,
    status: reason.status,
    reason_code: reasonCode,
    message: { ...reason.message },
    next_actions: [...reason.next_actions],
    source_url: rule.source_url,
    source_revised_at: rule.source_revised_at,
    checked_at: rule.checked_at,
    superseded: null,
  };
}
