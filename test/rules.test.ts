import { afterAll, describe, expect, test } from "vitest";
import type { z } from "zod";
import { rules } from "../src/rules/catalog.js";
import { checkProject } from "../src/rules/check.js";
import { compareChecks } from "../src/rules/compare.js";
import { classifyPlan } from "../src/rules/plans.js";
import { Finding, type ProjectInput } from "../src/rules/schema.js";
import { mergePeriods, position, toSpan } from "../src/rules/time.js";

type Input = z.input<typeof ProjectInput>;
type AssetInput = Input["assets"][number];
type EvidenceInput = Input["evidence"][number];

const seen = new Set<string>();

function check(input: Partial<Input>, changed: string[] = []) {
  const result = checkProject({ commercial: true, platforms: [], region: "other", assets: [], evidence: [], ...input }, changed);
  for (const item of result.findings) {
    Finding.parse(item);
    seen.add(`${item.rule_id}/${item.reason_code}`);
  }
  return result;
}
const codes = (result: ReturnType<typeof check>) => result.findings.map((item) => `${item.rule_id}/${item.reason_code}`);

const doc = (over: Partial<EvidenceInput>): EvidenceInput => ({
  id: "e", type: "subscription", level: "document", confirmed: true, ...over,
});

// A Suno song with everything in order. Each test breaks one thing.
const song: AssetInput = { id: "m1", kind: "music", tool: "Suno", plan: "Pro", remix: "none" };
const receipt = doc({ id: "sub", tool: "Suno", plan: "Pro", period_start: "2026-10-05", period_end: "2026-11-05" });
const made = doc({ id: "gen", asset_id: "m1", type: "generation_record", generated_at: "2026-10-10" });
const download = doc({ id: "dl", asset_id: "m1", type: "download_record", downloaded_at: "2026-10-12" });
const suno = (asset: Partial<AssetInput> = {}, evidence: EvidenceInput[] = [receipt, made, download]) =>
  check({ assets: [{ ...song, ...asset }], evidence });

describe("Suno", () => {
  test("SUNO-05: made and downloaded in a paid period, with documents", () => {
    const result = suno();
    expect(codes(result)).toEqual(["SUNO-05/documents_match"]);
    expect(result.status).toBe("evidence_present");
  });

  test("SUNO-01: free plan, declared or documented", () => {
    expect(codes(suno({ plan: "Free" }, []))).toEqual(["SUNO-01/free_plan_noncommercial"]);
    expect(codes(suno({ plan: "Pro" }, [{ ...receipt, plan: "Basic" }]))).toEqual(["SUNO-01/free_plan_noncommercial"]);
  });

  test("SUNO-02: a statement alone is not a document", () => {
    expect(codes(suno({}, []))).toEqual(["SUNO-02/document_required"]);
    expect(codes(suno({}, [{ ...receipt, level: "self_declared" }, made, download]))).toEqual(["SUNO-02/document_required"]);
    expect(codes(suno({ downloaded_at: "2026-10-12" }, [receipt, made]))).toEqual(["SUNO-02/download_record_required"]);
  });

  test("SUNO-02: a paid receipt without an end date is not enough", () => {
    expect(codes(suno({}, [{ ...receipt, period_end: null }, made, download]))).toEqual(["SUNO-02/document_required"]);
  });

  test("SUNO-02: evidence nobody confirmed is ignored", () => {
    expect(codes(suno({}, [{ ...receipt, confirmed: false }, made, download]))).toEqual(["SUNO-02/document_required"]);
  });

  test("SUNO-02: a receipt for another tool does not count", () => {
    expect(codes(suno({}, [{ ...receipt, tool: "ElevenLabs" }, made, download]))).toEqual(["SUNO-02/document_required"]);
  });

  test("SUNO-02: downloaded after the subscription ended (demo case)", () => {
    const result = suno({}, [receipt, made, { ...download, downloaded_at: "2026-11-20" }]);
    expect(codes(result)).toEqual(["SUNO-02/downloaded_outside_paid_period"]);
    expect(result.status).toBe("evidence_missing");
  });

  test("SUNO-02: no download date, unknown plan, clashing plans", () => {
    expect(codes(suno({}, [receipt, made]))).toEqual(["SUNO-02/download_record_required"]);
    expect(codes(suno({}, [{ ...receipt, plan: "Ultra" }, made, download]))).toEqual(["SUNO-02/unknown_plan"]);
    expect(codes(suno({}, [receipt, { ...receipt, id: "free", plan: "Free" }, made, download]))).toEqual(["SUNO-02/conflicting_plan"]);
  });

  test("SUNO-02: clashing download dates, and a download before the song was made", () => {
    expect(codes(suno({ downloaded_at: "2026-10-25" }))).toEqual(["SUNO-02/conflicting_download_date"]);
    expect(codes(suno({}, [receipt, { ...made, generated_at: "2026-10-20" }, download]))).toEqual(["SUNO-02/conflicting_download_date"]);
  });

  test("SUNO-03: made before subscribing, or without a record", () => {
    expect(codes(suno({}, [receipt, { ...made, generated_at: "2026-09-20" }, download]))).toEqual(["SUNO-03/made_outside_paid_period"]);
    expect(codes(suno({}, [receipt, download]))).toEqual(["SUNO-03/generation_record_required"]);
    expect(codes(suno({ generated_at: "2026-10-10" }, [receipt, download]))).toEqual(["SUNO-03/generation_record_required"]);
    expect(codes(suno({ generated_at: "2026-10-25" }))).toContain("SUNO-03/conflicting_generation_date");
  });

  test("SUNO-04: remixes", () => {
    expect(codes(suno({ remix: "other_creator" }))).toEqual(["SUNO-04/remix_noncommercial"]);
    expect(codes(suno({ remix: "own_song" }))).toEqual(["SUNO-04/own_remix_unclear"]);
    expect(codes(suno({ remix: null }))).toEqual(["SUNO-04/remix_unknown"]);
  });

  test("SUNO-06: made before the current terms", () => {
    const early = [{ ...receipt, period_start: "2026-08-01", period_end: "2026-11-05" }, { ...made, generated_at: "2026-08-20" }, download];
    expect(codes(suno({}, early))).toEqual(["SUNO-06/made_before_current_terms"]);
  });

  test("several rules at once: the worst status wins and nothing is hidden", () => {
    const result = suno({ remix: "own_song" }, [
      receipt,
      { ...made, generated_at: "2026-08-20" },
      { ...download, downloaded_at: "2026-11-20" },
    ]);
    expect(codes(result)).toEqual([
      "SUNO-04/own_remix_unclear",
      "SUNO-06/made_before_current_terms",
      "SUNO-03/made_outside_paid_period",
      "SUNO-02/downloaded_outside_paid_period",
    ]);
    expect(result.status).toBe("evidence_missing");
  });
});

describe("edges of the paid period", () => {
  const seoul = { ...receipt, period_start: "2026-10-05+09:00", period_end: "2026-11-05+09:00" };
  const at = (downloaded_at: string, sub: EvidenceInput = seoul) =>
    codes(suno({}, [sub, { ...made, generated_at: "2026-10-10+09:00" }, { ...download, downloaded_at }]));

  test("the first and last day are unclear without a time", () => {
    expect(at("2026-11-05+09:00")).toEqual(["SUNO-02/boundary_date"]);
    expect(codes(suno({}, [seoul, { ...made, generated_at: "2026-10-05+09:00" }, download]))).toEqual(["SUNO-03/boundary_date"]);
  });

  test("the day before the end is inside, the day after is outside", () => {
    expect(at("2026-11-04+09:00")).toEqual(["SUNO-05/documents_match"]);
    expect(at("2026-11-06+09:00")).toEqual(["SUNO-02/downloaded_outside_paid_period"]);
  });

  test("an exact time settles the last day", () => {
    const exact = { ...receipt, period_start: "2026-10-05T10:00:00Z", period_end: "2026-11-05T10:00:00Z" };
    expect(at("2026-11-05T18:59:00+09:00", exact)).toEqual(["SUNO-05/documents_match"]);
    expect(at("2026-11-05T19:01:00+09:00", exact)).toEqual(["SUNO-02/downloaded_outside_paid_period"]);
  });

  test("without a time zone, a neighbouring day stays unclear", () => {
    expect(at("2026-11-04", receipt)).toEqual(["SUNO-02/boundary_date"]);
    expect(at("2026-11-06", receipt)).toEqual(["SUNO-02/boundary_date"]);
    expect(at("2026-11-08", receipt)).toEqual(["SUNO-02/downloaded_outside_paid_period"]);
  });

  test("a renewal day is inside, a real gap is not", () => {
    const next = { ...receipt, id: "sub2", period_start: "2026-11-05", period_end: "2026-12-05" };
    const run = (sub2: EvidenceInput, downloaded_at: string) =>
      codes(suno({}, [sub2, receipt, made, { ...download, downloaded_at }]));
    expect(run(next, "2026-11-05")).toEqual(["SUNO-05/documents_match"]);
    expect(run({ ...next, period_start: "2026-11-06" }, "2026-11-05")).toEqual(["SUNO-05/documents_match"]);
    expect(run({ ...next, period_start: "2026-11-20" }, "2026-11-12")).toEqual(["SUNO-02/downloaded_outside_paid_period"]);
  });

  test("a day without a time zone covers that day everywhere on Earth", () => {
    const iso = (value: string) => Object.values(toSpan(value)).map((ms) => new Date(ms).toISOString());
    expect(iso("2026-10-05")).toEqual(["2026-10-04T10:00:00.000Z", "2026-10-06T12:00:00.000Z"]);
    expect(iso("2026-10-05+09:00")).toEqual(["2026-10-04T15:00:00.000Z", "2026-10-05T15:00:00.000Z"]);
  });

  test("position tells before, after and gap apart", () => {
    const periods = mergePeriods([
      { period_start: "2026-03-01Z", period_end: "2026-04-01Z" },
      { period_start: "2026-01-01Z", period_end: "2026-02-01Z" },
    ]);
    expect(["2025-12-01Z", "2026-02-10Z", "2026-05-01Z", "2026-01-10Z"].map((day) => position(toSpan(day), periods))).toEqual([
      "before", "gap", "after", "inside",
    ]);
  });
});

describe("ElevenLabs", () => {
  const voice: AssetInput = { id: "v1", kind: "voice", tool: "ElevenLabs", plan: "Creator" };
  const sub = { ...receipt, tool: "ElevenLabs", plan: "Creator" };
  const gen = { ...made, asset_id: "v1" };
  const run = (evidence: EvidenceInput[], asset: Partial<AssetInput> = {}, region: Input["region"] = "other") =>
    codes(check({ assets: [{ ...voice, ...asset }], evidence, region }));

  test("ELEVEN-01", () => {
    expect(run([], { plan: "Free" })).toEqual(["ELEVEN-01/free_plan_noncommercial"]);
    expect(run([sub, { ...gen, generated_at: "2026-11-20" }])).toEqual(["ELEVEN-01/made_after_paid_period"]);
  });

  test("ELEVEN-02", () => {
    expect(run([sub, gen])).toEqual(["ELEVEN-02/documents_match"]);
    expect(run([])).toEqual(["ELEVEN-02/document_required"]);
    expect(run([sub])).toEqual(["ELEVEN-02/generation_record_required"]);
    expect(run([sub], { generated_at: "2026-10-10" })).toEqual(["ELEVEN-02/generation_record_required"]);
    expect(run([{ ...sub, plan: "Mystery" }, gen])).toEqual(["ELEVEN-02/unknown_plan"]);
    expect(run([sub, { ...gen, generated_at: "2026-10-05" }])).toEqual(["ELEVEN-02/boundary_date"]);
    expect(run([sub, { ...sub, plan: "Free" }, gen])).toEqual(["ELEVEN-02/conflicting_plan"]);
    expect(run([sub, gen], { generated_at: "2026-10-25" })).toEqual(["ELEVEN-02/conflicting_generation_date"]);
  });

  test("ELEVEN-03: made on the free plan, then upgraded", () => {
    expect(run([sub, { ...gen, generated_at: "2026-09-10" }])).toEqual(["ELEVEN-03/made_before_upgrade"]);
  });

  test("ELEVEN-04: other regions, including Switzerland", () => {
    for (const region of ["eea", "uk", "ch"] as const) expect(run([sub, gen], {}, region)).toEqual(["ELEVEN-04/separate_regional_terms"]);
    expect(run([sub, gen], {}, null)).toEqual(["ELEVEN-04/region_unknown"]);
  });

  test("ELEVEN-05: music has separate conditions", () => {
    const result = check({ assets: [{ ...voice, kind: "music" }], evidence: [sub, gen] });
    expect(codes(result)).toEqual(["ELEVEN-05/separate_music_terms", "ELEVEN-02/documents_match"]);
    expect(result.status).toBe("needs_review");
  });
});

describe("Runway and unknown tools", () => {
  const clip: AssetInput = { id: "c1", kind: "video", tool: "Runway" };
  const record = doc({ type: "generation_record", asset_id: "c1", tool: "Runway", generated_at: "2026-10-10" });
  const run = (evidence: EvidenceInput[]) => codes(check({ assets: [clip], evidence }));

  test("RUNWAY-01 and RUNWAY-02", () => {
    expect(run([record])).toEqual(["RUNWAY-01/documents_match"]);
    expect(run([])).toEqual(["RUNWAY-02/generation_record_required"]);
    expect(run([{ ...record, level: "self_declared" }])).toEqual(["RUNWAY-02/generation_record_required"]);
    expect(run([{ ...record, tool: "Kling" }])).toEqual(["RUNWAY-02/generation_record_required"]);
  });

  test("a tool without rules goes to a person", () => {
    const result = check({ assets: [{ ...clip, tool: "Kling" }] });
    expect(codes(result)).toEqual(["COMMON-01/unsupported_tool"]);
    expect(result.status).toBe("needs_review");
  });
});

test("SAMPLE-01: the made-up tool used in demonstrations", () => {
  const assets: AssetInput[] = [{ id: "m1", kind: "music", tool: "SAMPLE Music" }];
  const record = doc({ type: "generation_record", asset_id: "m1", tool: "SAMPLE Music", generated_at: "2026-10-10" });
  expect(codes(check({ assets, evidence: [] }))).toEqual(["SAMPLE-01/generation_record_required"]);
  expect(codes(check({ assets, evidence: [{ ...record, tool: "Suno" }] }))).toEqual(["SAMPLE-01/generation_record_required"]);
  expect(codes(check({ assets, evidence: [record] }))).toEqual(["SAMPLE-01/documents_match"]);
});

describe("YouTube", () => {
  const clip: AssetInput = { id: "c1", kind: "video", tool: "Runway", realistic: true, person_type: "none" };
  const proof = doc({ type: "youtube_ai_use" });
  const run = (asset: Partial<AssetInput>, evidence: EvidenceInput[] = []) =>
    codes(check({ commercial: false, platforms: ["youtube"], assets: [{ ...clip, ...asset }], evidence }));

  test("YT-01", () => {
    expect(run({})).toEqual(["YT-01/disclosure_required"]);
    expect(run({}, [proof])).toEqual(["YT-01/disclosure_recorded"]);
    expect(run({}, [{ ...proof, level: "self_declared" }])).toEqual(["YT-01/disclosure_required"]);
    expect(run({ realistic: null })).toEqual(["YT-01/realism_unknown"]);
  });

  test("YT-02", () => {
    const music = { kind: "music", tool: "Suno" } as const;
    expect(run({ ...music, is_main_focus: true })).toEqual(["YT-02/disclosure_required"]);
    expect(run({ ...music, is_main_focus: true }, [proof])).toEqual(["YT-02/disclosure_recorded"]);
    expect(run({ ...music, is_main_focus: false })).toEqual(["YT-02/background_music_unclear"]);
    expect(run(music)).toEqual(["YT-02/main_focus_unknown"]);
  });

  test("YT-03: listed exceptions only", () => {
    expect(run({ realistic: false })).toEqual(["YT-03/disclosure_exempt"]);
    expect(run({ disclosure_exemption: "minor_edit" })).toEqual(["YT-03/disclosure_exempt"]);
    expect(run({ disclosure_exemption: "captions" })).toEqual(["YT-03/disclosure_exempt"]);
    expect(run({ kind: "voice", disclosure_exemption: "own_voice", person_type: "self" })).toEqual(["YT-03/disclosure_exempt"]);
    // Someone else's voice, or a video of yourself, is not the listed exception.
    expect(run({ kind: "voice", disclosure_exemption: "own_voice", person_type: "public_figure" })).toEqual(["YT-01/disclosure_required"]);
    expect(run({ disclosure_exemption: "own_voice", person_type: "self" })).toEqual(["YT-01/disclosure_required"]);
  });
});

describe("TikTok", () => {
  const clip: AssetInput = { id: "c1", kind: "video", tool: "Runway", realistic: true, person_type: "none" };
  const label = doc({ type: "tiktok_ai_label" });
  const run = (asset: Partial<AssetInput>, evidence: EvidenceInput[] = []) =>
    check({ commercial: false, platforms: ["tiktok"], assets: [{ ...clip, ...asset }], evidence });

  test("TT-01", () => {
    expect(codes(run({}))).toEqual(["TT-01/label_required"]);
    expect(codes(run({}, [label]))).toEqual(["TT-01/label_recorded"]);
    expect(codes(run({ realistic: null }))).toEqual(["TT-01/realism_unknown"]);
  });

  test("TT-02: a recommendation does not change the status", () => {
    const result = run({ realistic: false });
    expect(codes(result)).toEqual(["TT-02/label_recommended"]);
    expect(result.status).toBe("evidence_present");
  });

  test("TT-03: a label does not clear a restricted likeness", () => {
    for (const person_type of ["minor", "private_adult_no_permission", "public_figure"] as const) {
      const result = run({ person_type }, [label]);
      expect(codes(result)).toEqual(["TT-01/label_recorded", "TT-03/restricted_likeness"]);
      expect(result.status).toBe("needs_review");
    }
    expect(codes(run({ person_type: null }, [label]))).toEqual(["TT-01/label_recorded", "TT-03/person_unknown"]);
    expect(codes(run({ person_type: "private_adult_with_permission" }, [label]))).toEqual(["TT-01/label_recorded"]);
  });
});

describe("whole project", () => {
  const all: Partial<Input> = { platforms: ["youtube", "tiktok"], assets: [{ ...song, is_main_focus: true, realistic: true }], evidence: [receipt, made, download] };

  test("nothing checked never counts as evidence present", () => {
    expect(check({}).status).toBe("needs_review");
    const result = check({ commercial: false, assets: [song] });
    expect(result).toMatchObject({ status: "needs_review", findings: [], licence_not_checked: ["m1"] });
  });

  test("a changed source replaces only its own results and keeps the old one visible", () => {
    const result = check(all, ["https://suno.com/terms"]);
    expect(result.findings[0]).toMatchObject({
      rule_id: "SUNO-05", status: "needs_review", reason_code: "source_changed",
      superseded: { status: "evidence_present", reason_code: "documents_match" },
    });
    expect(codes(result).slice(1)).toEqual(["YT-02/disclosure_required", "TT-01/label_required"]);
  });

  test("same input, same result; evidence order does not matter", () => {
    const first = check(all);
    expect(check(structuredClone(all))).toEqual(first);
    expect(check({ ...all, evidence: [...all.evidence!].reverse() })).toEqual(first);
  });

  test("bad input is refused", () => {
    expect(() => suno({ generated_at: "2026-02-30" })).toThrow();
    expect(() => suno({ generated_at: "2026-10-05T10:00:00" })).toThrow();
    expect(() => check({ assets: [song, song] })).toThrow();
    expect(() => check({ assets: [song], evidence: [{ ...made, asset_id: "nope" }] })).toThrow();
  });
});

describe("comparing two checks", () => {
  const late = [receipt, made, { ...download, downloaded_at: "2026-11-20" }];

  test("resolved, new and unchanged", () => {
    const before = check({ platforms: ["tiktok"], assets: [{ ...song, realistic: true }], evidence: late });
    const after = check({ platforms: ["tiktok"], assets: [{ ...song, realistic: true, remix: "own_song" }], evidence: [receipt, made, download] });
    const result = compareChecks(before, after, ["m1"]);
    expect(result.resolved.map((x) => [x.finding.rule_id, x.how])).toEqual([["SUNO-02", "fixed"]]);
    expect(result.new_problems.map((x) => [x.finding.rule_id, x.previous_reason_code])).toEqual([["SUNO-04", null]]);
    expect(result.unchanged.map((x) => x.rule_id)).toEqual(["TT-01"]);
  });

  test("the same rule failing for another reason is not called resolved", () => {
    const result = compareChecks(suno({}, []), suno({}, late), ["m1"]);
    expect(result.resolved).toEqual([]);
    expect(result.new_problems[0]).toMatchObject({ previous_reason_code: "document_required" });
  });

  test("removing an asset is not called a fix", () => {
    const result = compareChecks(suno({}, late), check({}), []);
    expect(result.resolved.map((x) => x.how)).toEqual(["asset_removed"]);
  });
});

test("plan names are normalised, and unfamiliar ones stay unknown", () => {
  for (const name of ["Pro", "Pro (monthly)", "Suno Pro Plan", "PREMIER - Annual"]) expect(classifyPlan("suno", name)).toBe("paid");
  expect(classifyPlan("suno", "Free Plan")).toBe("free");
  for (const name of ["Pro trial", "Not Pro", "Free Pro", "Creator", "", null]) expect(classifyPlan("suno", name)).toBe("unknown");
});

afterAll(() => {
  const declared = rules.flatMap((rule) => Object.keys(rule.reasons).map((reason) => `${rule.id}/${reason}`));
  expect(declared.filter((code) => !seen.has(code))).toEqual([]);
});
