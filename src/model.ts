import { z } from "zod";

export class ModelError extends Error {
  constructor(
    readonly code: string,
    readonly retry: boolean,
  ) {
    super(code);
  }
}

export type ModelContent =
  | { type: "input_text"; text: string }
  | { type: "input_file"; filename: string; file_data: string }
  | { type: "input_image"; image_url: string; detail: "auto" };

export interface ModelRequest<T> {
  name: string;
  instructions: string;
  content: ModelContent[];
  schema: z.ZodType<T>;
  signal: AbortSignal;
  /** Told how many tokens the call used, including calls whose answer was not usable. */
  onUsage?: (tokens: number) => void;
}

/** The only way this app talks to a model: fixed JSON in return, no tools. */
export interface Model {
  json<T>(request: ModelRequest<T>): Promise<T>;
}

const ResponseBody = z.object({
  status: z.string().optional(),
  usage: z.object({ total_tokens: z.number() }).nullish(),
  output: z.array(z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional() })),
});

const TIMEOUT_MS = 60_000;

/** Calls OpenAI through the Sprites gateway, which adds the key. The app never holds it. */
export function openAiModel(connectionId: string | undefined, model: string): Model {
  return {
    async json(request) {
      if (!connectionId) throw new ModelError("model_not_configured", false);
      const { $schema: _, ...schema } = z.toJSONSchema(request.schema);
      let response: Response;
      let text: string;
      try {
        response = await fetch(`http://sprite.internal/v1/gateway/openai/${encodeURIComponent(connectionId)}/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)]),
          body: JSON.stringify({
            model,
            store: false,
            instructions: request.instructions,
            input: [{ role: "user", content: request.content }],
            text: { format: { type: "json_schema", name: request.name, strict: true, schema } },
          }),
        });
        text = await response.text();
      } catch {
        throw new ModelError("model_unreachable", true);
      }
      if (!response.ok) {
        const retry = response.status === 429 || response.status >= 500;
        throw new ModelError(`model_http_${response.status}`, retry);
      }
      try {
        const body = ResponseBody.parse(JSON.parse(text));
        if (body.usage) request.onUsage?.(body.usage.total_tokens);
        const output = body.output.flatMap((item) => item.content ?? []).find((part) => part.type === "output_text")?.text;
        return request.schema.parse(JSON.parse(output ?? ""));
      } catch {
        // Cut off, refused, or not the agreed shape.
        throw new ModelError("model_bad_output", true);
      }
    },
  };
}
