# TTS API 客户健康度监控与算力成本治理助手 (`tts-ops-agent`)

> 一个面向 **AI 产品运营 & 算力成本治理** 场景的本地 Agent 实战项目。复刻 **LofiBot** 核心设计思想：**Router 与 Worker 解耦 + SQLite 本地持久化 + Watchdog 超时熔断 + 跨会话业务记忆防误杀**，内置本地可视化控制台与飞书告警卡片推送能力。

---

## 一、项目背景与业务痛点

在语音合成（TTS）API 的商业化与算力运营中，产品运营与研发团队经常面临三大典型痛点：

1. **高耗低播 / 算力空耗严重**：部分客户账号每周消耗数十万甚至上百万字符算力，但对应视频分发播放量接近于 0（如脚本死循环重试、批量搬运低质内容、测试账号长期空跑），白白占用宝贵的 GPU/推理配额。
2. **人工周度巡检低效**：运营人员需要每周拉表、跨周对比历史趋势、区分“首次空耗”与“连续多周空耗”，再按对接 BD 分组撰写核实与关停沟通话术，耗时极高。
3. **无状态脚本极易“误杀”重点客户**：实际业务中常出现“BD 反馈某客户正在预制全季视频，下周才统一上线，需宽限 2 周暂缓关停”的场景。传统规则脚本缺乏跨周业务记忆，下周依然会反复告警甚至误关停客户。

本项目通过一套极简、清晰、可完整本地运行的 Agent 工程架构，实现了从 **自然语言交互 → 异步巡检 → 跨周记忆防误杀 → BD 话术生成 → 飞书推送** 的完整闭环。

---

## 二、核心架构设计

```mermaid
flowchart TB
    User["运营人员（Web 控制台 / CLI 对话）"] --> Router
    Cron["定时调度器（node-cron: 每周一 09:00）"] --> Router

    subgraph Core["Agent 核心解耦架构"]
        Router["Router（轻量路由 & 自然语言理解层）\n• 数据问答（BD 空耗排行 / 客户查询）\n• 自然语言提取宽限规则写入 memory_rules\n• 秒级生成 pending 工单，绝不阻塞主流程"]
        Worker["Worker（异步巡检执行器）\n• 原子领取 pending -> running -> completed\n• 执行健康度分级 + 检索跨周记忆防误杀\n• 调用 OpenAI 兼容 LLM 生成周报与 BD 话术"]
        Watchdog["Watchdog（看门狗）\n• 定期巡查 running 超时 >60s 任务\n• 自动标记 failed 并写入 logs/watchdog.log"]
    end

    subgraph Storage["SQLite 本地持久化层（data/tts_ops.db, WAL 模式）"]
        T1["api_usage_weekly（客户周度消耗与分发）"]
        T2["tasks（异步巡检任务状态机）"]
        T3["memory_rules（跨周宽限/豁免业务记忆）"]
    end

    Router -->|"写入工单 / 记忆"| Storage
    Storage -->|"轮询 + 事件消费"| Worker
    Watchdog -.->|"超时巡检熔断"| T2
    Worker --> Output["产物输出\n• 本地 Web 控制台（分级表 / 周报 / BD 话术）\n• 飞书自定义机器人交互式告警卡片"]
```

### 核心技术亮点
- **零编译依赖的现代工程栈**：Node.js（`>= 22.13` 原生 `node:sqlite` + WAL 并发模式）+ TypeScript + OpenAI 兼容 SDK + `node-cron`。
- **Router / Worker 彻底解耦**：Router 受理巡检请求后毫秒级落库返回工单 ID；耗时的数据聚合与大模型报告生成交由后台 Worker 异步执行，并由 Watchdog（60s 超时阈值）兜底防卡死。
- **跨会话记忆与防误杀闭环**：支持直接用自然语言告诉 Agent *“客户 XX 的 BD 说他们下周统一发视频，先给 2 周宽限期，暂时别关停”*，Agent 自动提取客户/AK、豁免原因与截止周次写入 `memory_rules`；Worker 巡检前强制检索有效记忆，命中后自动移出【建议关停】并归入【宽限期观察】板块。
- **开箱即用的双模式运行**：配置 `.env` 中的 `API_KEY` 即接入任意 OpenAI 兼容大模型（DeepSeek / 豆包 / 通义千问 / OpenAI 等）；未配置时自动无缝降级为本地高保真离线演示引擎，零门槛复现全部功能。

---

## 三、核心业务规则（客户健康度分级）

| 健康度分级 | 触发规则 | 运营治理动作 |
| :--- | :--- | :--- |
| 🔴 **建议关停** | 连续 **≥ 2 周** `chars_used > 300,000` 且 `video_views < 1,000`（且无有效豁免记忆） | P0：立即限流/关停 API 配额，同步 BD 通知客户 |
| 🟠 **空耗预警** | 本周**首次**出现 `chars_used > 300,000` 且 `video_views < 1,000` | P1：BD 48 小时内联系客户排查调用或发布异常 |
| 🟣 **宽限期观察** | 原始命中异常规则，但**命中 `memory_rules` 有效期内的宽限规则** | P2：自动防误杀暂缓关停，周报注明 BD 备注与截止周次 |
| 🌟 **潜力观察** | `chars_used < 100,000` 且 `video_views >= 50,000` | 高 ROI 爆款潜力客户，建议 BD 主动推进扩量合作 |
| 🟢 **健康高产** | `chars_used >= 200,000` 且 `video_views >= 50,000` | 核心优质客户，维持高优先级稳定算力保障 |

---

## 四、项目目录结构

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
│   │   └── seed.ts             # 15 客户 × 4 周模拟数据生成器（精准埋入 4 类 Case）
│   ├── rules/
│   │   └── healthClassifier.ts # 健康度分级规则引擎与跨周记忆匹配
│   ├── llm/
│   │   └── client.ts           # OpenAI 兼容大模型调用（含离线演示降级引擎）
│   ├── agent/
│   │   ├── router.ts           # Router：自然语言对话理解、数据问答、工单派发
│   │   ├── worker.ts           # Worker：异步任务消费、周报与 BD 话术生成
│   │   ├── memoryService.ts    # memory_rules 跨周记忆增删查与过期清理
│   │   └── watchdog.ts         # Watchdog：running 超 60s 自动标记 failed 并告警
│   ├── integrations/
│   │   └── feishu.ts           # 飞书自定义机器人交互式消息卡片构建与推送
│   ├── scheduler/
│   │   └── cron.ts             # node-cron 每周一 09:00 定时巡检调度
│   ├── web/
│   │   └── server.ts           # 本地控制台 HTTP 服务与 REST API
│   └── tests/
│       └── memoryLoop.test.ts  # 跨会话记忆与防误杀闭环自动化测试
├── .env.example                # 环境变量配置模板（不含真实密钥）
├── .gitignore
├── package.json
└── tsconfig.json
```

---

## 五、本地运行步骤

### 1. 环境准备
- 安装 **Node.js `>= 22.13`**（内置原生 `node:sqlite`，无需额外安装 C++ 编译工具链）

### 2. 安装依赖与配置环境变量
```bash
git clone https://github.com/a17603145538-a11y/tts-ops-agent.git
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
API_KEY=your_api_key_here            # 你的大模型 API Key
MODEL=gpt-4o-mini                    # 模型名称
DB_PATH=./data/tts_ops.db            # 本地 SQLite 数据库路径
PORT=3789                            # Web 控制台端口
FEISHU_WEBHOOK_URL=                  # （可选）飞书群自定义机器人 Webhook 地址
```

### 3. 初始化 SQLite 数据库与 15 客户 × 4 周模拟数据
```bash
npm run seed
```

### 4. 启动本地可视化控制台（推荐演示方式）
```bash
npm run web
```
启动后在浏览器访问：**`http://localhost:3789`**。

### 5. 其他命令行工具与自动化测试
```bash
npm run inspect              # 终端手动立即触发一次巡检，打印周报与按 BD 分组的沟通话术
npm run chat                 # 进入终端自然语言对话模式（提问 / 录入宽限记忆 / 查记忆）
npm run memory:list          # 查看当前所有生效的跨周业务记忆及状态
npm run test:memory          # 运行“建议关停 -> 录入宽限记忆 -> 移入宽限期观察”自动化闭环测试
npm run watchdog:test        # 模拟任务卡死 75s，验证 Watchdog 60s 超时自动熔断告警
npm run daemon               # 启动后台守护服务（含每周一 09:00 定时巡检 + Watchdog）
```

---

## 六、演示效果说明

启动 `npm run web` 打开 `http://localhost:3789` 后，界面包含 **4 大核心区域 + 飞书一键推送**：

1. **顶部核心 KPI 概览卡片**：实时展示本周总消耗字符数（如 `907.5 万`）、总视频分发量（如 `206.1 万`）、异常空耗客户数与高风险算力占比、建议关停数及跨周记忆豁免数。
2. **左侧「运营对话窗口（Router）」**：
   - 点击 **【▶ 立即执行周度巡检】**，Router 毫秒级返回工单号并派发后台 Worker，不阻塞对话。
   - 支持直接提问（如 *“本周哪个BD名下空耗最严重？”*）或自然语言录入宽限期（如 *“客户极速脚本测试号的BD说他们下周统一发视频，先给2周宽限期，暂时别关停”*），系统即时记住并重算分级。
3. **右侧「健康度报告与 BD 话术」三标签页**：
   - **客户分级明细表**：支持按【建议关停 / 空耗预警 / 宽限期观察 / 潜力观察 / 健康高产】一键筛选。
   - **最新周度报告**：结构化渲染《TTS API 周度算力健康报告》，支持一键复制 Markdown。
   - **一键复制 BD 沟通话术**：按对接 BD 自动分组列出异常客户明细表与可直接复制发送的沟通话术。
4. **底部「后台运行状态」与【业务记忆列表】**：
   - 实时监控 SQLite `tasks` 任务状态机（`pending / running / completed / failed`）与 Watchdog 60s 熔断演练按钮。
   - 实时展示 `memory_rules` 生效记忆，支持点击 **【删除】** 或 **【清理过期规则】** 并立即刷新客户分级。
5. **飞书自定义机器人推送**：点击顶部 **【📨 推送到飞书】**，支持配置测试群 Webhook URL 发送标准 `interactive` 交互式告警卡片（未填 URL 时自动弹出完整卡片 JSON 预览）。
