import { messages } from "./i18n.js";

// --- small helpers ---

/** Builds elements directly, so nothing a user or model wrote is ever treated as HTML. */
function h(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "class") node.className = value;
    else if (key === "value" || key === "checked" || key === "selected") node[key] = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

const saved = (() => {
  try {
    return localStorage.getItem("lang");
  } catch {
    return null;
  }
})();
let lang = saved === "ko" || saved === "en" ? saved : navigator.language?.startsWith("ko") ? "ko" : "en";
const t = () => messages[lang];
const fill = (text, values) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]);
const day = (iso) => new Intl.DateTimeFormat(lang, { dateStyle: "long" }).format(new Date(iso));
const moment = (iso) => new Intl.DateTimeFormat(lang, { dateStyle: "long", timeStyle: "short" }).format(new Date(iso));
const megabytes = (bytes) => (bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1000))} KB` : `${(bytes / 1e6).toFixed(1)} MB`);
const toolKey = (name) => (name ?? "").toLowerCase().replace(/[^a-z0-9]/g, "").replace(/^sunoai$/, "suno").replace(/^runwayml$/, "runway").replace(/^elevenlabsio$/, "elevenlabs");

// --- state ---

const match = /^\/review\/(prj_[a-f0-9]{32})$/.exec(location.pathname);
const isPrivacyPage = location.pathname === "/privacy";
let access = match && location.hash.length > 1 ? { id: match[1], token: location.hash.slice(1) } : null;
let lost = Boolean(match && !access);
let project = null;
let check = null;
let step = "setup";
let busy = null;
let error = null;
let part = null; // the part being added or changed
let start = { title: "", commercial: true, platforms: [], region: "other", video: null };
const drafts = new Map(); // values typed for a file, by evidence id
const originals = new Map(); // object URLs, by evidence id
const chosen = new Set(); // files to include in the ZIP
let acceptOpen = false;
let includeCaptions = false;
const opinion = { would_pay: null, price: "" };

const say = (text) => {
  document.getElementById("live").textContent = text;
};

class ApiError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

async function request(method, path, body, headers = {}) {
  const isFile = body instanceof Blob;
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: {
        ...(access && { authorization: `Bearer ${access.token}` }),
        ...(body !== undefined && { "content-type": isFile ? "application/octet-stream" : "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : isFile ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError("network");
  }
  if (!response.ok) {
    const code = (await response.json().catch(() => null))?.error?.code ?? "other";
    if (code === "project_not_found" || code === "token_required") lost = true;
    throw new ApiError(code);
  }
  return response;
}
const url = (path) => `/v1/projects/${access.id}${path}`;
const call = async (method, path, body) => {
  const response = await request(method, url(path), body);
  return response.status === 204 ? null : response.json();
};

async function refresh() {
  project = await call("GET", "");
  check = project.latest_check ? await call("GET", `/checks/${project.latest_check.id}`) : null;
}

/** Runs one action at a time, then shows the new state or what went wrong. */
async function act(label, work, after) {
  if (busy) return;
  const before = access && step;
  busy = label;
  error = null;
  render();
  try {
    await work();
    if (access) await refresh();
    after?.();
  } catch (problem) {
    if (!(problem instanceof ApiError)) console.error(problem);
    error = problem.code ?? "other";
    if (access && !lost) await refresh().catch(() => {});
  }
  busy = null;
  render();
  if (error) document.getElementById("problem")?.focus();
  else if (!access || before === null) scrollTo(0, 0); // Just registered: show the address to save first. Just deleted: start over.
  else if (access && step !== before) showStep();
}

/** Moves to the start of a step, unless it is already comfortably in view. */
function showStep() {
  const title = document.getElementById("step-title");
  title?.focus({ preventScroll: true });
  const top = title?.getBoundingClientRect().top;
  if (top < 0 || top > innerHeight * 0.6) document.querySelector(".steps").scrollIntoView();
}

let polling = false;
/** Watches background work, and redraws only when something actually changed. */
async function poll() {
  if (polling) return;
  polling = true;
  while (access && !lost && project && (project.evidence.some((item) => item.state === "extracting") || project.captions?.state === "working" || check?.guidance_state === "pending")) {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    if (busy) continue;
    const before = JSON.stringify([project, check]);
    try {
      await refresh();
    } catch {
      continue;
    }
    if (!busy && JSON.stringify([project, check]) !== before) {
      const waiting = project.evidence.filter((item) => item.state === "awaiting_confirmation").length;
      if (waiting) say(t().states.awaiting_confirmation);
      render();
    }
  }
  polling = false;
}

function go(next) {
  step = next;
  error = null;
  part = null;
  render();
  showStep();
}

// --- form pieces ---

let fieldCount = 0;
const field = (label, hint, make) => {
  const id = `f${++fieldCount}`;
  return h("div", {}, h("label", { for: id }, label, hint && h("span", { class: "hint", id: `${id}-hint` }, hint)), make({ id, "aria-describedby": hint ? `${id}-hint` : null }));
};
const select = (props, options, value, change) =>
  h("select", { ...props, onchange: (event) => change(event.target.value) }, options.map(([key, label]) => h("option", { value: key, selected: key === value }, label)));
const choices = (label, hint, type, options, isOn, change) => {
  const name = `c${++fieldCount}`;
  return h("fieldset", {}, h("legend", {}, label, hint && h("span", { class: "hint" }, hint)),
    h("div", { class: "choices" }, options.map(([key, text]) =>
      h("label", {}, h("input", { type, name, id: `${name}-${key}`, checked: isOn(key), onchange: (event) => change(key, event.target.checked) }), h("span", {}, text)))));
};
const yesNo = (label, hint, value, change, withUnknown = true) =>
  choices(label, hint, "radio", [["yes", t().yes], ["no", t().no], ...(withUnknown ? [["unknown", t().unknown]] : [])],
    (key) => key === (value === true ? "yes" : value === false ? "no" : withUnknown ? "unknown" : ""), (key) => change({ yes: true, no: false, unknown: null }[key]));
const button = (text, onclick, more = {}) => h("button", { type: "button", class: "button", disabled: Boolean(busy), onclick, ...more }, text);
const submit = (text, more = {}) => h("button", { type: "submit", class: "button primary", disabled: Boolean(busy), ...more }, busy ?? text);
const filePicker = (text, accept, pick, more = {}) =>
  h("label", { class: "button file", ...more }, busy ?? text, h("input", { type: "file", accept, disabled: Boolean(busy), "aria-label": more.label ?? text, onchange: (event) => event.target.files[0] && pick(event.target.files[0]) }));
const problem = () => {
  if (!error) return null;
  return h("p", { class: "alert", id: "problem", role: "alert", tabindex: "-1" }, t().errors[error] ?? t().errors.other);
};

function ask(text, yes, onYes) {
  const dialog = h("dialog", { "aria-label": yes }, h("p", {}, text),
    h("div", { class: "row" },
      h("button", { type: "button", class: "button danger", onclick: () => { dialog.close(); onYes(); } }, yes),
      h("button", { type: "button", class: "button", onclick: () => dialog.close() }, t().cancel)));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

// --- landing and registration ---

function settingsFields(values) {
  return [
    field(t().title, t().titleHint, (props) => h("input", { ...props, type: "text", required: true, maxlength: "120", value: values.title, oninput: (event) => { values.title = event.target.value; } })),
    yesNo(t().commercial, null, values.commercial, (value) => { values.commercial = value; }, false),
    choices(t().platforms, t().platformsHint, "checkbox", [["youtube", "YouTube"], ["tiktok", "TikTok"]], (key) => values.platforms.includes(key),
      (key, on) => { values.platforms = on ? [...values.platforms, key] : values.platforms.filter((name) => name !== key); }),
    field(t().region, t().regionHint, (props) => select(props, Object.entries(t().regions), values.region ?? "other", (value) => { values.region = value; })),
  ];
}

async function sendVideo(file) {
  try {
    await request("PUT", url("/video"), file);
  } catch (problem) {
    if (problem.code === "file_too_large") problem.code = "file_too_large_video";
    throw problem;
  }
}

/** A yes or no kept only in this browser, so we can count repeat use without knowing who it is. */
function remembered(name) {
  try {
    return localStorage.getItem(name) === "1";
  } catch {
    return false;
  }
}
function remember(name) {
  try {
    localStorage.setItem(name, "1");
  } catch {
    // Private windows may refuse storage.
  }
}

function privacyPage() {
  return h("section", { class: "sheet" }, h("h1", {}, t().privacy.title), h("p", {}, t().privacy.intro),
    t().privacy.sections.map(({ title, items }) => h("section", { class: "group" }, h("h2", {}, title), h("ul", { class: "plain-list" }, items.map((item) => h("li", {}, item))))),
    h("p", { class: "note" }, t().privacy.notReviewed),
    h("div", {}, h("a", { class: "button primary", href: "/" }, t().home)));
}

function landing() {
  const register = (event) => {
    event.preventDefault();
    const { video, ...settings } = start;
    act(t().uploading, async () => {
      const response = await request("POST", "/v1/projects", { ...settings, locale: lang, returning: remembered("started") });
      remember("started");
      const created = await response.json();
      access = { id: created.id, token: new URL(created.review_url).hash.slice(1) };
      history.replaceState(null, "", `/review/${access.id}#${access.token}`);
      if (video) await sendVideo(video);
    }, () => { step = "parts"; });
  };
  return [
    h("section", { class: "hero" },
      h("h1", {}, t().heroTitle),
      h("p", {}, t().heroText),
      h("figure", { class: "demo" },
        h("div", { class: "lane", "aria-hidden": "true" },
          h("div", { class: "period" }, t().demoPeriod), h("div", { class: "gap" }),
          h("div", { class: "mark made" }, t().demoMade),
          h("div", { class: "mark late" }, h("span", {}, t().demoDownloaded))),
        h("figcaption", {}, t().demoCaption))),
    h("section", { class: "sheet" },
      h("h2", {}, t().startTitle),
      problem(),
      h("form", { onsubmit: register },
        settingsFields(start),
        h("div", {}, h("p", {}, h("strong", {}, t().video), h("span", { class: "hint" }, t().videoHint)),
          h("div", { class: "row" },
            filePicker(start.video ? t().replaceVideo : t().chooseVideo, "video/mp4,.mp4", (file) => { start.video = file; render(); }),
            start.video && h("span", {}, `${start.video.name}, ${megabytes(start.video.size)}`))),
        h("p", { class: "small quiet" }, t().startNotice, " ", h("a", { href: "/privacy", target: "_blank" }, t().privacy.title)),
        h("div", {}, submit(t().startButton)))),
    h("section", { class: "foot" }, h("h3", {}, t().limitsTitle), h("p", { class: "quiet" }, t().limitsText)),
  ];
}

let settingsDraft = null;
function setupStep() {
  settingsDraft ??= { title: project.title, commercial: project.commercial, platforms: [...project.platforms], region: project.region };
  return [
    h("form", { onsubmit: (event) => { event.preventDefault(); act(t().working, () => call("PATCH", "", settingsDraft), () => { settingsDraft = null; say(t().saved); step = "parts"; }); } },
      h("div", {}, h("p", {}, h("strong", {}, t().video), h("span", { class: "hint" }, t().videoHint)),
        h("div", { class: "row" },
          filePicker(project.video ? t().replaceVideo : t().chooseVideo, "video/mp4,.mp4", (file) => act(t().uploading, () => sendVideo(file))),
          project.video && h("span", {}, fill(t().videoReady, { seconds: project.video.seconds, size: megabytes(project.video.size) })))),
      settingsFields(settingsDraft),
      h("div", {}, submit(t().save))),
  ];
}

// --- parts ---

const TOOLS = { video: ["Runway"], music: ["Suno", "ElevenLabs"], voice: ["ElevenLabs"] };
const PLANS = { suno: ["Pro", "Premier", "Free"], elevenlabs: ["Free", "Starter", "Creator", "Pro", "Scale", "Business", "Enterprise"] };
const newPart = (kind = "video") => ({ id: null, kind, tool: TOOLS[kind][0], other: false, plan: null, remix: null, is_main_focus: null, realistic: null, person_type: null, disclosure_exemption: null });
const partName = (asset) => `${t().kinds[asset.kind]} (${asset.tool})`;

function partForm() {
  const set = (change) => { Object.assign(part, change); render(); };
  const plans = PLANS[toolKey(part.tool)];
  const people = part.kind !== "music" && project.platforms.length > 0;
  const send = (event) => {
    event.preventDefault();
    const { id, other: _, kind, tool, ...answers } = part;
    if (kind === "music") Object.assign(answers, { person_type: null, disclosure_exemption: null });
    else Object.assign(answers, { remix: null, is_main_focus: null });
    if (answers.disclosure_exemption === "own_voice" && (kind !== "voice" || answers.person_type !== "self")) answers.disclosure_exemption = null;
    act(t().working, () => (id ? call("PATCH", `/assets/${id}`, answers) : call("POST", "/assets", { kind, tool, ...answers })), () => { part = null; });
  };
  return h("form", { class: "card", onsubmit: send },
    part.id
      ? h("h3", {}, partName(part))
      : [
          choices(t().kind, null, "radio", Object.entries(t().kinds), (key) => key === part.kind, (kind) => { part = newPart(kind); render(); }),
          field(t().tool, null, (props) => select(props, [...TOOLS[part.kind].map((name) => [name, name]), ["", t().otherTool]], part.other ? "" : part.tool,
            (value) => set({ tool: value, other: value === "", plan: null }))),
          part.other && field(t().otherToolName, t().otherToolHint, (props) => h("input", { ...props, type: "text", required: true, maxlength: "60", value: part.tool, oninput: (event) => { part.tool = event.target.value; } })),
        ],
    plans && project.commercial && field(t().plan, null, (props) => select(props, [["", t().unknown], ...plans.map((name) => [name, name])], part.plan ?? "", (value) => { part.plan = value || null; })),
    part.kind === "music" && toolKey(part.tool) === "suno" && project.commercial &&
      choices(t().remix, null, "radio", [...Object.entries(t().remixes), ["", t().unknown]], (key) => key === (part.remix ?? ""), (value) => { part.remix = value || null; }),
    part.kind === "music" && project.platforms.includes("youtube") && yesNo(t().mainFocus, t().mainFocusHint, part.is_main_focus, (value) => { part.is_main_focus = value; }),
    (part.kind === "music" ? project.platforms.includes("tiktok") : project.platforms.length > 0) && yesNo(t().realistic, t().realisticHint, part.realistic, (value) => set({ realistic: value })),
    people && field(t().person, null, (props) => select(props, [["", t().unknown], ...Object.entries(t().persons)], part.person_type ?? "", (value) => set({ person_type: value || null }))),
    people && part.realistic !== false && project.platforms.includes("youtube") &&
      field(t().exemption, null, (props) => select(props, Object.entries(t().exemptions).filter(([key]) => key !== "own_voice" || (part.kind === "voice" && part.person_type === "self")),
        part.disclosure_exemption ?? "none", (value) => { part.disclosure_exemption = value === "none" ? null : value; })),
    h("div", { class: "row" }, submit(part.id ? t().save : t().addPart), project.assets.length > 0 && button(t().cancel, () => { part = null; render(); })));
}

function partsStep() {
  if (!part && project.assets.length === 0) part = newPart();
  return [
    project.assets.length > 0 && h("ul", { class: "items" }, project.assets.filter((asset) => asset.id !== part?.id).map((asset) =>
      h("li", {}, h("div", { class: "split" }, h("h3", {}, partName(asset)),
        h("div", { class: "row" },
          h("button", { type: "button", class: "plain", disabled: Boolean(busy), onclick: () => { part = { ...asset, other: false }; render(); } }, t().edit),
          h("button", { type: "button", class: "plain", disabled: Boolean(busy), onclick: () => ask(fill(t().removeConfirm, { name: partName(asset) }), t().remove, () => act(t().working, () => call("DELETE", `/assets/${asset.id}`))) }, t().remove)))))),
    part ? partForm() : h("div", { class: "row" }, button(t().addAnother, () => { part = newPart(); render(); }), button(t().next.evidence, () => go("evidence"), { class: "button primary" })),
  ];
}

// --- evidence ---

const LICENCE_FILES = { suno: ["subscription", "generation_record", "download_record"], elevenlabs: ["subscription", "generation_record"], runway: ["generation_record"] };

function neededFiles(asset) {
  const needed = project.commercial ? [...(LICENCE_FILES[toolKey(asset.tool)] ?? [])] : [];
  const exempt = asset.realistic === false || asset.disclosure_exemption !== null;
  if (project.platforms.includes("youtube") && (asset.kind === "music" || !exempt)) needed.push("youtube_ai_use");
  if (project.platforms.includes("tiktok") && asset.realistic !== false) needed.push("tiktok_ai_label");
  return needed;
}

function filesFor(asset, type) {
  return project.evidence.filter((item) => {
    if (item.type !== type) return false;
    if (type === "subscription") {
      const tool = (item.confirmed ?? item.extracted)?.tool;
      return !tool || toolKey(tool) === toolKey(asset.tool);
    }
    return item.asset_id === null || item.asset_id === asset.id;
  });
}

/** Which file an open finding is about, so a confirmed file with the wrong dates is not shown as settled. */
function fileInQuestion({ reason_code, rule_id }) {
  if (reason_code === "boundary_date") return rule_id === "SUNO-02" ? "download_record" : "generation_record";
  if (reason_code.includes("download")) return "download_record";
  if (/^made_|generation/.test(reason_code)) return "generation_record";
  return /plan/.test(reason_code) ? "subscription" : null;
}

function segmentState(asset, type) {
  const files = filesFor(asset, type);
  const isLabel = type.includes("_ai_");
  const problem = check?.current && check.findings.some((item) => item.asset_id === asset.id && item.status !== "evidence_present" && fileInQuestion(item) === type);
  if (files.some((item) => item.state === "confirmed" && (!isLabel || item.confirmed.ai_label_on))) return problem ? "problem" : "filled";
  return files.some((item) => item.state !== "confirmed") ? "waiting" : "empty";
}

function timeline() {
  return h("section", { class: "timeline", "aria-labelledby": "timeline-title" },
    h("h2", { id: "timeline-title" }, t().timeline),
    project.assets.length === 0
      ? h("p", {}, t().timelineEmpty)
      : project.assets.map((asset) => {
          const needed = neededFiles(asset);
          return h("div", { class: "track" },
            h("div", {}, h("strong", {}, t().kinds[asset.kind]), h("small", {}, asset.tool)),
            h("ul", {}, needed.length === 0
              ? h("li", { class: "nothing" }, t().nothingNeeded)
              : needed.map((type) => { const state = segmentState(asset, type); return h("li", { class: state }, t().types[type], h("small", {}, ` ${t().segment[state]}`)); })));
        }));
}

const DATES = { subscription: ["period_start", "period_end"], generation_record: ["generated_at"], download_record: ["downloaded_at"] };

/** Splits "2026-10-05T10:00:00+09:00" into the parts a person edits. */
function toDraft(item) {
  const values = item.confirmed ?? item.extracted ?? {};
  const draft = { tool: values.tool ?? "", plan: values.plan ?? "", ai_label_on: values.ai_label_on ?? null, zone: "", dates: {} };
  for (const name of DATES[item.type] ?? []) {
    const [, date = "", time = "", zone = ""] = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})[\d:.]*)?(Z|[+-]\d{2}:\d{2})?$/.exec(values[name] ?? "") ?? [];
    draft.dates[name] = { date, time };
    if (zone) draft.zone = zone;
  }
  return draft;
}

function fromDraft(draft) {
  const values = { tool: draft.tool.trim() || null, plan: draft.plan.trim() || null, ai_label_on: draft.ai_label_on };
  for (const [name, { date, time }] of Object.entries(draft.dates)) {
    // A time means nothing without a zone, so keep only the day in that case.
    values[name] = !date ? null : draft.zone && time ? `${date}T${time}:00${draft.zone}` : `${date}${draft.zone}`;
  }
  return values;
}

async function loadOriginal(item) {
  if (originals.has(item.id)) return;
  originals.set(item.id, null);
  try {
    const response = await request("GET", url(`/evidence/${item.id}/file`));
    originals.set(item.id, URL.createObjectURL(await response.blob()));
    render();
  } catch {
    originals.delete(item.id);
  }
}

function original(item) {
  void loadOriginal(item);
  const source = originals.get(item.id);
  if (!source) return h("div", { class: "preview" }, h("p", { class: "quiet" }, t().working));
  return h("div", { class: "preview" },
    item.mime === "application/pdf" ? h("iframe", { src: source, title: t().original }) : h("img", { src: source, alt: t().original }),
    h("a", { href: source, target: "_blank", rel: "noopener" }, t().openOriginal));
}

function confirmForm(item) {
  if (!drafts.has(item.id)) drafts.set(item.id, toDraft(item));
  const draft = drafts.get(item.id);
  const isLabel = item.type.includes("_ai_");
  const missing = (value) => (item.state === "awaiting_confirmation" && !value ? t().notRead : null);
  const text = (name) => field(t().fields[name], missing(draft[name]), (props) => h("input", { ...props, id: `${item.id}-${name}`, type: "text", maxlength: "100", required: name === "tool" || name === "plan", value: draft[name], oninput: (event) => { draft[name] = event.target.value; } }));
  const zones = Object.entries(t().zones);
  if (!zones.some(([key]) => key === draft.zone)) zones.push([draft.zone, `UTC${draft.zone}`]);
  const send = (event) => {
    event.preventDefault();
    act(t().working, () => call("POST", `/evidence/${item.id}/confirm`, { values: fromDraft(draft) }), () => { drafts.delete(item.id); say(t().states.confirmed); }).then(() => {
      // The card gets much shorter, which would leave the person further down than the next file to add.
      const card = error ? null : document.getElementById(`file-${item.id}`);
      if (card?.getBoundingClientRect().top < 0) card.scrollIntoView({ block: "center" });
    });
  };
  return h("form", { onsubmit: send },
    isLabel
      ? yesNo(t().labelOn, null, draft.ai_label_on, (value) => { draft.ai_label_on = value; }, false)
      : [
          text("tool"),
          item.type === "subscription" && text("plan"),
          Object.entries(draft.dates).map(([name, value]) => h("div", { class: "pair" },
            field(t().fields[name], missing(value.date), (props) => h("input", { ...props, type: "date", required: true, value: value.date, oninput: (event) => { value.date = event.target.value; } })),
            field(t().time, null, (props) => h("input", { ...props, type: "time", value: value.time, oninput: (event) => { value.time = event.target.value; } })))),
          field(t().zone, t().zoneHint, (props) => select(props, zones, draft.zone, (value) => { draft.zone = value; })),
        ],
    h("div", {}, submit(t().confirm)));
}

const showDate = (value) => value.replace("T", " ").replace(/:00(?=Z|[+-]\d{2}:\d{2}$)/, "").replace("Z", " UTC").replace(/([+-]\d{2}:\d{2})$/, " UTC$1");

function facts(item) {
  const values = item.confirmed;
  const rows = item.type.includes("_ai_")
    ? [[t().labelOn, values.ai_label_on ? t().yes : t().no]]
    : Object.keys(t().fields).filter((name) => values[name]).map((name) => [t().fields[name], name === "tool" || name === "plan" ? values[name] : showDate(values[name])]);
  return h("dl", { class: "facts" }, rows.map(([label, value]) => h("div", {}, h("dt", {}, label), h("dd", {}, value))));
}

function fileCard(item) {
  const editing = item.state !== "confirmed" || drafts.has(item.id);
  return h("div", { id: `file-${item.id}`, class: `card ${item.state === "confirmed" ? "" : "waiting-card"}` },
    h("div", { class: "split" },
      h("strong", {}, t().states[item.state]),
      h("div", { class: "row" },
        !editing && h("button", { type: "button", class: "plain", onclick: () => { drafts.set(item.id, toDraft(item)); render(); } }, t().change),
        h("button", { type: "button", class: "plain", disabled: Boolean(busy), onclick: () => ask(t().deleteFileConfirm, t().deleteFile, () => act(t().working, () => call("DELETE", `/evidence/${item.id}`), () => { drafts.delete(item.id); chosen.delete(item.id); })) }, t().deleteFile))),
    item.state === "extracting" ? null : editing ? h("div", { class: "compare" }, original(item), confirmForm(item)) : facts(item));
}

function slot(type, assetId, files) {
  const query = new URLSearchParams({ type, ...(assetId && { asset_id: assetId }) });
  return h("div", { class: "slot", "data-slot": type, "data-asset": assetId },
    h("div", {}, h("h4", { tabindex: "-1" }, t().types[type]), h("p", { class: "quiet small" }, t().typeHints[type])),
    files.map(fileCard),
    h("div", {}, filePicker(files.length ? t().addMore : t().addFile, "application/pdf,image/png,image/jpeg,.pdf,.png,.jpg,.jpeg",
      (file) => act(t().uploading, () => request("POST", url(`/evidence?${query}`), file)), { label: `${t().types[type]}: ${t().addFile}` })));
}

function evidenceStep() {
  const tools = [...new Map(project.assets.map((asset) => [toolKey(asset.tool), asset.tool])).values()];
  const groups = tools.map((tool) => {
    const assets = project.assets.filter((asset) => toolKey(asset.tool) === toolKey(tool));
    const licence = project.commercial ? (LICENCE_FILES[toolKey(tool)] ?? []) : [];
    if (licence.length === 0) return null;
    return h("section", { class: "group" }, h("h3", {}, fill(t().forTool, { tool })),
      licence.includes("subscription") && slot("subscription", null, filesFor(assets[0], "subscription")),
      assets.map((asset) => [
        assets.length > 1 && h("p", {}, h("strong", {}, `${partName(asset)} ${asset.id.split("_")[1]}`)),
        licence.filter((type) => type !== "subscription").map((type) => slot(type, asset.id, filesFor(asset, type))),
      ]));
  }).filter(Boolean);
  const labels = ["youtube_ai_use", "tiktok_ai_label"].filter((type) => project.assets.some((asset) => neededFiles(asset).includes(type)));
  const all = [...groups, labels.length > 0 && h("section", { class: "group" }, h("h3", {}, t().forPlatforms), labels.map((type) => slot(type, null, project.evidence.filter((item) => item.type === type))))];
  if (project.assets.length === 0) return [h("p", {}, t().needParts), h("div", {}, button(t().next.parts, () => go("parts"), { class: "button primary" }))];
  return [
    all.some(Boolean) ? h("p", { class: "note warn" }, h("strong", {}, t().privacyTitle), t().privacyText) : h("p", {}, t().noneNeeded),
    all,
    h("div", {}, button(t().next.results, () => (check?.current ? go("results") : runCheck()), { class: "button primary" })),
  ];
}

// --- results ---

const ACTION_STEP = {
  replace_asset: "parts", answer_remix: "parts", answer_realistic: "parts", answer_main_focus: "parts", answer_person_type: "parts", review_likeness: "parts",
  answer_region: "setup", attach_subscription_document: "evidence", attach_download_record: "evidence", attach_generation_record: "evidence", confirm_plan: "evidence",
  resolve_conflict: "evidence", provide_time_and_zone: "evidence", set_youtube_ai_use: "evidence", set_tiktok_label: "evidence",
};
const ACTION_SLOT = {
  attach_subscription_document: "subscription", attach_download_record: "download_record", attach_generation_record: "generation_record",
  confirm_plan: "subscription", set_youtube_ai_use: "youtube_ai_use", set_tiktok_label: "tiktok_ai_label",
};
const MARK = { evidence_present: "●", evidence_missing: "✕", needs_review: "?" };
const runCheck = () => act(t().working, () => call("POST", "/checks"), () => { step = "results"; });

const action = (name, assetId) => {
  const target = ACTION_STEP[name];
  const open = () => {
    go(target);
    const slots = [...document.querySelectorAll(`[data-slot="${ACTION_SLOT[name]}"]`)];
    const heading = (slots.find((item) => item.dataset.asset === assetId) ?? slots[0])?.querySelector("h4");
    heading?.scrollIntoView();
    heading?.focus({ preventScroll: true });
  };
  return target ? h("button", { type: "button", class: "plain", onclick: open }, t().actions[name]) : h("span", {}, t().actions[name]);
};

function subject(finding) {
  const asset = project.assets.find((item) => item.id === finding.asset_id);
  return asset ? partName(asset) : t().kinds[finding.asset_id.split("_")[0]];
}

/** Says so when the page behind a rule could not be watched, instead of implying it is unchanged. */
const sourceNote = (url) => t().sourceStates[check.sources.find((source) => source.url === url)?.state];

const findingItem = (finding, how) =>
  h("li", { class: how ? "resolved" : finding.status },
    h("p", { class: "state" }, h("span", { "aria-hidden": "true" }, how ? "● " : `${MARK[finding.status]} `), `${how ? t().how[how] : t().status[finding.status]}: ${subject(finding)}`),
    h("p", { class: how ? "was" : null }, finding.message[lang]),
    !how && finding.next_actions.length > 0 && h("div", { class: "row" }, finding.next_actions.map((name) => action(name, finding.asset_id))),
    !how && finding.source_url && h("p", { class: "small quiet" }, h("a", { href: finding.source_url, target: "_blank", rel: "noreferrer" }, t().source), ` (${finding.rule_id}, ${fill(t().checkedOn, { date: finding.checked_at })})`,
      sourceNote(finding.source_url) && ` ${sourceNote(finding.source_url)}`));

const findingGroup = (title, items) => items.length > 0 && h("section", { class: "group" }, h("h3", {}, title), h("ul", { class: "findings" }, items));

function resultsStep() {
  if (project.assets.length === 0) return [h("p", {}, t().needParts), h("div", {}, button(t().next.parts, () => go("parts"), { class: "button primary" }))];
  if (!check) return [h("p", {}, t().noCheck), h("div", {}, button(busy ?? t().runCheck, runCheck, { class: "button primary" }))];
  const open = check.findings.filter((item) => item.status !== "evidence_present");
  const changes = check.comparison;
  return [
    h("div", { class: `verdict ${check.status}` }, h("p", { class: "state" }, t().status[check.status]), h("h3", {}, t().headline[check.status])),
    !check.current && h("div", { class: "note warn" }, h("p", {}, check.sources.some((source) => source.state === "changed") ? t().sourceChanged : t().outdated), button(busy ?? t().runAgain, runCheck, { class: "button primary" })),
    check.unconfirmed_evidence.length > 0 && h("p", { class: "note warn" }, fill(t().unconfirmed, { count: check.unconfirmed_evidence.length })),
    check.guidance_state === "pending" && h("p", { class: "first" }, t().guidanceWait),
    check.guidance && check.current && h("section", { class: "first" }, h("h3", {}, `${t().guidance}: ${subject(check.guidance)}`), h("p", {}, check.guidance.question),
      check.guidance.suggestion && h("p", {}, check.guidance.suggestion), check.guidance.action && action(check.guidance.action, check.guidance.asset_id)),
    changes
      ? [
          findingGroup(t().groups.new_problems, changes.new_problems.map((item) => findingItem(item.finding))),
          findingGroup(t().groups.resolved, changes.resolved.map((item) => findingItem(item.finding, item.how))),
          findingGroup(t().groups.unchanged, changes.unchanged.map((item) => findingItem(item))),
        ]
      : findingGroup(t().groups.open, open.map((item) => findingItem(item))),
    findingGroup(t().groups.present, check.findings.filter((item) => item.status === "evidence_present").map((item) => findingItem(item))),
    check.licence_not_checked.length > 0 && h("p", { class: "note" }, t().licenceSkipped),
    check.current && h("div", {}, button(t().next.package, () => go("package"), { class: "button primary" })),
  ];
}

// --- package ---

async function save(path, name) {
  const response = await request("GET", url(path));
  const link = h("a", { href: URL.createObjectURL(await response.blob()), download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

const download = (item) => save(`/packages/${item.id}/file`, `reelproof-${item.id.slice(4, 12)}.zip`);

const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

function captionSection() {
  const { captions } = project;
  const text = t().captions;
  const current = captions && !captions.stale ? captions : null;
  const make = () => act(t().working, () => call("POST", "/captions"));
  return h("section", { class: "group" }, h("h3", {}, text.title), h("p", { class: "quiet" }, text.intro),
    captions?.stale && h("p", { class: "note warn" }, text.stale),
    current?.state === "working" && h("p", { class: "note", role: "status" }, text.making),
    current?.state === "failed" && h("p", { class: "note warn" }, text.failed[current.error] ?? text.failed.other),
    (!current || current.state === "failed") && [h("p", { class: "small quiet" }, text.privacy), h("div", {}, button(text.make, make))],
    current?.state === "ready" && [
      h("p", { class: "note warn" }, text.unchecked),
      h("ul", { class: "items" }, current.tracks.map((track) => {
        const name = (format) => `${track.language}-${track.machine_translated ? "machine-translated" : "machine-transcribed"}.${format}`;
        return h("li", {},
          h("div", { class: "split" }, h("p", {}, h("strong", {}, text.languages[track.language]), `, ${track.machine_translated ? text.translated : text.transcribed}`),
            h("div", { class: "choices" }, ["srt", "vtt"].map((format) => button(format.toUpperCase(), () => act(t().working, () => save(`/captions/${track.language}.${format}`, name(format))), { "aria-label": `${text.languages[track.language]} ${format.toUpperCase()} ${text.get}` })))),
          h("details", {}, h("summary", {}, text.show), h("ol", { class: "cues", lang: track.language }, track.cues.map((cue) => h("li", {}, h("span", { class: "quiet" }, clock(cue.start)), " ", cue.text)))));
      })),
    ]);
}

function opinionForm() {
  const send = (event) => {
    event.preventDefault();
    const price = Number(opinion.price);
    act(t().working, () => call("POST", "/opinion", {
      would_pay: opinion.would_pay,
      ...(opinion.would_pay && opinion.price !== "" && price >= 0 ? { price, currency: lang === "ko" ? "KRW" : "USD" } : {}),
    }), () => say(t().opinion.thanks));
  };
  return h("form", { class: "group", onsubmit: send },
    h("h3", {}, t().opinion.title), h("p", { class: "quiet" }, t().opinion.text),
    yesNo(t().opinion.question, null, opinion.would_pay, (value) => { opinion.would_pay = value; render(); }, false),
    opinion.would_pay && field(t().opinion.price, t().opinion.priceHint, (props) => h("input", { ...props, type: "number", min: "0", max: "10000000", step: lang === "ko" ? "100" : "0.5", inputmode: "decimal", value: opinion.price, oninput: (event) => { opinion.price = event.target.value; } })),
    h("div", {}, h("button", { type: "submit", class: "button", disabled: Boolean(busy) || opinion.would_pay === null }, t().opinion.send)));
}

function packageStep() {
  const ready = project.packages.filter((item) => item.state === "ready").reverse();
  const usable = check?.current && project.video;
  const confirmed = project.evidence.filter((item) => item.state === "confirmed");
  const needsAccept = check && check.status !== "evidence_present";
  const captionsReady = project.captions?.state === "ready" && !project.captions.stale;
  const approve = (event) => {
    event.preventDefault();
    act(t().working, async () => {
      const { id } = await call("POST", "/packages", { check_id: check.id });
      await call("POST", `/packages/${id}/approve`, { evidence_ids: confirmed.filter((item) => chosen.has(item.id)).map((item) => item.id), accept_open_items: acceptOpen, include_captions: includeCaptions && captionsReady });
    }, () => { acceptOpen = false; });
  };
  return [
    ready.length > 0 && h("section", { class: "group" }, h("h3", {}, t().packages), h("ul", { class: "items" }, ready.map((item) => h("li", {},
      h("div", { class: "split" }, h("p", {}, h("strong", {}, fill(t().approvedAt, { date: moment(item.approved_at) })), `, ${t().status[item.status]}, ${megabytes(item.size)}`),
        button(t().download, () => act(t().working, () => download(item)), { class: `button ${item.stale ? "" : "primary"}` })),
      item.stale && h("p", { class: "note warn" }, t().stale))))),
    !project.video && h("div", { class: "note warn" }, h("p", {}, t().needVideo), button(t().chooseVideo, () => go("setup"))),
    project.video && !check?.current && h("div", { class: "note warn" }, h("p", {}, t().needCheck), project.assets.length > 0 ? button(busy ?? (check ? t().runAgain : t().runCheck), runCheck) : button(t().next.parts, () => go("parts"))),
    usable && h("form", { onsubmit: approve, class: ready.length > 0 ? "group" : null },
      project.packages.some((item) => item.state === "awaiting_approval" && !item.stale) && h("p", { class: "note" }, t().waitingApproval),
      h("div", { class: `verdict ${check.status}` }, h("p", { class: "state" }, t().status[check.status]), h("p", {}, t().headline[check.status])),
      h("fieldset", {}, h("legend", {}, t().chooseEvidence, h("span", { class: "hint" }, t().chooseEvidenceHint)),
        confirmed.length === 0 ? h("p", {}, t().noEvidence) : confirmed.map((item) => {
          const asset = project.assets.find((candidate) => candidate.id === item.asset_id);
          return h("label", { class: "tick" }, h("input", { type: "checkbox", id: `pick-${item.id}`, checked: chosen.has(item.id), onchange: (event) => { if (event.target.checked) chosen.add(item.id); else chosen.delete(item.id); } }),
            h("span", {}, t().types[item.type], `: ${asset ? partName(asset) : (item.confirmed.tool ?? megabytes(item.size))}`));
        })),
      captionsReady && h("label", { class: "tick" }, h("input", { type: "checkbox", id: "pick-captions", checked: includeCaptions, onchange: (event) => { includeCaptions = event.target.checked; } }), h("span", {}, t().captions.include)),
      needsAccept && h("label", { class: "tick" }, h("input", { type: "checkbox", id: "accept-open", required: true, checked: acceptOpen, onchange: (event) => { acceptOpen = event.target.checked; } }), h("span", {}, t().acceptOpen)),
      h("div", {}, submit(t().approve))),
    project.video && captionSection(),
    ready.length > 0 && !project.opinion_given && opinionForm(),
    h("details", {}, h("summary", {}, t().verifyTitle), h("p", {}, t().verifyText), h("a", { href: "/v1/signing-key", download: "reelproof-public-key.pem" }, t().publicKey)),
  ];
}

// --- page ---

const STEPS = {
  setup: [setupStep, () => t().startTitle, () => null],
  parts: [partsStep, () => t().partsTitle, () => t().partsText],
  evidence: [evidenceStep, () => t().evidenceTitle, () => t().evidenceText],
  results: [resultsStep, () => t().steps.results, () => null],
  package: [packageStep, () => t().packageTitle, () => t().packageText],
};

function projectPage() {
  const [body, title, text] = STEPS[step];
  return [
    h("h1", {}, project.title),
    h("div", { class: "note link-note" }, h("p", {}, fill(t().keepLink, { date: day(project.expires_at) })),
      button(t().copyLink, async () => { await navigator.clipboard.writeText(location.href); say(t().copied); })),
    timeline(),
    h("nav", { "aria-label": t().stepsLabel }, h("ol", { class: "steps" }, Object.keys(STEPS).map((name) =>
      h("li", {}, h("button", { type: "button", "aria-current": name === step ? "step" : null, onclick: () => go(name) }, t().steps[name]))))),
    h("section", { class: "sheet", "aria-busy": busy ? "true" : null }, h("header", {}, h("h2", { id: "step-title", tabindex: "-1" }, title()), text() && h("p", { class: "quiet" }, text())), problem(), body()),
    h("div", { class: "foot" }, h("button", { type: "button", class: "plain", disabled: Boolean(busy), onclick: () => ask(t().deleteProjectConfirm, t().deleteNow, removeProject) }, t().deleteProject)),
  ];
}

const removeProject = () =>
  act(t().working, async () => {
    await call("DELETE", "");
    access = project = check = null;
    history.replaceState(null, "", "/");
    say(t().deleted);
  });

async function setLanguage(next) {
  lang = next;
  try {
    localStorage.setItem("lang", next);
  } catch {
    // Private windows may refuse storage. The choice then lasts until the page closes.
  }
  if (project) await act(t().working, () => call("PATCH", "", { locale: next }));
  else render();
}

function render() {
  const focused = document.activeElement?.id;
  fieldCount = 0;
  document.documentElement.lang = lang;
  document.title = project ? `${project.title} | ReelProof` : "ReelProof";
  const content = lost
    ? h("section", { class: "sheet" }, h("h1", {}, t().lostTitle), h("p", {}, t().lostText), h("div", {}, h("a", { class: "button primary", href: "/" }, t().home)))
    : isPrivacyPage ? privacyPage()
    : access ? (project ? projectPage() : error ? problem() : h("p", {}, t().working)) : landing();
  document.getElementById("app").replaceChildren(
    h("a", { class: "skip", href: "#main", onclick: (event) => { event.preventDefault(); document.getElementById("main").focus(); } }, t().skip),
    h("header", { class: "top" }, h("a", { class: "brand", href: "/" }, "ReelProof"),
      h("div", { class: "langs", role: "group", "aria-label": t().language }, [["ko", "한국어"], ["en", "English"]].map(([key, name]) =>
        h("button", { type: "button", id: `lang-${key}`, lang: key, "aria-pressed": String(key === lang), onclick: () => key !== lang && setLanguage(key) }, name)))),
    h("main", { id: "main", tabindex: "-1" }, content),
    h("footer", { class: "bottom" }, h("a", { href: "/privacy", "aria-current": isPrivacyPage ? "page" : null }, t().privacy.title)));
  if (focused && focused !== "problem") document.getElementById(focused)?.focus({ preventScroll: true });
  if (project) void poll();
}

render();
if (access) {
  try {
    await refresh();
    if (project.locale !== lang) lang = project.locale;
    step = project.assets.length === 0 ? "parts" : check?.current ? "results" : "evidence";
  } catch (problem) {
    error = problem.code ?? "other";
  }
  render();
}
