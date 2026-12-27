import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, test } from "vitest";
import { rules } from "../src/rules/catalog.js";
// @ts-expect-error the browser module has no types
import { messages } from "../public/i18n.js";
import { FakeModel, start } from "./helpers.js";

let app: FastifyInstance;
beforeEach(() => {
  app = start({ model: new FakeModel() });
});
afterEach(() => app.close());

const keys = (value: any, path = ""): string[] =>
  typeof value === "string" ? [path] : Object.entries(value).flatMap(([key, inner]) => keys(inner, `${path}.${key}`));

test("Korean and English have the same texts, none empty", () => {
  expect(keys(messages.en)).toEqual(keys(messages.ko));
  const blanks = (JSON.stringify(messages).match(/:""/g) ?? []).length;
  expect(blanks).toBe(0);
});

test("both languages use the same placeholders", () => {
  const holes = (value: any): string[] =>
    typeof value === "string" ? [(value.match(/\{\w+\}/g) ?? []).sort().join()] : Object.values(value).flatMap(holes);
  expect(holes(messages.en)).toEqual(holes(messages.ko));
});

test("every next action a rule can return has a label", () => {
  const used = [...new Set(JSON.stringify(rules).match(/"next_actions":\[[^\]]*\]/g)!.flatMap((list) => JSON.parse(`{${list}}`).next_actions))];
  expect(used.length).toBeGreaterThan(10);
  expect(used.filter((name) => !(name as string in messages.ko.actions))).toEqual([]);
});

test("the screens never promise a result", () => {
  expect(JSON.stringify(messages)).not.toMatch(/합법|안전|통과|보장|guarantee|\bsafe\b/i);
});

test("pages are served with a strict policy and hold no project data", async () => {
  for (const url of ["/", `/review/prj_${"0".repeat(32)}`]) {
    const page = await app.inject(url);
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-security-policy"]).toMatch(/default-src 'none'; script-src 'self'; style-src 'self'/);
    expect(page.headers["referrer-policy"]).toBe("no-referrer");
  }
  for (const url of ["/app.js", "/app.css", "/i18n.js", "/icon.svg"]) expect((await app.inject(url)).statusCode).toBe(200);
  expect((await app.inject("/package.json")).statusCode).toBe(404);
  expect((await app.inject("/..%2fpackage.json")).statusCode).toBe(404);
});

test("the browser code never writes HTML from strings", () => {
  expect(readFileSync("public/app.js", "utf8")).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
});
