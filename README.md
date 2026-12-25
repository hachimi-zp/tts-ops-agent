# FunnelPilot — AI 产品全链路漏斗监测与成本治理 Agent（`v1.0.0`）

[![CI](https://github.com/hachimi-zp/tts-ops-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/hachimi-zp/tts-ops-agent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 22.13](https://img.shields.io/badge/Node.js-%3E%3D22.13-brightgreen.svg)](https://nodejs.org/)

> **FunnelPilot（漏斗副驾驶）** 是一个面向 **AI API / AIGC / 企业级 SaaS 客户成功与成本治理团队** 的本地开箱即用运营决策 Agent（原仓库名 `tts-ops-agent`）。内置 **告警原因追溯 + 规则版本管理与一键回滚 + 历史周期数据回放 + 缺失值与增量更新保护 + 流水金额对账 + 导入批次一键撤回 + 异常行精准定位 + 指标口径说明 + 大模型可逆隐私脱敏 + 一键备份恢复 + 多表/XLSX导入 + 跨周期业务记忆闭环 + 内置 MCP Server**。

---

## 一、项目背景与通用业务痛点

在 **大模型 API（MaaS）、AIGC 内容生成（视频/图像/语音/数字人）与企业级 SaaS / Agent 平台** 的日常商业化运营中，运营与客户成功团队普遍面临四类高频痛点：

1. **接口/任务高失败导致的“硬流失”**：客户调用频繁超时、触发限流或入参报错（`failed / submitted >= 25%`），或失败率虽未破绝对红线但**周环比骤升（`>= +15pp`）**，若未及时排障客户会快速静默流失。
2. **“跑成功了但没采纳/没下载”的隐性 Badcase 流失**：任务状态虽然成功，但客户只看不采纳/不导出（`adopted / succeeded < 25%` 或周环比骤降 `>= 25pp`），往往意味着模型效果或生成质量不达预期，靠人工很难每周从大盘里筛出。
3. **高消耗 × 低产出的资源空耗与大/小客群尺度错配**：部分账号持续产生高额推理/额度消耗却几乎没有有效产出；同时 KA 大客户与 Trial 试用客户体量相差悬殊，“一刀切”阈值容易误杀或漏报。
4. **原始数据割裂 + 无状态脚本易“误杀”**：客户表、制作表、账单表分散在多个 Excel/GBK CSV 文件中且列名/日期格式各异；负责人报备宽限或运营已排查 Badcase 后，无状态脚本次周仍会重复报警，且无法追踪干预后的**周环比恢复走势**。

---

## 二、3 分钟接入你自己的业务数据（开箱即用指南）

本项目已全面解除特定行业命名绑定——**`id` 就是任意格式的 `id`**（支持纯数字 `10086`、连字符 `org-alpha-01`、自定义 `cust_001` 等），支持直接拖入 **`.xlsx`（多 Sheet 自动拆分）与 UTF-8 / GBK / GB18030 `.csv`** 文件，且支持自然日期（`2026-03-05` / `2026/3/5` / `2026年3月5日` / `20260305`）自动归桶至 ISO 周（`2026-W10`）并自动 `SUM` 聚合：

### 1. 通用标准 11 列 Schema（最小仅需前 3 列 `id,name,period`）

| 字段名 | 是否必填 | 含义说明 | 自动兼容的常见中英文/旧版别名 |
| :--- | :---: | :--- | :--- |
| **`id`** | 必填 | 客户 / 租户 / 账号唯一标识（任意格式） | `id`, `account_id`, `customer_id`, `tenant_id`, `org_id`, `ak_id`, `客户id`, `租户id` |
| **`name`** | 必填 | 客户 / 团队 / 项目名称 | `name`, `customer_name`, `tenant_name`, `客户名`, `客户名称`, `名称` |
| **`period`** | 必填 | 统计周期或自然日期（自动归桶 ISO 周 `YYYY-Www`） | `period`, `week_label`, `week`, `date`, `周次`, `周期`, `日期`, `统计日期` |
| **`owner`** | 可选 | 对接负责人（CSM / BD / 运营） | `owner`, `csm`, `bd_name`, `负责人`, `客户经理`, `对接bd` |
| **`segment`** | 可选 | 客群分层（如 `KA` / `SMB` / `Trial` / `Standard`，支持分层阈值） | `segment`, `tier`, `level`, `plan`, `客群分层`, `客户等级`, `套餐等级` |
| **`usage`** | 可选 | 资源消耗量（Token / 积分 / 字符 / GPU 时长） | `usage`, `tokens`, `credits`, `chars_used`, `消耗量`, `算力消耗` |
| **`outcome`** | 可选 | 有效业务产出（采纳量 / 播放量 / 完成单量） | `outcome`, `output`, `video_views`, `有效产出`, `分发量`, `播放量` |
| **`submitted`** | 可选 | 发起请求 / 任务总数（可由 `failed+succeeded` 自动补全） | `submitted`, `requests`, `tasks_submitted`, `发起数`, `请求数` |
| **`failed`** | 可选 | 失败 / 报错数 | `failed`, `errors`, `tasks_failed`, `失败数`, `报错数` |
| **`succeeded`** | 可选 | 成功数（可由 `submitted-failed` 自动补全） | `succeeded`, `success`, `tasks_succeeded`, `成功数` |
| **`adopted`** | 可选 | 最终采纳 / 下载 / 导出 / 确认数（自动钳制 ≤ `succeeded`） | `adopted`, `downloaded`, `exported`, `tasks_downloaded`, `采纳数`, `下载数` |

### 2. 多表 & 多 Sheet `.xlsx` 关联导入 + 列映射模板（`v0.6`–`v0.8`）

实际业务中，**「客户 + 负责人/BD + 分层表」**往往来自 CRM，**「制作/生成漏斗表」**来自任务后台，**「算力账单/分发表」**来自计费或内容平台，且各表主键与业务列名不统一：

- **Web 控制台方式**：点击 **【📥 导入数据 (CSV / XLSX)】→【🔗 多表 / 多 Sheet 关联导入】**：
  - 支持一次拖入 2~N 张 `.csv`（UTF-8 / Windows Excel GBK 自动无乱码转码）或直接拖入**单个多 Sheet `.xlsx` 工作簿**自动拆分所有 Sheet 为独立表卡片；
  - 支持在每张表卡片中自由指定**关联主键列**、展开**非标列自定义映射**（如将 `花费点数` 映射到 `usage`），并点击 **【💾 保存为映射模板】** 持久化到 SQLite，下周导入同名报表时一键套用；
  - 点击 **【🔍 预览关联结果】** 核对主键命中率、孤儿 ID 警告与合并样例后一键导入巡检。
- **CLI 一行命令**：支持 `.csv`、`.xlsx`、`file.xlsx#Sheet名` 与 `:自定义主键列` 语法：
```bash
# 单表导入（自动识别 GBK / UTF-8 / .xlsx 及自然日期归桶）
npx tsx src/index.ts import ./weekly_export.xlsx#制作数据 upsert

# 多表关联导入（或直接传入单个多 Sheet .xlsx 自动拆分全部非空 Sheet 关联）
npx tsx src/index.ts import-multi ./crm.csv:客户编号 ./production.xlsx#漏斗:creator_id upsert fact_left
npx tsx src/index.ts import-multi ./ops_workbook.xlsx upsert fact_left
```

### 3. 一键切换行业预设或自定义术语

在 Web 控制台点击顶部 **【🌐 业务场景】**，即可一键套用 3 套内置模板，或自由改写消耗单位、产出名称、负责人称谓与采纳动作名：

| 预设模板 | 适用场景 | 主体 & 负责人 | 消耗 (`usage`) / 产出 (`outcome`) | 漏斗口径 |
| :--- | :--- | :--- | :--- | :--- |
| **`general_ai_api`**（默认） | 大模型 MaaS / 通用 AI API | 客户 (`ID`) · 负责人 | 算力/Token 消耗 (`Tokens`) · 有效业务产出 (`次`) | 发起请求 → 调用失败/成功 → 结果采纳 |
| **`aigc_media`** | AIGC 视频 / 语音 / 图像生成 | 客户 (`客户 ID`) · 对接 BD | 算力积分/字符 (`积分`) · 成片分发/播放量 (`次`) | 发起生成 → 生成失败/成功 → 成片下载 |
| **`enterprise_saas`** | 企业级 SaaS / Agent 工作流 | 租户 (`租户 ID`) · 客户成功经理 | 执行额度消耗 (`Credits`) · 有效业务完成量 (`单`) | 任务触发 → 执行异常/完成 → 结果确认 |

---

## 三、核心架构与工程亮点

```mermaid
flowchart TB
    User["运营 / CSM 人员（Web 控制台 / 本地 CSV & XLSX / CLI 对话）"] --> Router
    McpClient["外部 AI 工具（Cursor / Claude Desktop / Antigravity）"] <-->|"MCP Stdio JSON-RPC 2.0"| McpServer["内置 MCP Server (src/mcp/server.ts)\n9 大读写工具直连 SQLite"]
    Cron["定时调度器（node-cron: 每周一 09:00）"] --> Router
    FeishuCB["飞书交互卡片双向回调\n(POST /api/feishu/callback)"] -->|"写入宽限/干预记忆 + 触发重算"| Router

    subgraph Core["Agent 核心解耦架构 (v0.8)"]
        Router["Router（多轮会话 & 统一读写 Tool Calling 层）\n• 持久化多轮会话与中文指代消歧（第一个 / 刚才那个）\n• 在线 10 工具统一调用（7 只读 + 3 写提案）+ Human-in-the-loop 写前确认\n• 毫秒级生成 pending 工单，绝不阻塞交互"]
        Worker["Worker（异步巡检执行器）\n• 原子领单 + 乐观锁回写 + AbortController 超时中断\n• 全局+分层差异化阈值 + 周环比突变预警 + 并发风险标签 + 双记忆并存\n• 精简聚合上下文调用 OpenAI LLM 生成周报与话术（故障自动降级离线引擎）"]
        Watchdog["Watchdog（看门狗）\n• 定期巡查 running 超时 >60s 任务，自动标记 failed 熔断"]
    end

    subgraph Storage["SQLite 本地持久化层（data/ops_agent.db, WAL 模式 + 自动无损迁移）"]
        T1["usage_metrics_weekly（id/name/owner/segment/period/usage/outcome + 4 步漏斗）"]
        T2["tasks（异步巡检任务状态机） · chat_sessions（多轮会话与待确认动作）"]
        T3["memory_rules（宽限防误杀 + 干预复测双记忆） · import_templates（列映射模板）"]
        T4["rule_settings + segment_rule_settings（全局 & 客群分层阈值） · domain_settings"]
    end

    Importer["零依赖数据导入层\n（多 Sheet XLSX / GBK CSV / 日期归桶 / 多表主键关联 / 非标列映射）"] --> T1
    Router --> Storage
    McpServer --> Storage
    Storage --> Worker
    Watchdog -.-> T2
    Worker --> Output["产物输出\n• 本地 Web 控制台（实体 SVG 趋势抽屉 / 写前确认卡片 / 分层规则弹窗 / 飞书模拟器）\n• 飞书交互式告警卡片（含一键宽限/标记排查快捷按钮）"]
    Output -.-> FeishuCB
```

### 核心工程亮点（`v0.5` → `v0.9`）
- **任意业务自定义指标 & 无公式条件预警（v0.9）**：打破固定漏斗模板，导入任意表格时可直接勾选最多 6 个自定义数字列（支持按周求和/均值/最大值，例如 `成交额 / 退款额 / 复购率 / 赠送积分 / 日均篇均分发`），并在控制台规则弹窗中像搭积木一样配置单/双条件预警（支持 `>` / `<` / `>=` / `<=` / `==` 及 `周环比涨跌幅 %`），看板、趋势抽屉、巡检周报、对话问答与负责人沟通话术全自动联动。
- **原始流水表自动算账引擎（v0.9，替代 Excel 透视表）**：自动探测含 `变动类型`（如 `获取(+) / 消耗(-) / 回滚(+)`）或 `状态`（如 `成功 / 失败 / 超时 / 已下载`）的原始操作流水表，一键配置各事件标签的算账口径后，即可从数万行明细直接汇总出每户净消耗、回滚失败率与赠送额度，并支持保存到导入模板下周 1 秒复用。
- **零依赖大体积多 Sheet `.xlsx` & GBK CSV 导入（v0.7–v0.8.2）**：延迟 ZIP 索引 + 高速线性扫描器（支持 150MB 级超大 Sheet XML、自动跳过无关透视表缓存与 0 行占位页），配合 Excel 百万空白逗号尾行过滤、高比例 `ak="0"` 伪主键防坍塌保护、文件名周期自动推断与映射模板持久化。
- **实体详情诊断抽屉 & 零依赖 SVG 趋势图（v0.7）**：点击看板任意主体即可滑出侧边诊断抽屉，内置纯原生 SVG 双折线/柱状趋势图（失败率 vs 采纳率、资源消耗 vs 业务产出）、近 4 周明细与一键快捷录入宽限/干预记忆表单。
- **周环比突变预警 & 客群分层阈值（v0.8）**：除绝对红线外，支持配置周环比失败率飙升（默认 `+15pp`）与采纳率骤降（默认 `-25pp`）提前打出 `环比突变预警` 标签；并支持按 `segment`（如 `KA` / `SMB` / `Trial`）配置差异化覆盖阈值，未覆盖项自动继承全局规则。
- **多轮会话指代消歧 & 读写统一 Tool Calling 确认流（v0.8）**：会话状态持久化在 `chat_sessions`，支持“查完异常清单后直接说 `给第一个客户加2周干预观察`”；在线模式将 7 个只读工具与 3 个写提案工具统一交给 LLM 调度，写操作先返回结构化确认卡片（Human-in-the-loop），用户确认后才真正落库。
- **内置标准 MCP Server 模式（v0.8）**：零额外依赖实现标准 JSON-RPC 2.0 over stdio，运行 `npm run mcp` 即可被 Cursor、Claude Desktop、Antigravity 等外部客户端无缝挂载为运营数据与治理工具集。
- **全链路工程质量保障（v0.7–v0.8）**：内置 8 套端到端自动化测试（含真实 HTTP API 集成测试与真实 MCP Stdio 子进程测试）、GitHub Actions CI 工作流（Node 22 自动运行）与 MIT 开源协议。

---

## 四、默认业务分级规则（支持全局 + 客群分层动态持久化）

可在控制台 **【🎛️ 规则阈值】** 中可视化修改全局阈值、周环比突变阈值以及 `KA / SMB / Trial` 差异化分层覆盖策略：

| 健康度分级 / 预警标签 | 默认触发阈值 | 风险信号 | 默认治理动作 |
| :--- | :--- | :--- | :--- |
| 🔴 **建议关停** | 连续 **≥ 2 期** `usage > 300,000` 且 `outcome < 1,000`（无有效宽限） | 资源空耗风险 | P0：建议限流/回收配额，同步负责人通知核查 |
| 💥 **高失败预警** | `submitted >= 10` 且 **失败率 `>= 25%`**（无有效干预观察） | 硬失败流失风险 | P0：优先联动研发查超时/限流或入参报错日志 |
| 🔍 **低采纳预警** | `succeeded >= 10` 且 **采纳率 `< 25%`**（无有效干预观察） | 效果不满/Badcase 流失风险 | P1：抽检未采纳/未导出样本定位 Badcase 并回访挽留 |
| 🟠 **空耗预警** | 本期**首次**出现 `usage > 300,000` 且 `outcome < 1,000` | 资源空耗风险 | P1：负责人 48 小时内联系核查调用异常或上线节奏 |
| ⚡ **环比突变预警**（并发标签） | 失败率周环比骤升 **`>= +15pp`** 或采纳率周环比骤降 **`>= 25pp`** | 恶化趋势提前预警 | 即使未触及绝对红线，提前透出突变提醒防静默恶化 |
| 🩺 **干预复测观察** | 命中 `intervention_watch` 有效干预记忆的高失败/低采纳主体 | 挽留复测中 | 自动追踪周环比恢复，恢复健康态后标记已恢复 |
| 🟣 **宽限期观察** | 命中 `grace_period` 有效宽限记忆的空耗主体 | 记忆防误杀 | 自动暂缓关停并透出并发漏斗风险提醒 |
| 🌟 **潜力观察** | `usage < 100,000` 且 `outcome >= 50,000` | 无明显风险 | 高 ROI 潜力标杆，建议主动运营扩量升级 |
| 🟢 **健康高产** | `usage >= 200,000` 且 `outcome >= 50,000` | 无明显风险 | 核心优质资产，维持高优先级稳定保障 |

---

## 五、接入 MCP Server（Cursor / Claude Desktop / Antigravity）

本项目内置零依赖标准 MCP Server（`src/mcp/server.ts`，协议版本 `2024-11-05`），暴露 **9 个运营读写工具**：
- **7 个只读分析工具**：`get_overview_kpi`、`list_entities_by_tier`、`get_entity_detail`、`get_owner_waste_ranking`、`list_memory_rules`、`get_rule_thresholds`（含分层策略）、`get_domain_profile`
- **2 个治理执行工具**：`add_memory_rule`（写入宽限/干预记忆）、`trigger_inspection`（即时执行巡检并输出周报）

在你的 MCP 客户端配置文件中加入以下配置即可直接使用：

```json
{
  "mcpServers": {
    "ai-ops-agent": {
      "command": "npx",
      "args": ["tsx", "/绝对路径/tts-ops-agent/src/mcp/server.ts"],
      "env": {
        "DB_PATH": "/绝对路径/tts-ops-agent/data/ops_agent.db"
      }
    }
  }
}
```

---

## 六、项目目录结构

```text
tts-ops-agent/
├── .github/workflows/ci.yml       # GitHub Actions CI（Node 22 自动执行 typecheck + 全量测试）
├── LICENSE                        # MIT 开源协议
├── public/                        # 本地可视化控制台前端（纯原生 HTML/CSS/JS，零构建）
│   ├── index.html                 # 动态术语看板 + SVG趋势详情抽屉 + 场景/分层规则/多表XLSX模板弹窗
│   ├── styles.css
│   └── app.js
├── src/
│   ├── config.ts                  # 环境变量加载与默认 SQLite 路径兼容解析
│   ├── types.ts                   # 通用核心类型定义（EntityEvaluation / SegmentRulePolicy / DomainProfile）
│   ├── index.ts                   # CLI 统一入口（web / inspect / import / import-multi / chat / memory / mcp / daemon）
│   ├── db/
│   │   ├── index.ts               # SQLite WAL 连接、表初始化与旧版数据库自动无损迁移
│   │   ├── textDecoder.ts         # UTF-8 / UTF-16 / GBK / GB18030 自动探测无乱码解码器
│   │   ├── xlsxReader.ts          # 零依赖 OOXML .xlsx 多 Sheet 解析与日期序列解码器
│   │   ├── csvImporter.ts         # 通用/中英文/旧版表头 CSV 解析、日期归桶、漏斗钳制与导入
│   │   ├── multiTableImporter.ts  # 2/3/N 张表主键关联引擎（自定义主键、非标列映射、明细聚合与预览）
│   │   ├── importTemplateService.ts # 多表映射模板持久化 CRUD（SQLite import_templates）
│   │   └── seed.ts                # 19 个通用主体（cust_001..cust_019）× 4 周仿真数据生成器
│   ├── rules/
│   │   ├── healthClassifier.ts    # 分层阈值 + 周环比突变预警 + 多风险标签漏斗分级与双记忆匹配
│   │   ├── ruleConfigService.ts   # 全局与客群分层阈值持久化（rule_settings / segment_rule_settings）
│   │   ├── domainProfileService.ts# 多行业场景预设（general_ai_api/aigc_media/enterprise_saas）与自定义术语
│   │   └── weekUtils.ts           # 标准 ISO-8601 周日历计算与自然日期自动归桶
│   ├── llm/
│   │   └── client.ts              # OpenAI 兼容调用（统一读写 Tool Calling + 精简载荷 + 异常自动降级）
│   ├── agent/
│   │   ├── router.ts              # Router：多轮会话指代消歧、写前确认流、记忆录入与异步派单
│   │   ├── sessionService.ts      # 多轮对话与待确认动作持久化服务（SQLite chat_sessions）
│   │   ├── tools.ts               # 7 只读 + 3 写提案工具定义与精简上下文构造器
│   │   ├── worker.ts              # Worker：乐观锁异步巡检、AbortController 超时中断与报告归档
│   │   ├── memoryService.ts       # memory_rules 跨周期记忆增删查与过期清理
│   │   └── watchdog.ts            # Watchdog：running 超 60s 自动标记 failed 并写告警日志
│   ├── mcp/
│   │   └── server.ts              # 零依赖标准 MCP Server（JSON-RPC 2.0 over stdio，9 大读写工具）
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
│       ├── multiTableImport.test.ts # 多表异名主键关联、明细聚合与维度更新测试（M1–M5）
│       ├── httpApi.test.ts        # GBK/日期归桶/映射模板/XLSX/分层规则真实 HTTP E2E 测试
│       └── p1Upgrade.test.ts      # 多 Sheet XLSX + 环比/分层 + 多轮指代确认流 + MCP Stdio 测试
├── .env.example
├── .gitignore
├── package.json
└── tsconfig.json
```

---

## 七、本地快速运行

### 1. 环境准备
- 安装 **Node.js `>= 22.13`**（内置原生 `node:sqlite` 与 `node:zlib`，零 C++ 编译依赖）

### 2. 安装与启动
```bash
git clone https://github.com/hachimi-zp/tts-ops-agent.git
cd tts-ops-agent
npm install
cp .env.example .env   # 可选：不填 API_KEY 也可完整离线体验
npm run seed           # 初始化数据库与 19 个通用仿真主体
npm run web            # 启动控制台，浏览器访问 http://localhost:3789
```

### 3. CLI、MCP 与全量自动化测试
```bash
npx tsx src/index.ts import ./my_metrics.xlsx upsert  # 单表导入（CSV/GBK/XLSX + 自然日期自动归桶）
npx tsx src/index.ts import-multi ./customers.csv:客户编号 ./production.csv:creator_id upsert  # 多表关联导入
npm run inspect              # 手动立即触发一次全链路巡检
npm run chat                 # 终端多轮自然语言对话模式
npm run mcp                  # 以标准 MCP Server (stdio) 启动供外部 AI 客户端接入
npm run memory:list          # 查看当前生效的跨周期记忆
npm run test:all             # 一键运行 TypeScript 检查 + 全部 9 套自动化测试
npm run test:v09             # 运行 v0.9 通用化测试（自定义指标 / 自定义预警 / 原始流水自动算账）
npm run test:p1              # 运行 v0.8 专项测试（XLSX多Sheet / 环比&分层 / 多轮确认 / MCP Stdio）
npm run test:http            # 运行真实本地 HTTP API 端到端集成测试
npm run watchdog:test        # 验证 Watchdog 60s 超时熔断告警
npm run daemon               # 启动后台守护服务（每周一 09:00 定时巡检 + Watchdog）
```
