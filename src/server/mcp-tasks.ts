import crypto from "node:crypto";

export type McpTaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

export interface McpTaskMetadata {
  taskId: string;
  status: McpTaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttl: number | null;
  pollInterval?: number;
}

export interface McpTaskRunContext {
  signal: AbortSignal;
  updateStatus: (message: string) => void;
}

interface InternalTaskRecord {
  taskId: string;
  userId: string;
  toolName: string;
  status: McpTaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttl: number;
  pollInterval: number;
  expiresAt: number;
  result?: unknown;
  error?: { code: number; message: string };
  running: boolean;
  abortController: AbortController;
  donePromise: Promise<void>;
  resolveDone: () => void;
}

const DEFAULT_TASK_TTL_MS = 10 * 60_000; // 10 minutes
const MAX_TASK_TTL_MS = 60 * 60_000; // 60 minutes
const DEFAULT_POLL_INTERVAL_MS = 1000;
const MAX_TASKS_PER_USER = 50;

function toPublicMeta(rec: InternalTaskRecord): McpTaskMetadata {
  return {
    taskId: rec.taskId,
    status: rec.status,
    ...(rec.statusMessage ? { statusMessage: rec.statusMessage } : {}),
    createdAt: rec.createdAt,
    lastUpdatedAt: rec.lastUpdatedAt,
    ttl: rec.ttl,
    pollInterval: rec.pollInterval
  };
}

export class McpTaskStore {
  private readonly tasks = new Map<string, InternalTaskRecord>();

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, rec] of this.tasks) {
      if (!rec.running && rec.expiresAt <= now) {
        this.tasks.delete(id);
      }
    }
  }

  private reserveCapacity(userId: string): boolean {
    const userTasks = [...this.tasks.values()].filter((t) => t.userId === userId);
    if (userTasks.length < MAX_TASKS_PER_USER) return true;
    // Evict oldest finished tasks first
    const finished = userTasks
      .filter((t) => !t.running)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    while (finished.length > 0 && userTasks.length >= MAX_TASKS_PER_USER) {
      const oldest = finished.shift()!;
      this.tasks.delete(oldest.taskId);
      const idx = userTasks.indexOf(oldest);
      if (idx >= 0) userTasks.splice(idx, 1);
    }
    return userTasks.length < MAX_TASKS_PER_USER;
  }

  createTask(
    userId: string,
    toolName: string,
    runner: (ctx: McpTaskRunContext) => Promise<unknown>,
    opts?: { ttl?: number; pollInterval?: number; initialMessage?: string }
  ): McpTaskMetadata | null {
    this.pruneExpired();
    if (!this.reserveCapacity(userId)) return null;

    const taskId = `task_${crypto.randomBytes(12).toString("hex")}`;
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const ttl =
      typeof opts?.ttl === "number" && Number.isFinite(opts.ttl)
        ? Math.max(5_000, Math.min(MAX_TASK_TTL_MS, Math.floor(opts.ttl)))
        : DEFAULT_TASK_TTL_MS;
    const pollInterval =
      typeof opts?.pollInterval === "number" && Number.isFinite(opts.pollInterval)
        ? Math.max(250, Math.min(10_000, Math.floor(opts.pollInterval)))
        : DEFAULT_POLL_INTERVAL_MS;

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const rec: InternalTaskRecord = {
      taskId,
      userId,
      toolName,
      status: "working",
      statusMessage: opts?.initialMessage || `Running ${toolName}`,
      createdAt: nowIso,
      lastUpdatedAt: nowIso,
      ttl,
      pollInterval,
      expiresAt: now + ttl,
      running: true,
      abortController: new AbortController(),
      donePromise,
      resolveDone
    };
    this.tasks.set(taskId, rec);

    const ctx: McpTaskRunContext = {
      signal: rec.abortController.signal,
      updateStatus: (message: string) => {
        if (rec.status !== "working") return;
        rec.statusMessage = message.slice(0, 240);
        rec.lastUpdatedAt = new Date().toISOString();
      }
    };

    void (async () => {
      try {
        const result = await runner(ctx);
        if (rec.status === "cancelled") return;
        rec.status = "completed";
        rec.statusMessage = `Completed ${toolName}`;
        rec.result = result;
        rec.lastUpdatedAt = new Date().toISOString();
        rec.expiresAt = Date.now() + rec.ttl;
      } catch (err) {
        if (rec.status === "cancelled") return;
        rec.status = "failed";
        const msg = err instanceof Error ? err.message : String(err);
        rec.statusMessage = msg.slice(0, 240);
        rec.error = { code: -32000, message: msg };
        rec.lastUpdatedAt = new Date().toISOString();
        rec.expiresAt = Date.now() + rec.ttl;
      } finally {
        rec.running = false;
        rec.resolveDone();
      }
    })();

    return toPublicMeta(rec);
  }

  getTask(userId: string, taskId: string): McpTaskMetadata | null {
    this.pruneExpired();
    const rec = this.tasks.get(taskId);
    if (!rec || rec.userId !== userId) return null;
    return toPublicMeta(rec);
  }

  listTasks(userId: string, cursor?: string, limit = 50): { tasks: McpTaskMetadata[]; nextCursor?: string } {
    this.pruneExpired();
    const all = [...this.tasks.values()]
      .filter((t) => t.userId === userId)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

    let startIdx = 0;
    if (cursor) {
      const parsed = Number.parseInt(cursor, 10);
      if (Number.isFinite(parsed) && parsed > 0) startIdx = parsed;
    }
    const page = all.slice(startIdx, startIdx + limit);
    const nextCursor = startIdx + limit < all.length ? String(startIdx + limit) : undefined;
    return {
      tasks: page.map(toPublicMeta),
      ...(nextCursor ? { nextCursor } : {})
    };
  }

  cancelTask(userId: string, taskId: string): McpTaskMetadata | null {
    this.pruneExpired();
    const rec = this.tasks.get(taskId);
    if (!rec || rec.userId !== userId) return null;
    if (rec.status === "working" || rec.status === "input_required") {
      rec.status = "cancelled";
      rec.statusMessage = "Result delivery cancelled. Already dispatched operations may continue.";
      rec.lastUpdatedAt = new Date().toISOString();
      rec.expiresAt = Date.now() + rec.ttl;
      rec.abortController.abort();
      rec.resolveDone();
    }
    return toPublicMeta(rec);
  }

  async getTaskResult(
    userId: string,
    taskId: string,
    waitTimeoutMs = 30_000
  ): Promise<
    | { found: false }
    | { found: true; status: McpTaskStatus; result?: unknown; error?: { code: number; message: string }; task: McpTaskMetadata }
  > {
    this.pruneExpired();
    const rec = this.tasks.get(taskId);
    if (!rec || rec.userId !== userId) return { found: false };

    if (rec.status === "working" && waitTimeoutMs > 0) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          rec.donePromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitTimeoutMs);
            timer.unref?.();
          })
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return {
      found: true,
      status: rec.status,
      result: rec.result,
      error: rec.error,
      task: toPublicMeta(rec)
    };
  }
}
