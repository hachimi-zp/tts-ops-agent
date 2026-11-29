import { getDb } from "./index.js";

interface WeeklyRecord {
  ak_id: string;
  customer_name: string;
  bd_name: string;
  week_label: string;
  chars_used: number;
  video_views: number;
}

interface CustomerProfile {
  ak_id: string;
  customer_name: string;
  bd_name: string;
  category: "健康高产型" | "空耗预警型" | "建议关停型" | "潜力观察型" | "常规平稳型";
  weeklyData: Array<{ week: string; chars: number; views: number }>;
}

const WEEKS = ["2026-W07", "2026-W08", "2026-W09", "2026-W10"] as const;

/**
 * 15 个虚拟客户 × 连续 4 周（2026-W07 ~ 2026-W10）模拟数据
 * 精准埋入 4 类典型业务 Case + 2 个常规基线客户：
 * - 健康高产型（5 家）：每周消耗 50万~100万 字符，分发量 10万+
 * - 空耗预警型（3 家）：最近 1 周（2026-W10）消耗 80万 字符，但分发量为 0
 * - 建议关停型（3 家）：连续 3 周（W08/W09/W10）消耗 >50万 字符，分发量均 <500
 * - 潜力观察型（2 家）：消耗仅 5万 字符，但分发量高达 20万+
 * - 常规平稳型（2 家）：中等消耗与正常分发，用于模拟真实客户池
 */
const CUSTOMERS: CustomerProfile[] = [
  // === 1. 健康高产型（5 家）===
  {
    ak_id: "ak_001",
    customer_name: "星火短剧工场",
    bd_name: "林晓峰",
    category: "健康高产型",
    weeklyData: [
      { week: WEEKS[0], chars: 620_000, views: 185_000 },
      { week: WEEKS[1], chars: 740_000, views: 240_000 },
      { week: WEEKS[2], chars: 810_000, views: 310_000 },
      { week: WEEKS[3], chars: 920_000, views: 365_000 },
    ],
  },
  {
    ak_id: "ak_002",
    customer_name: "极光有声书社",
    bd_name: "林晓峰",
    category: "健康高产型",
    weeklyData: [
      { week: WEEKS[0], chars: 540_000, views: 128_000 },
      { week: WEEKS[1], chars: 580_000, views: 145_000 },
      { week: WEEKS[2], chars: 610_000, views: 162_000 },
      { week: WEEKS[3], chars: 650_000, views: 190_000 },
    ],
  },
  {
    ak_id: "ak_003",
    customer_name: "云帆跨境电商MCN",
    bd_name: "陈思瑶",
    category: "健康高产型",
    weeklyData: [
      { week: WEEKS[0], chars: 780_000, views: 295_000 },
      { week: WEEKS[1], chars: 830_000, views: 330_000 },
      { week: WEEKS[2], chars: 890_000, views: 380_000 },
      { week: WEEKS[3], chars: 960_000, views: 420_000 },
    ],
  },
  {
    ak_id: "ak_004",
    customer_name: "知行科普课堂",
    bd_name: "周明远",
    category: "健康高产型",
    weeklyData: [
      { week: WEEKS[0], chars: 510_000, views: 112_000 },
      { week: WEEKS[1], chars: 550_000, views: 134_000 },
      { week: WEEKS[2], chars: 590_000, views: 151_000 },
      { week: WEEKS[3], chars: 630_000, views: 176_000 },
    ],
  },
  {
    ak_id: "ak_005",
    customer_name: "蓝鲸游戏解说联盟",
    bd_name: "陈思瑶",
    category: "健康高产型",
    weeklyData: [
      { week: WEEKS[0], chars: 690_000, views: 215_000 },
      { week: WEEKS[1], chars: 720_000, views: 238_000 },
      { week: WEEKS[2], chars: 850_000, views: 274_000 },
      { week: WEEKS[3], chars: 880_000, views: 305_000 },
    ],
  },

  // === 2. 空耗预警型（3 家：最近 1 周消耗 80 万字符，分发量为 0）===
  {
    ak_id: "ak_006",
    customer_name: "快音矩阵科技",
    bd_name: "周明远",
    category: "空耗预警型",
    weeklyData: [
      { week: WEEKS[0], chars: 320_000, views: 68_000 },
      { week: WEEKS[1], chars: 350_000, views: 72_000 },
      { week: WEEKS[2], chars: 410_000, views: 54_000 },
      { week: WEEKS[3], chars: 800_000, views: 0 },
    ],
  },
  {
    ak_id: "ak_007",
    customer_name: "微芒智能剪辑",
    bd_name: "林晓峰",
    category: "空耗预警型",
    weeklyData: [
      { week: WEEKS[0], chars: 260_000, views: 45_000 },
      { week: WEEKS[1], chars: 290_000, views: 41_000 },
      { week: WEEKS[2], chars: 310_000, views: 38_000 },
      { week: WEEKS[3], chars: 800_000, views: 0 },
    ],
  },
  {
    ak_id: "ak_008",
    customer_name: "出海严选数字人",
    bd_name: "赵婉清",
    category: "空耗预警型",
    weeklyData: [
      { week: WEEKS[0], chars: 420_000, views: 89_000 },
      { week: WEEKS[1], chars: 460_000, views: 92_000 },
      { week: WEEKS[2], chars: 490_000, views: 81_000 },
      { week: WEEKS[3], chars: 800_000, views: 0 },
    ],
  },

  // === 3. 建议关停型（3 家：连续 3 周消耗 >50 万字符，分发量均 <500）===
  {
    ak_id: "ak_009",
    customer_name: "灰犀牛批量搬运社",
    bd_name: "赵婉清",
    category: "建议关停型",
    weeklyData: [
      { week: WEEKS[0], chars: 480_000, views: 3_200 },
      { week: WEEKS[1], chars: 560_000, views: 410 },
      { week: WEEKS[2], chars: 640_000, views: 220 },
      { week: WEEKS[3], chars: 710_000, views: 120 },
    ],
  },
  {
    ak_id: "ak_010",
    customer_name: "极速脚本测试号",
    bd_name: "周明远",
    category: "建议关停型",
    weeklyData: [
      { week: WEEKS[0], chars: 510_000, views: 890 },
      { week: WEEKS[1], chars: 580_000, views: 350 },
      { week: WEEKS[2], chars: 620_000, views: 180 },
      { week: WEEKS[3], chars: 690_000, views: 95 },
    ],
  },
  {
    ak_id: "ak_011",
    customer_name: "幻影动漫配音组",
    bd_name: "陈思瑶",
    category: "建议关停型",
    weeklyData: [
      { week: WEEKS[0], chars: 450_000, views: 1_500 },
      { week: WEEKS[1], chars: 530_000, views: 460 },
      { week: WEEKS[2], chars: 590_000, views: 310 },
      { week: WEEKS[3], chars: 640_000, views: 240 },
    ],
  },

  // === 4. 潜力观察型（2 家：消耗仅 5 万字符，分发量高达 20 万+）===
  {
    ak_id: "ak_012",
    customer_name: "拾光治愈电台",
    bd_name: "赵婉清",
    category: "潜力观察型",
    weeklyData: [
      { week: WEEKS[0], chars: 48_000, views: 195_000 },
      { week: WEEKS[1], chars: 50_000, views: 215_000 },
      { week: WEEKS[2], chars: 50_000, views: 230_000 },
      { week: WEEKS[3], chars: 50_000, views: 248_000 },
    ],
  },
  {
    ak_id: "ak_013",
    customer_name: "三分钟影评工作室",
    bd_name: "林晓峰",
    category: "潜力观察型",
    weeklyData: [
      { week: WEEKS[0], chars: 45_000, views: 182_000 },
      { week: WEEKS[1], chars: 50_000, views: 205_000 },
      { week: WEEKS[2], chars: 50_000, views: 224_000 },
      { week: WEEKS[3], chars: 50_000, views: 260_000 },
    ],
  },

  // === 5. 常规平稳型（2 家：中等消耗与常规播放，作为基线客户）===
  {
    ak_id: "ak_014",
    customer_name: "青禾农业短视频",
    bd_name: "周明远",
    category: "常规平稳型",
    weeklyData: [
      { week: WEEKS[0], chars: 180_000, views: 32_000 },
      { week: WEEKS[1], chars: 210_000, views: 38_000 },
      { week: WEEKS[2], chars: 195_000, views: 35_000 },
      { week: WEEKS[3], chars: 220_000, views: 41_000 },
    ],
  },
  {
    ak_id: "ak_015",
    customer_name: "悦动健身私教课",
    bd_name: "陈思瑶",
    category: "常规平稳型",
    weeklyData: [
      { week: WEEKS[0], chars: 240_000, views: 48_000 },
      { week: WEEKS[1], chars: 260_000, views: 52_000 },
      { week: WEEKS[2], chars: 250_000, views: 49_000 },
      { week: WEEKS[3], chars: 275_000, views: 56_000 },
    ],
  },
];

function seed(): void {
  const db = getDb();

  // 清空旧的模拟数据并重置自增 ID，确保重复执行 seed 脚本时结果干净一致
  db.exec("DELETE FROM api_usage_weekly;");
  db.exec("DELETE FROM memory_rules;");
  db.exec("DELETE FROM tasks;");
  db.exec("DELETE FROM sqlite_sequence WHERE name IN ('api_usage_weekly', 'memory_rules');");

  const insertUsage = db.prepare(`
    INSERT INTO api_usage_weekly (ak_id, customer_name, bd_name, week_label, chars_used, video_views)
    VALUES (?, ?, ?, ?, ?, ?)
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
          item.views
        );
      }
    }

    // 预置 1 条跨周业务记忆示例，便于后续演示“跨会话记忆豁免机制”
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

  // 统计验证
  const totalCount = db
    .prepare("SELECT COUNT(*) AS cnt FROM api_usage_weekly")
    .get() as { cnt: number };
  const customerCount = db
    .prepare("SELECT COUNT(DISTINCT ak_id) AS cnt FROM api_usage_weekly")
    .get() as { cnt: number };
  const memoryCount = db
    .prepare("SELECT COUNT(*) AS cnt FROM memory_rules")
    .get() as { cnt: number };

  console.log("✅ 数据库初始化与模拟数据注入完成！");
  console.log(
    `📊 共写入 ${customerCount.cnt} 个客户 × ${WEEKS.length} 周 = ${totalCount.cnt} 条用量记录，${memoryCount.cnt} 条跨周记忆示例规则。\n`
  );

  // 打印前 10 条数据供人工核验
  const firstTen = db
    .prepare(
      `SELECT id, ak_id, customer_name, bd_name, week_label, chars_used, video_views
       FROM api_usage_weekly
       ORDER BY id ASC
       LIMIT 10`
    )
    .all() as unknown as Array<WeeklyRecord & { id: number }>;

  console.log("🔍 api_usage_weekly 前 10 条数据预览：");
  console.table(firstTen);

  // 打印 4 类典型业务 Case 在最新一周（2026-W10）的埋点摘要
  console.log("\n🎯 4 类典型业务 Case 埋点核验（按客户分组）：");
  const summary = CUSTOMERS.map((c) => {
    const w10 = c.weeklyData[3];
    return {
      ak_id: c.ak_id,
      客户名: c.customer_name,
      对接BD: c.bd_name,
      预设类型: c.category,
      "W10消耗字符": w10.chars.toLocaleString(),
      "W10分发量": w10.views.toLocaleString(),
    };
  });
  console.table(summary);
}

seed();
