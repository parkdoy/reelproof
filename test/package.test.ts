import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, test } from "vitest";
import { showDate } from "../src/report.js";
import { openSigner } from "../src/signing.js";
import { writeZip } from "../src/zip.js";
// @ts-expect-error a plain script without types, so recipients can run it with nothing but Node.js
import { verifyPackage } from "../scripts/verify-package.mjs";
import { blank, Client, FakeModel, start, tempDir } from "./helpers.js";

const mp4 = (fill = 0) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(64, fill)]);
const PDF = Buffer.from("%PDF-1.4 SAMPLE receipt");
const song = { kind: "music", tool: "Suno", plan: "Pro", remix: "none" };

let app: FastifyInstance;
let model: FakeModel;
let dataDir: string;
beforeEach(() => {
  dataDir = tempDir();
  model = new FakeModel();
  app = start({ model, dataDir });
});
afterEach(() => app.close());

/** A checked project with one confirmed receipt and nothing else, so the status is evidence_missing. */
async function prepare(settings: object = {}) {
  const client = await Client.create(app, settings);
  await client.file("PUT", "/video", mp4(), "video/mp4");
  await client.call("POST", "/assets", song);
  model.extract = () => ({ ...blank, tool: "Suno", plan: "Pro", period_start: "2026-10-05", period_end: "2026-11-05" });
  const receipt = await client.evidence("type=subscription", PDF);
  await client.confirm(receipt.id, receipt.extracted, { utc_offset: "+09:00" });
  return { client, receipt, check: await client.check() };
}
const ask = async (client: Client, checkId: string) => client.call("POST", "/packages", { check_id: checkId });
const approve = (client: Client, id: string, body: object, token = client.reviewToken) => client.call("POST", `/packages/${id}/approve`, body, token);

async function issue(settings: object = {}, include = true) {
  const { client, receipt, check } = await prepare(settings);
  const { id } = (await ask(client, check.id)).json();
  const approved = await approve(client, id, { evidence_ids: include ? [receipt.id] : [], accept_open_items: true });
  expect(approved.statusCode).toBe(200);
  const zip = (await client.call("GET", `/packages/${id}/file`)).rawPayload;
  const key = (await app.inject("/v1/signing-key")).body;
  return { client, receipt, check, id, zip, key, approved: approved.json() };
}

/** Reads our own uncompressed ZIP. */
function unzip(zip: Buffer) {
  const files: { path: string; data: Buffer }[] = [];
  for (let at = 0; zip.readUInt32LE(at) === 0x04034b50; ) {
    const size = zip.readUInt32LE(at + 18);
    const start = at + 30 + zip.readUInt16LE(at + 26);
    files.push({ path: zip.toString("latin1", at + 30, start), data: Buffer.from(zip.subarray(start, start + size)) });
    at = start + size;
  }
  return files;
}
const rebuild = (zip: Buffer, change: (files: { path: string; data: Buffer }[]) => void) => {
  const files = unzip(zip);
  change(files);
  return writeZip(files, new Date("2026-12-27T00:00:00Z"));
};

test("a package holds the report, a signed manifest and the chosen files", async () => {
  const { zip, key, receipt, check, approved } = await issue();
  expect(verifyPackage(zip, key)).toEqual([]);
  const files = new Map(unzip(zip).map((file) => [file.path, file.data]));
  expect([...files.keys()]).toEqual(["report.html", "manifest.json", "manifest.sig", "evidence/01-subscription.pdf"]);
  expect(files.get("evidence/01-subscription.pdf")).toEqual(PDF);
  expect(approved.sha256).toBe(createHash("sha256").update(zip).digest("hex"));

  const manifest = JSON.parse(files.get("manifest.json")!.toString());
  expect(manifest).toMatchObject({ status: "evidence_missing", rule_set_version: check.rule_set_version, findings: check.findings, video: { sha256: createHash("sha256").update(mp4()).digest("hex") } });
  expect(manifest.evidence).toEqual([{ type: "subscription", asset_id: null, level: "document", sha256: receipt.sha256, file: "evidence/01-subscription.pdf", values: expect.objectContaining({ plan: "Pro" }) }]);
});

test("a file that was not chosen is described but not included", async () => {
  const { zip, key } = await issue({}, false);
  expect(verifyPackage(zip, key)).toEqual([]);
  expect(unzip(zip).map((file) => file.path)).toEqual(["report.html", "manifest.json", "manifest.sig"]);
  expect(zip.includes(PDF)).toBe(false);
  expect(JSON.parse(unzip(zip)[1]!.data.toString()).evidence[0].file).toBeNull();
});

test("changing, removing or adding any file makes verification fail", async () => {
  const { zip, key } = await issue();
  // Rebuilding without a change still verifies, so the failures below come from the changes.
  expect(verifyPackage(rebuild(zip, () => {}), key)).toEqual([]);
  for (const { path } of unzip(zip)) {
    const changed = rebuild(zip, (files) => { const { data } = files.find((file) => file.path === path)!; data[5]! ^= 1; });
    expect([path, verifyPackage(changed, key).length]).not.toEqual([path, 0]);
    const removed = rebuild(zip, (files) => { files.splice(files.findIndex((file) => file.path === path), 1); });
    expect([path, verifyPackage(removed, key).length]).not.toEqual([path, 0]);
  }
  expect(verifyPackage(rebuild(zip, (files) => files.push({ path: "extra.txt", data: Buffer.from("x") })), key)).toEqual(["extra.txt was added"]);
  // Two files with one name, or bytes outside every file, could show a reader something we did not sign.
  expect(verifyPackage(rebuild(zip, (files) => files.push({ path: "report.html", data: Buffer.from("x") })), key)).not.toEqual([]);
  expect(verifyPackage(Buffer.concat([zip, Buffer.from("x")]), key)).not.toEqual([]);
  expect(verifyPackage(Buffer.concat([Buffer.from("x"), zip]), key)).not.toEqual([]);
  expect(verifyPackage(Buffer.from("nonsense"), key)).not.toEqual([]);
});

test("a package signed with someone else's key fails", async () => {
  const { zip, key } = await issue();
  const forger = openSigner(tempDir());
  const forged = rebuild(zip, (files) => {
    const manifest = files.find((file) => file.path === "manifest.json")!;
    manifest.data = Buffer.from(manifest.data.toString().replace('"evidence_missing"', '"evidence_present"'));
    files.find((file) => file.path === "manifest.sig")!.data = Buffer.from(forger.sign(manifest.data).toString("base64"));
  });
  expect(verifyPackage(forged, forger.publicKeyPem)).toEqual([]);
  expect(verifyPackage(forged, key)).toEqual(["the signature does not match manifest.json"]);
});

test("the verification script reports the result with its exit code", async () => {
  const { zip, key } = await issue();
  const dir = tempDir();
  writeFileSync(join(dir, "good.zip"), zip);
  writeFileSync(join(dir, "bad.zip"), rebuild(zip, (files) => { files[0]!.data = Buffer.from("new report"); }));
  writeFileSync(join(dir, "key.pem"), key);
  const run = (name: string) => spawnSync(process.execPath, ["scripts/verify-package.mjs", join(dir, name), join(dir, "key.pem")], { encoding: "utf8" });
  expect(run("good.zip")).toMatchObject({ status: 0, stdout: expect.stringContaining("OK") });
  expect(run("bad.zip")).toMatchObject({ status: 1, stderr: expect.stringContaining("report.html has changed") });
});

test("the signing key survives a restart and never leaves the server", async () => {
  const { zip, key } = await issue();
  await app.close();
  app = start({ model, dataDir });
  expect((await app.inject("/v1/signing-key")).body).toBe(key);
  expect(key).toContain("PUBLIC KEY");
  const secret = readFileSync(join(dataDir, "signing-key.pem"), "utf8").split("\n")[1]!;
  expect(zip.includes(secret)).toBe(false);
});

test("only the review link can approve or open original files", async () => {
  const { client, receipt, check } = await prepare();
  const { id, state } = (await ask(client, check.id)).json();
  expect(state).toBe("awaiting_approval");
  expect((await ask(client, check.id)).json().id).toBe(id);
  expect((await client.call("GET", `/packages/${id}/file`)).json().error.code).toBe("not_approved");
  expect((await approve(client, id, { evidence_ids: [], accept_open_items: true }, client.token)).json().error.code).toBe("human_review_required");
  expect((await client.call("GET", `/evidence/${receipt.id}/file`)).statusCode).toBe(403);

  const file = await client.call("GET", `/evidence/${receipt.id}/file`, undefined, client.reviewToken);
  expect(file.rawPayload).toEqual(PDF);
  expect(file.headers).toMatchObject({ "content-security-policy": "sandbox; default-src 'none'", "x-content-type-options": "nosniff", "cache-control": "no-store" });
});

test("approval needs open items accepted, confirmed files and an up-to-date check", async () => {
  const { client, check } = await prepare();
  const { id } = (await ask(client, check.id)).json();
  const code = async (body: object) => (await approve(client, id, body)).json().error?.code;
  expect(await code({ evidence_ids: [] })).toBe("open_items");
  const unconfirmed = await client.evidence("type=subscription");
  expect(await code({ evidence_ids: [unconfirmed.id], accept_open_items: true })).toBe("unknown_evidence");

  await client.call("PATCH", "/assets/music_1", { remix: "other_creator" });
  expect(await code({ evidence_ids: [], accept_open_items: true })).toBe("check_outdated");
  expect((await ask(client, check.id)).json().error.code).toBe("check_outdated");
  await client.call("PATCH", "/assets/music_1", { remix: "none" });
  expect(await code({ evidence_ids: [], accept_open_items: true })).toBeUndefined();
  expect(await code({ evidence_ids: [], accept_open_items: true })).toBe("already_approved");
});

test("a package needs a video, and goes stale when the video or answers change", async () => {
  const bare = await Client.create(app);
  await bare.call("POST", "/assets", song);
  expect((await ask(bare, (await bare.check()).id)).json().error.code).toBe("no_video");

  const { client, id } = await issue();
  const stale = async () => (await client.call("GET", `/packages/${id}`)).json().stale;
  expect(await stale()).toBe(false);
  await client.file("PUT", "/video", mp4(1), "video/mp4");
  expect(await stale()).toBe(true);
  await client.file("PUT", "/video", mp4(), "video/mp4");
  await client.call("PATCH", "", { region: "uk" });
  expect(await stale()).toBe(true);
});

test("the report escapes text and makes no promise", async () => {
  const report = async (settings: object) => unzip((await issue(settings)).zip)[0]!.data.toString();
  const ko = await report({ title: '<script>alert(1)</script> "SAMPLE"', locale: "ko" });
  expect(ko).not.toContain("<script");
  expect(ko).toContain("&lt;script&gt;");
  expect(ko).toContain("근거 없음");
  const en = await report({ locale: "en" });
  expect(en).toContain("Evidence missing");
  for (const text of [ko, en]) expect(text).not.toMatch(/합법|안전|보장|guarantee|is legal\b|approved by/i);
});

test("the report shows dates people can read", () => {
  expect(["2026-10-05", "2026-10-05+09:00", "2026-10-05T10:20:00-05:00", "2026-12-27T09:28:05.222Z", "Suno"].map(showDate)).toEqual([
    "2026-10-05", "2026-10-05 (UTC+09:00)", "2026-10-05 10:20 (UTC-05:00)", "2026-12-27 09:28 (UTC)", "Suno",
  ]);
});

test("deleting a project deletes its packages", async () => {
  const { client } = await issue();
  const names = () => readdirSync(dataDir, { recursive: true }).map(String).filter((name) => name.endsWith(".zip"));
  expect(names()).toHaveLength(1);
  await client.call("DELETE", "");
  expect(names()).toEqual([]);
});
