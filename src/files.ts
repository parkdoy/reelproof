import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { HttpError } from "./errors.js";

const MIB = 1024 * 1024;
export const VIDEO_LIMIT = 50 * MIB;
export const EVIDENCE_LIMIT = 10 * MIB;
export const MAX_SECONDS = 60;

const tooLarge = (limit: number) => new HttpError(413, "file_too_large", `The file is larger than ${limit / MIB} MiB.`);

export class ProjectFiles {
  constructor(private readonly root: string) {}

  dir(projectId: string): string {
    // Every path below the data folder starts here, so an odd id can never escape it.
    if (!/^prj_[a-f0-9]{32}$/.test(projectId)) throw new Error("bad project id");
    return join(this.root, "projects", projectId);
  }

  video(projectId: string): string {
    return join(this.dir(projectId), "video.mp4");
  }

  evidence(projectId: string, evidenceId: string): string {
    if (!/^ev_[a-f0-9]{32}$/.test(evidenceId)) throw new Error("bad evidence id");
    return join(this.dir(projectId), evidenceId);
  }

  package(projectId: string, packageId: string): string {
    if (!/^pkg_[a-f0-9]{32}$/.test(packageId)) throw new Error("bad package id");
    return join(this.dir(projectId), `${packageId}.zip`);
  }

  async removeProject(projectId: string): Promise<void> {
    await rm(this.dir(projectId), { recursive: true, force: true });
  }

  /** Streams an upload to a temporary file and returns its size and hash. */
  async receive(projectId: string, body: Readable, declaredLength: number, limit: number) {
    if (declaredLength > limit) throw tooLarge(limit);
    await mkdir(this.dir(projectId), { recursive: true });
    const path = join(this.dir(projectId), `upload-${randomUUID()}.part`);
    const hash = createHash("sha256");
    let size = 0;
    try {
      await pipeline(
        body,
        async function* (source: AsyncIterable<Buffer>) {
          for await (const chunk of source) {
            size += chunk.length;
            // Read a little past the limit without saving, so the client can still get the error.
            if (size > limit * 2) throw tooLarge(limit);
            if (size > limit) continue;
            hash.update(chunk);
            yield chunk;
          }
        },
        createWriteStream(path, { flags: "wx" }),
      );
      if (size > limit) throw tooLarge(limit);
      if (size === 0) throw new HttpError(400, "empty_file", "The file is empty.");
      return { path, size, sha256: hash.digest("hex") };
    } catch (error) {
      await discard(path);
      throw error;
    }
  }
}

export async function discard(path: string): Promise<void> {
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

/** Looks at the content, not the file name or the declared type. */
export async function sniff(path: string): Promise<"video/mp4" | "application/pdf" | "image/png" | "image/jpeg" | null> {
  const file = await open(path, "r");
  try {
    const head = Buffer.alloc(16);
    await file.read(head, 0, 16, 0);
    if (head.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
    if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
    // "qt  " is QuickTime, which uses the same container but is not MP4.
    if (head.subarray(4, 8).toString("latin1") === "ftyp" && head.subarray(8, 12).toString("latin1") !== "qt  ") return "video/mp4";
    return null;
  } finally {
    await file.close();
  }
}

export type Probe = (path: string) => Promise<{ seconds: number }>;

const ProbeOutput = z.object({
  format: z.object({ format_name: z.string(), duration: z.coerce.number().positive() }),
  streams: z.array(z.object({ codec_type: z.string().optional() })),
});

export const ffprobe: Probe = async (path) => {
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)(
      "ffprobe",
      ["-v", "error", "-protocol_whitelist", "file", "-f", "mp4", "-show_entries", "format=format_name,duration:stream=codec_type", "-of", "json", path],
      { timeout: 15_000, maxBuffer: MIB },
    ));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(503, "probe_unavailable", "Video checking is not available.");
    throw new HttpError(415, "unreadable_video", "The file is not a readable MP4 video.");
  }
  const parsed = ProbeOutput.safeParse(JSON.parse(stdout));
  if (!parsed.success || !parsed.data.streams.some((stream) => stream.codec_type === "video")) {
    throw new HttpError(415, "unreadable_video", "The file has no readable video.");
  }
  return { seconds: parsed.data.format.duration };
};
