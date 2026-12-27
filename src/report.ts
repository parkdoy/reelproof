import type { Finding, Status } from "./rules/schema.js";
import type { Manifest } from "./package.js";

const escape = (value: unknown) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

const TEXT = {
  ko: {
    title: "AI 영상 근거 보고서",
    status: { evidence_present: "근거 있음", evidence_missing: "근거 없음", needs_review: "사람 확인 필요" },
    summary: {
      evidence_present: "검수한 항목마다 필요한 근거가 있습니다.",
      evidence_missing: "필요한 근거가 빠진 항목이 있습니다.",
      needs_review: "사람이 더 확인해야 하는 항목이 있습니다.",
    },
    kind: { video: "영상", music: "음악", voice: "음성" },
    type: { subscription: "구독 영수증", generation_record: "생성 기록", download_record: "다운로드 기록", youtube_ai_use: "YouTube AI 표시 화면", tiktok_ai_label: "TikTok AI 표시 화면" },
    field: { tool: "도구", plan: "요금제", period_start: "구독 시작", period_end: "구독 종료", generated_at: "만든 날", downloaded_at: "다운로드한 날", ai_label_on: "AI 표시 켜짐" },
    video: "영상 파일", project: "프로젝트", approved: "승인 시각", via: "승인 링크에서 확인됨", platforms: "게시할 곳", commercial: "상업적 사용", yes: "예", no: "아니요", none: "없음",
    length: "길이", seconds: "초", results: "검수 결과", evidence: "근거 자료", attached: "첨부", notAttached: "첨부하지 않음", captions: "자막", captionLanguage: { ko: "한국어", en: "영어", ja: "일본어" }, transcribed: "기계 받아쓰기", translated: "기계 번역", captionsNote: "기계가 만든 자막입니다. 내용이 정확한지는 확인하지 않았습니다.", source: "출처", checked: "규칙 확인일", limits: "이 보고서가 말하지 않는 것",
    notChecked: "비상업 프로젝트라 도구 라이선스는 검수하지 않았습니다.",
    limitList: [
      "이 보고서는 법률 자문이 아니며, 저작권 침해나 초상권 문제가 있는지 판단하지 않습니다.",
      "플랫폼이나 고객사가 영상을 받아 준다는 뜻이 아닙니다.",
      "첨부된 자료가 진짜인지 확인하지 않았습니다. 값은 승인 링크를 가진 사람이 확인했습니다.",
      "서명은 발급한 뒤 파일이 바뀌지 않았다는 것만 보여줍니다.",
      "규칙은 표시된 확인일의 공식 페이지를 요약한 것입니다. 그 뒤 바뀌었을 수 있습니다.",
      "Suno의 월별 다운로드 한도는 확인하지 않았습니다.",
    ],
    verify: "manifest.json과 manifest.sig로 파일이 바뀌지 않았는지 확인할 수 있습니다. 서명 키 ID:",
  },
  en: {
    title: "AI video evidence report",
    status: { evidence_present: "Evidence present", evidence_missing: "Evidence missing", needs_review: "Needs a person" },
    summary: {
      evidence_present: "Every checked item has the evidence it needs.",
      evidence_missing: "Some items are missing the evidence they need.",
      needs_review: "Some items still need a person to look at them.",
    },
    kind: { video: "Video", music: "Music", voice: "Voice" },
    type: { subscription: "Subscription receipt", generation_record: "Creation record", download_record: "Download record", youtube_ai_use: "YouTube AI use screen", tiktok_ai_label: "TikTok AI label screen" },
    field: { tool: "Tool", plan: "Plan", period_start: "Period start", period_end: "Period end", generated_at: "Created", downloaded_at: "Downloaded", ai_label_on: "AI label on" },
    video: "Video file", project: "Project", approved: "Approved at", via: "confirmed through the review link", platforms: "Publishing to", commercial: "Commercial use", yes: "Yes", no: "No", none: "None",
    length: "Length", seconds: "s", results: "Check results", evidence: "Evidence", attached: "Attached", notAttached: "Not attached", captions: "Captions", captionLanguage: { ko: "Korean", en: "English", ja: "Japanese" }, transcribed: "machine transcription", translated: "machine translation", captionsNote: "A machine made these captions. They were not checked for accuracy.", source: "Source", checked: "Rule checked on", limits: "What this report does not say",
    notChecked: "This is a non-commercial project, so tool licences were not checked.",
    limitList: [
      "This report is not legal advice. It does not judge copyright infringement or likeness rights.",
      "It does not mean a platform or client will accept the video.",
      "The attached files were not verified as genuine. Someone holding the review link confirmed the values.",
      "The signature only shows that the files have not changed since they were issued.",
      "The rules summarise official pages as of the dates shown. They may have changed since.",
      "Suno's monthly download limits were not checked.",
    ],
    verify: "Use manifest.json and manifest.sig to check that no file has changed. Signing key ID:",
  },
} as const;

const PLATFORM = { youtube: "YouTube", tiktok: "TikTok" } as const;
const MARK: Record<Status, string> = { evidence_present: "●", evidence_missing: "✕", needs_review: "?" };

/** "2026-10-05T10:00:00+09:00" becomes "2026-10-05 10:00 (UTC+09:00)". */
export function showDate(value: string): string {
  const [, day, time, zone] = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})[\d:.]*)?(Z|[+-]\d{2}:\d{2})?$/.exec(value) ?? [];
  if (!day) return value;
  return `${day}${time ? ` ${time}` : ""}${zone ? ` (UTC${zone === "Z" ? "" : zone})` : ""}`;
}

export function renderReport(manifest: Omit<Manifest, "files">, keyId: string): string {
  const { locale } = manifest.project;
  const t = TEXT[locale];
  const row = (label: string, value: unknown) => `<tr><th scope="row">${escape(label)}</th><td>${escape(value)}</td></tr>`;
  const result = (item: Finding) => `<li class="${item.status}"><p class="state"><span aria-hidden="true">${MARK[item.status]}</span> ${escape(t.status[item.status])}</p>
<p>${escape(item.message[locale])}</p>
<p class="small">${escape(item.rule_id)}${item.source_url ? ` | ${escape(t.source)}: <a href="${escape(item.source_url)}" rel="noreferrer">${escape(item.source_url)}</a> | ${escape(t.checked)}: ${escape(item.checked_at)}` : ""}</p></li>`;

  const assets = manifest.assets
    .map((asset) => {
      const findings = manifest.findings.filter((item) => item.asset_id === asset.id);
      const skipped = manifest.licence_not_checked.includes(asset.id) ? `<p class="small">${escape(t.notChecked)}</p>` : "";
      return `<section><h3>${escape(t.kind[asset.kind])}: ${escape(asset.tool)}</h3>${skipped}<ul class="results">${findings.map(result).join("")}</ul></section>`;
    })
    .join("");

  const evidence = manifest.evidence
    .map((item) => {
      const values = Object.entries(item.values)
        .filter(([, value]) => value !== null)
        .map(([key, value]) => `${t.field[key as keyof typeof t.field]}: ${value === true ? t.yes : value === false ? t.no : showDate(String(value))}`);
      return `<tr><td>${escape(t.type[item.type])}</td><td>${values.map(escape).join("<br>")}</td><td>${item.file ? `<a href="${escape(item.file)}">${escape(t.attached)}</a>` : escape(t.notAttached)}<br><code>${escape(item.sha256)}</code></td></tr>`;
    })
    .join("");

  const captions = manifest.captions
    .map((track) => `<li>${escape(t.captionLanguage[track.language])} (${escape(track.machine_translated ? t.translated : t.transcribed)}): ${track.files.map((file) => `<a href="${escape(file)}">${escape(file.split(".").at(-1)!.toUpperCase())}</a>`).join(", ")}</li>`)
    .join("");

  return `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${escape(t.title)}: ${escape(manifest.project.title)}</title>
<style>
body{margin:0 auto;padding:40px 24px 64px;max-width:820px;color:#17324a;background:#fff;font:16px/1.65 "Pretendard","Apple SD Gothic Neo","Malgun Gothic","Noto Sans KR",system-ui,sans-serif;word-break:keep-all;overflow-wrap:anywhere}
h1{font-size:30px;line-height:1.25;margin:0 0 4px}h2{font-size:21px;margin:44px 0 12px}h3{font-size:17px;margin:24px 0 8px}
.lead{border-left:10px solid;padding:10px 16px;margin:24px 0;font-size:19px;font-weight:700}
.evidence_present{border-color:#0f6e6a}.evidence_missing{border-color:#b3372b}.needs_review{border-color:#8a5a00}
.evidence_present .state{color:#0f6e6a}.evidence_missing .state{color:#b3372b}.needs_review .state{color:#8a5a00}
.results{list-style:none;margin:0;padding:0}.results li{border-left-width:4px;border-left-style:solid;padding:2px 0 2px 14px;margin:0 0 14px}.results p{margin:2px 0}.state{font-weight:700}
.small,code{font-size:13px;color:#4a6274}code{overflow-wrap:anywhere}a{color:inherit}
table{border-collapse:collapse;width:100%}th,td{text-align:left;vertical-align:top;padding:8px 12px 8px 0;border-bottom:1px solid #cbd7de}th{white-space:nowrap}
@media print{body{padding:0}}
</style></head><body>
<h1>${escape(t.title)}</h1><p>${escape(manifest.project.title)}</p>
<p class="lead ${manifest.status}">${escape(t.status[manifest.status])}<br><span style="font-weight:400;font-size:16px">${escape(t.summary[manifest.status])}</span></p>
<table>${row(t.approved, `${showDate(manifest.approved_at)}, ${t.via}`)}${row(t.commercial, manifest.project.commercial ? t.yes : t.no)}${row(t.platforms, manifest.project.platforms.map((name) => PLATFORM[name]).join(", ") || t.none)}${row(t.length, `${manifest.video.seconds} ${t.seconds}`)}${row(`${t.video} SHA-256`, manifest.video.sha256)}</table>
<h2>${escape(t.results)}</h2>${assets}
<h2>${escape(t.evidence)}</h2>${evidence ? `<table>${evidence}</table>` : `<p>${escape(t.none)}</p>`}
${captions ? `<h2>${escape(t.captions)}</h2><p>${escape(t.captionsNote)}</p><ul>${captions}</ul>` : ""}
<h2>${escape(t.limits)}</h2><ul>${t.limitList.map((line) => `<li>${escape(line)}</li>`).join("")}</ul>
<p class="small">${escape(t.verify)} <code>${escape(keyId)}</code><br>ReelProof ${escape(manifest.package_id)}, ${escape(manifest.rule_set_version)}</p>
</body></html>
`;
}
