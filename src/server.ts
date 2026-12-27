import { execFile } from "node:child_process";
import { buildApp } from "./app.js";
import { openAiModel } from "./model.js";
import { deepgram } from "./speech.js";

const port = Number(process.env.PORT ?? 8080);

const app = buildApp({
  logger: true,
  dataDir: process.env.DATA_DIR ?? "data",
  publicUrl: (process.env.PUBLIC_URL ?? `http://127.0.0.1:${port}`).replace(/\/$/, ""),
  ...(process.env.CLIENT_IP_HEADER ? { addressHeader: process.env.CLIENT_IP_HEADER } : {}),
  model: openAiModel(process.env.OPENAI_CONNECTION_ID, process.env.OPENAI_MODEL ?? "gpt-6-luna"),
  transcribe: deepgram(process.env.DEEPGRAM_CONNECTION_ID),
  queue: {
    // A Sprite pauses 30 s after the last connection closes, even in the middle of a job.
    keepAwake: () => {
      if (process.env.KEEP_AWAKE !== "1") return;
      execFile("sprite-env", ["keep-awake", "--for", "3m"], { timeout: 5_000 }, (error) => {
        if (error) app.log.warn("keep-awake failed");
      });
    },
  },
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}

try {
  await app.listen({ host: "0.0.0.0", port });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
