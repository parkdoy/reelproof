import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, test } from "vitest";
import { OPERATIONS } from "../src/docs.js";
import { blank, Client, FakeModel, start, until } from "./helpers.js";

const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(64)]);
const pdf = Buffer.from("%PDF-1.4 SAMPLE");

let app: FastifyInstance;
let model: FakeModel;
let mcp: McpClient;

async function connect(mode: "auto" | "legacy" = "auto") {
  const client = new McpClient({ name: "test", version: "1.0.0" }, mode === "auto" ? { versionNegotiation: { mode: "auto" } } : {});
  const transport = new StreamableHTTPClientTransport(new URL("https://example.test/mcp"), {
    fetch: async (url, init) => {
      const response = await app.inject({
        method: (init?.method ?? "GET") as "GET", url: new URL(url).pathname,
        headers: Object.fromEntries(new Headers(init?.headers)), ...(init?.body ? { payload: init.body as string } : {}),
      });
      const empty = [202, 204].includes(response.statusCode);
      return new Response(empty ? null : response.body, { status: response.statusCode, headers: response.headers as Record<string, string> });
    },
  });
  await client.connect(transport);
  return client;
}

const use = async (name: string, args: object = {}, client = mcp) => {
  const result = (await client.callTool({ name, arguments: args as Record<string, unknown> })) as any;
  const text = result.content[0].text as string;
  return { failed: result.isError === true, text, data: text.startsWith("{") ? JSON.parse(text) : null };
};

beforeEach(async () => {
  model = new FakeModel();
  app = start({ model });
  await app.ready();
  mcp = await connect();
});
afterEach(async () => {
  await mcp.close();
  await app.close();
});

const settings = { title: "SAMPLE ad", commercial: true, platforms: [], region: "other" };

test("the planned tools, and none that confirms or approves", async () => {
  const { tools } = await mcp.listTools();
  expect(tools.map((tool) => tool.name).sort()).toEqual(["add_asset", "add_evidence", "create_project", "get_result", "list_rules", "make_captions", "request_package", "run_check"]);
  expect(mcp.getInstructions()).toContain("review_url");
});

test("an agent does its part, and a person does the rest", async () => {
  const { data: project } = await use("create_project", settings);
  expect(project.review_url).toMatch(/^https:\/\/example\.test\/review\/prj_[a-f0-9]{32}#rpr_/);
  const key = { project_id: project.id, token: project.token };
  const person = new Client(app, project.id, project.token, project.review_url.split("#")[1]);

  const { method, url, headers } = project.video_upload;
  expect((await app.inject({ method, url: new URL(url).pathname, headers, payload: mp4 })).statusCode).toBe(200);

  const { data: asset } = await use("add_asset", { ...key, kind: "voice", tool: "ElevenLabs", plan: "Creator" });
  expect(asset.id).toBe("voice_1");

  model.extract = () => ({ ...blank, tool: "ElevenLabs", plan: "Creator", period_start: "2026-10-01", period_end: "2026-11-01" });
  const { data: receipt } = await use("add_evidence", { ...key, type: "subscription", data_base64: pdf.toString("base64") });
  const first = await person.settled(receipt.id);
  // A larger file goes through the returned upload request.
  model.extract = () => ({ ...blank, tool: "ElevenLabs", generated_at: "2026-10-10" });
  const { data: larger } = await use("add_evidence", { ...key, type: "generation_record", asset_id: asset.id });
  const target = new URL(larger.upload.url);
  const sent = await app.inject({ method: larger.upload.method, url: target.pathname + target.search, headers: larger.upload.headers, payload: pdf });
  expect(sent.statusCode).toBe(202);

  const files = [first, await person.settled(sent.json().id)];
  expect((await use("run_check", key)).data).toMatchObject({ status: "evidence_missing", unconfirmed_evidence: files.map((item) => item.id) });
  for (const item of files) expect((await person.confirm(item.id, item.extracted, { utc_offset: "+00:00" })).statusCode).toBe(200);

  const { data: check } = await use("run_check", key);
  expect(check.findings.map((item: any) => item.reason_code)).toEqual(["documents_match"]);
  expect(check).toMatchObject({ status: "evidence_present", current: true, unconfirmed_evidence: [] });
  expect((await use("get_result", key)).data).toMatchObject({ project: { id: project.id }, check: { id: check.id } });
  expect((await use("request_package", { ...key, check_id: check.id })).data).toMatchObject({ state: "awaiting_approval" });
});

test("guidance arrives in get_result", async () => {
  const { data: project } = await use("create_project", settings);
  const key = { project_id: project.id, token: project.token };
  model.advise = () => ({ problem: 0, question: "Do you have the receipt?", suggestion: "You can add it as a PDF.", action: "attach_subscription_document" });
  await use("add_asset", { ...key, kind: "music", tool: "Suno", remix: "none" });
  await use("run_check", key);
  const check = await until(async () => {
    const { data } = await use("get_result", key);
    return data.check.guidance_state === "pending" ? undefined : data.check;
  });
  expect(check.guidance).toMatchObject({ rule_id: "SUNO-02", source: "model" });
});

test("wrong, missing and review tokens are refused", async () => {
  const { data: mine } = await use("create_project", settings);
  const { data: other } = await use("create_project", settings);
  for (const name of ["add_asset", "add_evidence", "run_check", "get_result", "request_package"]) {
    const more = { add_asset: { kind: "music", tool: "Suno" }, add_evidence: { type: "subscription" }, request_package: { check_id: "chk_x" } }[name] ?? {};
    const wrong = await use(name, { project_id: mine.id, token: other.token, ...more });
    expect([name, wrong.failed, wrong.data.error.code]).toEqual([name, true, "project_not_found"]);
    const review = await use(name, { project_id: mine.id, token: mine.review_url.split("#")[1], ...more });
    expect([name, review.failed, review.data.error.code]).toEqual([name, true, "agent_token_required"]);
    expect((await use(name, { project_id: mine.id, ...more })).failed).toBe(true);
  }
});

test("bad input and inline files over 3 MiB get a clear error", async () => {
  expect((await use("create_project", { ...settings, platforms: ["vimeo"] })).failed).toBe(true);
  const { data: project } = await use("create_project", settings);
  const key = { project_id: project.id, token: project.token };
  const large = Buffer.concat([pdf, Buffer.alloc(3 * 1024 * 1024)]).toString("base64");
  expect((await use("add_evidence", { ...key, type: "subscription", data_base64: large })).data.error.code).toBe("file_too_large");
  expect((await use("add_evidence", { ...key, type: "download_record" })).failed).toBe(false);
  expect((await use("add_evidence", { ...key, type: "download_record", data_base64: pdf.toString("base64") })).data.error.code).toBe("asset_required");
});

test("clients on the 2025 protocol still work", async () => {
  const old = await connect("legacy");
  expect((await old.listTools()).tools).toHaveLength(8);
  expect((await use("list_rules", {}, old)).data.sources.length).toBeGreaterThan(5);
  await old.close();
});

test("a page from another site cannot call it, and other methods are refused", async () => {
  const call = (headers: object, method: "POST" | "GET" = "POST") =>
    app.inject({ method, url: "/mcp", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, ...(method === "POST" ? { payload: "{}" } : {}) });
  expect((await call({ origin: "https://evil.test" })).statusCode).toBe(403);
  expect((await call({}, "GET")).statusCode).toBe(405);
  expect((await call({})).statusCode).toBe(400);
  // The larger limit and raw parser stay on this one address.
  expect((await app.inject({ method: "POST", url: "/v1/projects", payload: settings })).statusCode).toBe(201);
});

test("the OpenAPI document lists exactly the routes that exist", async () => {
  const real = new Set<string>();
  const other = start({ model, onRoute: (method, url) => { if (url.startsWith("/v1/") && method !== "HEAD") real.add(`${method} ${url.replace(/:(\w+)/g, "{$1}")}`); } });
  await other.ready();
  await other.close();
  expect(Object.keys(OPERATIONS).sort()).toEqual([...real].sort());

  const document = (await app.inject("/openapi.json")).json();
  expect(document.openapi).toBe("3.1.0");
  expect(document.paths["/v1/projects"].post.requestBody.content["application/json"].schema.properties.title).toMatchObject({ type: "string" });
  expect(document.paths["/v1/projects/{id}/evidence"].post.parameters.map((item: any) => [item.name, item.required])).toEqual([["id", true], ["type", true], ["asset_id", false]]);
  const text = (await app.inject("/llms.txt")).body;
  expect(text).toContain("https://example.test/mcp");
  expect(text).not.toMatch(/guarantee|\bsafe\b/i);
});
