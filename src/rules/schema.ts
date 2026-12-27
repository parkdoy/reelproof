import { z } from "zod";

const OFFSET = "(?:Z|[+-](?:0\\d|1[0-4]):[0-5]\\d)";
const DAY = "\\d{4}-\\d{2}-\\d{2}";

/**
 * A date as the evidence states it:
 * "2026-09-05" (time zone unknown), "2026-09-05+09:00" (day in a known zone),
 * or "2026-09-05T10:00:00+09:00" (exact moment).
 */
export const When = z
  .string()
  .regex(new RegExp(`^${DAY}(?:(?:T[0-2]\\d:[0-5]\\d(?::[0-5]\\d(?:\\.\\d{1,3})?)?)?${OFFSET})?$`))
  .refine((value) => {
    const day = value.slice(0, 10);
    const parsed = new Date(`${day}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(day);
  }, "not a real date")
  .refine((value) => !value.includes("T") || !Number.isNaN(Date.parse(value)), "not a real time");

export const Status = z.enum(["evidence_present", "evidence_missing", "needs_review"]);
export type Status = z.infer<typeof Status>;

export const Platform = z.enum(["youtube", "tiktok"]);

export const Asset = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(["video", "music", "voice"]),
  tool: z.string().min(1),
  /** Self-declared plan at the time the asset was made. */
  plan: z.string().nullable().default(null),
  generated_at: When.nullable().default(null),
  downloaded_at: When.nullable().default(null),
  realistic: z.boolean().nullable().default(null),
  is_main_focus: z.boolean().nullable().default(null),
  remix: z.enum(["none", "own_song", "other_creator"]).nullable().default(null),
  person_type: z
    .enum(["none", "fictional_adult", "self", "private_adult_with_permission", "private_adult_no_permission", "minor", "public_figure"])
    .nullable()
    .default(null),
  /** YouTube's listed exceptions, as described by the user. */
  disclosure_exemption: z.enum(["minor_edit", "own_voice", "captions"]).nullable().default(null),
});
export type Asset = z.infer<typeof Asset>;

export const Evidence = z.strictObject({
  id: z.string().min(1),
  /** null means the evidence covers the whole project. */
  asset_id: z.string().nullable().default(null),
  type: z.enum(["subscription", "generation_record", "download_record", "youtube_ai_use", "tiktok_ai_label"]),
  level: z.enum(["document", "self_declared"]),
  /** Values are ignored until a person has confirmed them. */
  confirmed: z.boolean(),
  tool: z.string().nullable().default(null),
  plan: z.string().nullable().default(null),
  period_start: When.nullable().default(null),
  period_end: When.nullable().default(null),
  generated_at: When.nullable().default(null),
  downloaded_at: When.nullable().default(null),
});
export type Evidence = z.infer<typeof Evidence>;

export const ProjectInput = z
  .strictObject({
    commercial: z.boolean(),
    platforms: z.array(Platform),
    region: z.enum(["eea", "uk", "ch", "other"]).nullable().default(null),
    assets: z.array(Asset),
    evidence: z.array(Evidence),
  })
  .superRefine((project, ctx) => {
    const ids = new Set(project.assets.map((asset) => asset.id));
    if (ids.size !== project.assets.length) ctx.addIssue({ code: "custom", message: "duplicate asset id" });
    for (const item of project.evidence) {
      if (item.asset_id !== null && !ids.has(item.asset_id)) {
        ctx.addIssue({ code: "custom", message: `evidence ${item.id} refers to an unknown asset` });
      }
    }
  });
export type ProjectInput = z.infer<typeof ProjectInput>;

export const Reason = z.strictObject({
  status: Status,
  message: z.strictObject({ ko: z.string().min(1), en: z.string().min(1) }),
  next_actions: z.array(z.string()),
});

export const Rule = z.strictObject({
  id: z.string().regex(/^[A-Z]+-\d{2}$/),
  version: z.string().min(1),
  statement: z.string().min(1),
  source_url: z.url({ protocol: /^https$/ }),
  source_revised_at: z.iso.date().nullable(),
  checked_at: z.iso.date(),
  reasons: z.record(z.string(), Reason),
});
export type Rule = z.infer<typeof Rule>;

export const Finding = z.strictObject({
  asset_id: z.string(),
  rule_id: z.string(),
  rule_version: z.string(),
  status: Status,
  reason_code: z.string(),
  message: z.strictObject({ ko: z.string(), en: z.string() }),
  next_actions: z.array(z.string()),
  /** null only for unsupported tools, which have no official source on file. */
  source_url: z.string().nullable(),
  source_revised_at: z.string().nullable(),
  checked_at: z.string().nullable(),
  /** Set when a changed source replaced the original result. */
  superseded: z.strictObject({ status: Status, reason_code: z.string() }).nullable(),
});
export type Finding = z.infer<typeof Finding>;

export interface CheckResult {
  rule_set_version: string;
  status: Status;
  findings: Finding[];
  /** Assets whose licence rules were skipped because the project is non-commercial. */
  licence_not_checked: string[];
}
