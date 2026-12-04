import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDb } from "./index.js";

interface WeeklyPoint {
  week: string;
  chars: number;
  views: number;
  submitted: number;
  failed: number;
  succeeded: number;
  downloaded: number;
}

interface CustomerProfile {
  ak_id: string;
  customer_name: string;
  bd_name: string;
  category:
    | "健康高产型"
    | "空耗预警型"
    | "建议关停型"
    | "高失败预警型"
    | "低下载Badcase型"
    | "潜力观察型"
    | "常规平稳型";
  weeklyData: WeeklyPoint[];
}

const WEEKS = ["2026-W07", "2026-W08", "2026-W09", "2026-W10"] as const;

/**
 * 19 个虚拟客户 × 连续 4 周（2026-W07 ~ 2026-W10）全链路仿真数据
 * 覆盖 6 类真实运营场景 + 常规基线：
 * - 健康高产型（5 家）：高消耗、高下载、高分发
 * - 空耗预警型（3 家）：W10 首次出现高耗低播
 * - 建议关停型（3 家）：连续 3 周高耗低播（ak_011 预置宽限期防误杀记忆）
 * - 高失败预警型（2 家）：W10 生成失败率 35%–42.5%（硬失败/超时流失高危）
 * - 低下载Badcase型（2 家）：生成成功 50–82 次，但下载率仅 11%–14%（生成未下载隐性流失 + Badcase 雷达）
 * - 潜力观察型（2 家）：低消耗撬动高分发
 * - 常规平稳型（2 家）：常规基线
 */
const CUSTOMERS: CustomerProfile[] = [
  // === 1. 健康高产型（5 家）===
  {
    ak_id: "ak_001",
    customer_name: "星火短剧工场",
    bd_name: "林晓峰",
    category: "健康高产型",
    weeklyData: [
      { week: WEEKS[0], chars: 620_000, views: 185_000, submitted: 140, failed: 4, succeeded: 136, downloaded: 118 },
      { week: WEEKS[1], chars: 740_000, views: 240_000, submitted: 165, failed: 5, succeeded: 160, downloaded: 140 },
      { week: WEEKS[2], chars: 810_000, views: 310_000, submitted: 182, failed: 6, succeeded: 176, downloaded: 155 },
      { week: WEEKS[3], chars: 920_000, views: 365_000, submitted: 205, failed: 6, succeeded: 199, downloaded: 176 },
    ],
  },
  {
    ak_id: "ak_002",
    customer_name: "极光有声书社",
    bd_name: "林晓峰",
    category: "健康高产型",
    weeklyData: [
      { week: WEEKS[0], chars: 540_000, views: 128_000, submitted: 96, failed: 2, succeeded: 94, downloaded: 86 },
      { week: WEEKS[1], chars: 580_000, views: 145_000, submitted: 104, failed: 3, succeeded: 101, downloaded: 92 },
      { week: WEEKS[2], chars: 610_000, views: 162_000, submitted: 112, failed: 2, succeeded: 110, downloaded: 100 },
      { week: WEEKS[3], chars: 650_000, views: 190_000, submitted: 120, failed: 3, succeeded: 117, downloaded: 108 },
    ],
  },
  {
    ak_id: "ak_003",
    customer_name: "云帆跨境电商MCN",
    bd_name: "陈思瑶",
    category: "健康高产型",
    weeklyData: [
      { week: WEEKS[0], chars: 780_000, views: 295_000, submitted: 210, failed: 8, succeeded: 202, downloaded: 174 },
      { week: WEEKS[1], chars: 830_000, views: 330_000, submitted: 225, failed: 9, succeeded: 216, downloaded: 189 },
      { week: WEEKS[2], chars: 890_000, views: 380_000, submitted: 240, failed: 7, succeeded: 233, downloaded: 206 },
      { week: WEEKS[3], chars: 960_000, views: 420_000, submitted: 260, failed: 8, succeeded: 252, downloaded: 224 },
    ],
  },
  {
    ak_id: "ak_004",
    customer_name: "知行科普课堂",
    bd_name: "周明远",
    category: "健康高产型",
    weeklyData: [
      { week: WEEKS[0], chars: 510_000, views: 112_000, submitted: 88, failed: 2, succeeded: 86, downloaded: 74 },
      { week: WEEKS[1], chars: 550_000, views: 134_000, submitted: 95, failed: 3, succeeded: 92, downloaded: 80 },
      { week: WEEKS[2], chars: 590_000, views: 151_000, submitted: 102, failed: 3, succeeded: 99, downloaded: 87 },
      { week: WEEKS[3], chars: 630_000, views: 176_000, submitted: 110, failed: 3, succeeded: 107, downloaded: 95 },
    ],
  },
  {
    ak_id: "ak_005",
    customer_name: "蓝鲸游戏解说联盟",
    bd_name: "陈思瑶",
    category: "健康高产型",
    weeklyData: [
      { week: WEEKS[0], chars: 690_000, views: 215_000, submitted: 150, failed: 5, succeeded: 145, downloaded: 122 },
      { week: WEEKS[1], chars: 720_000, views: 238_000, submitted: 158, failed: 4, succeeded: 154, downloaded: 131 },
      { week: WEEKS[2], chars: 850_000, views: 274_000, submitted: 180, failed: 6, succeeded: 174, downloaded: 148 },
      { week: WEEKS[3], chars: 880_000, views: 305_000, submitted: 192, failed: 5, succeeded: 187, downloaded: 162 },
    ],
  },

  // === 2. 空耗预警型（3 家：最近 1 周消耗 80 万字符，分发量为 0）===
  {
    ak_id: "ak_006",
    customer_name: "快音矩阵科技",
    bd_name: "周明远",
    category: "空耗预警型",
    weeklyData: [
      { week: WEEKS[0], chars: 320_000, views: 68_000, submitted: 75, failed: 3, succeeded: 72, downloaded: 56 },
      { week: WEEKS[1], chars: 350_000, views: 72_000, submitted: 82, failed: 3, succeeded: 79, downloaded: 61 },
      { week: WEEKS[2], chars: 410_000, views: 54_000, submitted: 96, failed: 5, succeeded: 91, downloaded: 64 },
      { week: WEEKS[3], chars: 800_000, views: 0, submitted: 210, failed: 12, succeeded: 198, downloaded: 18 },
    ],
  },
  {
    ak_id: "ak_007",
    customer_name: "微芒智能剪辑",
    bd_name: "林晓峰",
    category: "空耗预警型",
    weeklyData: [
      { week: WEEKS[0], chars: 260_000, views: 45_000, submitted: 64, failed: 2, succeeded: 62, downloaded: 48 },
      { week: WEEKS[1], chars: 290_000, views: 41_000, submitted: 70, failed: 3, succeeded: 67, downloaded: 50 },
      { week: WEEKS[2], chars: 310_000, views: 38_000, submitted: 76, failed: 4, succeeded: 72, downloaded: 52 },
      { week: WEEKS[3], chars: 800_000, views: 0, submitted: 195, failed: 15, succeeded: 180, downloaded: 12 },
    ],
  },
  {
    ak_id: "ak_008",
    customer_name: "出海严选数字人",
    bd_name: "赵婉清",
    category: "空耗预警型",
    weeklyData: [
      { week: WEEKS[0], chars: 420_000, views: 89_000, submitted: 102, failed: 4, succeeded: 98, downloaded: 82 },
      { week: WEEKS[1], chars: 460_000, views: 92_000, submitted: 110, failed: 4, succeeded: 106, downloaded: 88 },
      { week: WEEKS[2], chars: 490_000, views: 81_000, submitted: 118, failed: 5, succeeded: 113, downloaded: 90 },
      { week: WEEKS[3], chars: 800_000, views: 0, submitted: 204, failed: 10, succeeded: 194, downloaded: 20 },
    ],
  },

  // === 3. 建议关停型（3 家：连续 3 周消耗 >50 万字符，分发量均 <500）===
  {
    ak_id: "ak_009",
    customer_name: "灰犀牛批量搬运社",
    bd_name: "赵婉清",
    category: "建议关停型",
    weeklyData: [
      { week: WEEKS[0], chars: 480_000, views: 3_200, submitted: 120, failed: 6, succeeded: 114, downloaded: 30 },
      { week: WEEKS[1], chars: 560_000, views: 410, submitted: 145, failed: 9, succeeded: 136, downloaded: 14 },
      { week: WEEKS[2], chars: 640_000, views: 220, submitted: 162, failed: 11, succeeded: 151, downloaded: 10 },
      { week: WEEKS[3], chars: 710_000, views: 120, submitted: 180, failed: 14, succeeded: 166, downloaded: 8 },
    ],
  },
  {
    ak_id: "ak_010",
    customer_name: "极速脚本测试号",
    bd_name: "周明远",
    category: "建议关停型",
    weeklyData: [
      { week: WEEKS[0], chars: 510_000, views: 890, submitted: 140, failed: 12, succeeded: 128, downloaded: 15 },
      { week: WEEKS[1], chars: 580_000, views: 350, submitted: 158, failed: 15, succeeded: 143, downloaded: 9 },
      { week: WEEKS[2], chars: 620_000, views: 180, submitted: 170, failed: 16, succeeded: 154, downloaded: 6 },
      { week: WEEKS[3], chars: 690_000, views: 95, submitted: 185, failed: 18, succeeded: 167, downloaded: 5 },
    ],
  },
  {
    ak_id: "ak_011",
    customer_name: "幻影动漫配音组",
    bd_name: "陈思瑶",
    category: "建议关停型",
    weeklyData: [
      { week: WEEKS[0], chars: 450_000, views: 1_500, submitted: 92, failed: 3, succeeded: 89, downloaded: 70 },
      { week: WEEKS[1], chars: 530_000, views: 460, submitted: 110, failed: 4, succeeded: 106, downloaded: 84 },
      { week: WEEKS[2], chars: 590_000, views: 310, submitted: 124, failed: 4, succeeded: 120, downloaded: 96 },
      { week: WEEKS[3], chars: 640_000, views: 240, submitted: 136, failed: 5, succeeded: 131, downloaded: 105 },
    ],
  },

  // === 4. 高失败预警型（2 家：生成失败率 ≥ 25%，硬失败/超时流失高危）===
  {
    ak_id: "ak_016",
    customer_name: "锐思英语口语社",
    bd_name: "林晓峰",
    category: "高失败预警型",
    weeklyData: [
      { week: WEEKS[0], chars: 165_000, views: 34_000, submitted: 90, failed: 5, succeeded: 85, downloaded: 72 },
      { week: WEEKS[1], chars: 172_000, views: 36_000, submitted: 96, failed: 7, succeeded: 89, downloaded: 74 },
      { week: WEEKS[2], chars: 190_000, views: 31_000, submitted: 124, failed: 22, succeeded: 102, downloaded: 80 },
      { week: WEEKS[3], chars: 210_000, views: 19_500, submitted: 160, failed: 68, succeeded: 92, downloaded: 74 },
    ],
  },
  {
    ak_id: "ak_017",
    customer_name: "晨星电商直播间",
    bd_name: "赵婉清",
    category: "高失败预警型",
    weeklyData: [
      { week: WEEKS[0], chars: 140_000, views: 28_000, submitted: 80, failed: 4, succeeded: 76, downloaded: 64 },
      { week: WEEKS[1], chars: 155_000, views: 31_000, submitted: 88, failed: 6, succeeded: 82, downloaded: 68 },
      { week: WEEKS[2], chars: 168_000, views: 26_000, submitted: 100, failed: 18, succeeded: 82, downloaded: 65 },
      { week: WEEKS[3], chars: 185_000, views: 16_200, submitted: 120, failed: 42, succeeded: 78, downloaded: 62 },
    ],
  },

  // === 5. 低下载 / Badcase 预警型（2 家：生成成功多但几乎不下载，效果不满隐性流失）===
  {
    ak_id: "ak_018",
    customer_name: "麦田知识科普馆",
    bd_name: "陈思瑶",
    category: "低下载Badcase型",
    weeklyData: [
      { week: WEEKS[0], chars: 180_000, views: 42_000, submitted: 65, failed: 2, succeeded: 63, downloaded: 48 },
      { week: WEEKS[1], chars: 195_000, views: 44_000, submitted: 70, failed: 3, succeeded: 67, downloaded: 50 },
      { week: WEEKS[2], chars: 215_000, views: 28_000, submitted: 78, failed: 3, succeeded: 75, downloaded: 39 },
      { week: WEEKS[3], chars: 245_000, views: 6_400, submitted: 86, failed: 4, succeeded: 82, downloaded: 9 },
    ],
  },
  {
    ak_id: "ak_019",
    customer_name: "灵动演绎工作室",
    bd_name: "周明远",
    category: "低下载Badcase型",
    weeklyData: [
      { week: WEEKS[0], chars: 120_000, views: 24_000, submitted: 42, failed: 2, succeeded: 40, downloaded: 30 },
      { week: WEEKS[1], chars: 135_000, views: 21_000, submitted: 48, failed: 3, succeeded: 45, downloaded: 26 },
      { week: WEEKS[2], chars: 150_000, views: 14_000, submitted: 52, failed: 3, succeeded: 49, downloaded: 16 },
      { week: WEEKS[3], chars: 165_000, views: 4_800, submitted: 54, failed: 4, succeeded: 50, downloaded: 7 },
    ],
  },

  // === 6. 潜力观察型（2 家：消耗仅 5 万字符，分发量高达 20 万+）===
  {
    ak_id: "ak_012",
    customer_name: "拾光治愈电台",
    bd_name: "赵婉清",
    category: "潜力观察型",
    weeklyData: [
      { week: WEEKS[0], chars: 48_000, views: 195_000, submitted: 18, failed: 0, succeeded: 18, downloaded: 17 },
      { week: WEEKS[1], chars: 50_000, views: 215_000, submitted: 20, failed: 1, succeeded: 19, downloaded: 18 },
      { week: WEEKS[2], chars: 50_000, views: 230_000, submitted: 20, failed: 0, succeeded: 20, downloaded: 19 },
      { week: WEEKS[3], chars: 50_000, views: 248_000, submitted: 21, failed: 0, succeeded: 21, downloaded: 20 },
    ],
  },
  {
    ak_id: "ak_013",
    customer_name: "三分钟影评工作室",
    bd_name: "林晓峰",
    category: "潜力观察型",
    weeklyData: [
      { week: WEEKS[0], chars: 45_000, views: 182_000, submitted: 16, failed: 0, succeeded: 16, downloaded: 15 },
      { week: WEEKS[1], chars: 50_000, views: 205_000, submitted: 19, failed: 0, succeeded: 19, downloaded: 18 },
      { week: WEEKS[2], chars: 50_000, views: 224_000, submitted: 18, failed: 1, succeeded: 17, downloaded: 16 },
      { week: WEEKS[3], chars: 50_000, views: 260_000, submitted: 20, failed: 0, succeeded: 20, downloaded: 19 },
    ],
  },

  // === 7. 常规平稳型（2 家：中等消耗与常规播放，作为基线客户）===
  {
    ak_id: "ak_014",
    customer_name: "青禾农业短视频",
    bd_name: "周明远",
    category: "常规平稳型",
    weeklyData: [
      { week: WEEKS[0], chars: 180_000, views: 32_000, submitted: 44, failed: 2, succeeded: 42, downloaded: 34 },
      { week: WEEKS[1], chars: 210_000, views: 38_000, submitted: 50, failed: 2, succeeded: 48, downloaded: 39 },
      { week: WEEKS[2], chars: 195_000, views: 35_000, submitted: 48, failed: 1, succeeded: 47, downloaded: 38 },
      { week: WEEKS[3], chars: 220_000, views: 41_000, submitted: 52, failed: 2, succeeded: 50, downloaded: 41 },
    ],
  },
  {
    ak_id: "ak_015",
    customer_name: "悦动健身私教课",
    bd_name: "陈思瑶",
    category: "常规平稳型",
    weeklyData: [
      { week: WEEKS[0], chars: 240_000, views: 48_000, submitted: 58, failed: 2, succeeded: 56, downloaded: 46 },
      { week: WEEKS[1], chars: 260_000, views: 52_000, submitted: 62, failed: 3, succeeded: 59, downloaded: 49 },
      { week: WEEKS[2], chars: 250_000, views: 49_000, submitted: 60, failed: 2, succeeded: 58, downloaded: 48 },
      { week: WEEKS[3], chars: 275_000, views: 56_000, submitted: 66, failed: 2, succeeded: 64, downloaded: 53 },
    ],
  },
];

export function seedDatabase(silent = false): {
  customers: number;
  rows: number;
  memories: number;
} {
  const db = getDb();

  db.exec("DELETE FROM api_usage_weekly;");
  db.exec("DELETE FROM memory_rules;");
  db.exec("DELETE FROM tasks;");
  db.exec("DELETE FROM sqlite_sequence WHERE name IN ('api_usage_weekly', 'memory_rules');");

  const insertUsage = db.prepare(`
    INSERT INTO api_usage_weekly (
      ak_id, customer_name, bd_name, week_label,
      chars_used, video_views,
      tasks_submitted, tasks_failed, tasks_succeeded, tasks_downloaded
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec("BEGIN TRANSACTION;");
  try {
    for (const customer of CUSTOMERS) {
      for (const item of customer.weeklyData) {
        insertUsage.run(
          customer.ak_id,
          customer.customer_name,
          customer.bd_name,
          item.week,
          item.chars,
          item.views,
          item.submitted,
          item.failed,
          item.succeeded,
          item.downloaded
        );
      }
    }

    const insertMemory = db.prepare(`
      INSERT INTO memory_rules (ak_id, customer_name, rule_type, reason, valid_until, created_by)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    insertMemory.run(
      "ak_011",
      "幻影动漫配音组",
      "grace_period",
      "BD 陈思瑶报备：客户正在预制新番动漫全季配音，暂未上线发布，申请宽限至 2026-W12 暂缓关停",
      "2026-W12",
      "ops_lead"
    );

    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  const totalCount = db
    .prepare("SELECT COUNT(*) AS cnt FROM api_usage_weekly")
    .get() as { cnt: number };
  const customerCount = db
    .prepare("SELECT COUNT(DISTINCT ak_id) AS cnt FROM api_usage_weekly")
    .get() as { cnt: number };
  const memoryCount = db
    .prepare("SELECT COUNT(*) AS cnt FROM memory_rules")
    .get() as { cnt: number };

  if (!silent) {
    console.log("✅ 数据库初始化与 v0.2 全链路漏斗仿真数据注入完成！");
    console.log(
      `📊 共写入 ${customerCount.cnt} 个客户 × ${WEEKS.length} 周 = ${totalCount.cnt} 条记录，${memoryCount.cnt} 条跨周期记忆示例规则。\n`
    );

    const summary = CUSTOMERS.map((c) => {
      const w10 = c.weeklyData[3];
      const failRate = w10.submitted > 0 ? `${((w10.failed / w10.submitted) * 100).toFixed(1)}%` : "-";
      const dlRate = w10.succeeded > 0 ? `${((w10.downloaded / w10.succeeded) * 100).toFixed(1)}%` : "-";
      return {
        ak_id: c.ak_id,
        客户名: c.customer_name,
        预设类型: c.category,
        "W10消耗": w10.chars.toLocaleString(),
        "W10失败率": failRate,
        "W10下载率": dlRate,
      };
    });
    console.table(summary);
  }

  return {
    customers: customerCount.cnt,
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
