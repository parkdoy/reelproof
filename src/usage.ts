import { createHmac, randomBytes } from "node:crypto";
import { statfs } from "node:fs/promises";
import { isIPv6 } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import { HttpError } from "./errors.js";
import { type Model, ModelError, type ModelRequest } from "./model.js";

/** A day in UTC. All daily limits start again at 00:00 UTC. */
const dayOf = (time: number) => new Date(time).toISOString().slice(0, 10);
const DAY_MS = 24 * 60 * 60 * 1000;

export interface UsageLimits {
  projectsPerVisitor: number;
  projectsPerDay: number;
  modelTokensPerDay: number;
  speechSecondsPerDay: number;
  /** Uploads stop when the disk has less room than this. */
  freeBytes: number;
}

export const DEFAULT_LIMITS: UsageLimits = { projectsPerVisitor: 3, projectsPerDay: 50, modelTokensPerDay: 3_000_000, speechSecondsPerDay: 3600, freeBytes: 5 * 1024 ** 3 };

/** Counted when a reply does not say how many tokens it used. */
const UNKNOWN_TOKENS = 10_000;

export type Metric = "projects" | "returning" | "projects_checked" | "packages_approved" | "would_pay_yes" | "would_pay_no";

/** null is the operator, who can only come in through a signed-in tunnel. */
export type Visitor = { address: string } | null;

/**
 * Sprites adds x-sprite-id to every request from outside and drops one a caller sends.
 * The address header must be one the platform sets too. Without it, all outside visitors
 * share one allowance, so a wrong setting can only make the limit stricter.
 */
export function visitorOf(headers: Record<string, string | string[] | undefined>, addressHeader: string | undefined): Visitor {
  if (headers["x-sprite-id"] === undefined && headers["x-sprite-public-internet"] === undefined) return null;
  const value = addressHeader ? headers[addressHeader.toLowerCase()] : undefined;
  const last = (Array.isArray(value) ? value.join(",") : value)?.split(",").at(-1)?.trim();
  return { address: last ? network(last) : "unknown" };
}

/** One home or phone usually holds a whole IPv6 /64, so it counts as one visitor. */
function network(address: string): string {
  if (!isIPv6(address) || address.toLowerCase().startsWith("::ffff:")) return address;
  const [head = "", tail] = address.toLowerCase().split("::");
  const left = head.split(":").filter(Boolean);
  const right = tail === undefined ? [] : tail.split(":").filter(Boolean);
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":");
}

export class Usage {
  constructor(
    private readonly db: DatabaseSync,
    private readonly dataDir: string,
    private readonly now: () => number,
    readonly limits: UsageLimits,
  ) {}

  /** Takes one project from today's allowance, or refuses. */
  takeProject(visitor: Visitor): void {
    if (!visitor) return;
    const day = dayOf(this.now());
    this.forgetEarlierDays(day);
    const count = (key: string) => (this.db.prepare("SELECT count FROM allowance WHERE key = ?").get(key) as { count: number } | undefined)?.count ?? 0;
    const key = `visitor:${createHmac("sha256", this.salt(day)).update(visitor.address).digest("hex")}`;
    if (count(key) >= this.limits.projectsPerVisitor) {
      throw new HttpError(429, "visitor_limit", `You can start ${this.limits.projectsPerVisitor} projects a day. Try again after 00:00 UTC.`);
    }
    if (count("all") >= this.limits.projectsPerDay) throw new HttpError(429, "daily_limit", "Today's places are all taken. Try again after 00:00 UTC.");
    for (const name of [key, "all"]) this.db.prepare("INSERT INTO allowance (key, day, count) VALUES (?, ?, 1) ON CONFLICT (key) DO UPDATE SET count = count + 1").run(name, day);
  }

  secondsToReset(): number {
    return Math.ceil((DAY_MS - (this.now() % DAY_MS)) / 1000);
  }

  /** Addresses are kept only as a keyed hash. The key and the hashes are erased the next day. */
  forgetEarlierDays(day = dayOf(this.now())): void {
    this.db.prepare("DELETE FROM allowance WHERE day <> ?").run(day);
    this.db.prepare("DELETE FROM day_salt WHERE day <> ?").run(day);
  }

  private salt(day: string): Buffer {
    this.db.prepare("INSERT OR IGNORE INTO day_salt (day, value) VALUES (?, ?)").run(day, randomBytes(32).toString("hex"));
    return Buffer.from((this.db.prepare("SELECT value FROM day_salt WHERE day = ?").get(day) as { value: string }).value, "hex");
  }

  async mustHaveRoom(): Promise<void> {
    const { bavail, bsize } = await statfs(this.dataDir);
    if (bavail * bsize < this.limits.freeBytes) throw new HttpError(503, "storage_full", "There is no room for new files right now.");
  }

  // --- numbers without people ---

  count(metric: Metric): void {
    this.add(metric, 1);
  }

  private add(name: string, amount: number): void {
    this.db.prepare("INSERT INTO daily_numbers (day, name, value) VALUES (?, ?, ?) ON CONFLICT (day, name) DO UPDATE SET value = value + excluded.value").run(dayOf(this.now()), name, amount);
  }

  private today(name: string): number {
    return (this.db.prepare("SELECT value FROM daily_numbers WHERE day = ? AND name = ?").get(dayOf(this.now()), name) as { value: number } | undefined)?.value ?? 0;
  }

  /** Counted before the call, so a call that fails half way is still paid for here. */
  takeSpeech(seconds: number): void {
    const amount = Math.ceil(seconds);
    if (this.today("speech_seconds") + amount > this.limits.speechSecondsPerDay) throw new ModelError("speech_daily_limit", false);
    this.add("speech_seconds", amount);
  }

  /** Stops calling the model for the day once the token budget is used. People can still type values by hand. */
  budgeted(model: Model): Model {
    return {
      json: async <T>(request: ModelRequest<T>): Promise<T> => {
        if (this.today("model_tokens") >= this.limits.modelTokensPerDay) throw new ModelError("model_daily_limit", false);
        let used: number | null = null;
        try {
          return await model.json({ ...request, onUsage: (tokens) => { used = tokens; } });
        } finally {
          if (!request.signal.aborted) this.add("model_tokens", used ?? UNKNOWN_TOKENS);
        }
      },
    };
  }
}
