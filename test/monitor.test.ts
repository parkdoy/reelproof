import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import { openDb } from "../src/db.js";
import { checkSources, difference, type Source, SourceError, sourceStatuses, sources, readText, sampleFlag, samplePage, textHash } from "../src/monitor.js";
import { blank, Client, FakeModel, start, tempDir } from "./helpers.js";

const BODY = "Start of terms. Paid plans may use songs. Free plans may not. End";
const page = (body = BODY, extra = "") => `<html><head><title>x</title></head><nav>Menu ${extra}</nav><main><p>${body}</p></main></html>`;
const source = (url: string, body = BODY): Source => {
  const text = readText(page(body), "Start of", "End");
  return { url, name: url, sample: false, reviewed_at: "2026-12-27", text: { from: "Start of", to: "End", sha256: textHash(text), length: text.length } };
};
const day = 24 * 60 * 60 * 1000;

describe("reading a page", () => {
  test("menus, scripts and numbers outside the wording do not count", () => {
    expect(readText(page(BODY, "123"), "Start of", "End")).toBe(readText(page(`${BODY}`, "<script>Start of End</script> 999"), "Start of", "End"));
  });
  test("an empty page or missing wording is an error, not an empty result", () => {
    expect(() => readText("<html><body><script>app()</script></body></html>", "a", "b")).toThrow("empty_page");
    expect(() => readText(page("Please log in"), "Start of", "End")).toThrow("text_not_found");
  });
});

describe("states", () => {
  let db: ReturnType<typeof openDb>;
  beforeEach(() => { db = openDb(join(tempDir(), "x.db")); });
  afterEach(() => db.close());
  const list = [source("https://a.test/terms")];
  const run = (html: string | Error, now = day) =>
    checkSources(db, { list, now: () => now, retryDelayMs: 0, fetcher: async () => { if (html instanceof Error) throw html; return html; } }).then((all) => all[0]!);

  test("unchanged, then changed with the wording that differs, then restored", async () => {
    expect(sourceStatuses(db, 0, list)[0]!.state).toBe("not_checked");
    expect(await run(page())).toMatchObject({ state: "unchanged", error: null });
    expect(difference(db, list[0]!.url)).toBeNull();
    expect((await run(page(BODY.replace("may use songs", "may not use songs")))).state).toBe("changed");
    expect(difference(db, list[0]!.url)).toEqual({ removed: ["Paid plans may use songs."], added: ["Paid plans may not use songs."] });
    expect((await run(page())).state).toBe("unchanged");
  });

  test("a failed reading is never 'unchanged'", async () => {
    await run(page());
    for (const failure of [new SourceError("http_403"), new SourceError("unreachable"), "<html></html>", page("Start of End")]) {
      const status = await run(failure);
      expect(status.state).toBe("check_failed");
      expect(status.error).toBeTruthy();
    }
    expect((await run(page())).state).toBe("unchanged");
  });

  test("a failed reading does not hide an earlier change", async () => {
    await run(page(BODY.replace("may use", "must not use")));
    expect(await run(new SourceError("http_500"))).toMatchObject({ state: "changed", error: "http_500" });
  });

  test("an old reading stops counting, for example when the daily run has died", async () => {
    await run(page(), day);
    expect(sourceStatuses(db, day * 3, list)[0]!.state).toBe("unchanged");
    expect(sourceStatuses(db, day * 5, list)[0]!.state).toBe("not_checked");
  });

  test("deploying a newly reviewed hash clears the change", async () => {
    const next = BODY.replace("may use", "can use");
    expect((await run(page(next))).state).toBe("changed");
    expect(sourceStatuses(db, day, [source(list[0]!.url, next)])[0]!.state).toBe("unchanged");
  });

  test("a temporary failure is tried again", async () => {
    let calls = 0;
    const [status] = await checkSources(db, { list, retryDelayMs: 0, fetcher: async () => { if (++calls < 3) throw new SourceError("unreachable"); return page(); } });
    expect([status!.state, calls]).toEqual(["unchanged", 3]);
  });
});

test("the list of pages is complete, and the SAMPLE page matches its hash", () => {
  expect(sources.filter((item) => !item.text).map((item) => new URL(item.url).hostname)).toEqual(["www.tiktok.com"]);
  expect(sources.filter((item) => item.sample)).toHaveLength(1);
  const sample = sources.find((item) => item.sample)!;
  const dataDir = tempDir();
  const read = () => textHash(readText(samplePage(dataDir), sample.text!.from, sample.text!.to));
  expect(read()).toBe(sample.text!.sha256);
  writeFileSync(sampleFlag(dataDir), "");
  expect(read()).not.toBe(sample.text!.sha256);
});

describe("projects when a page changes", () => {
  const dataDir = tempDir();
  let app: FastifyInstance;
  afterEach(() => app.close());

  test("only results that rely on it need review, and packages become out of date", async () => {
    const model = new FakeModel();
    app = start({ model, dataDir });
    const sample = sources.find((item) => item.sample)!;
    const monitor = async () => {
      const db = openDb(join(dataDir, "reelproof.db"));
      await checkSources(db, { list: [sample], fetcher: async () => samplePage(dataDir) });
      db.close();
    };
    const make = async (tool: string) => {
      const client = await Client.create(app);
      const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(64)]);
      await client.file("PUT", "/video", mp4);
      const asset = (await client.call("POST", "/assets", { kind: "music", tool })).json();
      model.extract = () => ({ ...blank, tool, generated_at: "2026-10-10" });
      const record = await client.evidence(`type=generation_record&asset_id=${asset.id}`);
      await client.confirm(record.id, record.extracted);
      return { client, check: await client.check() };
    };
    const read = async ({ client, check }: Awaited<ReturnType<typeof make>>) => (await client.call("GET", `/checks/${check.id}`)).json();

    await monitor();
    const affected = await make("SAMPLE Music");
    const unrelated = await make("Runway");
    expect(await read(affected)).toMatchObject({ status: "evidence_present", current: true, sources: [{ state: "unchanged", sample: true }] });
    const pkg = (await affected.client.call("POST", "/packages", { check_id: affected.check.id })).json();
    expect((await affected.client.call("POST", `/packages/${pkg.id}/approve`, { evidence_ids: [] }, affected.client.reviewToken)).json()).toMatchObject({ state: "ready", stale: false });

    writeFileSync(sampleFlag(dataDir), "");
    await monitor();
    expect(await read(affected)).toMatchObject({
      status: "needs_review", current: false, comparison: null, sources: [{ state: "changed" }],
      findings: [{ rule_id: "SAMPLE-01", reason_code: "source_changed", superseded: { status: "evidence_present", reason_code: "documents_match" } }],
    });
    const project = (await affected.client.call("GET", "")).json();
    expect(project.latest_check.status).toBe("needs_review");
    expect(project.packages[0]).toMatchObject({ stale: true, status: "evidence_present" });
    expect(await read(unrelated)).toMatchObject({ status: "evidence_present", current: true });

    // Checking again keeps the finding open until a person has reviewed the rule.
    expect(await affected.client.check()).toMatchObject({ status: "needs_review", current: true, comparison: { new_problems: [{ finding: { reason_code: "source_changed" } }] } });
    expect((await app.inject("/v1/rules")).json().sources.find((item: any) => item.sample).state).toBe("changed");
  });
});
