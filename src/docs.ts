import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ApproveBody, AssetBody, ConfirmBody, CreateBody, EvidenceQuery, OpinionBody, PackageBody, ProjectSettings } from "./service.js";

const schema = (type: z.ZodType) => {
  const { $schema: _, ...rest } = z.toJSONSchema(type, { io: "input" });
  return rest;
};
const json = (type: z.ZodType) => ({ required: true, content: { "application/json": { schema: schema(type) } } });
const file = (...types: string[]) => ({
  required: true,
  content: Object.fromEntries(types.map((type) => [type, { schema: { type: "string", format: "binary" } }])),
});

interface Operation {
  summary: string;
  status: number;
  body?: object;
  query?: z.ZodObject;
  who?: "anyone" | "review link only";
  returns?: string;
}

const P = "/v1/projects/{id}";

/** One entry per route. A test compares this list with the routes the server really has. */
export const OPERATIONS: Record<string, Operation> = {
  "GET /v1/rules": { summary: "List the rules, their official sources and whether each page has changed", status: 200, who: "anyone" },
  "GET /v1/signing-key": { summary: "Public key for checking a package's signature", status: 200, who: "anyone", returns: "application/x-pem-file" },
  "POST /v1/projects": { summary: "Create a project. The token and review_url are shown only once", status: 201, who: "anyone", body: json(CreateBody) },
  [`GET ${P}`]: { summary: "The project, its assets, evidence and packages", status: 200 },
  [`PATCH ${P}`]: { summary: "Change some project settings", status: 200, body: json(ProjectSettings.partial()) },
  [`DELETE ${P}`]: { summary: "Delete the project and every file in it", status: 204 },
  [`POST ${P}/opinion`]: { summary: "A person's opinion on paying for a package. Not an order", status: 204, who: "review link only", body: json(OpinionBody) },
  [`PUT ${P}/video`]: { summary: "Upload the video: MP4, up to 60 seconds and 50 MiB", status: 200, body: file("video/mp4") },
  [`POST ${P}/captions`]: { summary: "Transcribe the video's speech and translate it into Korean, English and Japanese captions. The state is in GET project", status: 202 },
  [`GET ${P}/captions/{item}`]: { summary: "One caption file: ko, en or ja, then .srt or .vtt, such as ko.srt", status: 200, returns: "text/vtt" },
  [`POST ${P}/assets`]: { summary: "Add one AI-made part of the video", status: 201, body: json(AssetBody) },
  [`PATCH ${P}/assets/{item}`]: { summary: "Change some answers about a part", status: 200, body: json(AssetBody.partial()) },
  [`DELETE ${P}/assets/{item}`]: { summary: "Remove a part and its evidence", status: 204 },
  [`POST ${P}/evidence`]: { summary: "Upload a receipt or screenshot, up to 10 MiB, and read its values", status: 202, query: EvidenceQuery, body: file("application/pdf", "image/png", "image/jpeg") },
  [`GET ${P}/evidence/{item}`]: { summary: "The values read from a file and whether a person confirmed them", status: 200 },
  [`DELETE ${P}/evidence/{item}`]: { summary: "Remove an evidence file", status: 204 },
  [`GET ${P}/evidence/{item}/file`]: { summary: "The original file", status: 200, who: "review link only", returns: "application/octet-stream" },
  [`POST ${P}/evidence/{item}/confirm`]: { summary: "Confirm the values read from a file", status: 200, who: "review link only", body: json(ConfirmBody) },
  [`POST ${P}/checks`]: { summary: "Run the check", status: 201 },
  [`GET ${P}/checks/{item}`]: { summary: "One check, its guidance and what changed since the one before", status: 200 },
  [`POST ${P}/packages`]: { summary: "Ask a person to approve a package", status: 201, body: json(PackageBody) },
  [`GET ${P}/packages/{item}`]: { summary: "The state of a package and whether it is out of date", status: 200 },
  [`POST ${P}/packages/{item}/approve`]: { summary: "Approve and sign the package", status: 200, who: "review link only", body: json(ApproveBody) },
  [`GET ${P}/packages/{item}/file`]: { summary: "Download the approved ZIP", status: 200, returns: "application/zip" },
};

function openApi(publicUrl: string) {
  const paths: Record<string, Record<string, object>> = {};
  for (const [key, operation] of Object.entries(OPERATIONS)) {
    const [method, path] = key.split(" ") as [string, string];
    const inPath = [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({ name, in: "path", required: true, schema: { type: "string" } }));
    const inQuery = Object.entries(operation.query?.shape ?? {}).map(([name, type]) => ({
      name, in: "query", required: !(type as z.ZodType).safeParse(undefined).success, schema: schema(type as z.ZodType),
    }));
    (paths[path] ??= {})[method.toLowerCase()] = {
      summary: operation.summary,
      security: operation.who === "anyone" ? [] : operation.who ? [{ reviewToken: [] }] : [{ agentToken: [] }, { reviewToken: [] }],
      ...(inPath.length + inQuery.length > 0 ? { parameters: [...inPath, ...inQuery] } : {}),
      ...(operation.body ? { requestBody: operation.body } : {}),
      responses: {
        [operation.status]: {
          description: "Done",
          ...(operation.status === 204 ? {} : { content: { [operation.returns ?? "application/json"]: { schema: operation.returns ? { type: "string" } : { type: "object" } } } }),
        },
        default: { description: "The request was refused", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "ReelProof", version: "0.1.0", description: "Checks whether the licence and AI disclosure evidence for an AI-made video is complete. Not legal advice." },
    servers: [{ url: publicUrl }],
    paths,
    components: {
      securitySchemes: {
        agentToken: { type: "http", scheme: "bearer", description: "token from POST /v1/projects" },
        reviewToken: { type: "http", scheme: "bearer", description: "The part of review_url after #. For the person who reviews, not for agents" },
      },
      schemas: {
        Error: {
          type: "object",
          required: ["error"],
          properties: { error: { type: "object", required: ["code", "message"], properties: { code: { type: "string" }, message: { type: "string" }, fields: { type: "array", items: { type: "object" } } } } },
        },
      },
    },
  };
}

const llms = (publicUrl: string) => `# ReelProof

> Checks whether the evidence for a finished AI-made video is complete before it is published or handed over: licences for the AI tools used, and AI disclosure on YouTube and TikTok. A person approves the result and gets a signed ZIP. This is not legal advice.

- MCP server (Streamable HTTP): ${publicUrl}/mcp
- OpenAPI: ${publicUrl}/openapi.json
- Rules with official sources: ${publicUrl}/v1/rules

## How to use it

1. Create a project. Keep the token. Give review_url to the person you work for. Both are shown only once.
2. Upload the MP4 (up to 60 seconds, 50 MiB) and add each AI-made clip, song and voice as an asset.
3. Add receipts and screenshots as evidence (PDF, PNG or JPEG).
4. The person confirms the values read from each file at review_url. An agent cannot do this.
5. Run the check, fix what is missing, and run it again.
6. Ask for a package. The person approves it at review_url.

## What the results mean

- evidence_present: the needed evidence is there. It does not promise that a video is allowed.
- evidence_missing: something a rule needs is not there.
- needs_review: a person has to decide, for example because a rule's official page has changed.

## Limits

- Rules cover Suno, ElevenLabs (terms outside the EEA, UK and Switzerland), Runway, and AI disclosure on YouTube and TikTok. SAMPLE Music is a made-up tool for demonstrations.
- One visitor can start 2 projects a day, and everyone together 25. Limits start again at 00:00 UTC. A 429 answer has Retry-After.
- Files and results are deleted after 7 days, or at once with DELETE ${publicUrl}/v1/projects/{id}.
- Evidence files are sent to OpenAI to read their values.
- Captions are optional and machine-made. The video must be spoken in Korean, English or Japanese. Its sound is sent to Deepgram and the text to OpenAI. Nobody has checked them for accuracy, so say so when you pass them on.
- Changing or removing an asset or evidence file is only in the REST API, not in MCP.
`;

export function registerDocs(app: FastifyInstance, publicUrl: string): void {
  const document = openApi(publicUrl);
  const text = llms(publicUrl);
  app.get("/openapi.json", async () => document);
  app.get("/llms.txt", async (_request, reply) => reply.type("text/plain; charset=utf-8").send(text));
}
