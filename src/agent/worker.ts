import fs from "node:fs";
import path from "node:path";
import { getDb } from "../db/index.js";
import { evaluateEntities } from "../rules/healthClassifier.js";
import { getDomainProfile } from "../rules/domainProfileService.js";
import { getRuleThresholds, listSegmentPolicies } from "../rules/ruleConfigService.js";
import { listCustomAlertRules } from "../rules/customMetricsService.js";
import { generateInspectionReports, type GeneratedReports } from "../llm/client.js";
import type {
  DomainProfile,
  EffectiveTier,
  EntityEvaluation,
  InspectionResult,
  MemoryRuleRow,
  RuleThresholds,
  TaskRow,
  UsageRow,
} from "../types.js";
import type { OpsRouter } from "./router.js";

export type ReportGeneratorFn = (
  periodLabel: string,
  evaluations: EntityEvaluation[],
  options?: { signal?: AbortSignal; thresholds?: RuleThresholds; domain?: DomainProfile }
) => Promise<GeneratedReports>;

export interface OpsWorkerOptions {
  taskTimeoutMs?: number;
  reportGenerator?: ReportGeneratorFn;
}

/**
 * Worker（异步执行器）：
 * 独立从 SQLite `tasks` 表领取 `pending` 工单，执行数据拉取、规则分级、跨周期记忆匹配、
 * 大模型报告与负责人话术生成，并以乐观锁回写 SQLite（防止覆盖 Watchdog 熔断结果）。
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
      this.router.on("task:dispatched", () => {
        void this.processNextPendingTask();
      });
    }
  }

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
        const targetPeriod: string | undefined =
          parsedPayload?.targetPeriod || parsedPayload?.targetWeek || undefined;

        // 1. 拉取通用历史用量数据与有效跨周期记忆规则
        const usageRows = db
          .prepare("SELECT * FROM usage_metrics_weekly ORDER BY id ASC, period ASC")
          .all() as unknown as UsageRow[];
        const memoryRules = db
          .prepare("SELECT * FROM memory_rules WHERE is_active = 1 ORDER BY id DESC")
          .all() as unknown as MemoryRuleRow[];

        // 2. 执行健康度分级规则引擎（加载持久化阈值 + 分层策略 + 行业场景术语 + 跨周期记忆）
        const thresholds = getRuleThresholds();
        const segmentPolicies = listSegmentPolicies();
        const customAlertRules = listCustomAlertRules(true);
        const domain = getDomainProfile();
        const { periodLabel, evaluations } = evaluateEntities(
          usageRows,
          memoryRules,
          targetPeriod,
          thresholds,
          domain,
          segmentPolicies,
          customAlertRules
        );

        // 3. 调用大模型（或离线演示引擎）生成周期报告与按负责人分组的话术
        const generated = await this.reportGenerator(periodLabel, evaluations, {
          signal: controller.signal,
          thresholds,
          domain,
        });

        const summaryCounts: Record<EffectiveTier, number> = {
          建议关停: 0,
          空耗预警: 0,
          高失败预警: 0,
          低采纳预警: 0,
          宽限期观察: 0,
          干预复测观察: 0,
          潜力观察: 0,
          健康高产: 0,
          常规平稳: 0,
        };
        for (const item of evaluations) {
          summaryCounts[item.effective_tier]++;
        }

        const totalSubmitted = evaluations.reduce((s, e) => s + e.latest_submitted, 0);
        const totalFailed = evaluations.reduce((s, e) => s + e.latest_failed, 0);
        const totalSucceeded = evaluations.reduce((s, e) => s + e.latest_succeeded, 0);
        const totalAdopted = evaluations.reduce((s, e) => s + e.latest_adopted, 0);
        const overallFailureRate =
          totalSubmitted > 0 ? Number(((totalFailed / totalSubmitted) * 100).toFixed(1)) : 0;
        const overallAdoptionRate =
          totalSucceeded > 0 ? Number(((totalAdopted / totalSucceeded) * 100).toFixed(1)) : 0;

        const result: InspectionResult = {
          taskId: pending.id,
          periodLabel,
          generatedAt: new Date().toISOString(),
          llmMode: generated.llmMode,
          model: generated.model,
          domainProfile: domain,
          totalEntities: evaluations.length,
          totalUsage: evaluations.reduce((s, e) => s + e.latest_usage, 0),
          totalOutcome: evaluations.reduce((s, e) => s + e.latest_outcome, 0),
          totalSubmitted,
          totalFailed,
          totalSucceeded,
          totalAdopted,
          overallFailureRate,
          overallAdoptionRate,
          summaryCounts,
          evaluations,
          healthReportMarkdown: generated.healthReportMarkdown,
          ownerScriptsMarkdown: generated.ownerScriptsMarkdown,
        };

        // 4. 乐观锁回写：仅当任务仍为 running 时才落库 completed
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
    const filePath = path.join(logsDir, `inspection_${result.periodLabel}_${result.taskId}.md`);
    const combined = [
      result.healthReportMarkdown,
      "\n\n---\n\n",
      result.ownerScriptsMarkdown,
      "",
    ].join("");
    fs.writeFileSync(filePath, combined, "utf-8");
  }
}
