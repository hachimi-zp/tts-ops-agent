# AI API 算力成本治理与客户健康度监控 Agent (`tts-ops-agent`)

> 一个面向 **AI API / MaaS 商业化运营与算力成本治理** 场景的本地 Agent 实战项目（内置语音/多模态内容 API 演示场景）。采用 **Router / Worker 异步解耦 + SQLite WAL 本地持久化 + Watchdog 超时熔断 + 跨会话业务记忆防误杀** 架构，配备本地可视化控制台与飞书交互式告警卡片推送，支持开箱即用与多类算力消耗场景扩展。

---

## 一、项目背景与通用业务痛点

在 **大模型 API（Token）、多模态生成 API（图像/视频/语音）及云端推理服务** 的商业化运营中，产品运营与商业化团队普遍面临三类共性治理难题：

1. **高消耗 × 低产出（算力空耗严重）**：部分接入客户持续产生高额推理消耗（如高 Token/字符/算力积分调用），但对应的有效业务产出极低（如死循环重试、异常脚本空跑、低质批量刷量、测试账号未下线），持续侵蚀 GPU 算力配额与整体毛利率。
2. **人工周期性巡检成本高**：运营人员需每周手工拉表、跨周期比对历史趋势、区分「偶发异常」与「连续多周空耗」，再按对接客户经理（BD / CSM）分组撰写核实与限流沟通话术，重复劳动重且易出现口径偏差。
3. **无状态脚本极易“误杀”重点客户**：真实 B 端运营中常见例外场景（例如：“BD 报备某重点客户正在批量预制素材/灰度联调，延后两周上线，暂缓限流”）。传统无状态告警脚本缺乏**跨周期业务记忆**，次周仍会反复告警甚至误关停高价值客户。

本项目针对上述通用痛点，沉淀了一套轻量、稳定、可完整本地运行的 Agent 治理闭环：**自然语言交互 → 异步巡检分级 → 跨周期记忆防误杀 → 分组话术自动生成 → IM 告警推送**。

---

## 二、多场景适配能力（内置语音/内容 API 演示，可泛化至各类 AI API）

本项目的核心模型抽象为 **「资源消耗指标 × 有效业务产出指标 × 跨周期宽限记忆」**，当前代码仓库默认内置 **TTS 语音 API 算力巡检** 仿真数据集与分级阈值，更换字段映射与规则配置即可快速复用到其他 AI 商业化场景：

| 适用 AI 商业化场景 | 资源消耗维度（Cost / Usage） | 有效业务产出维度（Outcome） | 典型治理动作 |
| :--- | :--- | :--- | :--- |
| **语音合成 API（内置默认场景）** | 周度调用字符数 (`chars_used`) | 内容有效分发/播放量 (`video_views`) | 空耗预警、限流关停、高 ROI 客户扩量 |
| **大模型 MaaS / LLM API** | 周度消耗 Token / API 调用量 | 有效会话完成数 / 付费转化调用 | 识别死循环脚本与测试空跑，保护推理毛利 |
| **AIGC 视频/图像生成 API** | 周度推理算力 / 积分抽卡消耗 | 最终成片导出数 / 商用发布量 | 识别高抽卡零导出异常户，触发引导或限流 |
| **企业级 SaaS / Agent 配额治理** | 高成本工具调用 / 并发配额占用 | 活跃席位 / 实际任务达成率 | 动态配额调度、重点客户灰度期宽限防误杀 |

---

## 三、核心架构设计

```mermaid
flowchart TB
    User["运营人员（Web 控制台 / CLI 对话）"] --> Router
    Cron["定时调度器（node-cron: 每周一 09:00）"] --> Router

    subgraph Core["Agent 核心解耦架构"]
        Router["Router（轻量路由 & 自然语言理解层）\n• 经营数据问答（BD 空耗排行 / 客户状态查询）\n• 自然语言提取宽限/豁免规则写入 memory_rules\n• 毫秒级生成 pending 工单，绝不阻塞交互"]
        Worker["Worker（异步巡检执行器）\n• 原子领取 pending -> running -> completed\n• 执行健康度分级 + 检索跨周业务记忆防误杀\n• 调用 OpenAI 兼容 LLM 生成周报与沟通话术"]
        Watchdog["Watchdog（看门狗）\n• 定期巡查 running 超时 >60s 任务\n• 自动标记 failed 熔断并记录 logs/watchdog.log"]
    end

    subgraph Storage["SQLite 本地持久化层（data/tts_ops.db, WAL 模式）"]
        T1["api_usage_weekly（客户周期消耗与产出记录）"]
        T2["tasks（异步巡检任务状态机）"]
        T3["memory_rules（跨周期宽限/豁免业务记忆）"]
    end

    Router -->|"写入工单 / 业务记忆"| Storage
    Storage -->|"轮询 + 事件消费"| Worker
    Watchdog -.->|"超时巡检熔断"| T2
    Worker --> Output["产物输出\n• 本地 Web 控制台（分级表 / 周报 / 沟通话术）\n• 飞书自定义机器人交互式告警卡片"]
```

### 核心工程与运营设计亮点
- **零编译依赖的轻量工程栈**：Node.js（`>= 22.13` 原生 `node:sqlite` + WAL 并发模式）+ TypeScript + OpenAI 兼容 SDK + `node-cron`。
- **Router / Worker 彻底解耦 + Watchdog 熔断**：Router 毫秒级受理并派单，耗时的统计聚合与大模型生成交由后台 Worker 异步消费，Watchdog 对超时卡死任务自动熔断告警，保障定时巡检稳定性。
- **业务驱动的跨会话记忆防误杀机制**：支持运营用自然语言直接录入例外背景（如 *“客户 XX 的 BD 报备项目延后上线，先给 2 周宽限期，暂缓关停”*），自动提取客户标识、原因与截止周期写入 `memory_rules`；Worker 巡检前强制检索有效记忆，命中后自动移出【建议关停】并归入【宽限期观察】。
- **在线大模型 / 本地离线双模式**：配置 `.env` 中的 `API_KEY` 即可对接任意 OpenAI 兼容接口（DeepSeek / 火山方舟 / 百炼 / OpenAI 等）；未配置密钥时自动降级为本地离线演示引擎，零门槛完整复现业务闭环。

---

## 四、默认演示场景业务规则（客户健康度五级分类）

以下为默认内置的 API 算力消耗与产出分级规则（可在 `src/rules/healthClassifier.ts` 中按实际业务口径自定义调整）：

| 健康度分级 | 触发规则（默认演示阈值） | 运营治理动作 |
| :--- | :--- | :--- |
| 🔴 **建议关停** | 连续 **≥ 2 周** `chars_used > 300,000` 且 `video_views < 1,000`（且无有效豁免记忆） | P0：建议限流或回收 API 配额，同步 BD 通知客户 |
| 🟠 **空耗预警** | 本周期**首次**出现 `chars_used > 300,000` 且 `video_views < 1,000` | P1：BD 48 小时内联系客户排查调用或上线异常 |
| 🟣 **宽限期观察** | 原始命中异常规则，但**命中 `memory_rules` 有效期内的业务宽限规则** | P2：自动防误杀暂缓关停，周报同步备注原因与截止周期 |
| 🌟 **潜力观察** | `chars_used < 100,000` 且 `video_views >= 50,000` | 高 ROI 潜力客户，建议 BD 主动跟进扩量与升级合作 |
| 🟢 **健康高产** | `chars_used >= 200,000` 且 `video_views >= 50,000` | 核心优质客户，维持高优先级稳定算力保障 |

---

## 五、项目目录结构

```text
tts-ops-agent/
├── public/                     # 本地可视化控制台前端（HTML/CSS/JS）
│   ├── index.html
│   ├── styles.css
│   └── app.js
├── src/
│   ├── config.ts               # 环境变量加载（API_BASE / API_KEY / MODEL / PORT / FEISHU）
│   ├── types.ts                # 核心业务类型定义
│   ├── index.ts                # CLI 统一入口（web / inspect / chat / memory / daemon）
│   ├── db/
│   │   ├── index.ts            # SQLite 连接与 3 张核心表初始化
│   │   └── seed.ts             # 15 虚拟客户 × 4 周仿真数据生成器（覆盖全部典型 Case）
│   ├── rules/
│   │   └── healthClassifier.ts # 健康度分级规则引擎与跨周期记忆匹配
│   ├── llm/
│   │   └── client.ts           # OpenAI 兼容大模型调用（含本地离线降级引擎）
│   ├── agent/
│   │   ├── router.ts           # Router：自然语言对话理解、数据问答、异步工单派发
│   │   ├── worker.ts           # Worker：异步任务消费、周度报告与分组话术生成
│   │   ├── memoryService.ts    # memory_rules 跨周期记忆增删查与过期清理
│   │   └── watchdog.ts         # Watchdog：running 超 60s 自动标记 failed 并告警
│   ├── integrations/
│   │   └── feishu.ts           # 飞书自定义机器人交互式消息卡片构建与推送
│   ├── scheduler/
│   │   └── cron.ts             # node-cron 每周一 09:00 定时巡检调度
│   ├── web/
│   │   └── server.ts           # 本地控制台 HTTP 服务与 REST API
│   └── tests/
│       └── memoryLoop.test.ts  # 跨会话记忆与防误杀闭环自动化断言测试
├── .env.example                # 环境变量配置模板（不含真实密钥）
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

`.env` 参数说明：
```env
API_BASE=https://api.openai.com/v1   # 任意 OpenAI 兼容接口地址（如 DeepSeek / 火山方舟 / 百炼）
API_KEY=your_api_key_here            # 大模型 API Key（留空自动启用本地离线演示引擎）
MODEL=gpt-4o-mini                    # 模型名称
DB_PATH=./data/tts_ops.db            # 本地 SQLite 数据库路径
PORT=3789                            # Web 控制台端口
FEISHU_WEBHOOK_URL=                  # （可选）飞书群自定义机器人 Webhook 地址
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

### 5. 命令行工具与自动化校验
```bash
npm run inspect              # 手动立即触发一次巡检，输出周报与按 BD 分组的沟通话术
npm run chat                 # 进入终端自然语言对话模式（数据问答 / 录入宽限记忆 / 查记忆）
npm run memory:list          # 查看当前所有生效的跨周期业务记忆
npm run test:memory          # 运行“建议关停 -> 录入宽限记忆 -> 移入宽限期观察”自动化闭环测试
npm run watchdog:test        # 模拟任务卡死 75s，验证 Watchdog 60s 超时熔断告警
npm run daemon               # 启动后台守护服务（含每周一 09:00 定时巡检 + Watchdog）
```

---

## 七、控制台核心功能预览

启动 `npm run web` 打开 `http://localhost:3789` 后，界面包含 **4 大核心模块 + 飞书一键推送**：

1. **顶部核心经营 KPI 卡片**：实时聚合展示周期总算力/字符消耗、有效产出总量、异常空耗客户数与高风险算力占比、建议关停数及跨周期记忆防误杀豁免数。
2. **左侧「运营对话窗口（Router）」**：
   - 点击 **【▶ 立即执行周度巡检】**，Router 毫秒级返回工单号并交由后台 Worker 异步执行；
   - 支持自然语言数据问答（如 *“本周哪个BD名下空耗最严重？”*）与宽限规则录入（如 *“客户极速脚本测试号的BD说他们下周统一上线，先给2周宽限期，暂时别关停”*），系统即时持久化并重算分级。
3. **右侧「健康度报告与沟通话术」三视图**：
   - **客户分级明细表**：支持按五类健康度标签一键筛选；
   - **最新周度报告**：结构化渲染周度算力健康报告，支持一键复制 Markdown；
   - **一键复制沟通话术**：按对接 BD 自动分组列出异常客户明细与可直接发送的沟通/限流话术。
4. **底部「后台任务状态机」与「业务记忆管理」**：
   - 实时监控 SQLite `tasks` 状态流转（`pending / running / completed / failed`）与 Watchdog 熔断演练；
   - 可视化管理 `memory_rules` 生效记忆，支持一键删除或清理过期规则并实时联动重算。
5. **飞书交互式卡片推送**：点击顶部 **【📨 推送到飞书】**，支持配置群 Webhook URL 发送标准 `interactive` 告警卡片（未填 URL 时自动弹出卡片 JSON 预览）。
