import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDb } from "./index.js";

interface WeeklyPoint {
  period: string;
  usage: number;
  outcome: number;
  submitted: number;
  failed: number;
  succeeded: number;
  adopted: number;
}

interface EntityProfile {
  id: string;
  name: string;
  owner: string;
  category:
    | "健康高产型"
    | "空耗预警型"
    | "建议关停型"
    | "高失败预警型"
    | "低采纳Badcase型"
    | "潜力观察型"
    | "常规平稳型";
  weeklyData: WeeklyPoint[];
}

const PERIODS = ["2026-W07", "2026-W08", "2026-W09", "2026-W10"] as const;

/**
 * 19 个仿真业务主体 × 连续 4 周（2026-W07 ~ 2026-W10）通用全链路仿真数据
 * 使用通用标识 `cust_001` ~ `cust_019`，覆盖 7 类真实运营状态：
 * - 健康高产型（5 家）：高消耗、高采纳、高业务产出
 * - 空耗预警型（3 家）：W10 首次出现高耗低产
 * - 建议关停型（3 家）：连续 3 周高耗低产（cust_011 预置宽限期防误杀记忆）
 * - 高失败预警型（2 家）：W10 失败率 35%–42.5%（硬失败/超时流失高危）
 * - 低采纳Badcase型（2 家）：成功 50–82 次但采纳率仅 11%–14%（隐性流失 + Badcase 雷达）
 * - 潜力观察型（2 家）：低消耗撬动高业务产出
 * - 常规平稳型（2 家）：常规基线
 */
const ENTITIES: EntityProfile[] = [
  // === 1. 健康高产型（5 家）===
  {
    id: "cust_001",
    name: "星火内容工场",
    owner: "林晓峰",
    category: "健康高产型",
    weeklyData: [
      { period: PERIODS[0], usage: 620_000, outcome: 185_000, submitted: 140, failed: 4, succeeded: 136, adopted: 118 },
      { period: PERIODS[1], usage: 740_000, outcome: 240_000, submitted: 165, failed: 5, succeeded: 160, adopted: 140 },
      { period: PERIODS[2], usage: 810_000, outcome: 310_000, submitted: 182, failed: 6, succeeded: 176, adopted: 155 },
      { period: PERIODS[3], usage: 920_000, outcome: 365_000, submitted: 205, failed: 6, succeeded: 199, adopted: 176 },
    ],
  },
  {
    id: "cust_002",
    name: "极光智能客服",
    owner: "林晓峰",
    category: "健康高产型",
    weeklyData: [
      { period: PERIODS[0], usage: 540_000, outcome: 128_000, submitted: 96, failed: 2, succeeded: 94, adopted: 86 },
      { period: PERIODS[1], usage: 580_000, outcome: 145_000, submitted: 104, failed: 3, succeeded: 101, adopted: 92 },
      { period: PERIODS[2], usage: 610_000, outcome: 162_000, submitted: 112, failed: 2, succeeded: 110, adopted: 100 },
      { period: PERIODS[3], usage: 650_000, outcome: 190_000, submitted: 120, failed: 3, succeeded: 117, adopted: 108 },
    ],
  },
  {
    id: "cust_003",
    name: "云帆跨境电商",
    owner: "陈思瑶",
    category: "健康高产型",
    weeklyData: [
      { period: PERIODS[0], usage: 780_000, outcome: 295_000, submitted: 210, failed: 8, succeeded: 202, adopted: 174 },
      { period: PERIODS[1], usage: 830_000, outcome: 330_000, submitted: 225, failed: 9, succeeded: 216, adopted: 189 },
      { period: PERIODS[2], usage: 890_000, outcome: 380_000, submitted: 240, failed: 7, succeeded: 233, adopted: 206 },
      { period: PERIODS[3], usage: 960_000, outcome: 420_000, submitted: 260, failed: 8, succeeded: 252, adopted: 224 },
    ],
  },
  {
    id: "cust_004",
    name: "知行科普课堂",
    owner: "周明远",
    category: "健康高产型",
    weeklyData: [
      { period: PERIODS[0], usage: 510_000, outcome: 112_000, submitted: 88, failed: 2, succeeded: 86, adopted: 74 },
      { period: PERIODS[1], usage: 550_000, outcome: 134_000, submitted: 95, failed: 3, succeeded: 92, adopted: 80 },
      { period: PERIODS[2], usage: 590_000, outcome: 151_000, submitted: 102, failed: 3, succeeded: 99, adopted: 87 },
      { period: PERIODS[3], usage: 630_000, outcome: 176_000, submitted: 110, failed: 3, succeeded: 107, adopted: 95 },
    ],
  },
  {
    id: "cust_005",
    name: "蓝鲸互动传媒",
    owner: "陈思瑶",
    category: "健康高产型",
    weeklyData: [
      { period: PERIODS[0], usage: 690_000, outcome: 215_000, submitted: 150, failed: 5, succeeded: 145, adopted: 122 },
      { period: PERIODS[1], usage: 720_000, outcome: 238_000, submitted: 158, failed: 4, succeeded: 154, adopted: 131 },
      { period: PERIODS[2], usage: 850_000, outcome: 274_000, submitted: 180, failed: 6, succeeded: 174, adopted: 148 },
      { period: PERIODS[3], usage: 880_000, outcome: 305_000, submitted: 192, failed: 5, succeeded: 187, adopted: 162 },
    ],
  },

  // === 2. 空耗预警型（3 家：最近 1 周消耗 80 万，有效产出为 0）===
  {
    id: "cust_006",
    name: "快音矩阵科技",
    owner: "周明远",
    category: "空耗预警型",
    weeklyData: [
      { period: PERIODS[0], usage: 320_000, outcome: 68_000, submitted: 75, failed: 3, succeeded: 72, adopted: 56 },
      { period: PERIODS[1], usage: 350_000, outcome: 72_000, submitted: 82, failed: 3, succeeded: 79, adopted: 61 },
      { period: PERIODS[2], usage: 410_000, outcome: 54_000, submitted: 96, failed: 5, succeeded: 91, adopted: 64 },
      { period: PERIODS[3], usage: 800_000, outcome: 0, submitted: 210, failed: 12, succeeded: 198, adopted: 18 },
    ],
  },
  {
    id: "cust_007",
    name: "微芒自动化工坊",
    owner: "林晓峰",
    category: "空耗预警型",
    weeklyData: [
      { period: PERIODS[0], usage: 260_000, outcome: 45_000, submitted: 64, failed: 2, succeeded: 62, adopted: 48 },
      { period: PERIODS[1], usage: 290_000, outcome: 41_000, submitted: 70, failed: 3, succeeded: 67, adopted: 50 },
      { period: PERIODS[2], usage: 310_000, outcome: 38_000, submitted: 76, failed: 4, succeeded: 72, adopted: 52 },
      { period: PERIODS[3], usage: 800_000, outcome: 0, submitted: 195, failed: 15, succeeded: 180, adopted: 12 },
    ],
  },
  {
    id: "cust_008",
    name: "出海严选工作台",
    owner: "赵婉清",
    category: "空耗预警型",
    weeklyData: [
      { period: PERIODS[0], usage: 420_000, outcome: 89_000, submitted: 102, failed: 4, succeeded: 98, adopted: 82 },
      { period: PERIODS[1], usage: 460_000, outcome: 92_000, submitted: 110, failed: 4, succeeded: 106, adopted: 88 },
      { period: PERIODS[2], usage: 490_000, outcome: 81_000, submitted: 118, failed: 5, succeeded: 113, adopted: 90 },
      { period: PERIODS[3], usage: 800_000, outcome: 0, submitted: 204, failed: 10, succeeded: 194, adopted: 20 },
    ],
  },

  // === 3. 建议关停型（3 家：连续 3 周消耗 >50 万，有效产出均 <500）===
  {
    id: "cust_009",
    name: "灰犀牛批量搬运社",
    owner: "赵婉清",
    category: "建议关停型",
    weeklyData: [
      { period: PERIODS[0], usage: 480_000, outcome: 3_200, submitted: 120, failed: 6, succeeded: 114, adopted: 30 },
      { period: PERIODS[1], usage: 560_000, outcome: 410, submitted: 145, failed: 9, succeeded: 136, adopted: 14 },
      { period: PERIODS[2], usage: 640_000, outcome: 220, submitted: 162, failed: 11, succeeded: 151, adopted: 10 },
      { period: PERIODS[3], usage: 710_000, outcome: 120, submitted: 180, failed: 14, succeeded: 166, adopted: 8 },
    ],
  },
  {
    id: "cust_010",
    name: "极速脚本测试号",
    owner: "周明远",
    category: "建议关停型",
    weeklyData: [
      { period: PERIODS[0], usage: 510_000, outcome: 890, submitted: 140, failed: 12, succeeded: 128, adopted: 15 },
      { period: PERIODS[1], usage: 580_000, outcome: 350, submitted: 158, failed: 15, succeeded: 143, adopted: 9 },
      { period: PERIODS[2], usage: 620_000, outcome: 180, submitted: 170, failed: 16, succeeded: 154, adopted: 6 },
      { period: PERIODS[3], usage: 690_000, outcome: 95, submitted: 185, failed: 18, succeeded: 167, adopted: 5 },
    ],
  },
  {
    id: "cust_011",
    name: "幻影创意制作组",
    owner: "陈思瑶",
    category: "建议关停型",
    weeklyData: [
      { period: PERIODS[0], usage: 450_000, outcome: 1_500, submitted: 92, failed: 3, succeeded: 89, adopted: 70 },
      { period: PERIODS[1], usage: 530_000, outcome: 460, submitted: 110, failed: 4, succeeded: 106, adopted: 84 },
      { period: PERIODS[2], usage: 590_000, outcome: 310, submitted: 124, failed: 4, succeeded: 120, adopted: 96 },
      { period: PERIODS[3], usage: 640_000, outcome: 240, submitted: 136, failed: 5, succeeded: 131, adopted: 105 },
    ],
  },

  // === 4. 高失败预警型（2 家：失败率 ≥ 25%，硬失败/超时流失高危）===
  {
    id: "cust_016",
    name: "锐思英语口语社",
    owner: "林晓峰",
    category: "高失败预警型",
    weeklyData: [
      { period: PERIODS[0], usage: 165_000, outcome: 34_000, submitted: 90, failed: 5, succeeded: 85, adopted: 72 },
      { period: PERIODS[1], usage: 172_000, outcome: 36_000, submitted: 96, failed: 7, succeeded: 89, adopted: 74 },
      { period: PERIODS[2], usage: 190_000, outcome: 31_000, submitted: 124, failed: 22, succeeded: 102, adopted: 80 },
      { period: PERIODS[3], usage: 210_000, outcome: 19_500, submitted: 160, failed: 68, succeeded: 92, adopted: 74 },
    ],
  },
  {
    id: "cust_017",
    name: "晨星电商直播间",
    owner: "赵婉清",
    category: "高失败预警型",
    weeklyData: [
      { period: PERIODS[0], usage: 140_000, outcome: 28_000, submitted: 80, failed: 4, succeeded: 76, adopted: 64 },
      { period: PERIODS[1], usage: 155_000, outcome: 31_000, submitted: 88, failed: 6, succeeded: 82, adopted: 68 },
      { period: PERIODS[2], usage: 168_000, outcome: 26_000, submitted: 100, failed: 18, succeeded: 82, adopted: 65 },
      { period: PERIODS[3], usage: 185_000, outcome: 16_200, submitted: 120, failed: 42, succeeded: 78, adopted: 62 },
    ],
  },

  // === 5. 低采纳 / Badcase 预警型（2 家：成功多但采纳/下载极低，效果不满隐性流失）===
  {
    id: "cust_018",
    name: "麦田知识科普馆",
    owner: "陈思瑶",
    category: "低采纳Badcase型",
    weeklyData: [
      { period: PERIODS[0], usage: 180_000, outcome: 42_000, submitted: 65, failed: 2, succeeded: 63, adopted: 48 },
      { period: PERIODS[1], usage: 195_000, outcome: 44_000, submitted: 70, failed: 3, succeeded: 67, adopted: 50 },
      { period: PERIODS[2], usage: 215_000, outcome: 28_000, submitted: 78, failed: 3, succeeded: 75, adopted: 39 },
      { period: PERIODS[3], usage: 245_000, outcome: 6_400, submitted: 86, failed: 4, succeeded: 82, adopted: 9 },
    ],
  },
  {
    id: "cust_019",
    name: "灵动演绎工作室",
    owner: "周明远",
    category: "低采纳Badcase型",
    weeklyData: [
      { period: PERIODS[0], usage: 120_000, outcome: 24_000, submitted: 42, failed: 2, succeeded: 40, adopted: 30 },
      { period: PERIODS[1], usage: 135_000, outcome: 21_000, submitted: 48, failed: 3, succeeded: 45, adopted: 26 },
      { period: PERIODS[2], usage: 150_000, outcome: 14_000, submitted: 52, failed: 3, succeeded: 49, adopted: 16 },
      { period: PERIODS[3], usage: 165_000, outcome: 4_800, submitted: 54, failed: 4, succeeded: 50, adopted: 7 },
    ],
  },

  // === 6. 潜力观察型（2 家：低消耗撬动高有效产出）===
  {
    id: "cust_012",
    name: "拾光治愈电台",
    owner: "赵婉清",
    category: "潜力观察型",
    weeklyData: [
      { period: PERIODS[0], usage: 48_000, outcome: 195_000, submitted: 18, failed: 0, succeeded: 18, adopted: 17 },
      { period: PERIODS[1], usage: 50_000, outcome: 215_000, submitted: 20, failed: 1, succeeded: 19, adopted: 18 },
      { period: PERIODS[2], usage: 50_000, outcome: 230_000, submitted: 20, failed: 0, succeeded: 20, adopted: 19 },
      { period: PERIODS[3], usage: 50_000, outcome: 248_000, submitted: 21, failed: 0, succeeded: 21, adopted: 20 },
    ],
  },
  {
    id: "cust_013",
    name: "三分钟影评工作室",
    owner: "林晓峰",
    category: "潜力观察型",
    weeklyData: [
      { period: PERIODS[0], usage: 45_000, outcome: 182_000, submitted: 16, failed: 0, succeeded: 16, adopted: 15 },
      { period: PERIODS[1], usage: 50_000, outcome: 205_000, submitted: 19, failed: 0, succeeded: 19, adopted: 18 },
      { period: PERIODS[2], usage: 50_000, outcome: 224_000, submitted: 18, failed: 1, succeeded: 17, adopted: 16 },
      { period: PERIODS[3], usage: 50_000, outcome: 260_000, submitted: 20, failed: 0, succeeded: 20, adopted: 19 },
    ],
  },

  // === 7. 常规平稳型（2 家：中等消耗与常规产出，作为基线主体）===
  {
    id: "cust_014",
    name: "青禾农业科技",
    owner: "周明远",
    category: "常规平稳型",
    weeklyData: [
      { period: PERIODS[0], usage: 180_000, outcome: 32_000, submitted: 44, failed: 2, succeeded: 42, adopted: 34 },
      { period: PERIODS[1], usage: 210_000, outcome: 38_000, submitted: 50, failed: 2, succeeded: 48, adopted: 39 },
      { period: PERIODS[2], usage: 195_000, outcome: 35_000, submitted: 48, failed: 1, succeeded: 47, adopted: 38 },
      { period: PERIODS[3], usage: 220_000, outcome: 41_000, submitted: 52, failed: 2, succeeded: 50, adopted: 41 },
    ],
  },
  {
    id: "cust_015",
    name: "悦动健身私教课",
    owner: "陈思瑶",
    category: "常规平稳型",
    weeklyData: [
      { period: PERIODS[0], usage: 175_000, outcome: 38_000, submitted: 58, failed: 2, succeeded: 56, adopted: 46 },
      { period: PERIODS[1], usage: 185_000, outcome: 42_000, submitted: 62, failed: 3, succeeded: 59, adopted: 49 },
      { period: PERIODS[2], usage: 180_000, outcome: 40_000, submitted: 60, failed: 2, succeeded: 58, adopted: 48 },
      { period: PERIODS[3], usage: 190_000, outcome: 46_000, submitted: 66, failed: 2, succeeded: 64, adopted: 53 },
    ],
  },
];

export function seedDatabase(silent = false): {
  entities: number;
  rows: number;
  memories: number;
} {
  const db = getDb();

  db.exec("DELETE FROM usage_metrics_weekly;");
  db.exec("DELETE FROM memory_rules;");
  db.exec("DELETE FROM tasks;");
  db.exec("DELETE FROM chat_sessions;");
  db.exec("DELETE FROM custom_metric_settings;");
  db.exec("DELETE FROM custom_alert_rules;");
  db.exec("DELETE FROM sqlite_sequence WHERE name IN ('usage_metrics_weekly', 'memory_rules', 'custom_alert_rules');");

  const insertUsage = db.prepare(`
    INSERT INTO usage_metrics_weekly (
      id, name, owner, period,
      usage, outcome,
      submitted, failed, succeeded, adopted
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec("BEGIN TRANSACTION;");
  try {
    for (const entity of ENTITIES) {
      for (const item of entity.weeklyData) {
        insertUsage.run(
          entity.id,
          entity.name,
          entity.owner,
          item.period,
          item.usage,
          item.outcome,
          item.submitted,
          item.failed,
          item.succeeded,
          item.adopted
        );
      }
    }

    const insertMemory = db.prepare(`
      INSERT INTO memory_rules (target_id, target_name, rule_type, reason, valid_until, created_by)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    insertMemory.run(
      "cust_011",
      "幻影创意制作组",
      "grace_period",
      "负责人陈思瑶报备：客户正在灰度预制批量项目内容，暂未正式上线发布，申请宽限至 2026-W12 暂缓关停",
      "2026-W12",
      "ops_lead"
    );

    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  const totalCount = db
    .prepare("SELECT COUNT(*) AS cnt FROM usage_metrics_weekly")
    .get() as { cnt: number };
  const entityCount = db
    .prepare("SELECT COUNT(DISTINCT id) AS cnt FROM usage_metrics_weekly")
    .get() as { cnt: number };
  const memoryCount = db
    .prepare("SELECT COUNT(*) AS cnt FROM memory_rules")
    .get() as { cnt: number };

  if (!silent) {
    console.log("✅ 数据库初始化与通用全链路漏斗仿真数据注入完成！");
    console.log(
      `📊 共写入 ${entityCount.cnt} 个主体 × ${PERIODS.length} 周 = ${totalCount.cnt} 条记录，${memoryCount.cnt} 条跨周期记忆示例规则。\n`
    );

    const summary = ENTITIES.map((c) => {
      const w10 = c.weeklyData[3];
      const failRate = w10.submitted > 0 ? `${((w10.failed / w10.submitted) * 100).toFixed(1)}%` : "-";
      const adoptRate = w10.succeeded > 0 ? `${((w10.adopted / w10.succeeded) * 100).toFixed(1)}%` : "-";
      return {
        id: c.id,
        名称: c.name,
        预设类型: c.category,
        "W10消耗": w10.usage.toLocaleString(),
        "W10失败率": failRate,
        "W10采纳率": adoptRate,
      };
    });
    console.table(summary);
  }

  return {
    entities: entityCount.cnt,
    rows: totalCount.cnt,
    memories: memoryCount.cnt,
  };
}

// 仅作为脚本直接运行时执行 seed（兼容相对/绝对路径）
const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  seedDatabase(false);
}
