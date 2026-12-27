import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { CAPTION_LANGUAGES, type CaptionLanguage, type Word } from "./captions.js";
import { MAX_SECONDS } from "./files.js";
import { ModelError } from "./model.js";

export interface Transcript {
  language: CaptionLanguage;
  words: Word[];
}

/** Takes FLAC audio and returns each word with its time. */
export type Transcriber = (audio: Buffer, signal: AbortSignal) => Promise<Transcript>;
export type AudioReader = (videoPath: string, signal: AbortSignal) => Promise<Buffer>;

/** Takes only the sound out of the video, so the picture never leaves the server. */
export const ffmpegAudio: AudioReader = async (path, signal) => {
  try {
    const { stdout } = await promisify(execFile)(
      "ffmpeg",
      ["-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-f", "mp4", "-i", path, "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-t", String(MAX_SECONDS + 1), "-f", "flac", "pipe:1"],
      { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, encoding: "buffer", signal },
    );
    return stdout;
  } catch (error) {
    const { code, stderr } = error as { code?: unknown; stderr?: Buffer };
    if (code === "ENOENT") throw new ModelError("audio_unavailable", false);
    throw new ModelError(stderr?.includes("matches no streams") ? "no_audio" : "unreadable_audio", false);
  }
};

const ResponseBody = z.object({
  results: z.object({
    channels: z.array(z.object({
      detected_language: z.string().nullish(),
      language_confidence: z.number().nullish(),
      alternatives: z.array(z.object({
        words: z.array(z.object({ word: z.string(), punctuated_word: z.string().nullish(), start: z.number(), end: z.number() })),
      })).min(1),
    })).min(1),
  }),
});

const QUERY = new URLSearchParams([
  ["model", "nova-3"],
  // Not smart_format: it turned the Korean word for "first" into the digit 1.
  ["punctuate", "true"],
  ...CAPTION_LANGUAGES.map((language) => ["detect_language", language]),
  // Keeps the audio out of Deepgram's model training. It is then held only while the request runs.
  ["mip_opt_out", "true"],
]);

const TIMEOUT_MS = 100_000;

/** Calls Deepgram through the Sprites gateway, which adds the key. */
export function deepgram(connectionId: string | undefined): Transcriber {
  return async (audio, signal) => {
    if (!connectionId) throw new ModelError("speech_not_configured", false);
    let response: Response;
    let text: string;
    try {
      response = await fetch(`http://sprite.internal/v1/gateway/deepgram/${encodeURIComponent(connectionId)}/v1/listen?${QUERY}`, {
        method: "POST",
        headers: { "content-type": "audio/flac" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
        body: new Uint8Array(audio),
      });
      text = await response.text();
    } catch {
      throw new ModelError("speech_unreachable", true);
    }
    if (!response.ok) throw new ModelError(`speech_http_${response.status}`, response.status === 429 || response.status >= 500);
    return readTranscript(text);
  };
}

export function readTranscript(text: string): Transcript {
  let channel;
  try {
    channel = ResponseBody.parse(JSON.parse(text)).results.channels[0]!;
  } catch {
    throw new ModelError("speech_bad_output", true);
  }
  const words = channel.alternatives[0]!.words.map((word) => ({ text: word.punctuated_word ?? word.word, start: word.start, end: word.end }));
  if (words.length === 0) throw new ModelError("no_speech", false);
  const language = CAPTION_LANGUAGES.find((name) => name === channel.detected_language?.slice(0, 2));
  if (!language || (channel.language_confidence ?? 1) < 0.5) throw new ModelError("language_unclear", false);
  return { language, words };
}
