import cron, { type ScheduledTask } from "node-cron";
import type { OpsRouter } from "../agent/router.js";

/**
 * 定时巡检调度器：
 * 默认每周一早上 09:00（Asia/Shanghai）自动向 Router 派发周度巡检任务
 */
export function startWeeklyScheduler(
  router: OpsRouter,
  cronExpression = "0 9 * * 1"
): ScheduledTask {
  const task = cron.schedule(
    cronExpression,
    () => {
      const ack = router.dispatchWeeklyInspection("cron");
      console.log(`⏰ [Scheduler] 定时任务触发成功：${ack.message}`);
    },
    {
      timezone: "Asia/Shanghai",
    }
  );

  console.log(
    `📅 [Scheduler] 周度定时巡检已注册（Cron: "${cronExpression}"，每周一 09:00 Asia/Shanghai 自动触发）`
  );
  return task;
}
