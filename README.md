# AI API 全链路漏斗监测与算力成本治理 Agent (`tts-ops-agent`)

> 一个面向 **AI API / AIGC 产品商业化运营与客户留存排查** 场景的本地 Agent 实战项目（内置语音/多模态内容生成场景仿真数据，支持本地 CSV 导入真实脱敏日志）。采用 **Router / Worker 异步解耦 + SQLite WAL 本地持久化 + Watchdog 超时熔断 + 跨会话业务记忆（防误杀 & 干预复测）** 架构，配备本地可视化控制台与飞书交互式告警卡片推送。

---

## 一、项目背景与通用业务痛点

在 **AIGC 内容生成产品（视频/数字人/图像/语音）与大模型 API（MaaS）** 的日常运营中，产品运营与商业化团队普遍面临四类高频痛点：

1. **生成失败率飙升导致“硬流失”**：客户调用生成接口频繁超时、触发限流或因素材不合规报错（`tasks_failed / tasks_submitted >= 25%`），如果运营没有在第一时间介入排障，客户很快就会静默流失。
2. **“生成了但没下载”的隐性 Badcase 流失**：任务状态虽然成功，但客户只看不导（`tasks_downloaded / tasks_succeeded < 25%`），往往意味着生成质量不达预期（如口型/音色/画质翻车或 Prompt 效果不符）。靠人工很难每周从大盘里筛出这类隐性 Badcase 客户。
3. **高消耗 × 低产出的算力空耗**：部分客户持续产生高额推理消耗（如异常脚本重试、低质刷量、测试账号未下线），却几乎没有有效产出分发，持续侵蚀 GPU 算力配额与毛利。
4. **传统无状态脚本易“误杀”且无法追踪挽留效果**：BD 报备“客户正在灰度预制素材，给 2 周宽限”或运营“已排查 Badcase 并发送新版教程，观察 2 周”后，无状态监控脚本次周仍会重复误报警，也无法自动对比干预前后的**周环比恢复情况**。

本项目围绕以上痛点构建了一套可本地开箱运行的运营治理闭环：**本地 CSV 导入 → 5 步全链路漏斗分级（高失败 / 低下载 / 空耗） → 跨周期记忆（宽限防误杀 + 干预复测） → 排查/挽留话术生成 → 飞书卡片推送**。

---

## 二、多场景适配能力（内置语音/内容生成演示，支持本地 CSV 直接接真实数据）

核心数据模型抽象为 **「发起生成 → 成功/失败 → 成片下载 → 有效分发 × 算力消耗 × 跨周期记忆」**，更换表头映射即可直接用于多类 AI 产品运营场景：

| 适用 AI 商业化场景 | 算力/调用维度 | 漏斗异常雷达（Badcase & 流失） | 典型治理动作 |
| :--- | :--- | :--- | :--- |
| **AIGC 视频/数字人/语音产品（默认场景）** | 字符/积分消耗 (`chars_used`) | 高失败率 (`>=25%`) · 生成未下载 (`<25%`) · 高耗低播 | 研发排障、Badcase 抽检挽留、空耗限流、高 ROI 扩量 |
| **大模型 MaaS / LLM API** | 周度 Token / 调用量 | 接口报错率飙升 · 生成结果低采纳/高重试 | 排查 Prompt/限流异常、识别死循环空跑脚本 |
| **AI 图像/设计生成工具** | 抽卡次数 / 推理积分 | 生成超时失败 · 高抽卡零导出 (`downloaded/succeeded`) | 定位模型风格 Badcase、定向推送教程与积分补偿 |
| **企业级 SaaS / Agent 配额治理** | 高成本工具调用 / 并发配额 | 任务执行失败率 · 产出采纳率 | 动态配额调度、灰度期宽限防误杀与复测验证 |

---

## 三、核心架构设计

```mermaid
flowchart TB
    User["运营人员（Web 控制台 / 本地 CSV / CLI 对话）"] --> Router
    Cron["定时调度器（node-cron: 每周一 09:00）"] --> Router
    FeishuCB["飞书交互卡片双向回调\n(POST /api/feishu/callback)"] -->|"写入宽限/干预记忆 + 触发重算"| Router

    subgraph Core["Agent 核心解耦架构 (v0.4)"]
        Router["Router（轻量路由 & Tool Calling 对话层）\n• OpenAI Function Calling 按需调用 6 大只读查库工具\n• 自然语言提取「宽限期」或「干预复测」写入 memory_rules\n• 毫秒级生成 pending 工单，绝不阻塞交互"]
        Worker["Worker（异步巡检执行器）\n• 原子领单 + 乐观锁回写 (AND status='running') + AbortController 超时中断\n• 动态阈值 5 步漏斗多风险标签分级 + ISO 连续周/周环比 + 双记忆并存\n• 精简聚合上下文调用 OpenAI LLM 生成周报与话术（故障自动降级离线引擎）"]
        Watchdog["Watchdog（看门狗）\n• 定期巡查 running 超时 >60s 任务\n• 自动标记 failed 熔断并记录 logs/watchdog.log（防迟到 Worker 覆写）"]
    end

    subgraph Storage["SQLite 本地持久化层（data/tts_ops.db, WAL 模式）"]
        T1["api_usage_weekly（算力消耗 + 发起/失败/成功/下载全链路漏斗）"]
        T2["tasks（异步巡检任务状态机）"]
        T3["memory_rules（grace_period 宽限防误杀 + intervention_watch 干预复测）"]
        T4["rule_settings（持久化动态业务分级阈值）"]
    end

    Csv["本地脱敏 CSV 导入器\n（中英文表头映射、漏斗一致性校验与截断告警）"] --> T1
    Router -->|"写入工单 / 业务记忆 / 规则配置"| Storage
    Storage -->|"轮询 + 事件消费"| Worker
    Watchdog -.->|"超时巡检熔断"| T2
    Worker --> Output["产物输出\n• 本地 Web 控制台（漏斗看板 / 可配阈值 / LLM 话术双视图 / 飞书回调模拟器）\n• 飞书交互式告警卡片（含一键宽限/标记排查快捷按钮）"]
    Output -.->|"群内点击快捷按钮"| FeishuCB
```

### 核心工程与运营设计亮点
- **全链路 5 步漏斗 + 多风险标签 & ISO-8601 严谨周期（v0.3 增强）**：
  - 并行计算 `算力空耗 / 硬失败预警 / 低下载 Badcase` 三类风险并输出 `risk_tags` 与 `secondary_risk_notes`，即使客户处于宽限期也不遗漏并发流失信号；
  - 采用标准 ISO-8601 周日历（兼容 52/53 周跨年），严格校验相邻周连续性避免缺周误关停，日期型有效期按目标周计算确保历史回测完全幂等。
- **双模式跨会话记忆并存（防误杀 + 干预复测）**：
  - 按 `(ak_id, rule_type)` 独立匹配规则，同一客户可同时持有 `grace_period` 与 `intervention_watch` 不再互相覆盖；
  - 干预后恢复为任意健康态（`常规平稳` / `健康高产` / `潜力观察`）均可自动标记 **「✅ 挽留复测已恢复」**。
- **可配置业务阈值（v0.4 新增）**：分级阈值持久化至 SQLite `rule_settings`，支持在 Web 控制台弹窗一键调参/重置并即时触发重新巡检。
- **Agent Tool Calling 按需查库 + 精简上下文（v0.4 新增）**：
  - 数据问答升级为最多 4 轮的 OpenAI Function Calling 循环（内置 `get_overview_kpi`、`list_customers_by_tier`、`get_customer_detail`、`get_bd_waste_ranking`、`list_memory_rules`、`get_rule_thresholds` 6 大只读工具），彻底告别全量 JSON 灌入 Prompt；
  - 周报与 BD 话术生成采用精简聚合载荷（大盘汇总 + 异常/观察明细上限 + 标杆 Top 10），大规模客户场景下保持可控 Token 成本，并在 API 故障时自动降级本地离线引擎。
- **并发可靠 & 飞书双向闭环（v0.3–v0.4 增强）**：
  - Worker 采用 `WHERE id = ? AND status = 'running'` 乐观锁回写 + `AbortController` 真实请求取消，杜绝迟到任务覆写 Watchdog 熔断结果；
  - 飞书告警卡片内嵌一键宽限/标记排查按钮，后端提供 `POST /api/feishu/callback`（支持 URL Verification 握手、Token 校验与飞书 v1/v2 卡片回调），控制台内置本地回调模拟器可离线闭环演练。
- **本地零泄露 CSV 导入 + 零编译依赖**：基于 Node.js `>= 22.13` 原生 `node:sqlite`（WAL 模式）+ TypeScript；CSV 导入支持中英文别名映射、下载数超成功数自动钳制与数据异常告警，数据 100% 落在本地 SQLite。

---

## 四、默认业务规则（全链路健康度分级）

以下规则定义于 `src/rules/healthClassifier.ts`，可按各自业务指标口径自由调整：

| 健康度分级 | 触发规则（默认阈值） | 流失/风险信号 | 运营治理动作 |
| :--- | :--- | :--- | :--- |
| 🔴 **建议关停** | 连续 **≥ 2 周** `chars_used > 300,000` 且 `video_views < 1,000`（无有效宽限） | 算力空耗风险 | P0：建议限流/回收配额，同步 BD 通知客户 |
| 💥 **高失败预警** | 周发起生成 `>= 10` 次且 **失败率 `>= 25%`**（无有效干预观察） | 硬失败流失风险 | P0：优先联动研发查超时/限流日志或素材报错，防止硬流失 |
| 🔍 **低下载预警** | 周生成成功 `>= 10` 次且 **下载率 `< 25%`**（无有效干预观察） | 效果不满/Badcase 流失风险 | P1：抽检未导出样本定位 Badcase，回访发教程或补偿挽留 |
| 🟠 **空耗预警** | 本周**首次**出现 `chars_used > 300,000` 且 `video_views < 1,000` | 算力空耗风险 | P1：BD 48 小时内联系客户核查接口调用或上线节奏 |
| 🩺 **干预复测观察** | 命中 `intervention_watch` 有效干预记忆的高失败/低下载客户 | 挽留复测中 | 自动追踪周环比变化，指标恢复正常后标记「复测已恢复平稳」 |
| 🟣 **宽限期观察** | 命中 `grace_period` 有效宽限记忆的空耗客户 | 记忆防误杀 | 自动暂缓关停，周报同步 BD 备注原因与截止周次 |
| 🌟 **潜力观察** | `chars_used < 100,000` 且 `video_views >= 50,000` | 无明显风险 | 高 ROI 潜力客户，建议 BD 主动扩量与升级合作 |
| 🟢 **健康高产** | `chars_used >= 200,000` 且 `video_views >= 50,000` | 无明显风险 | 核心优质客户，维持高优先级稳定算力保障 |

---

## 五、项目目录结构

```text
tts-ops-agent/
├── public/                     # 本地可视化控制台前端（HTML/CSS/JS）
│   ├── index.html              # 漏斗 KPI 看板 + CSV 拖拽导入弹窗 + 对话/周报/话术视图
│   ├── styles.css
│   └── app.js
├── src/
│   ├── config.ts               # 环境变量加载（API_BASE / API_KEY / MODEL / PORT / FEISHU）
│   ├── types.ts                # 核心业务类型定义（含全链路漏斗与流失信号）
│   ├── index.ts                # CLI 统一入口（web / inspect / import / chat / memory / daemon）
│   ├── db/
│   │   ├── index.ts            # SQLite 连接、表初始化与平滑列迁移
│   │   ├── csvImporter.ts      # 本地 CSV 解析、中英文表头映射与 upsert/replace 导入
│   │   └── seed.ts             # 19 家虚拟客户 × 4 周全链路仿真数据生成器
│   ├── rules/
│   │   ├── healthClassifier.ts # 多风险标签漏斗分级引擎、ISO 连续周校验与双记忆匹配
│   │   ├── ruleConfigService.ts# 动态业务分级阈值持久化（SQLite rule_settings）
│   │   └── weekUtils.ts        # 标准 ISO-8601 周日历计算（兼容 52/53 周跨年）
│   ├── llm/
│   │   └── client.ts           # OpenAI 兼容大模型调用（Tool Calling 循环 + 精简载荷 + 异常自动降级）
│   ├── agent/
│   │   ├── router.ts           # Router：自然语言问答、宽限/干预记忆录入、异步派单
│   │   ├── tools.ts            # Agent 6 大只读按需查库工具与精简上下文构造器
│   │   ├── worker.ts           # Worker：乐观锁异步巡检、AbortController 超时中断与报告生成
│   │   ├── memoryService.ts    # memory_rules 跨周期记忆增删查与过期清理
│   │   └── watchdog.ts         # Watchdog：running 超 60s 自动标记 failed 并告警
│   ├── integrations/
│   │   └── feishu.ts           # 飞书交互式告警卡片推送 + 快捷按钮双向回调处理器
│   ├── scheduler/
│   │   └── cron.ts             # node-cron 每周一 09:00 定时巡检调度
│   ├── web/
│   │   └── server.ts           # 本地控制台 HTTP 服务与 REST API（CSV/规则阈值/飞书回调/安全加固）
│   └── tests/
│       ├── memoryLoop.test.ts  # 跨会话记忆与防误杀闭环自动化测试
│       ├── funnelLoop.test.ts  # 高失败/未下载 Badcase 监测 + 干预复测 + CSV 导入闭环测试
│       ├── reliability.test.ts # v0.3 核心边界与可靠性专项测试（T1–T8）
│       └── v04Upgrade.test.ts  # v0.4 可配阈值 + Tool Calling + 飞书双向回调专项测试
├── .env.example
├── .gitignore
├── package.json
└── tsconfig.json
```

---

## 六、本地快速运行

### 1. 环境准备
- 安装 **Node.js `>= 22.13`**（内置原生 `node:sqlite`，无需额外编译工具链）

### 2. 克隆与安装依赖
```bash
git clone https://github.com/hachimi-zp/tts-ops-agent.git
cd tts-ops-agent
npm install
```

复制 `.env.example` 为 `.env`（**可选**：不填 `API_KEY` 也可直接离线体验完整功能）：
```bash
cp .env.example .env
```

### 3. 初始化数据库与仿真数据
```bash
npm run seed
```

### 4. 启动本地可视化控制台（推荐体验方式）
```bash
npm run web
```
浏览器访问：**`http://localhost:3789`**。

### 5. 本地导入真实脱敏 CSV 数据
- **Web 方式**：点击控制台右上角 **【📥 导入 CSV 数据】**，可下载标准模板、拖拽本地 `.csv` 文件或直接粘贴内容，选择「增量合并」或「全量替换」后自动触发全链路巡检。
- **CLI 方式**：
```bash
npx tsx src/index.ts import ./my_weekly_funnel.csv upsert
```

### 6. 命令行工具与自动化测试
```bash
npm run inspect              # 手动立即触发一次全链路巡检，输出周报与排查/挽留话术
npm run chat                 # 终端对话模式（查高失败/未下载 Badcase、录宽限或干预记忆）
npm run memory:list          # 查看当前所有生效的跨周期业务记忆
npm run test:memory          # 运行“建议关停 -> 录入宽限记忆 -> 移入宽限期观察”自动化测试
npm run test:funnel          # 运行“高失败/低下载识别 -> 干预复测记忆 -> CSV 导入恢复验证”测试
npm run test:reliability     # 运行 v0.3 边界可靠性专项测试（CSV钳制/缺周/乐观锁/正则/LLM降级）
npm run test:v04             # 运行 v0.4 架构升级测试（可配阈值/Tool Calling/飞书双向回调）
npm run test:all             # 一键运行 TypeScript 类型检查 + 全部 4 套自动化测试
npm run watchdog:test        # 模拟任务卡死 75s，验证 Watchdog 60s 超时熔断告警
npm run typecheck            # TypeScript 严格类型检查
npm run daemon               # 启动后台守护服务（每周一 09:00 定时巡检 + Watchdog）
```

---

## 七、控制台核心功能预览

启动 `npm run web` 打开 `http://localhost:3789` 后，界面包含 **5 大核心能力**：

1. **顶部全链路 KPI 概览**：实时聚合展示本周算力消耗与覆盖客户数、**全局生成失败率（硬失败雷达）**、**生成→下载转化率（Badcase 雷达）**，以及建议关停/空耗与记忆观察数量。
2. **本地 CSV 导入、规则阈值配置 & 演示数据重置**：点击顶部 **【📥 导入 CSV 数据】** 支持拖拽或粘贴脱敏日志并自动重算漏斗与周环比；点击 **【🎛️ 规则阈值】** 可视化修改并持久化业务分级阈值；点击 **【🔄 重置演示数据】** 可随时还原 19 家仿真客户。
3. **左侧「运营对话窗口（Router + Tool Calling）」**：支持一键点击快捷演示芯片或自然语言输入（如 *“哪些客户生成了没下载或失败率高？”*、*“已对麦田知识科普馆排查Badcase并发送新版教程，观察2周”*），在线模式下通过 Tool Calling 按需查库并展示调用轨迹，即时写入记忆库并联动刷新分级。
4. **右侧「漏斗明细 / 全链路周报 / 排查挽留话术」三视图**：
   - **漏斗与客户分级明细**：逐行展示失败率、下载率（含周环比涨跌标签）、算力消耗、分发量与并发风险副标签，支持按 8 类分级标签一键筛选；
   - **最新全链路周报**：结构化渲染 Markdown 周报，支持一键复制；
   - **一键复制排查/挽留话术**：支持在「按 BD 分组卡片」与「🤖 LLM 完整话术（Markdown）」双视图间自由切换并一键复制。
5. **底部状态机、记忆管理与飞书双向闭环**：实时查看 Worker 工单状态与 Watchdog 熔断演练；区分展示 `宽限防误杀` 与 `干预复测` 两类记忆规则；支持配置飞书群 Webhook 推送带快捷按钮的交互式告警卡片，并在弹窗内直接模拟 `POST /api/feishu/callback` 双向回调落库。
