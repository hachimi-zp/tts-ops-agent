const state = {
  dashboard: null,
  activeTierFilter: "ALL",
  scriptsViewMode: "auto", // "auto" | "cards" | "llm"
  selectedPresetId: "general_ai_api",
  csvModalTab: "single", // "single" | "multi"
  multiTables: [], // Array<{ uid, tableName, csvText, headers, rowCount, role, joinKeyColumn, periodColumn, detectedMapping, editingText }>
  pollingTimer: null,
};

const FEISHU_STORAGE_KEY = "ai_ops_feishu_webhook";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString("zh-CN");
}

function fmtWan(n) {
  const num = Number(n || 0);
  if (num >= 10000) {
    return `${(num / 10000).toFixed(1)} 万`;
  }
  return fmtNum(num);
}

function fmtTime(iso) {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function fmtDeltaTag(delta, lowerIsBetter) {
  if (delta === null || delta === undefined) return "";
  const sign = delta > 0 ? "+" : "";
  const text = `${sign}${Number(delta).toFixed(1)}%`;
  if (delta === 0) {
    return `<span class="delta-tag delta-neutral">0%</span>`;
  }
  const isGood = lowerIsBetter ? delta < 0 : delta > 0;
  return `<span class="delta-tag ${isGood ? "delta-good" : "delta-bad"}">${text}</span>`;
}

function showToast(message, type = "info") {
  const container = document.getElementById("toastContainer");
  const el = document.createElement("div");
  el.className = `toast ${type === "success" ? "toast-success" : type === "error" ? "toast-error" : ""}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

function getDomain() {
  return (
    state.dashboard?.domainProfile || {
      presetId: "general_ai_api",
      presetName: "通用 AI API / LLM MaaS",
      appTitle: "AI API 漏斗监测与算力成本治理控制台",
      appSubtitle: "Router / Worker 解耦 · Tool Calling 按需查库 · 失败 & 低采纳 Badcase 雷达",
      entityLabel: "客户",
      idLabel: "ID",
      ownerLabel: "负责人",
      usageLabel: "算力/Token消耗",
      usageUnit: "Tokens",
      outcomeLabel: "有效业务产出",
      outcomeUnit: "次",
      submittedLabel: "发起请求",
      failedLabel: "调用失败",
      succeededLabel: "调用成功",
      adoptedLabel: "结果采纳",
      adoptionRateLabel: "采纳率",
      sampleIdPrefix: "cust",
    }
  );
}

function getTierBadge(tier) {
  const d = getDomain();
  const map = {
    建议关停: ["badge-shutdown", "🔴 建议关停"],
    高失败预警: ["badge-highfail", "💥 高失败预警"],
    低采纳预警: ["badge-lowdl", `🔍 低${d.adoptionRateLabel}预警`],
    空耗预警: ["badge-warning", "🟠 空耗预警"],
    干预复测观察: ["badge-intervention", "🩺 干预复测观察"],
    宽限期观察: ["badge-grace", "🟣 宽限期观察"],
    潜力观察: ["badge-potential", "🌟 潜力观察"],
    健康高产: ["badge-healthy", "🟢 健康高产"],
    常规平稳: ["badge-normal", "⚪ 常规平稳"],
  };
  const [cls, label] = map[tier] || ["badge-normal", tier];
  return `<span class="badge ${cls}">${label}</span>`;
}

function getTaskStatusBadge(status) {
  const map = {
    completed: ["badge-completed", "已完成"],
    running: ["badge-running", "执行中"],
    pending: ["badge-pending", "排队中"],
    failed: ["badge-failed", "已失败"],
  };
  const [cls, label] = map[status] || ["badge-normal", status];
  return `<span class="badge ${cls}">${label}</span>`;
}

function renderSimpleMarkdown(md) {
  if (!md) return '<div class="empty-state">暂无周报内容，请点击左侧【立即执行周期巡检】。</div>';
  const lines = md.split("\n");
  let html = "";
  let inList = false;
  let inTable = false;
  let tableHeaderDone = false;

  const formatInline = (text) =>
    escapeHtml(text)
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/`([^`]+)`/g, "<code>$1</code>");

  const closeOpenBlocks = () => {
    if (inList) {
      html += "</ul>";
      inList = false;
    }
    if (inTable) {
      html += "</tbody></table>";
      inTable = false;
      tableHeaderDone = false;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      closeOpenBlocks();
      continue;
    }

    if (line.startsWith("|") && line.endsWith("|")) {
      if (/^\|[\s:-]+\|$/.test(line.replace(/\|/g, "|"))) {
        continue;
      }
      const cells = line
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim());
      if (!inTable) {
        if (inList) {
          html += "</ul>";
          inList = false;
        }
        html += "<table><thead><tr>";
        html += cells.map((c) => `<th>${formatInline(c)}</th>`).join("");
        html += "</tr></thead><tbody>";
        inTable = true;
        tableHeaderDone = true;
      } else if (tableHeaderDone) {
        html += "<tr>";
        html += cells.map((c) => `<td>${formatInline(c)}</td>`).join("");
        html += "</tr>";
      }
      continue;
    }

    if (inTable) {
      html += "</tbody></table>";
      inTable = false;
      tableHeaderDone = false;
    }

    if (line.startsWith("### ")) {
      closeOpenBlocks();
      html += `<h3>${formatInline(line.slice(4))}</h3>`;
    } else if (line.startsWith("## ")) {
      closeOpenBlocks();
      html += `<h2>${formatInline(line.slice(3))}</h2>`;
    } else if (line.startsWith("# ")) {
      closeOpenBlocks();
      html += `<h1>${formatInline(line.slice(2))}</h1>`;
    } else if (/^[-*]\s+/.test(line)) {
      if (!inList) {
        html += "<ul>";
        inList = true;
      }
      html += `<li>${formatInline(line.replace(/^[-*]\s+/, ""))}</li>`;
    } else if (/^\d+\.\s+/.test(line)) {
      if (!inList) {
        html += "<ul>";
        inList = true;
      }
      html += `<li>${formatInline(line)}</li>`;
    } else if (line.startsWith("> ")) {
      closeOpenBlocks();
      html += `<p style="color:#64748b;border-left:3px solid #cbd5e1;padding-left:10px;">${formatInline(
        line.slice(2)
      )}</p>`;
    } else {
      closeOpenBlocks();
      html += `<p>${formatInline(line)}</p>`;
    }
  }
  closeOpenBlocks();
  return html;
}

function applyDomainProfileToUi(domain) {
  document.title = domain.appTitle;
  document.getElementById("appTitleHeading").textContent = domain.appTitle;
  document.getElementById("appSubtitleText").textContent = domain.appSubtitle;
  document.getElementById("domainConfigBtn").textContent = `🌐 ${domain.presetName}`;

  document.getElementById("kpiUsageLabel").textContent = `本期总${domain.usageLabel} & 巡检${domain.entityLabel}`;
  document.getElementById("kpiFailLabel").textContent = `全局${domain.failedLabel}率（硬失败雷达）`;
  document.getElementById("kpiAdoptLabel").textContent = `${domain.succeededLabel}→${domain.adoptedLabel}转化率（Badcase 雷达）`;

  document.getElementById("thEntityCol").textContent = `${domain.entityLabel}名 / ${domain.idLabel}`;
  document.getElementById("thOwnerCol").textContent = domain.ownerLabel;
  document.getElementById("thFailCol").textContent = `失败率 (${domain.failedLabel}/${domain.submittedLabel})`;
  document.getElementById("thAdoptCol").textContent = `${domain.adoptionRateLabel} (${domain.adoptedLabel}/${domain.succeededLabel})`;
  document.getElementById("thUsageCol").textContent = `${domain.usageLabel} / ${domain.outcomeLabel}`;

  document.getElementById("filterLowAdoptPill").textContent = `🔍 低${domain.adoptionRateLabel}预警`;
  document.getElementById("scriptsModeCardsBtn").textContent = `📋 按${domain.ownerLabel}分组卡片`;

  const chipBadcase = document.getElementById("chipBadcase");
  chipBadcase.textContent = `查高失败/低${domain.adoptionRateLabel} Badcase`;
  chipBadcase.dataset.prompt = `哪些${domain.entityLabel}${domain.adoptionRateLabel}低或失败率高？`;

  const chipOwner = document.getElementById("chipOwner");
  chipOwner.textContent = `哪个${domain.ownerLabel}空耗最严重？`;
  chipOwner.dataset.prompt = `本期哪个${domain.ownerLabel}名下空耗最严重？`;

  document.getElementById("lblRuleHighBurn").textContent = `空耗${domain.usageLabel}下限（usage >）`;
  document.getElementById("lblRuleLowOutcome").textContent = `空耗${domain.outcomeLabel}上限（outcome <）`;
  document.getElementById("lblRuleLowAdoptPct").textContent = `低${domain.adoptionRateLabel} Badcase 阈值（${domain.adoptionRateLabel} < %）`;
}

// --- Rendering ---
function renderDashboard(data) {
  state.dashboard = data;
  const d = getDomain();
  applyDomainProfileToUi(d);

  document.getElementById("weekPill").textContent = `当前周期：${data.periodLabel}`;
  document.getElementById("enginePill").textContent =
    data.system.llmMode === "live"
      ? `LLM 在线：${data.system.model}`
      : `本地演示引擎 (${data.system.model})`;

  const kpi = data.kpi;
  document.getElementById("kpiTotalUsage").textContent = `${fmtWan(kpi.totalUsage)} ${d.usageUnit}`;
  document.getElementById("kpiTotalEntities").textContent =
    `覆盖 ${kpi.totalEntities} 个${d.entityLabel} · 总${d.outcomeLabel} ${fmtWan(kpi.totalOutcome)} · 健康/潜力 ${kpi.healthyCount + kpi.potentialCount} 个`;

  document.getElementById("kpiFailureRate").textContent = `${kpi.overallFailureRate}%`;
  document.getElementById("kpiFailureSub").textContent =
    `${d.failedLabel} ${fmtNum(kpi.totalFailed)} / ${d.submittedLabel} ${fmtNum(kpi.totalSubmitted)} 次 · 高失败预警 ${kpi.highFailCount} 个`;

  document.getElementById("kpiAdoptionRate").textContent = `${kpi.overallAdoptionRate}%`;
  document.getElementById("kpiAdoptionSub").textContent =
    `${d.adoptedLabel} ${fmtNum(kpi.totalAdopted)} / ${d.succeededLabel} ${fmtNum(kpi.totalSucceeded)} 次 · 低${d.adoptionRateLabel}预警 ${kpi.lowAdoptionCount} 个`;

  document.getElementById("kpiShutdownCount").textContent = `${kpi.shutdownCount} / ${kpi.warningCount} 个`;
  document.getElementById("kpiGraceSub").textContent =
    `空耗占 ${kpi.wasteRatio}% · 宽限 ${kpi.graceCount} 个 · 干预复测 ${kpi.interventionCount} 个`;

  renderEntityTable();
  renderWeeklyReport();
  renderOwnerScripts();
  renderTasksTable();
  renderMemoriesList();
}

function renderEntityTable() {
  const tbody = document.getElementById("entityTableBody");
  const d = getDomain();
  const list = (state.dashboard?.evaluations || []).filter((item) =>
    state.activeTierFilter === "ALL" ? true : item.effective_tier === state.activeTierFilter
  );

  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty-state">当前筛选条件下暂无${escapeHtml(d.entityLabel)}数据</td></tr>`;
    return;
  }

  const rules = state.dashboard?.ruleThresholds || {
    minSubmittedForFailureRate: 10,
    highFailureRatePct: 25,
    minSucceededForAdoptionRate: 10,
    lowAdoptionRatePct: 25,
  };

  tbody.innerHTML = list
    .map((c) => {
      const failBad =
        c.latest_submitted >= rules.minSubmittedForFailureRate &&
        c.failure_rate >= rules.highFailureRatePct;
      const adoptBad =
        c.latest_succeeded >= rules.minSucceededForAdoptionRate &&
        c.adoption_rate < rules.lowAdoptionRatePct;
      const secondaryNotes = Array.isArray(c.secondary_risk_notes) ? c.secondary_risk_notes : [];
      const secondaryPill =
        secondaryNotes.length > 0
          ? `<div class="secondary-risk-pill" title="${escapeHtml(secondaryNotes.join("；"))}">⚠️ +${secondaryNotes.length} 项并发风险</div>`
          : "";
      return `
      <tr>
        <td>
          <div class="customer-name">${escapeHtml(c.name)}</div>
          <span class="ak-code">${escapeHtml(c.id)}</span>
        </td>
        <td>${escapeHtml(c.owner)}</td>
        <td class="num">
          <div class="metric-main ${failBad ? "metric-bad" : ""}">
            ${c.failure_rate}%${fmtDeltaTag(c.failure_rate_delta, true)}
          </div>
          <div class="metric-sub">${fmtNum(c.latest_failed)} / ${fmtNum(c.latest_submitted)}</div>
        </td>
        <td class="num">
          <div class="metric-main ${adoptBad ? "metric-warn" : c.adoption_rate >= 65 ? "metric-good" : ""}">
            ${c.adoption_rate}%${fmtDeltaTag(c.adoption_rate_delta, false)}
          </div>
          <div class="metric-sub">${fmtNum(c.latest_adopted)} / ${fmtNum(c.latest_succeeded)}</div>
        </td>
        <td class="num">
          <div class="metric-main">${fmtWan(c.latest_usage)}</div>
          <div class="metric-sub">${escapeHtml(d.outcomeLabel)} ${fmtWan(c.latest_outcome)}</div>
        </td>
        <td class="center">${c.consecutive_anomaly_periods > 0 ? `${c.consecutive_anomaly_periods} 期` : "-"}</td>
        <td>${getTierBadge(c.effective_tier)}${secondaryPill}</td>
        <td>${escapeHtml(c.recommended_action)}</td>
      </tr>
    `;
    })
    .join("");
}

function renderWeeklyReport() {
  const latest = state.dashboard?.latestInspection;
  const metaEl = document.getElementById("reportMetaInfo");
  const contentEl = document.getElementById("reportContent");

  if (!latest) {
    metaEl.textContent = "尚未生成巡检周报";
    contentEl.innerHTML = '<div class="empty-state">点击左侧【立即执行周期巡检】即可自动生成最新报告。</div>';
    return;
  }

  metaEl.textContent = `工单：${latest.taskId} · 生成于 ${fmtTime(latest.generatedAt)} · 引擎：${latest.model}`;
  contentEl.innerHTML = renderSimpleMarkdown(latest.healthReportMarkdown);
}

function renderOwnerScripts() {
  const container = document.getElementById("ownerScriptsContainer");
  const mdView = document.getElementById("ownerScriptsMarkdownView");
  const metaEl = document.getElementById("scriptsMetaInfo");
  const cardsBtn = document.getElementById("scriptsModeCardsBtn");
  const llmBtn = document.getElementById("scriptsModeLlmBtn");
  const d = getDomain();

  const cards = state.dashboard?.ownerScriptCards || [];
  const latest = state.dashboard?.latestInspection || null;
  const hasLiveLlmScripts = Boolean(latest && latest.llmMode === "live" && latest.ownerScriptsMarkdown);

  const effectiveMode =
    state.scriptsViewMode === "auto"
      ? hasLiveLlmScripts
        ? "llm"
        : "cards"
      : state.scriptsViewMode;

  cardsBtn.classList.toggle("active", effectiveMode === "cards");
  llmBtn.classList.toggle("active", effectiveMode === "llm");

  if (latest) {
    metaEl.textContent =
      latest.llmMode === "live"
        ? `来源：🤖 LLM 在线生成 (${latest.model})`
        : `来源：离线模板引擎 (${latest.model})`;
  } else {
    metaEl.textContent = "来源：尚未生成巡检话术";
  }

  if (effectiveMode === "llm") {
    container.classList.add("hidden");
    mdView.classList.remove("hidden");
    mdView.innerHTML = latest?.ownerScriptsMarkdown
      ? renderSimpleMarkdown(latest.ownerScriptsMarkdown)
      : '<div class="empty-state">暂无 LLM 生成话术，请先点击【立即执行周期巡检】。</div>';
    return;
  }

  mdView.classList.add("hidden");
  container.classList.remove("hidden");

  if (cards.length === 0) {
    container.innerHTML = `<div class="empty-state">🎉 本期暂无异常${escapeHtml(d.entityLabel)}，无需介入沟通。</div>`;
    return;
  }

  container.innerHTML = cards
    .map(
      (card, index) => `
      <article class="bd-card">
        <div class="bd-card-header">
          <div class="bd-card-title">👤 ${escapeHtml(d.ownerLabel)}：${escapeHtml(card.owner)}（涉及 ${card.items.length} 个异常${escapeHtml(d.entityLabel)}）</div>
          <button class="btn btn-primary btn-sm copy-bd-btn" data-index="${index}" type="button">
            📋 一键复制话术
          </button>
        </div>
        <div class="bd-card-body">
          <table class="data-table data-table-compact">
            <thead>
              <tr>
                <th>${escapeHtml(d.entityLabel)}名 / ${escapeHtml(d.idLabel)}</th>
                <th class="num">失败率</th>
                <th class="num">${escapeHtml(d.adoptionRateLabel)}</th>
                <th class="num">${escapeHtml(d.usageLabel)} / ${escapeHtml(d.outcomeLabel)}</th>
                <th>当前状态</th>
              </tr>
            </thead>
            <tbody>
              ${card.items
                .map(
                  (c) => `
                <tr>
                  <td><strong>${escapeHtml(c.name)}</strong> <span class="ak-code">${escapeHtml(c.id)}</span></td>
                  <td class="num">${c.failure_rate}% (${c.latest_failed}/${c.latest_submitted})</td>
                  <td class="num">${c.adoption_rate}% (${c.latest_adopted}/${c.latest_succeeded})</td>
                  <td class="num">${fmtWan(c.latest_usage)} / ${fmtWan(c.latest_outcome)}</td>
                  <td>${getTierBadge(c.effective_tier)}</td>
                </tr>
              `
                )
                .join("")}
            </tbody>
          </table>
          <pre class="script-pre">${escapeHtml(card.scriptText)}</pre>
        </div>
      </article>
    `
    )
    .join("");

  container.querySelectorAll(".copy-bd-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const idx = Number(btn.dataset.index);
      const card = cards[idx];
      if (!card) return;
      await copyTextToClipboard(card.scriptText, `已复制发给 ${card.owner} 的沟通话术！`);
    });
  });
}

function renderTasksTable() {
  const tbody = document.getElementById("tasksTableBody");
  const tasks = state.dashboard?.tasks || [];

  if (tasks.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-state">暂无任务记录</td></tr>`;
    return;
  }

  tbody.innerHTML = tasks
    .map(
      (t) => `
      <tr>
        <td><span class="ak-code">${escapeHtml(t.id)}</span></td>
        <td>${escapeHtml(t.triggerSource)}</td>
        <td>${getTaskStatusBadge(t.status)}</td>
        <td>${fmtTime(t.updated_at)}</td>
        <td>${t.error_message ? `<span style="color:#dc2626">${escapeHtml(t.error_message)}</span>` : "正常"}</td>
      </tr>
    `
    )
    .join("");
}

function renderMemoriesList() {
  const container = document.getElementById("memoryListContainer");
  const memories = state.dashboard?.memories || [];

  if (memories.length === 0) {
    container.innerHTML =
      '<div class="empty-state">📭 当前暂无生效记忆规则。可在左侧对话窗口录入宽限期或 Badcase 干预复测观察。</div>';
    return;
  }

  container.innerHTML = memories
    .map((m) => {
      const isIntervention = m.rule_type === "intervention_watch";
      const typeBadge = isIntervention
        ? `<span class="badge badge-intervention">🩺 干预复测</span>`
        : `<span class="badge badge-grace">🟣 宽限防误杀</span>`;
      return `
      <div class="memory-item ${isIntervention ? "memory-item-intervention" : ""}">
        <div>
          <div class="memory-item-title">
            <span>#${m.id} ${escapeHtml(m.target_name)}</span>
            <span class="ak-code">${escapeHtml(m.target_id)}</span>
            ${typeBadge}
            <span class="badge ${m.status_label === "生效中" ? "badge-completed" : "badge-warning"}">${escapeHtml(m.status_label)}</span>
            <span class="badge badge-normal">截止 ${escapeHtml(m.valid_until)}</span>
          </div>
          <div class="memory-item-reason">${escapeHtml(m.reason)}</div>
        </div>
        <button class="btn btn-danger-ghost delete-memory-btn" data-id="${m.id}" type="button">删除</button>
      </div>
    `;
    })
    .join("");

  container.querySelectorAll(".delete-memory-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = Number(btn.dataset.id);
      await deleteMemoryRule(id);
    });
  });
}

// --- API Actions ---
async function fetchDashboard() {
  const resp = await fetch("/api/dashboard");
  const data = await resp.json();
  renderDashboard(data);
  return data;
}

async function pollUntilTaskComplete(taskId, successToast) {
  for (let i = 0; i < 25; i++) {
    const snap = await fetchDashboard();
    const target = snap.tasks.find((t) => t.id === taskId);
    if (target && (target.status === "completed" || target.status === "failed")) {
      if (target.status === "completed") {
        showToast(successToast || "巡检完成，看板与报告已刷新！", "success");
      } else {
        showToast(`任务失败：${target.error_message}`, "error");
      }
      return target;
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  return null;
}

function appendChatMessage(role, text) {
  const container = document.getElementById("chatMessages");
  const bubble = document.createElement("div");
  bubble.className = `chat-bubble ${role === "user" ? "chat-bubble-user" : "chat-bubble-agent"}`;
  const formatted = escapeHtml(text)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
  bubble.innerHTML = `
    <div class="bubble-author">${role === "user" ? "运营人员" : "Router Agent"}</div>
    <div class="bubble-body">${formatted}</div>
  `;
  container.appendChild(bubble);
  container.scrollTop = container.scrollHeight;
}

async function triggerInspection() {
  const btn = document.getElementById("runInspectBtn");
  btn.disabled = true;
  btn.textContent = "⏳ 正在派发巡检...";

  try {
    const resp = await fetch("/api/inspect", { method: "POST" });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || "派发巡检失败");
    }

    appendChatMessage("agent", `📨 [Router 秒级受理] ${data.ack.message}`);
    showToast(`工单 ${data.ack.taskId} 已派发至 Worker`, "success");

    const done = await pollUntilTaskComplete(data.ack.taskId, "周期巡检完成，报告已更新！");
    if (done?.status === "completed") {
      appendChatMessage(
        "agent",
        `✅ [Worker 执行完毕] 工单 ${done.id} 已完成！右侧【漏斗与分级明细】【最新全链路周报】和【排查/挽留话术】已自动刷新。`
      );
    }
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "▶ 立即执行周期巡检";
  }
}

async function sendChatMessage(message) {
  const text = message.trim();
  if (!text) return;

  appendChatMessage("user", text);
  const inputEl = document.getElementById("chatInput");
  inputEl.value = "";

  try {
    const resp = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: text }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || "对话请求失败");
    }

    const toolTraceLine =
      Array.isArray(data.toolTrace) && data.toolTrace.length > 0
        ? `\n\n🔧 *Agent 按需调用工具：${data.toolTrace.map((t) => `\`${t.name}\``).join(" → ")}*`
        : "";
    appendChatMessage("agent", `${data.reply}${toolTraceLine}`);

    if (data.intent === "add_memory" || data.intent === "delete_memory" || data.intent === "purge_expired_memory") {
      showToast("业务记忆库已更新，正在刷新分级...", "success");
      await fetchDashboard();
    } else if (data.intent === "trigger_inspection" && data.taskAck?.taskId) {
      await pollUntilTaskComplete(data.taskAck.taskId, "巡检完成，报告已更新！");
    }
  } catch (err) {
    appendChatMessage("agent", `❌ 处理失败：${err.message}`);
    showToast(err.message, "error");
  }
}

async function deleteMemoryRule(id) {
  try {
    const resp = await fetch(`/api/memory/${id}`, { method: "DELETE" });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || "删除失败");
    }
    showToast(data.message, "success");
    appendChatMessage("agent", `🗑️ 已手动删除记忆规则 #${id}，分级表已实时重算。`);
    await fetchDashboard();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function cleanExpiredMemories() {
  try {
    const resp = await fetch("/api/memory/clean", { method: "POST" });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || "清理失败");
    showToast(data.message, "success");
    await fetchDashboard();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function runWatchdogDemo() {
  try {
    const resp = await fetch("/api/watchdog/test", { method: "POST" });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || "测试失败");
    showToast("Watchdog 成功熔断超时任务！", "success");
    appendChatMessage("agent", `🐶 [Watchdog 演练] ${data.message}`);
    await fetchDashboard();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function resetSeedData() {
  if (!window.confirm("确定要重置为内置的 19 个仿真演示数据集吗？当前导入的自定义 CSV 数据将被覆盖。")) {
    return;
  }
  const btn = document.getElementById("resetSeedBtn");
  btn.disabled = true;
  try {
    const resp = await fetch("/api/reset-seed", { method: "POST" });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || "重置失败");
    appendChatMessage("agent", `🔄 ${data.message}`);
    if (data.ack?.taskId) {
      await pollUntilTaskComplete(data.ack.taskId, "演示数据已重置并完成重新巡检！");
    } else {
      await fetchDashboard();
    }
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
  }
}

// --- Domain Scenario Modal ---
function fillDomainForm(profile) {
  state.selectedPresetId = profile.presetId || "custom";
  document.getElementById("domAppTitle").value = profile.appTitle || "";
  document.getElementById("domPresetName").value = profile.presetName || "";
  document.getElementById("domEntityLabel").value = profile.entityLabel || "";
  document.getElementById("domIdLabel").value = profile.idLabel || "";
  document.getElementById("domOwnerLabel").value = profile.ownerLabel || "";
  document.getElementById("domUsageLabel").value = profile.usageLabel || "";
  document.getElementById("domUsageUnit").value = profile.usageUnit || "";
  document.getElementById("domOutcomeLabel").value = profile.outcomeLabel || "";
  document.getElementById("domOutcomeUnit").value = profile.outcomeUnit || "";
  document.getElementById("domAdoptedLabel").value = profile.adoptedLabel || "";
  document.getElementById("domAdoptionRateLabel").value = profile.adoptionRateLabel || "";
  document.getElementById("domSubmittedLabel").value = profile.submittedLabel || "";

  document.querySelectorAll(".preset-card").forEach((card) => {
    card.classList.toggle("active", card.dataset.preset === state.selectedPresetId);
  });
}

function openDomainModal() {
  const presets = state.dashboard?.domainPresets || [];
  const current = getDomain();
  const container = document.getElementById("domainPresetCards");

  container.innerHTML = presets
    .map(
      (p) => `
      <button type="button" class="preset-card ${p.presetId === current.presetId ? "active" : ""}" data-preset="${escapeHtml(p.presetId)}">
        <div class="preset-card-title">${escapeHtml(p.profile.presetName)}</div>
        <div class="preset-card-desc">${escapeHtml(p.description)}</div>
      </button>
    `
    )
    .join("");

  container.querySelectorAll(".preset-card").forEach((card) => {
    card.addEventListener("click", () => {
      const target = presets.find((p) => p.presetId === card.dataset.preset);
      if (target) {
        fillDomainForm(target.profile);
      }
    });
  });

  fillDomainForm(current);
  document.getElementById("domainApplyThresholdsCheck").checked = false;
  document.getElementById("domainModal").classList.remove("hidden");
}

function closeDomainModal() {
  document.getElementById("domainModal").classList.add("hidden");
}

async function saveDomainProfile() {
  const payload = {
    presetId: state.selectedPresetId,
    applyRecommendedThresholds: document.getElementById("domainApplyThresholdsCheck").checked,
    appTitle: document.getElementById("domAppTitle").value.trim(),
    presetName: document.getElementById("domPresetName").value.trim(),
    entityLabel: document.getElementById("domEntityLabel").value.trim(),
    idLabel: document.getElementById("domIdLabel").value.trim(),
    ownerLabel: document.getElementById("domOwnerLabel").value.trim(),
    usageLabel: document.getElementById("domUsageLabel").value.trim(),
    usageUnit: document.getElementById("domUsageUnit").value.trim(),
    outcomeLabel: document.getElementById("domOutcomeLabel").value.trim(),
    outcomeUnit: document.getElementById("domOutcomeUnit").value.trim(),
    adoptedLabel: document.getElementById("domAdoptedLabel").value.trim(),
    adoptionRateLabel: document.getElementById("domAdoptionRateLabel").value.trim(),
    submittedLabel: document.getElementById("domSubmittedLabel").value.trim(),
  };

  const btn = document.getElementById("domainSaveBtn");
  btn.disabled = true;
  try {
    const resp = await fetch("/api/domain", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || "保存业务场景失败");
    closeDomainModal();
    appendChatMessage("agent", `🌐 ${data.message}`);
    if (data.ack?.taskId) {
      await pollUntilTaskComplete(data.ack.taskId, "业务场景与术语已更新，报告已重新生成！");
    } else {
      await fetchDashboard();
    }
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
  }
}

async function resetDomainToDefault() {
  const btn = document.getElementById("domainResetBtn");
  btn.disabled = true;
  try {
    const resp = await fetch("/api/domain/reset", { method: "POST" });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || "重置场景失败");
    closeDomainModal();
    appendChatMessage("agent", `🌐 ${data.message}`);
    if (data.ack?.taskId) {
      await pollUntilTaskComplete(data.ack.taskId, "已恢复默认通用场景！");
    } else {
      await fetchDashboard();
    }
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
  }
}

// --- CSV Import Modal (Single & Multi-Table) ---
function switchCsvModalTab(tab) {
  state.csvModalTab = tab;
  const isMulti = tab === "multi";
  document.getElementById("csvTabSingleBtn").classList.toggle("active", !isMulti);
  document.getElementById("csvTabMultiBtn").classList.toggle("active", isMulti);
  document.getElementById("csvPaneSingle").classList.toggle("hidden", isMulti);
  document.getElementById("csvPaneMulti").classList.toggle("hidden", !isMulti);
  document.getElementById("csvConfirmImportBtn").classList.toggle("hidden", isMulti);
  document.getElementById("multiPreviewBtn").classList.toggle("hidden", !isMulti);
  document.getElementById("multiConfirmImportBtn").classList.toggle("hidden", !isMulti);
  if (isMulti) {
    renderMultiTablesList();
  }
}

function openCsvModal() {
  document.getElementById("csvImportModal").classList.remove("hidden");
  switchCsvModalTab(state.csvModalTab || "single");
}

function closeCsvModal() {
  document.getElementById("csvImportModal").classList.add("hidden");
}

async function addMultiTableFromText(tableName, csvText) {
  const trimmed = String(csvText || "").trim();
  if (!trimmed) return;
  try {
    const resp = await fetch("/api/import-multi/inspect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tableName, csvText: trimmed }),
    });
    const info = await resp.json();
    if (!resp.ok || !info.ok) {
      throw new Error(info.error || `解析表 ${tableName} 失败`);
    }
    state.multiTables.push({
      uid: `tbl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      tableName: info.tableName,
      csvText: trimmed,
      headers: info.headers,
      rowCount: info.rowCount,
      role: info.suggestedRole,
      joinKeyColumn: info.suggestedJoinKey,
      periodColumn: info.suggestedPeriodColumn || "",
      detectedMapping: info.detectedMapping || {},
      editingText: false,
    });
    document.getElementById("multiPreviewBox").classList.add("hidden");
    renderMultiTablesList();
  } catch (err) {
    showToast(err.message, "error");
  }
}

function handleMultiCsvFilesSelected(fileList) {
  const files = Array.from(fileList || []);
  for (const file of files) {
    const reader = new FileReader();
    reader.onload = () => {
      void addMultiTableFromText(file.name, String(reader.result || ""));
    };
    reader.onerror = () => showToast(`读取 ${file.name} 失败`, "error");
    reader.readAsText(file, "utf-8");
  }
}

async function loadMultiTableThreeWayDemo() {
  state.multiTables = [];
  const t1 = [
    "客户编号,客户名,负责人",
    "10086,星云AI科技,林晓峰",
    "org-alpha-01,阿尔法企业团队,陈思瑶",
    "cust_009,灰犀牛批量搬运社,赵婉清",
  ].join("\n");
  const t2 = [
    "creator_id,period,submitted,failed,succeeded,adopted",
    "10086,2026-W11,120,48,72,60",
    "org-alpha-01,2026-W11,40,2,38,4",
    "org-alpha-01,2026-W11,45,2,43,5",
    "cust_009,2026-W11,160,8,152,10",
  ].join("\n");
  const t3 = [
    "billing_uid,week,usage,outcome",
    "10086,2026-W11,210000,15000",
    "org-alpha-01,2026-W11,280000,3200",
    "cust_009,2026-W11,680000,120",
  ].join("\n");

  await addMultiTableFromText("1_客户与负责人表.csv", t1);
  await addMultiTableFromText("2_制作漏斗明细表.csv", t2);
  await addMultiTableFromText("3_算力消耗与产发表.csv", t3);
  showToast("已加载 3 张异名主键演示表，点击【预览关联结果】查看拼合效果！", "success");
}

function addBlankManualMultiTable() {
  const idx = state.multiTables.length + 1;
  state.multiTables.push({
    uid: `tbl_${Date.now()}_${idx}`,
    tableName: `自定义表_${idx}.csv`,
    csvText: "",
    headers: [],
    rowCount: 0,
    role: "auto",
    joinKeyColumn: "",
    periodColumn: "",
    detectedMapping: {},
    editingText: true,
  });
  renderMultiTablesList();
}

function renderMultiTablesList() {
  const container = document.getElementById("multiTablesList");
  if (!container) return;

  if (state.multiTables.length === 0) {
    container.innerHTML =
      '<div class="empty-state" style="padding:18px;">暂未添加任何表。可拖入 2–3 张 CSV 文件，或点击上方【🧪 加载 3 表关联示例】体验。</div>';
    return;
  }

  container.innerHTML = state.multiTables
    .map((t, index) => {
      const roleBadge =
        t.role === "dimension"
          ? '<span class="badge badge-grace">维度表 (主档)</span>'
          : t.role === "fact"
          ? '<span class="badge badge-running">事实指标表 (含周期)</span>'
          : '<span class="badge badge-normal">自动识别</span>';

      const headerOptions = (t.headers || [])
        .map(
          (h) =>
            `<option value="${escapeHtml(h)}" ${h === t.joinKeyColumn ? "selected" : ""}>${escapeHtml(h)}</option>`
        )
        .join("");

      const periodOptions =
        `<option value="">（自动识别）</option>` +
        (t.headers || [])
          .map(
            (h) =>
              `<option value="${escapeHtml(h)}" ${h === t.periodColumn ? "selected" : ""}>${escapeHtml(h)}</option>`
          )
          .join("");

      const mappedTags = Object.entries(t.detectedMapping || {})
        .map(([k, v]) => `<span class="ak-code">${escapeHtml(k)} ← ${escapeHtml(v)}</span>`)
        .join(" ");

      return `
      <div class="multi-table-card" data-uid="${escapeHtml(t.uid)}">
        <div class="multi-table-card-head">
          <div class="multi-table-title">
            <strong>#${index + 1} ${escapeHtml(t.tableName)}</strong>
            ${roleBadge}
            <span class="metric-sub">${t.rowCount} 行 · ${t.headers.length} 列</span>
          </div>
          <div class="panel-btn-group">
            <button type="button" class="btn btn-outline btn-sm multi-toggle-edit-btn" data-uid="${escapeHtml(t.uid)}">
              ${t.editingText ? "收起内容" : "编辑/粘贴"}
            </button>
            <button type="button" class="btn btn-danger-ghost multi-remove-btn" data-uid="${escapeHtml(t.uid)}">移除</button>
          </div>
        </div>

        ${
          t.headers.length > 0
            ? `
        <div class="multi-table-controls">
          <div class="rule-field">
            <label class="form-label">表角色</label>
            <select class="text-input multi-role-select" data-uid="${escapeHtml(t.uid)}">
              <option value="dimension" ${t.role === "dimension" ? "selected" : ""}>维度表（客户/负责人主档，无周期）</option>
              <option value="fact" ${t.role === "fact" ? "selected" : ""}>事实指标表（制作/消耗/产出，含周期）</option>
            </select>
          </div>
          <div class="rule-field">
            <label class="form-label">🔑 关联主键列（自己备注主键）</label>
            <select class="text-input multi-key-select" data-uid="${escapeHtml(t.uid)}">${headerOptions}</select>
          </div>
          ${
            t.role === "fact"
              ? `
          <div class="rule-field">
            <label class="form-label">周期列（period）</label>
            <select class="text-input multi-period-select" data-uid="${escapeHtml(t.uid)}">${periodOptions}</select>
          </div>`
              : ""
          }
        </div>
        <div class="multi-mapped-tags">${mappedTags || '<span class="metric-sub">将按上方主键列关联</span>'}</div>
        `
            : ""
        }

        ${
          t.editingText
            ? `
        <div style="margin-top:8px;">
          <textarea class="csv-textarea multi-raw-textarea" rows="4" data-uid="${escapeHtml(t.uid)}" placeholder="在此粘贴该表的 CSV 内容，然后点击【解析表头】">${escapeHtml(t.csvText)}</textarea>
          <div style="margin-top:6px;display:flex;justify-content:flex-end;">
            <button type="button" class="btn btn-primary btn-sm multi-parse-text-btn" data-uid="${escapeHtml(t.uid)}">解析表头与主键</button>
          </div>
        </div>`
            : ""
        }
      </div>
    `;
    })
    .join("");

  container.querySelectorAll(".multi-remove-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.multiTables = state.multiTables.filter((item) => item.uid !== btn.dataset.uid);
      document.getElementById("multiPreviewBox").classList.add("hidden");
      renderMultiTablesList();
    });
  });

  container.querySelectorAll(".multi-toggle-edit-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = state.multiTables.find((item) => item.uid === btn.dataset.uid);
      if (target) {
        target.editingText = !target.editingText;
        renderMultiTablesList();
      }
    });
  });

  container.querySelectorAll(".multi-role-select").forEach((sel) => {
    sel.addEventListener("change", () => {
      const target = state.multiTables.find((item) => item.uid === sel.dataset.uid);
      if (target) {
        target.role = sel.value;
        renderMultiTablesList();
      }
    });
  });

  container.querySelectorAll(".multi-key-select").forEach((sel) => {
    sel.addEventListener("change", () => {
      const target = state.multiTables.find((item) => item.uid === sel.dataset.uid);
      if (target) target.joinKeyColumn = sel.value;
    });
  });

  container.querySelectorAll(".multi-period-select").forEach((sel) => {
    sel.addEventListener("change", () => {
      const target = state.multiTables.find((item) => item.uid === sel.dataset.uid);
      if (target) target.periodColumn = sel.value;
    });
  });

  container.querySelectorAll(".multi-parse-text-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const uid = btn.dataset.uid;
      const target = state.multiTables.find((item) => item.uid === uid);
      const ta = container.querySelector(`.multi-raw-textarea[data-uid="${uid}"]`);
      if (!target || !ta) return;
      const text = ta.value.trim();
      if (!text) {
        showToast("请先粘贴 CSV 内容", "error");
        return;
      }
      try {
        const resp = await fetch("/api/import-multi/inspect", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tableName: target.tableName, csvText: text }),
        });
        const info = await resp.json();
        if (!resp.ok || !info.ok) throw new Error(info.error || "解析失败");
        target.csvText = text;
        target.headers = info.headers;
        target.rowCount = info.rowCount;
        target.role = info.suggestedRole;
        target.joinKeyColumn = info.suggestedJoinKey;
        target.periodColumn = info.suggestedPeriodColumn || "";
        target.detectedMapping = info.detectedMapping || {};
        target.editingText = false;
        renderMultiTablesList();
        showToast(`已解析「${target.tableName}」（${info.rowCount} 行）`, "success");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });
}

function buildMultiTablePayload() {
  const validTables = state.multiTables.filter((t) => t.csvText && t.csvText.trim());
  if (validTables.length === 0) {
    throw new Error("请至少上传或粘贴 1 张有效的 CSV 表");
  }
  const joinInput = document.querySelector('input[name="multiJoinStrategy"]:checked');
  const modeInput = document.querySelector('input[name="multiWriteMode"]:checked');
  return {
    tables: validTables.map((t) => ({
      tableName: t.tableName,
      csvText: t.csvText,
      role: t.role,
      joinKeyColumn: t.joinKeyColumn || undefined,
      periodColumn: t.role === "fact" && t.periodColumn ? t.periodColumn : undefined,
      aggregateDuplicates: true,
    })),
    joinStrategy: joinInput ? joinInput.value : "fact_left",
    mode: modeInput ? modeInput.value : "upsert",
  };
}

async function executeMultiTablePreview() {
  const box = document.getElementById("multiPreviewBox");
  const btn = document.getElementById("multiPreviewBtn");
  btn.disabled = true;
  try {
    const payload = buildMultiTablePayload();
    const resp = await fetch("/api/import-multi/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || "关联预览失败");

    const matchText =
      data.matchRatePct !== null && data.matchRatePct !== undefined
        ? ` · 主键关联命中率 <strong>${data.matchRatePct}%</strong>`
        : "";
    const warnHtml =
      data.warnings && data.warnings.length > 0
        ? `<div class="multi-preview-warns">⚠️ ${data.warnings.map(escapeHtml).join("<br/>⚠️ ")}</div>`
        : "";

    const rowsHtml = (data.previewRows || [])
      .slice(0, 6)
      .map(
        (r) => `
      <tr>
        <td><code>${escapeHtml(r.id)}</code></td>
        <td>${escapeHtml(r.name)}</td>
        <td>${escapeHtml(r.owner)}</td>
        <td>${escapeHtml(r.period)}</td>
        <td class="num">${fmtWan(r.usage)} / ${fmtWan(r.outcome)}</td>
        <td class="num">${r.submitted} / ${r.failed} / ${r.succeeded} / ${r.adopted}</td>
      </tr>`
      )
      .join("");

    box.classList.remove("hidden");
    box.innerHTML = `
      <div class="multi-preview-head">
        ✅ 预览成功：合并后 <strong>${data.mergedRowCount}</strong> 行（${data.uniqueEntities} 个主体${matchText}）
      </div>
      ${warnHtml}
      <div class="table-wrap table-wrap-compact" style="max-height:180px;margin-top:6px;">
        <table class="data-table data-table-compact">
          <thead>
            <tr>
              <th>ID</th>
              <th>名称</th>
              <th>负责人</th>
              <th>周期</th>
              <th class="num">消耗 / 产出</th>
              <th class="num">发起/失败/成功/采纳</th>
            </tr>
          </thead>
          <tbody>${rowsHtml || '<tr><td colspan="6" class="empty-state">无预览行</td></tr>'}</tbody>
        </table>
      </div>
    `;
    showToast("多表关联预览完成，请核对后点击确认导入！", "success");
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
  }
}

async function executeMultiTableImport() {
  const btn = document.getElementById("multiConfirmImportBtn");
  btn.disabled = true;
  btn.textContent = "⏳ 正在关联并巡检...";
  try {
    const payload = buildMultiTablePayload();
    const resp = await fetch("/api/import-multi", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || "多表关联导入失败");

    closeCsvModal();
    appendChatMessage("agent", `🔗 [多表关联导入成功] ${data.message}`);
    if (data.warnings && data.warnings.length > 0) {
      appendChatMessage("agent", `⚠️ 关联提示：\n- ${data.warnings.join("\n- ")}`);
    }
    if (data.ack?.taskId) {
      await pollUntilTaskComplete(data.ack.taskId, "多表合并导入完成并已刷新巡检报告！");
    } else {
      await fetchDashboard();
    }
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "📥 确认合并导入并巡检";
  }
}

function handleCsvFileSelected(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    document.getElementById("csvPasteArea").value = String(reader.result || "");
    document.getElementById("csvFileNameHint").textContent = `已加载文件：${file.name}（${(
      file.size / 1024
    ).toFixed(1)} KB）`;
    showToast(`已读取 ${file.name}，确认无误后点击导入`, "success");
  };
  reader.onerror = () => {
    showToast("读取本地 CSV 文件失败", "error");
  };
  reader.readAsText(file, "utf-8");
}

async function executeCsvImport() {
  const csvText = document.getElementById("csvPasteArea").value.trim();
  if (!csvText) {
    showToast("请先选择 CSV 文件或粘贴 CSV 内容", "error");
    return;
  }
  const modeInput = document.querySelector('input[name="csvMode"]:checked');
  const mode = modeInput ? modeInput.value : "upsert";

  const btn = document.getElementById("csvConfirmImportBtn");
  btn.disabled = true;
  btn.textContent = "⏳ 正在导入并巡检...";

  try {
    const resp = await fetch("/api/import-csv", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ csvText, mode }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || "CSV 导入失败");
    }

    closeCsvModal();
    appendChatMessage("agent", `📥 [本地 CSV 导入成功] ${data.message}`);
    if (data.warnings && data.warnings.length > 0) {
      appendChatMessage("agent", `⚠️ 导入提示：\n- ${data.warnings.join("\n- ")}`);
    }

    if (data.ack?.taskId) {
      await pollUntilTaskComplete(data.ack.taskId, `已导入 ${data.importedRows} 行并完成全链路巡检！`);
    } else {
      await fetchDashboard();
    }
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "📥 导入并立即巡检";
  }
}

async function copyTextToClipboard(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg, "success");
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast(successMsg, "success");
  }
}

// --- Rule Thresholds Modal ---
function openRulesModal() {
  const r = state.dashboard?.ruleThresholds;
  if (r) {
    document.getElementById("ruleHighBurnUsage").value = r.highBurnUsageThreshold;
    document.getElementById("ruleLowOutcome").value = r.lowOutcomeThreshold;
    document.getElementById("ruleShutdownPeriods").value = r.shutdownConsecutivePeriods;
    document.getElementById("ruleHighFailPct").value = r.highFailureRatePct;
    document.getElementById("ruleMinSubmitted").value = r.minSubmittedForFailureRate;
    document.getElementById("ruleLowAdoptPct").value = r.lowAdoptionRatePct;
    document.getElementById("ruleMinSucceeded").value = r.minSucceededForAdoptionRate;
    document.getElementById("ruleHealthyUsage").value = r.healthyUsageThreshold;
    document.getElementById("ruleHealthyOutcome").value = r.healthyOutcomeThreshold;
    document.getElementById("rulePotentialMaxUsage").value = r.potentialMaxUsageThreshold;
    document.getElementById("rulePotentialOutcome").value = r.potentialOutcomeThreshold;
  }
  document.getElementById("rulesModal").classList.remove("hidden");
}

function closeRulesModal() {
  document.getElementById("rulesModal").classList.add("hidden");
}

async function saveRuleThresholds() {
  const payload = {
    highBurnUsageThreshold: Number(document.getElementById("ruleHighBurnUsage").value),
    lowOutcomeThreshold: Number(document.getElementById("ruleLowOutcome").value),
    shutdownConsecutivePeriods: Number(document.getElementById("ruleShutdownPeriods").value),
    highFailureRatePct: Number(document.getElementById("ruleHighFailPct").value),
    minSubmittedForFailureRate: Number(document.getElementById("ruleMinSubmitted").value),
    lowAdoptionRatePct: Number(document.getElementById("ruleLowAdoptPct").value),
    minSucceededForAdoptionRate: Number(document.getElementById("ruleMinSucceeded").value),
    healthyUsageThreshold: Number(document.getElementById("ruleHealthyUsage").value),
    healthyOutcomeThreshold: Number(document.getElementById("ruleHealthyOutcome").value),
    potentialMaxUsageThreshold: Number(document.getElementById("rulePotentialMaxUsage").value),
    potentialOutcomeThreshold: Number(document.getElementById("rulePotentialOutcome").value),
  };

  const btn = document.getElementById("rulesSaveBtn");
  btn.disabled = true;
  try {
    const resp = await fetch("/api/rules", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || "保存阈值失败");
    closeRulesModal();
    appendChatMessage("agent", `🎛️ ${data.message}`);
    if (data.ack?.taskId) {
      await pollUntilTaskComplete(data.ack.taskId, "规则阈值已更新并完成重新巡检！");
    } else {
      await fetchDashboard();
    }
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
  }
}

async function resetRulesToDefault() {
  const btn = document.getElementById("rulesResetBtn");
  btn.disabled = true;
  try {
    const resp = await fetch("/api/rules/reset", { method: "POST" });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || "重置阈值失败");
    closeRulesModal();
    appendChatMessage("agent", `🎛️ ${data.message}`);
    if (data.ack?.taskId) {
      await pollUntilTaskComplete(data.ack.taskId, "已恢复默认阈值并完成重新巡检！");
    } else {
      await fetchDashboard();
    }
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
  }
}

// --- Feishu Modal ---
function openFeishuModal(autoPush = false) {
  const modal = document.getElementById("feishuModal");
  const inputEl = document.getElementById("feishuWebhookInput");
  const previewBox = document.getElementById("feishuPreviewBox");
  inputEl.value = localStorage.getItem(FEISHU_STORAGE_KEY) || "";
  previewBox.classList.add("hidden");
  modal.classList.remove("hidden");

  if (autoPush) {
    void executeFeishuPush();
  }
}

function closeFeishuModal() {
  document.getElementById("feishuModal").classList.add("hidden");
}

async function executeFeishuPush() {
  const webhookUrl = document.getElementById("feishuWebhookInput").value.trim();
  if (webhookUrl) {
    localStorage.setItem(FEISHU_STORAGE_KEY, webhookUrl);
  }

  const previewBox = document.getElementById("feishuPreviewBox");
  const statusEl = document.getElementById("feishuPreviewStatus");
  const jsonEl = document.getElementById("feishuPreviewJson");

  try {
    const resp = await fetch("/api/feishu/push", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ webhookUrl }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || "飞书推送失败");
    }

    previewBox.classList.remove("hidden");
    statusEl.textContent = data.dryRun
      ? `👀 预览模式：${data.message}`
      : `✅ 推送成功：${data.message}`;
    renderFeishuQuickActionSimulator(data.cardPayload);
    jsonEl.textContent = JSON.stringify(data.cardPayload, null, 2);
    showToast(data.dryRun ? "已生成飞书告警卡片预览" : "已成功推送至飞书群！", "success");
  } catch (err) {
    previewBox.classList.remove("hidden");
    statusEl.textContent = `❌ ${err.message}`;
    document.getElementById("feishuQuickActionsBox").classList.add("hidden");
    jsonEl.textContent = "";
    showToast(err.message, "error");
  }
}

function renderFeishuQuickActionSimulator(cardPayload) {
  const box = document.getElementById("feishuQuickActionsBox");
  const elements = cardPayload?.card?.elements || [];
  const actionBlock = elements.find((el) => el.tag === "action" && Array.isArray(el.actions));
  const actions = actionBlock?.actions || [];

  if (actions.length === 0) {
    box.classList.add("hidden");
    box.innerHTML = "";
    return;
  }

  box.classList.remove("hidden");
  box.innerHTML = `
    <div class="feishu-sim-title">⚡ 本地模拟飞书卡片按钮回调（POST /api/feishu/callback）：</div>
    <div class="feishu-sim-btns">
      ${actions
        .map(
          (a, i) =>
            `<button type="button" class="btn btn-outline btn-sm feishu-sim-btn" data-idx="${i}">${escapeHtml(
              a.text?.content || "触发回调"
            )}</button>`
        )
        .join("")}
    </div>
  `;

  box.querySelectorAll(".feishu-sim-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const idx = Number(btn.dataset.idx);
      const action = actions[idx];
      if (!action?.value) return;
      btn.disabled = true;
      try {
        const resp = await fetch("/api/feishu/callback", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            schema: "2.0",
            header: { event_type: "card.action.trigger" },
            event: {
              operator: { open_id: "ou_web_console_simulator" },
              action: { value: action.value },
            },
          }),
        });
        const resData = await resp.json();
        if (!resp.ok || !resData.ok) {
          throw new Error(resData.error || "飞书回调处理失败");
        }
        closeFeishuModal();
        const toastMsg = resData.toast?.content || "飞书回调已写入记忆库";
        appendChatMessage("agent", `📨 [飞书卡片双向回调] ${toastMsg}`);
        if (resData.ack?.taskId) {
          await pollUntilTaskComplete(resData.ack.taskId, toastMsg);
        } else {
          await fetchDashboard();
        }
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        btn.disabled = false;
      }
    });
  });
}

// --- Init & Event Wiring ---
function initEvents() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(`pane-${btn.dataset.tab}`).classList.add("active");
    });
  });

  document.querySelectorAll(".filter-pill").forEach((pill) => {
    if (!pill.dataset.tier) return;
    pill.addEventListener("click", () => {
      document.querySelectorAll("#tierFilterBar .filter-pill").forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      state.activeTierFilter = pill.dataset.tier;
      renderEntityTable();
    });
  });

  document.getElementById("runInspectBtn").addEventListener("click", () => void triggerInspection());
  document.getElementById("resetSeedBtn").addEventListener("click", () => void resetSeedData());

  document.getElementById("chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const val = document.getElementById("chatInput").value;
    void sendChatMessage(val);
  });

  document.querySelectorAll(".chip-btn").forEach((chip) => {
    chip.addEventListener("click", () => {
      const prompt = chip.dataset.prompt || "";
      void sendChatMessage(prompt);
    });
  });

  document.getElementById("copyReportBtn").addEventListener("click", () => {
    const md = state.dashboard?.latestInspection?.healthReportMarkdown || "";
    if (!md) {
      showToast("暂无可复制的周报内容", "error");
      return;
    }
    void copyTextToClipboard(md, "已复制完整周期报告 Markdown！");
  });

  document.getElementById("scriptsModeCardsBtn").addEventListener("click", () => {
    state.scriptsViewMode = "cards";
    renderOwnerScripts();
  });
  document.getElementById("scriptsModeLlmBtn").addEventListener("click", () => {
    state.scriptsViewMode = "llm";
    renderOwnerScripts();
  });
  document.getElementById("copyAllScriptsBtn").addEventListener("click", () => {
    const md = state.dashboard?.latestInspection?.ownerScriptsMarkdown || "";
    if (!md) {
      showToast("暂无可复制的完整话术内容", "error");
      return;
    }
    void copyTextToClipboard(md, "已复制完整排查/挽留话术 Markdown！");
  });

  // Domain Modal Controls
  document.getElementById("domainConfigBtn").addEventListener("click", openDomainModal);
  document.getElementById("domainModalClose").addEventListener("click", closeDomainModal);
  document.getElementById("domainSaveBtn").addEventListener("click", () => void saveDomainProfile());
  document.getElementById("domainResetBtn").addEventListener("click", () => void resetDomainToDefault());
  document.getElementById("domainModal").addEventListener("click", (e) => {
    if (e.target.id === "domainModal") closeDomainModal();
  });

  // Rules Modal Controls
  document.getElementById("rulesConfigBtn").addEventListener("click", openRulesModal);
  document.getElementById("rulesModalClose").addEventListener("click", closeRulesModal);
  document.getElementById("rulesSaveBtn").addEventListener("click", () => void saveRuleThresholds());
  document.getElementById("rulesResetBtn").addEventListener("click", () => void resetRulesToDefault());
  document.getElementById("rulesModal").addEventListener("click", (e) => {
    if (e.target.id === "rulesModal") closeRulesModal();
  });

  document.getElementById("refreshBtn").addEventListener("click", async () => {
    await fetchDashboard();
    showToast("控制台数据已刷新", "success");
  });
  document.getElementById("watchdogTestBtn").addEventListener("click", () => void runWatchdogDemo());
  document.getElementById("cleanMemoryBtn").addEventListener("click", () => void cleanExpiredMemories());

  // CSV Modal Controls (Single & Multi-Table)
  const dropzone = document.getElementById("csvDropzone");
  const fileInput = document.getElementById("csvFileInput");
  const multiDropzone = document.getElementById("multiCsvDropzone");
  const multiFileInput = document.getElementById("multiCsvFileInput");

  document.getElementById("csvImportOpenBtn").addEventListener("click", openCsvModal);
  document.getElementById("csvModalClose").addEventListener("click", closeCsvModal);
  document.getElementById("csvCancelBtn").addEventListener("click", closeCsvModal);
  document.getElementById("csvTabSingleBtn").addEventListener("click", () => switchCsvModalTab("single"));
  document.getElementById("csvTabMultiBtn").addEventListener("click", () => switchCsvModalTab("multi"));
  document.getElementById("csvConfirmImportBtn").addEventListener("click", () => void executeCsvImport());
  document.getElementById("multiPreviewBtn").addEventListener("click", () => void executeMultiTablePreview());
  document.getElementById("multiConfirmImportBtn").addEventListener("click", () => void executeMultiTableImport());
  document.getElementById("multiLoadDemoBtn").addEventListener("click", () => void loadMultiTableThreeWayDemo());
  document.getElementById("multiAddPasteBtn").addEventListener("click", addBlankManualMultiTable);
  document.getElementById("csvImportModal").addEventListener("click", (e) => {
    if (e.target.id === "csvImportModal") closeCsvModal();
  });

  multiDropzone.addEventListener("click", () => multiFileInput.click());
  multiFileInput.addEventListener("change", (e) => {
    if (e.target.files?.length) {
      handleMultiCsvFilesSelected(e.target.files);
      multiFileInput.value = "";
    }
  });
  multiDropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    multiDropzone.classList.add("dragover");
  });
  multiDropzone.addEventListener("dragleave", () => multiDropzone.classList.remove("dragover"));
  multiDropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    multiDropzone.classList.remove("dragover");
    if (e.dataTransfer?.files?.length) {
      handleMultiCsvFilesSelected(e.dataTransfer.files);
    }
  });

  dropzone.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (file) handleCsvFileSelected(file);
  });
  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    const file = e.dataTransfer?.files?.[0];
    if (file) handleCsvFileSelected(file);
  });

  // Feishu Modal Controls
  document.getElementById("feishuConfigBtn").addEventListener("click", () => openFeishuModal(false));
  document.getElementById("feishuPushBtn").addEventListener("click", () => openFeishuModal(true));
  document.getElementById("feishuModalClose").addEventListener("click", closeFeishuModal);
  document.getElementById("feishuSaveBtn").addEventListener("click", () => {
    const val = document.getElementById("feishuWebhookInput").value.trim();
    localStorage.setItem(FEISHU_STORAGE_KEY, val);
    showToast(val ? "飞书 Webhook 地址已保存至本地浏览器" : "已清空飞书 Webhook 地址", "success");
  });
  document.getElementById("feishuConfirmPushBtn").addEventListener("click", () => void executeFeishuPush());
  document.getElementById("feishuModal").addEventListener("click", (e) => {
    if (e.target.id === "feishuModal") closeFeishuModal();
  });
}

document.addEventListener("DOMContentLoaded", async () => {
  initEvents();
  await fetchDashboard();
});
