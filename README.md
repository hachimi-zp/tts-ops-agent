# 通用 AI 产品全链路漏斗监测与成本治理 Agent（`v0.6.0`）

> 一个面向 **任意 AI API / AIGC 产品 / 企业级 SaaS 商业化运营与客户留存排查** 场景的本地开箱即用 Agent 项目。采用 **领域无关通用 Schema（`id / name / owner / period / usage / outcome`）+ 多表（2/3/N 张）主键关联 CSV 导入引擎 + 多行业场景预设与自定义术语 + Router / Worker 异步解耦 + OpenAI Tool Calling 按需查库 + SQLite WAL 本地持久化 + Watchdog 乐观锁超时熔断 + 跨周期双记忆（防误杀 & 干预复测）** 架构，配备本地可视化控制台与飞书交互式双向回调闭环。

---

## 一、项目背景与通用业务痛点

在 **大模型 API（MaaS）、AIGC 内容生成（视频/图像/语音/数字人）与企业级 SaaS / Agent 平台** 的日常商业化运营中，运营与客户成功团队普遍面临四类高频痛点：

1. **接口/任务高失败导致的“硬流失”**：客户调用频繁超时、触发限流或入参报错（`failed / submitted >= 25%`），若未及时排障，客户会快速静默流失。
2. **“跑成功了但没采纳/没下载”的隐性 Badcase 流失**：任务状态虽然成功，但客户只看不采纳/不导出（`adopted / succeeded < 25%`），往往意味着模型效果或生成质量不达预期，靠人工很难每周从大盘里筛出。
3. **高消耗 × 低产出的资源空耗**：部分账号持续产生高额推理/额度消耗（异常脚本重试、死循环、测试账号未下线），却几乎没有有效业务产出，持续侵蚀算力配额与毛利。
4. **传统无状态脚本易“误杀”且无法追踪挽留效果**：负责人报备“客户正在灰度验收，宽限 2 周”或运营“已排查 Badcase 并发送新版教程，观察 2 周”后，无状态脚本次周仍会重复报警，也无法自动对比干预前后的**周环比恢复情况**。

---

## 二、3 分钟接入你自己的业务数据（开箱即用指南）

本项目已全面解除特定行业命名绑定——**`id` 就是任意格式的 `id`**（支持纯数字 `10086`、连字符 `org-alpha-01`、自定义 `cust_001` 等），无需修改代码即可适配任意团队：

### 1. 通用标准 10 列 CSV（最小仅需前 3 列 `id,name,period`）

| 字段名 | 是否必填 | 含义说明 | 自动兼容的常见中英文/旧版别名 |
| :--- | :---: | :--- | :--- |
| **`id`** | 必填 | 客户 / 租户 / 账号唯一标识（任意格式） | `id`, `account_id`, `customer_id`, `tenant_id`, `org_id`, `ak_id`, `客户id`, `租户id` |
| **`name`** | 必填 | 客户 / 团队 / 项目名称 | `name`, `customer_name`, `tenant_name`, `客户名`, `客户名称`, `名称` |
| **`period`** | 必填 | 统计周期（推荐 ISO 周 `YYYY-Www`） | `period`, `week_label`, `week`, `周次`, `周期` |
| **`owner`** | 可选 | 对接负责人（CSM / BD / 运营） | `owner`, `csm`, `bd_name`, `负责人`, `客户经理`, `对接bd` |
| **`usage`** | 可选 | 资源消耗量（Token / 积分 / 字符 / GPU 时长） | `usage`, `tokens`, `credits`, `chars_used`, `消耗量`, `算力消耗` |
| **`outcome`** | 可选 | 有效业务产出（采纳量 / 播放量 / 完成单量） | `outcome`, `output`, `video_views`, `有效产出`, `分发量`, `播放量` |
| **`submitted`** | 可选 | 发起请求 / 任务总数（可由 `failed+succeeded` 自动补全） | `submitted`, `requests`, `tasks_submitted`, `发起数`, `请求数` |
| **`failed`** | 可选 | 失败 / 报错数 | `failed`, `errors`, `tasks_failed`, `失败数`, `报错数` |
| **`succeeded`** | 可选 | 成功数（可由 `submitted-failed` 自动补全） | `succeeded`, `success`, `tasks_succeeded`, `成功数` |
| **`adopted`** | 可选 | 最终采纳 / 下载 / 导出 / 确认数（自动钳制 ≤ `succeeded`） | `adopted`, `downloaded`, `exported`, `tasks_downloaded`, `采纳数`, `下载数` |

示例 CSV：
```csv
id,name,owner,period,usage,outcome,submitted,failed,succeeded,adopted
10086,星云科技,张敏,2026-W11,180000,12000,150,63,87,70
org-alpha-01,阿尔法企业团队,李明,2026-W11,260000,4500,82,4,78,8
```

### 2. 支持多表关联导入（2 张 / 3 张 / N 张独立 CSV 按主键拼合，`v0.6` 新增）

实际业务中，**「客户 + 负责人/BD 表」**往往来自 CRM，**「制作/生成漏斗表」**来自任务后台，**「算力账单/分发表」**来自计费或内容平台，且各表主键列名常常不统一（如 `id`、`客户编号`、`creator_id`、`billing_uid`）。

- **Web 控制台方式**：点击 **【📥 导入 CSV 数据】→【🔗 多表关联导入】**，一次拖入 2~N 张表（或点击【🧪 加载 3 表关联示例】），为每张表确认角色（维度表 / 事实表）和**自己备注的关联主键列**，点击 **【🔍 预览关联结果】** 核对主键命中率、孤儿 ID 警告与合并样例后一键导入巡检。
- **CLI 一行命令**：使用 `文件路径[:自定义主键列]` 语法一次拼合多张 CSV：
```bash
# 示例：客户与BD表（主键:客户编号） + 制作漏斗表（主键:creator_id） + 算力账单表（主键:billing_uid）
npx tsx src/index.ts import-multi ./customers.csv:客户编号 ./production.csv:creator_id ./billing.csv:billing_uid upsert fact_left
```
- **智能合并能力**：
  - 同表内相同 `(主键, 周期)` 多行明细自动 `SUM` 聚合；
  - 跨多张事实表按实际存在列增量合并，绝不用缺失列覆盖他表真实指标；
  - 支持大小写主键容错、`fact_left`（保留全部事实并标黄未建档 ID）/ `inner`（严格内连接）策略，以及单独上传维度表批量更新历史记录的负责人（如 BD/CSM 交接）。

### 3. 一键切换行业预设或自定义术语

在 Web 控制台点击顶部 **【🌐 业务场景】**，即可一键套用 3 套内置模板，或自由改写消耗单位、产出名称、负责人称谓与采纳动作名，看板、周报、话术与飞书卡片将全自动联动更新：

| 预设模板 | 适用场景 | 主体 & 负责人 | 消耗 (`usage`) / 产出 (`outcome`) | 漏斗口径 |
| :--- | :--- | :--- | :--- | :--- |
| **`general_ai_api`**（默认） | 大模型 MaaS / 通用 AI API | 客户 (`ID`) · 负责人 | 算力/Token 消耗 (`Tokens`) · 有效业务产出 (`次`) | 发起请求 → 调用失败/成功 → 结果采纳 |
| **`aigc_media`** | AIGC 视频 / 语音 / 图像生成 | 客户 (`客户 ID`) · 对接 BD | 算力积分/字符 (`积分`) · 成片分发/播放量 (`次`) | 发起生成 → 生成失败/成功 → 成片下载 |
| **`enterprise_saas`** | 企业级 SaaS / Agent 工作流 | 租户 (`租户 ID`) · 客户成功经理 | 执行额度消耗 (`Credits`) · 有效业务完成量 (`单`) | 任务触发 → 执行异常/完成 → 结果确认 |

---

## 三、核心架构设计

```mermaid
flowchart TB
    User["运营 / CSM 人员（Web 控制台 / 本地 CSV / CLI 对话）"] --> Router
    Cron["定时调度器（node-cron: 每周一 09:00）"] --> Router
    FeishuCB["飞书交互卡片双向回调\n(POST /api/feishu/callback)"] -->|"写入宽限/干预记忆 + 触发重算"| Router

    subgraph Core["Agent 核心解耦架构 (v0.5)"]
        Router["Router（轻量路由 & Tool Calling 对话层）\n• OpenAI Function Calling 按需调用 7 大只读查库工具\n• 动态识别任意格式 ID 与实体名，写入跨周期记忆\n• 毫秒级生成 pending 工单，绝不阻塞交互"]
        Worker["Worker（异步巡检执行器）\n• 原子领单 + 乐观锁回写 (AND status='running') + AbortController 超时中断\n• 动态阈值 5 步漏斗多风险标签分级 + ISO 连续周/周环比 + 双记忆并存\n• 精简聚合上下文调用 OpenAI LLM 生成周报与话术（故障自动降级离线引擎）"]
        Watchdog["Watchdog（看门狗）\n• 定期巡查 running 超时 >60s 任务\n• 自动标记 failed 熔断并记录 logs/watchdog.log（防迟到 Worker 覆写）"]
    end

    subgraph Storage["SQLite 本地持久化层（data/ops_agent.db, WAL 模式 + 旧库自动无损迁移）"]
        T1["usage_metrics_weekly（通用 id/name/owner/period/usage/outcome + 4 步漏斗）"]
        T2["tasks（异步巡检任务状态机）"]
        T3["memory_rules（target_id 宽限防误杀 + 干预复测双记忆）"]
        T4["rule_settings（持久化动态业务分级阈值）"]
        T5["domain_settings（多行业场景预设与自定义术语）"]
    end

    Csv["本地脱敏 CSV 导入器\n（通用/中文/旧版表头映射、漏斗一致性校验与截断告警）"] --> T1
    Router -->|"写入工单 / 记忆 / 阈值 / 场景"| Storage
    Storage -->|"轮询 + 事件消费"| Worker
    Watchdog -.->|"超时巡检熔断"| T2
    Worker --> Output["产物输出\n• 本地 Web 控制台（动态术语看板 / 可配阈值 / LLM 话术双视图 / 飞书回调模拟器）\n• 飞书交互式告警卡片（含一键宽限/标记排查快捷按钮）"]
    Output -.->|"群内点击快捷按钮"| FeishuCB
```

### 核心工程亮点
- **完全通用 Schema + 自动向后兼容（v0.5）**：数据库、API 与 CSV 全面统一为 `id / name / owner / period / usage / outcome / submitted / failed / succeeded / adopted`，老版本数据库（`api_usage_weekly` / `ak_id`）启动时自动无损迁移，旧版 CSV 表头 100% 兼容。
- **多风险标签 & ISO-8601 严谨周期**：并行计算 `资源空耗 / 硬失败预警 / 低采纳 Badcase` 三类风险并输出 `risk_tags` 与 `secondary_risk_notes`；按标准 ISO-8601 周日历（兼容 52/53 周跨年）严格校验连续性避免缺周误关停，历史日期回测完全幂等。
- **双模式跨周期记忆并存**：按 `(target_id, rule_type)` 独立匹配规则，同一主体可同时生效 `grace_period` 与 `intervention_watch`；干预恢复至任意健康态（`常规平稳` / `健康高产` / `潜力观察`）均自动标记恢复。
- **Agent Tool Calling 按需查库 + 精简上下文**：数据问答采用最多 4 轮 OpenAI Function Calling（内置 `get_overview_kpi`、`list_entities_by_tier`、`get_entity_detail`、`get_owner_waste_ranking`、`list_memory_rules`、`get_rule_thresholds`、`get_domain_profile` 7 大只读工具），周报生成采用精简聚合载荷并在 API 异常时自动降级本地离线引擎。
- **并发可靠 & 飞书双向闭环**：Worker 乐观锁回写 + `AbortController` 请求取消防止覆写 Watchdog 熔断结果；飞书卡片内嵌一键宽限/标记排查按钮，后端 `POST /api/feishu/callback` 支持 URL 握手、Token 校验与 v1/v2 卡片回调，控制台内置本地模拟器。

---

## 四、默认业务分级规则（支持 Web 端动态调参持久化）

默认规则定义于 `src/rules/ruleConfigService.ts` 与 `src/rules/healthClassifier.ts`，可在控制台 **【🎛️ 规则阈值】** 中可视化修改并持久化：

| 健康度分级 | 默认触发阈值 | 风险信号 | 默认治理动作 |
| :--- | :--- | :--- | :--- |
| 🔴 **建议关停** | 连续 **≥ 2 期** `usage > 300,000` 且 `outcome < 1,000`（无有效宽限） | 资源空耗风险 | P0：建议限流/回收配额，同步负责人通知核查 |
| 💥 **高失败预警** | `submitted >= 10` 且 **失败率 `>= 25%`**（无有效干预观察） | 硬失败流失风险 | P0：优先联动研发查超时/限流或入参报错日志 |
| 🔍 **低采纳预警** | `succeeded >= 10` 且 **采纳率 `< 25%`**（无有效干预观察） | 效果不满/Badcase 流失风险 | P1：抽检未采纳/未导出样本定位 Badcase 并回访挽留 |
| 🟠 **空耗预警** | 本期**首次**出现 `usage > 300,000` 且 `outcome < 1,000` | 资源空耗风险 | P1：负责人 48 小时内联系核查调用异常或上线节奏 |
| 🩺 **干预复测观察** | 命中 `intervention_watch` 有效干预记忆的高失败/低采纳主体 | 挽留复测中 | 自动追踪周环比恢复，恢复健康态后标记已恢复 |
| 🟣 **宽限期观察** | 命中 `grace_period` 有效宽限记忆的空耗主体 | 记忆防误杀 | 自动暂缓关停并透出并发漏斗风险提醒 |
| 🌟 **潜力观察** | `usage < 100,000` 且 `outcome >= 50,000` | 无明显风险 | 高 ROI 潜力标杆，建议主动运营扩量升级 |
| 🟢 **健康高产** | `usage >= 200,000` 且 `outcome >= 50,000` | 无明显风险 | 核心优质资产，维持高优先级稳定保障 |

---

## 五、项目目录结构

```text
tts-ops-agent/
├── public/                        # 本地可视化控制台前端（纯原生 HTML/CSS/JS，零构建）
│   ├── index.html                 # 动态术语看板 + 业务场景/规则阈值/CSV导入/飞书回调弹窗
│   ├── styles.css
│   └── app.js
├── src/
│   ├── config.ts                  # 环境变量加载与默认 SQLite 路径兼容解析
│   ├── types.ts                   # 通用核心类型定义（EntityEvaluation / DomainProfile / RuleThresholds）
│   ├── index.ts                   # CLI 统一入口（web / inspect / import / chat / memory / daemon）
│   ├── db/
│   │   ├── index.ts               # SQLite WAL 连接、表初始化与旧版数据库自动无损迁移
│   │   ├── csvImporter.ts         # 通用/中英文/旧版表头 CSV 解析、漏斗钳制与 upsert/replace 导入
│   │   ├── multiTableImporter.ts  # 2/3/N 张表主键关联引擎（自定义主键、明细聚合、非覆盖合并与预览）
│   │   └── seed.ts                # 19 个通用主体（cust_001..cust_019）× 4 周仿真数据生成器
│   ├── rules/
│   │   ├── healthClassifier.ts    # 多风险标签漏斗分级引擎、ISO 连续周校验与双记忆匹配
│   │   ├── ruleConfigService.ts   # 动态业务分级阈值持久化（SQLite rule_settings）
│   │   ├── domainProfileService.ts# 多行业场景预设（general_ai_api/aigc_media/enterprise_saas）与自定义术语
│   │   └── weekUtils.ts           # 标准 ISO-8601 周日历计算（兼容 52/53 周跨年）
│   ├── llm/
│   │   └── client.ts              # OpenAI 兼容调用（Tool Calling 4 轮循环 + 精简载荷 + 异常自动降级）
│   ├── agent/
│   │   ├── router.ts              # Router：任意格式 ID 实体消歧、记忆录入、异步派单与对话路由
│   │   ├── tools.ts               # Agent 7 大只读按需查库工具与精简上下文构造器
│   │   ├── worker.ts              # Worker：乐观锁异步巡检、AbortController 超时中断与报告归档
│   │   ├── memoryService.ts       # memory_rules 跨周期记忆增删查与过期清理
│   │   └── watchdog.ts            # Watchdog：running 超 60s 自动标记 failed 并写告警日志
│   ├── integrations/
│   │   └── feishu.ts              # 飞书交互式告警卡片推送 + 快捷按钮双向回调处理器
│   ├── scheduler/
│   │   └── cron.ts                # node-cron 每周一 09:00 定时巡检调度
│   ├── web/
│   │   └── server.ts              # 本地控制台 HTTP 服务与 REST API（含安全加固与请求体上限）
│   └── tests/
│       ├── memoryLoop.test.ts     # 跨会话记忆与防误杀闭环测试
│       ├── funnelLoop.test.ts     # 漏斗监测 + 干预复测 + CSV 导入闭环测试
│       ├── reliability.test.ts    # 核心边界与可靠性专项测试（T1–T8）
│       ├── v04Upgrade.test.ts     # 可配阈值 + Tool Calling + 飞书双向回调专项测试
│       ├── generalization.test.ts # 任意 ID / 旧 CSV / 旧库无损迁移 / 多场景联动测试（G1–G4）
│       └── multiTableImport.test.ts # 多表（2/3/N 张）异名主键关联、明细聚合与维度更新测试（M1–M5）
├── .env.example
├── .gitignore
├── package.json
└── tsconfig.json
```

---

## 六、本地快速运行

### 1. 环境准备
- 安装 **Node.js `>= 22.13`**（内置原生 `node:sqlite`，零 C++ 编译依赖）

### 2. 安装与启动
```bash
git clone https://github.com/hachimi-zp/tts-ops-agent.git
cd tts-ops-agent
npm install
cp .env.example .env   # 可选：不填 API_KEY 也可完整离线体验
npm run seed           # 初始化数据库与 19 个通用仿真主体
npm run web            # 启动控制台，浏览器访问 http://localhost:3789
```

### 3. CLI 与全量自动化测试
```bash
npx tsx src/index.ts import ./my_metrics.csv upsert  # 本地导入单张脱敏 CSV 数据
npx tsx src/index.ts import-multi ./customers.csv:客户编号 ./production.csv:creator_id upsert  # 多表关联导入
npm run inspect              # 手动立即触发一次全链路巡检
npm run chat                 # 终端自然语言对话模式
npm run memory:list          # 查看当前生效的跨周期记忆
npm run test:all             # 一键运行 TypeScript 检查 + 全部 6 套自动化测试
npm run test:multitable      # 运行多表异名主键关联、明细聚合与纯维度更新测试（M1–M5）
npm run test:generalization  # 运行任意 ID / 旧 CSV / 旧库迁移 / 多场景联动测试
npm run watchdog:test        # 验证 Watchdog 60s 超时熔断告警
npm run daemon               # 启动后台守护服务（每周一 09:00 定时巡检 + Watchdog）
```
