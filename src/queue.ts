import type { DatabaseSync } from "node:sqlite";
import { ModelError } from "./model.js";

export interface JobHandler {
  run(refId: string, signal: AbortSignal): Promise<void>;
  /** Called once when the job will not be tried again. */
  failed(refId: string, code: string): void;
}

interface JobRow {
  id: number;
  type: string;
  ref_id: string;
  attempts: number;
}

export interface QueueOptions {
  retryDelayMs?: number;
  /** Called before each job so the Sprite does not sleep in the middle of it. */
  keepAwake?: () => void;
}

const MAX_ATTEMPTS = 3;
const CONCURRENCY = 2;

/** Jobs live in SQLite, so work cut off by a restart is picked up again or marked failed. */
export class Queue {
  private running = 0;
  private readonly stopper = new AbortController();
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly handlers: Record<string, JobHandler>,
    private readonly options: QueueOptions = {},
  ) {}

  start(): void {
    const cutOff = this.db.prepare("SELECT id, type, ref_id, attempts FROM jobs WHERE state = 'running'").all() as unknown as JobRow[];
    for (const job of cutOff) {
      if (job.attempts >= MAX_ATTEMPTS) this.fail(job, "interrupted");
      else this.db.prepare("UPDATE jobs SET state = 'queued', not_before = 0 WHERE id = ?").run(job.id);
    }
    this.db.prepare("UPDATE jobs SET not_before = 0 WHERE state = 'queued'").run();
    this.pump();
  }

  add(projectId: string, type: string, refId: string): void {
    this.db.prepare("INSERT INTO jobs (project_id, type, ref_id, state) VALUES (?, ?, ?, 'queued')").run(projectId, type, refId);
    setImmediate(() => this.pump());
  }

  /** Leaves unfinished jobs marked as running, exactly as a crash would. */
  stop(): void {
    this.stopper.abort();
    for (const timer of this.timers) clearTimeout(timer);
  }

  private pump(): void {
    while (!this.stopper.signal.aborted && this.running < CONCURRENCY) {
      const job = this.db
        .prepare("SELECT id, type, ref_id, attempts FROM jobs WHERE state = 'queued' AND not_before <= ? ORDER BY id LIMIT 1")
        .get(Date.now()) as unknown as JobRow | undefined;
      if (!job) return;
      job.attempts += 1;
      this.db.prepare("UPDATE jobs SET state = 'running', attempts = ? WHERE id = ?").run(job.attempts, job.id);
      this.running += 1;
      void this.execute(job).finally(() => {
        this.running -= 1;
        this.pump();
      });
    }
  }

  private async execute(job: JobRow): Promise<void> {
    try {
      this.options.keepAwake?.();
      const handler = this.handlers[job.type];
      if (!handler) throw new ModelError("unknown_job", false);
      await handler.run(job.ref_id, this.stopper.signal);
      if (!this.stopper.signal.aborted) this.db.prepare("UPDATE jobs SET state = 'done', error = NULL WHERE id = ?").run(job.id);
    } catch (error) {
      if (this.stopper.signal.aborted) return;
      const known = error instanceof ModelError;
      const code = known ? error.code : "internal_error";
      if (known && error.retry && job.attempts < MAX_ATTEMPTS) this.retry(job, code);
      else this.fail(job, code);
    }
  }

  private retry(job: JobRow, code: string): void {
    const delay = (this.options.retryDelayMs ?? 2_000) * 2 ** (job.attempts - 1);
    this.db.prepare("UPDATE jobs SET state = 'queued', not_before = ?, error = ? WHERE id = ?").run(Date.now() + delay, code, job.id);
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.pump();
    }, delay + 5);
    this.timers.add(timer);
  }

  private fail(job: JobRow, code: string): void {
    this.db.prepare("UPDATE jobs SET state = 'failed', error = ? WHERE id = ?").run(code, job.id);
    this.handlers[job.type]?.failed(job.ref_id, code);
  }
}
