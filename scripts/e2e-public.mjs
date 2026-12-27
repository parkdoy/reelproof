// Runs anywhere: an agent and a person use the public address without any Fly sign-in, with SAMPLE files only.
// Usage: node scripts/e2e-public.mjs <service address> <video.mp4>
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { samplePdf } from "./lib/sample-pdf.mjs";

const [base, video] = process.argv.slice(2);
if (!base || !video) throw new Error("Usage: node scripts/e2e-public.mjs <service address> <video.mp4>");
let failed = false;
const expect = (label, actual, wanted) => {
  const ok = JSON.stringify(actual) === JSON.stringify(wanted);
  if (!ok) failed = true;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}: ${JSON.stringify(actual)}${ok ? "" : ` (wanted ${JSON.stringify(wanted)})`}`);
};
for (const path of ["/", "/privacy", "/llms.txt", "/openapi.json"]) expect(path, (await fetch(base + path, { redirect: "manual" })).status, 200);

const client = new Client({ name: "sample-agent", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
const use = async (name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return JSON.parse(result.content[0].text);
};
const project = await use("create_project", { title: "SAMPLE public e2e", commercial: true, platforms: [], region: "other", locale: "ko" });
const key = { project_id: project.id, token: project.token };
const reviewToken = project.review_url.split("#")[1];
const call = (method, path, token, body) =>
  fetch(`${base}/v1/projects/${project.id}${path}`, {
    method, headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { "content-type": "application/json" }) }, body: body && JSON.stringify(body),
  });
const folder = mkdtempSync(join(tmpdir(), "rp-public-"));

try {
  expect("links use this address", [project.review_url, project.video_upload.url].map((url) => new URL(url).origin), [base, base]);
  expect("closed without a token", (await call("GET", "")).status, 401);
  const { method, url, headers } = project.video_upload;
  expect("video accepted", (await fetch(base + new URL(url).pathname, { method, headers, body: readFileSync(video) })).status, 200);
  const clip = await use("add_asset", { ...key, kind: "video", tool: "Runway" });
  const added = await use("add_evidence", {
    ...key, type: "generation_record", asset_id: clip.id,
    data_base64: samplePdf(["SAMPLE - NOT A REAL RECORD", "Tool: Runway", "Clip: Winter Ad", "Created: Oct 10, 2026"]).toString("base64"),
  });
  let evidence;
  for (let i = 0; i < 60; i++) {
    evidence = (await use("get_result", key)).project.evidence.find((item) => item.id === added.id);
    if (evidence.state !== "extracting") break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  expect("record read by the model", [evidence.extracted?.tool, evidence.extracted?.generated_at], ["Runway", "2026-10-10"]);
  const confirm = (token) => call("POST", `/evidence/${added.id}/confirm`, token, { values: evidence.extracted });
  expect("agent cannot confirm", (await confirm(project.token)).status, 403);
  expect("person confirms", (await confirm(reviewToken)).status, 200);
  const check = await use("run_check", key);
  expect("check", check.status, "evidence_present");
  const pkg = await use("request_package", { ...key, check_id: check.id });
  const approve = (token) => call("POST", `/packages/${pkg.id}/approve`, token, { evidence_ids: [added.id] });
  expect("agent cannot approve", (await approve(project.token)).status, 403);
  expect("person approves", (await approve(reviewToken)).status, 200);
  const zip = await call("GET", `/packages/${pkg.id}/file`, reviewToken);
  writeFileSync(join(folder, "package.zip"), Buffer.from(await zip.arrayBuffer()));
  writeFileSync(join(folder, "key.pem"), await (await fetch(`${base}/v1/signing-key`)).text());
  const verified = spawnSync(process.execPath, [new URL("verify-package.mjs", import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/, ""), join(folder, "package.zip"), join(folder, "key.pem")], { encoding: "utf8" });
  expect("ZIP downloaded and signature checked", [zip.status, verified.status], [200, 0]);
} finally {
  rmSync(folder, { recursive: true });
  expect("deleted", (await call("DELETE", "", project.token)).status, 204);
  expect("gone", (await call("GET", "", reviewToken)).status, 404);
  await client.close();
}
console.log(failed ? "E2E FAILED" : "E2E PASSED");
process.exit(failed ? 1 : 0);
