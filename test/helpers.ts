import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance, InjectOptions } from "fastify";
import { type AppOptions, buildApp } from "../src/app.js";
import { type Model, ModelError, type ModelRequest } from "../src/model.js";

export const tempDir = () => mkdtempSync(join(tmpdir(), "reelproof-test-"));

type Reply = (request: ModelRequest<unknown>) => unknown;

export const blank = {
  tool: null, plan: null, period_start: null, period_end: null, generated_at: null, downloaded_at: null, ai_label_on: null,
};

/** A stand-in for the model. `extract` may return a value, throw, or wait forever. */
export class FakeModel implements Model {
  calls: ModelRequest<unknown>[] = [];
  extract: Reply = () => blank;
  advise: Reply = () => ({ problem: 0, question: "언제 다운로드했나요?", suggestion: "다른 곡으로 바꿀 수 있어요.", action: "replace_asset" });

  translate: Reply = (request) => {
    const part = request.content[0]!;
    const lines = JSON.parse(part.type === "input_text" ? part.text : "[]") as { index: number; text: string }[];
    const to = /to (\w+)\.$/.exec(request.instructions)![1];
    return { lines: lines.map(({ index, text }) => ({ index, text: `${to}: ${text}` })) };
  };

  async json<T>(request: ModelRequest<T>): Promise<T> {
    this.calls.push(request as ModelRequest<unknown>);
    const reply = await (request.name === "evidence" ? this.extract : request.name === "captions" ? this.translate : this.advise)(request as ModelRequest<unknown>);
    const parsed = request.schema.safeParse(reply);
    if (!parsed.success) throw new ModelError("model_bad_output", true);
    return parsed.data;
  }
}

export const hang: Reply = () => new Promise(() => {});

export function start(options: Partial<AppOptions> & { model: Model }) {
  return buildApp({
    dataDir: tempDir(),
    publicUrl: "https://example.test",
    probe: async () => ({ seconds: 12 }),
    queue: { retryDelayMs: 1 },
    ...options,
  });
}

export class Client {
  constructor(
    readonly app: FastifyInstance,
    readonly id: string,
    readonly token: string,
    readonly reviewToken: string,
  ) {}

  static async create(app: FastifyInstance, settings: object = {}) {
    const response = await app.inject({
      method: "POST",
      url: "/v1/projects",
      payload: { title: "SAMPLE ad", commercial: true, platforms: [], region: "other", ...settings },
    });
    const body = response.json();
    return new Client(app, body.id, body.token, body.review_url.split("#")[1]);
  }

  call(method: InjectOptions["method"], path: string, payload?: InjectOptions["payload"], token = this.token, headers = {}) {
    return this.app.inject({
      method: method!,
      url: `/v1/projects/${this.id}${path}`,
      headers: { authorization: `Bearer ${token}`, ...headers },
      ...(payload === undefined ? {} : { payload }),
    });
  }

  file(method: "PUT" | "POST", path: string, data: Buffer, type = "application/octet-stream") {
    return this.call(method, path, data, this.token, { "content-type": type });
  }

  async evidence(query: string, data = Buffer.from("%PDF-1.4 SAMPLE")) {
    const response = await this.file("POST", `/evidence?${query}`, data);
    return this.settled(response.json().id);
  }

  async settled(evidenceId: string) {
    return until(async () => {
      const body = (await this.call("GET", `/evidence/${evidenceId}`)).json();
      return body.state === "extracting" ? undefined : body;
    });
  }

  confirm(evidenceId: string, values: object, more: object = {}) {
    return this.call("POST", `/evidence/${evidenceId}/confirm`, { values, ...more }, this.reviewToken);
  }

  async check() {
    const id = (await this.call("POST", "/checks")).json().id;
    return until(async () => {
      const body = (await this.call("GET", `/checks/${id}`)).json();
      return body.guidance_state === "pending" ? undefined : body;
    });
  }
}

export async function until<T>(read: () => Promise<T | undefined> | T | undefined): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out");
}
