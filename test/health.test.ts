import { expect, test } from "vitest";
import { FakeModel, start } from "./helpers.js";

test("GET /health returns ok", async () => {
  const app = start({ model: new FakeModel() });
  const response = await app.inject({ method: "GET", url: "/health" });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ status: "ok" });
  await app.close();
});
