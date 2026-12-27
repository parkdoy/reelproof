// Runs inside the Sprite: a real MCP client, the real service and model, and a change to the SAMPLE terms.
// Usage: node scripts/e2e-mcp.mjs
import { execFileSync, spawnSync } from "node:child_process";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { samplePdf } from "./lib/sample-pdf.mjs";

const base = "http://127.0.0.1:8080";
const dataDir = "/home/sprite/reelproof-data";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failed = false;
const expect = (label, actual, wanted) => {
  const ok = JSON.stringify(actual) === JSON.stringify(wanted);
  if (!ok) failed = true;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}: ${JSON.stringify(actual)}${ok ? "" : ` (wanted ${JSON.stringify(wanted)})`}`);
};
const monitor = (change) => spawnSync("node", ["--no-warnings", "dist/monitor-cli.js", "--sample", change], { env: { ...process.env, DATA_DIR: dataDir }, encoding: "utf8" });

const client = new Client({ name: "sample-agent", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
const use = async (name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  const data = JSON.parse(result.content[0].text);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return data;
};
expect("tools", (await client.listTools()).tools.length, 8);
expect("SAMPLE page as reviewed", monitor("restore").status, 0);

const project = await use("create_project", { title: "SAMPLE MCP e2e", commercial: true, platforms: [], region: "other", locale: "ko" });
const key = { project_id: project.id, token: project.token };
const reviewToken = project.review_url.split("#")[1];
expect("review_url returned", /^https:\/\/\S+\/review\/prj_[a-f0-9]{32}#rpr_/.test(project.review_url), true);
// What a person does in the browser. The agent has no tool for it.
const person = async (path, body) =>
  (await fetch(`${base}/v1/projects/${project.id}${path}`, {
    method: body ? "POST" : "DELETE", headers: { authorization: `Bearer ${reviewToken}`, ...(body && { "content-type": "application/json" }) }, body: body && JSON.stringify(body),
  }));

try {
  const mp4 = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=320x180:r=10", "-t", "3", "-pix_fmt", "yuv420p", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "-"]);
  const { method, url, headers } = project.video_upload;
  expect("video accepted", (await fetch(base + new URL(url).pathname, { method, headers, body: mp4 })).status, 200);
  const song = await use("add_asset", { ...key, kind: "music", tool: "SAMPLE Music" });
  const added = await use("add_evidence", {
    ...key, type: "generation_record", asset_id: song.id,
    data_base64: samplePdf(["SAMPLE - NOT A REAL RECORD", "Tool: SAMPLE Music", "Song: Winter Ad", "Created: Oct 10, 2026"]).toString("base64"),
  });
  let evidence;
  do {
    await sleep(500);
    evidence = (await use("get_result", key)).project.evidence.find((item) => item.id === added.id);
  } while (evidence.state === "extracting");
  expect("record read by the model", [evidence.extracted?.tool, evidence.extracted?.generated_at], ["SAMPLE Music", "2026-10-10"]);
  expect("not counted before a person confirms", (await use("run_check", key)).status, "evidence_missing");
  await person(`/evidence/${added.id}/confirm`, { values: evidence.extracted });

  const check = await use("run_check", key);
  expect("counted after", [check.status, check.sources.map((item) => item.state)], ["evidence_present", ["unchanged"]]);
  const pkg = await use("request_package", { ...key, check_id: check.id });
  expect("package waits for a person", pkg.state, "awaiting_approval");
  expect("person approves", (await person(`/packages/${pkg.id}/approve`, { evidence_ids: [added.id] })).status, 200);

  const run = monitor("change");
  expect("SAMPLE terms changed", [run.status, run.stdout.includes('"state":"changed"')], [0, true]);
  const after = await use("get_result", key);
  expect("old result now needs review", [after.check.status, after.check.current, after.check.findings[0].reason_code], ["needs_review", false, "source_changed"]);
  expect("old package marked out of date", after.project.packages.map((item) => item.stale), [true]);
  expect("real companies untouched", (await use("list_rules")).sources.filter((item) => item.state === "changed").map((item) => item.name), ["SAMPLE Music terms (not a real company)"]);
} finally {
  expect("SAMPLE terms restored", monitor("restore").status, 0);
  expect("deleted", (await person("")).status, 204);
  await client.close();
}
console.log(failed ? "E2E FAILED" : "E2E PASSED");
process.exit(failed ? 1 : 0);
