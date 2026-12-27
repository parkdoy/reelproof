import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { openDb } from "../src/db.js";
import { visitorOf } from "../src/usage.js";
import { blank, Client, FakeModel, start, tempDir } from "./helpers.js";

const settings = { title: "Winter ad", commercial: true, platforms: [], region: "other" };
const day = 24 * 60 * 60 * 1000;
const noon = Date.UTC(2026, 11, 31, 12);

let app: FastifyInstance;
let model: FakeModel;
let dataDir: string;
let now: number;
const run = (options: object = {}) => (app = start({ model, dataDir, now: () => now, addressHeader: "x-test-ip", ...options }));
beforeEach(() => {
  model = new FakeModel();
  dataDir = tempDir();
  now = noon;
});
afterEach(() => app?.close());

const create = (address: string | null, body: object = settings) =>
  app.inject({ method: "POST", url: "/v1/projects", payload: body, headers: { "x-sprite-id": "s", ...(address === null ? {} : { "x-test-ip": address }) } });
const numbers = () => {
  const db = new DatabaseSync(join(dataDir, "reelproof.db"), { readOnly: true });
  const rows = db.prepare("SELECT name, value FROM daily_numbers").all() as { name: string; value: number }[];
  db.close();
  return Object.fromEntries(rows.map((row) => [row.name, row.value]));
};

describe("daily projects", () => {
  test("three per visitor, then again the next day", async () => {
    run();
    for (let i = 0; i < 3; i++) expect((await create("192.0.2.1")).statusCode).toBe(201);
    const refused = await create("192.0.2.1");
    expect([refused.statusCode, refused.json().error.code, refused.headers["retry-after"]]).toEqual([429, "visitor_limit", String(12 * 60 * 60)]);
    expect((await create("192.0.2.2")).statusCode).toBe(201);
    now += day / 2;
    expect((await create("192.0.2.1")).statusCode).toBe(201);
  });

  test("a total for everyone", async () => {
    run({ limits: { projectsPerDay: 4 } });
    for (let i = 0; i < 4; i++) expect((await create(`192.0.2.${i}`)).statusCode).toBe(201);
    expect((await create("192.0.2.9")).json().error.code).toBe("daily_limit");
  });

  test("a refused or invalid request uses nothing up", async () => {
    run();
    for (let i = 0; i < 5; i++) expect((await create("192.0.2.1", { ...settings, title: "" })).statusCode).toBe(400);
    expect((await create("192.0.2.1")).statusCode).toBe(201);
  });

  test("the limit also holds for MCP", async () => {
    run();
    for (let i = 0; i < 3; i++) await create("192.0.2.1");
    const reply = await app.inject({
      method: "POST", url: "/mcp",
      headers: { "x-sprite-id": "s", "x-test-ip": "192.0.2.1", "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_project", arguments: settings } },
    });
    expect(reply.body).toContain("visitor_limit");
  });

  test("no address, or no header set, means one shared allowance and never no limit", async () => {
    run();
    for (let i = 0; i < 3; i++) expect((await create(null)).statusCode).toBe(201);
    expect((await create(null)).statusCode).toBe(429);
    expect(visitorOf({ "x-sprite-id": "s", "x-forwarded-for": "192.0.2.1" }, undefined)).toEqual({ address: "unknown" });
    expect(visitorOf({ "x-forwarded-for": "192.0.2.1" }, "x-forwarded-for")).toBeNull();
  });

  test("only the entry added last counts, and an IPv6 /64 is one visitor", () => {
    const address = (value: string) => visitorOf({ "x-sprite-id": "s", ip: value }, "ip")!.address;
    expect(address("1.1.1.1, 192.0.2.7")).toBe("192.0.2.7");
    expect(address("2001:db8:1:2::1")).toBe(address("2001:0db8:1:2:ffff:1:2:3"));
    expect(address("2001:db8:1:3::1")).not.toBe(address("2001:db8:1:2::1"));
    expect(address("2001:db8::1")).toBe(address("2001:db8:0:0:5::9"));
  });

  test("no address is stored, and yesterday's hashes are erased", async () => {
    run();
    await create("198.51.100.77");
    const all = Buffer.concat(readdirSync(dataDir).filter((name) => name.startsWith("reelproof.db")).map((name) => readFileSync(join(dataDir, name))));
    expect(all.includes("198.51.100.77")).toBe(false);
    now += day;
    await create("192.0.2.5");
    const db = new DatabaseSync(join(dataDir, "reelproof.db"), { readOnly: true });
    expect(db.prepare("SELECT DISTINCT day FROM allowance UNION SELECT day FROM day_salt").all()).toEqual([{ day: "2027-01-01" }]);
    db.close();
  });
});

describe("costs", () => {
  test("after the day's token budget, files wait for a person instead of the model", async () => {
    run({ limits: { modelTokensPerDay: 15_000 } });
    const client = await Client.create(app);
    expect((await client.evidence("type=subscription")).state).toBe("awaiting_confirmation");
    expect((await client.evidence("type=subscription")).state).toBe("awaiting_confirmation");
    const third = await client.evidence("type=subscription");
    expect(third).toMatchObject({ state: "extraction_failed", error: "model_daily_limit" });
    expect(model.calls).toHaveLength(2);
    // A person can still type the values, and the check still works.
    expect((await client.confirm(third.id, { ...blank, tool: "Suno", plan: "Pro" })).statusCode).toBe(200);
    await client.call("POST", "/assets", { kind: "music", tool: "Suno" });
    expect((await client.check()).guidance.source).toBe("fallback");
  });

  test("deleting files does not earn more uploads", async () => {
    run();
    const client = await Client.create(app);
    const db = openDb(join(dataDir, "reelproof.db"));
    db.prepare("UPDATE projects SET evidence_seq = 59").run();
    db.close();
    const last = await client.evidence("type=subscription");
    await client.call("DELETE", `/evidence/${last.id}`);
    expect((await client.file("POST", "/evidence?type=subscription", Buffer.from("%PDF-1.4 SAMPLE"))).json().error.code).toBe("too_many_uploads");
  });

  test("a nearly full disk refuses uploads", async () => {
    run({ limits: { freeBytes: Number.MAX_SAFE_INTEGER } });
    const client = await Client.create(app);
    const reply = await client.file("POST", "/evidence?type=subscription", Buffer.from("%PDF-1.4 SAMPLE"));
    expect([reply.statusCode, reply.json().error.code]).toEqual([503, "storage_full"]);
  });
});

describe("numbers without people", () => {
  test("counts outside projects once, and leaves out the operator and SAMPLE projects", async () => {
    run();
    const from = async (body: object, headers = true) => {
      const reply = headers ? await create("192.0.2.1", body) : await app.inject({ method: "POST", url: "/v1/projects", payload: body });
      const made = reply.json();
      return new Client(app, made.id, made.token, made.review_url.split("#")[1]);
    };
    const outside = await from({ ...settings, returning: true });
    const sample = await from({ ...settings, title: "SAMPLE test" });
    const mine = await from(settings, false);
    for (const client of [outside, sample, mine]) {
      await client.call("POST", "/assets", { kind: "video", tool: "Runway" });
      await client.check();
      await client.check();
      expect((await client.call("POST", "/opinion", { would_pay: true, price: 3, currency: "USD" }, client.reviewToken)).statusCode).toBe(204);
    }
    const { model_tokens, ...rest } = numbers();
    expect(rest).toEqual({ projects: 1, returning: 1, projects_checked: 1, would_pay_yes: 1 });
    expect(model_tokens).toBeGreaterThan(0);
  });

  test("one opinion per project, from a person only", async () => {
    run();
    const client = await Client.create(app);
    expect((await client.call("POST", "/opinion", { would_pay: false })).statusCode).toBe(403);
    expect((await client.call("POST", "/opinion", { would_pay: false }, client.reviewToken)).statusCode).toBe(204);
    expect((await client.call("POST", "/opinion", { would_pay: true }, client.reviewToken)).json().error.code).toBe("already_answered");
    expect((await client.call("GET", "")).json().opinion_given).toBe(true);
  });
});

test("a database from before these columns opens and keeps its projects", () => {
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, "old.db");
  openDb(file).close();
  const old = new DatabaseSync(file);
  for (const name of ["counted", "evidence_seq", "opinion_given"]) old.exec(`ALTER TABLE projects DROP COLUMN ${name}`);
  old.exec("INSERT INTO projects (id, agent_token_hash, review_token_hash, title, commercial, platforms_json, locale, created_at, expires_at) VALUES ('p','a','b','t',1,'[]','ko',1,2)");
  old.close();
  const db = openDb(file);
  expect(db.prepare("SELECT title, counted, evidence_seq, opinion_given FROM projects").get()).toEqual({ title: "t", counted: 0, evidence_seq: 0, opinion_given: 0 });
  db.close();
  run();
});
