import fs from "node:fs";
import path from "node:path";
import { getDb } from "../db/index.js";
import { evaluateCustomers } from "../rules/healthClassifier.js";
import { getRuleThresholds } from "../rules/ruleConfigService.js";
import { generateInspectionReports, type GeneratedReports } from "../llm/client.js";
import type {
  CustomerEvaluation,
  EffectiveTier,
  InspectionResult,
  MemoryRuleRow,
  TaskRow,
  UsageRow,
} from "../types.js";
import type { OpsRouter } from "./router.js";

export type ReportGeneratorFn = (
  weekLabel: string,
  evaluations: CustomerEvaluation[],
  options?: { signal?: AbortSignal; thresholds?: ReturnType<typeof getRuleThresholds> }
) => Promise<GeneratedReports>;

export interface OpsWorkerOptions {
  taskTimeoutMs?: number;
  reportGenerator?: ReportGeneratorFn;
}

/**
 * Worker（异步执行器）：
 * 独立从 SQLite `tasks` 表领取 `pending` 工单，执行数据拉取、规则分级、跨周记忆匹配、
 * 大模型报告与 BD 话术生成，并将完整结果以乐观锁回写 SQLite（防止覆盖 Watchdog 熔断结果）。
 */
export class OpsWorker {
  private pollTimer: NodeJS.Timeout | null = null;
  private isProcessing = false;
  private readonly router?: OpsRouter;
  private readonly taskTimeoutMs: number;
  private readonly reportGenerator: ReportGeneratorFn;

  constructor(router?: OpsRouter, options?: OpsWorkerOptions) {
    this.router = router;
    this.taskTimeoutMs = options?.taskTimeoutMs ?? 58_000;
    this.reportGenerator = options?.reportGenerator ?? generateInspectionReports;
    if (this.router) {
      // 订阅 Router 的异步派发事件，实现秒级响应
      this.router.on("task:dispatched", () => {
        void this.processNextPendingTask();
      });
    }
  }

  /**
   * 启动后台轮询兜底（即使错过事件或重启恢复，也能从 SQLite 续跑 pending 任务）
   */
  public start(pollIntervalMs = 3_000): void {
    if (this.pollTimer) return;
    console.log(`⚙️  [Worker] 异步执行器已就绪（轮询兜底间隔 ${pollIntervalMs / 1000}s）`);
    this.pollTimer = setInterval(() => {
      void this.processNextPendingTask();
    }, pollIntervalMs);
    this.pollTimer.unref();
  }

  public stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * 尝试原子领取一条 pending 任务并执行
   */
  public async processNextPendingTask(): Promise<boolean> {
    if (this.isProcessing) return false;
    this.isProcessing = true;

    try {
      const db = getDb();
      const pending = db
        .prepare("SELECT * FROM tasks WHERE status = 'pending' ORDER BY created_at ASC LIMIT 1")
        .get() as unknown as TaskRow | undefined;

      if (!pending) {
        return false;
      }

      const startIso = new Date().toISOString();
      const claim = db
        .prepare(
          "UPDATE tasks SET status = 'running', updated_at = ? WHERE id = ? AND status = 'pending'"
        )
        .run(startIso, pending.id);

      if (claim.changes === 0) {
        return false;
      }

      console.log(`🔧 [Worker] 已领取工单 ${pending.id}，状态流转：pending -> running`);

      const controller = new AbortController();
      const timeoutTimer = setTimeout(() => {
        controller.abort(
          new Error(`Worker 执行超时（>${Math.round(this.taskTimeoutMs / 1000)}s），已主动中断请求`)
        );
      }, this.taskTimeoutMs);
      timeoutTimer.unref();

      try {
        const parsedPayload = pending.payload ? JSON.parse(pending.payload) : {};
        const targetWeek: string | undefined = parsedPayload?.targetWeek || undefined;

        // 1. 拉取客户历史用量数据与有效跨周记忆规则
        const usageRows = db
          .prepare("SELECT * FROM api_usage_weekly ORDER BY ak_id ASC, week_label ASC")
          .all() as unknown as UsageRow[];
        const memoryRules = db
          .prepare("SELECT * FROM memory_rules WHERE is_active = 1 ORDER BY id DESC")
          .all() as unknown as MemoryRuleRow[];

        // 2. 执行健康度分级规则引擎（加载持久化阈值 + 跨周记忆豁免）
        const thresholds = getRuleThresholds();
        const { weekLabel, evaluations } = evaluateCustomers(
          usageRows,
          memoryRules,
          targetWeek,
          thresholds
        );

        // 3. 调用大模型（或离线演示引擎）生成周报与按 BD 分组的沟通话术，并透传 AbortSignal 与当前阈值
        const generated = await this.reportGenerator(weekLabel, evaluations, {
          signal: controller.signal,
          thresholds,
        });

        const summaryCounts: Record<EffectiveTier, number> = {
          建议关停: 0,
          空耗预警: 0,
          高失败预警: 0,
          低下载预警: 0,
          宽限期观察: 0,
          干预复测观察: 0,
          潜力观察: 0,
          健康高产: 0,
          常规平稳: 0,
        };
        for (const item of evaluations) {
          summaryCounts[item.effective_tier]++;
        }

        const totalTasksSubmitted = evaluations.reduce(
          (s, e) => s + e.latest_tasks_submitted,
          0
        );
        const totalTasksFailed = evaluations.reduce(
          (s, e) => s + e.latest_tasks_failed,
          0
        );
        const totalTasksSucceeded = evaluations.reduce(
          (s, e) => s + e.latest_tasks_succeeded,
          0
        );
        const totalTasksDownloaded = evaluations.reduce(
          (s, e) => s + e.latest_tasks_downloaded,
          0
        );
        const overallFailureRate =
          totalTasksSubmitted > 0
            ? Number(((totalTasksFailed / totalTasksSubmitted) * 100).toFixed(1))
            : 0;
        const overallDownloadRate =
          totalTasksSucceeded > 0
            ? Number(((totalTasksDownloaded / totalTasksSucceeded) * 100).toFixed(1))
            : 0;

        const result: InspectionResult = {
          taskId: pending.id,
          weekLabel,
          generatedAt: new Date().toISOString(),
          llmMode: generated.llmMode,
          model: generated.model,
          totalCustomers: evaluations.length,
          totalCharsUsed: evaluations.reduce((s, e) => s + e.latest_chars_used, 0),
          totalVideoViews: evaluations.reduce((s, e) => s + e.latest_video_views, 0),
          totalTasksSubmitted,
          totalTasksFailed,
          totalTasksSucceeded,
          totalTasksDownloaded,
          overallFailureRate,
          overallDownloadRate,
          summaryCounts,
          evaluations,
          healthReportMarkdown: generated.healthReportMarkdown,
          bdScriptsMarkdown: generated.bdScriptsMarkdown,
        };

        // 4. 乐观锁回写：仅当任务仍为 running 时才落库 completed，避免覆盖 Watchdog 熔断结果
        const doneIso = new Date().toISOString();
        const completeRes = db
          .prepare(`
            UPDATE tasks
            SET status = 'completed',
                result_summary = ?,
                updated_at = ?
            WHERE id = ? AND status = 'running'
          `)
          .run(JSON.stringify(result), doneIso, pending.id);

        if (Number(completeRes.changes) === 0) {
          console.warn(
            `⚠️  [Worker] 工单 ${pending.id} 在执行期间已被 Watchdog 熔断或状态变更，已丢弃过期执行结果。`
          );
        } else {
          // 同步保存一份 Markdown 归档至 logs/ 目录（已加入 .gitignore）
          this.saveMarkdownArchive(result);
          console.log(`✅ [Worker] 工单 ${pending.id} 执行完成！状态流转：running -> completed`);
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const failIso = new Date().toISOString();
        const failRes = db
          .prepare(`
            UPDATE tasks
            SET status = 'failed',
                error_message = ?,
                updated_at = ?
            WHERE id = ? AND status = 'running'
          `)
          .run(errMsg, failIso, pending.id);

        if (Number(failRes.changes) === 0) {
          console.warn(
            `⚠️  [Worker] 工单 ${pending.id} 失败回写已跳过（已被 Watchdog 提前标记 failed）：${errMsg}`
          );
        } else {
          console.error(`❌ [Worker] 工单 ${pending.id} 执行失败：${errMsg}`);
        }
      } finally {
        clearTimeout(timeoutTimer);
      }

      return true;
    } finally {
      this.isProcessing = false;
    }
  }

  /**
   * 供手动演示模式等待某个指定工单完成
   */
  public async waitForTask(taskId: string, timeoutMs = 65_000): Promise<TaskRow> {
    const db = getDb();
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const task = db
        .prepare("SELECT * FROM tasks WHERE id = ?")
        .get(taskId) as unknown as TaskRow | undefined;

      if (task && (task.status === "completed" || task.status === "failed")) {
        return task;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    throw new Error(`等待工单 ${taskId} 完成超时（>${timeoutMs}ms）`);
  }

  private saveMarkdownArchive(result: InspectionResult): void {
    const logsDir = path.resolve(process.cwd(), "logs");
    if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir, { recursive: true });
    }
    const filePath = path.join(logsDir, `inspection_${result.weekLabel}_${result.taskId}.md`);
    const combined = [
      result.healthReportMarkdown,
      "\n\n---\n\n",
      result.bdScriptsMarkdown,
      "",
    ].join("");
    fs.writeFileSync(filePath, combined, "utf-8");
  }
}
