import fs from "node:fs";
import path from "node:path";
import { getDb } from "../db/index.js";
import type { TaskRow } from "../types.js";

/**
 * Watchdog（看门狗）：
 * 定期巡查 SQLite `tasks` 表，若发现处于 `running` 状态超过 timeoutMs（默认 60 秒）的僵尸/超时任务，
 * 自动标记为 `failed` 并写入告警日志。
 */
export class TaskWatchdog {
  private timer: NodeJS.Timeout | null = null;
  private readonly timeoutMs: number;
  private readonly intervalMs: number;
  private readonly logFilePath: string;

  constructor(options?: { timeoutMs?: number; intervalMs?: number; logFilePath?: string }) {
    this.timeoutMs = options?.timeoutMs ?? 60_000;
    this.intervalMs = options?.intervalMs ?? 10_000;
    this.logFilePath =
      options?.logFilePath ?? path.resolve(process.cwd(), "logs", "watchdog.log");
  }

  /**
   * 执行单次超时检测，返回被标记为 failed 的任务 ID 列表
   */
  public checkOnce(): string[] {
    const db = getDb();
    const runningTasks = db
      .prepare("SELECT * FROM tasks WHERE status = 'running'")
      .all() as unknown as TaskRow[];

    const nowMs = Date.now();
    const timedOutIds: string[] = [];

    const markFailedStmt = db.prepare(`
      UPDATE tasks
      SET status = 'failed',
          error_message = ?,
          updated_at = ?
      WHERE id = ? AND status = 'running'
    `);

    for (const task of runningTasks) {
      const updatedMs = Date.parse(task.updated_at);
      if (Number.isNaN(updatedMs)) continue;

      const elapsedMs = nowMs - updatedMs;
      if (elapsedMs > this.timeoutMs) {
        const timeoutSec = Math.round(this.timeoutMs / 1000);
        const elapsedSec = (elapsedMs / 1000).toFixed(1);
        const reason = `Watchdog 超时告警：任务处于 running 状态已达 ${elapsedSec}s（超过阈值 ${timeoutSec}s），已自动标记为 failed`;
        const nowIso = new Date(nowMs).toISOString();

        const res = markFailedStmt.run(reason, nowIso, task.id);
        if (res.changes > 0) {
          timedOutIds.push(task.id);
          this.writeAlertLog(task.id, reason, nowIso);
        }
      }
    }

    return timedOutIds;
  }

  private writeAlertLog(taskId: string, reason: string, timestamp: string): void {
    const dir = path.dirname(this.logFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const line = `[${timestamp}] [ALERT] [Watchdog] taskId=${taskId} | ${reason}\n`;
    fs.appendFileSync(this.logFilePath, line, "utf-8");
    console.warn(`🚨 ${line.trim()}`);
  }

  public start(): void {
    if (this.timer) return;
    console.log(
      `🐶 [Watchdog] 已启动，检测周期 ${this.intervalMs / 1000}s，任务超时阈值 ${
        this.timeoutMs / 1000
      }s`
    );
    this.timer = setInterval(() => {
      this.checkOnce();
    }, this.intervalMs);
    this.timer.unref();
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
