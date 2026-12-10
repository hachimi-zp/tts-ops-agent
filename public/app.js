const state = {
  dashboard: null,
  activeTierFilter: "ALL",
  scriptsViewMode: "auto", // "auto" | "cards" | "llm"
  pollingTimer: null,
};

const FEISHU_STORAGE_KEY = "tts_ops_feishu_webhook";

// --- Helpers ---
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

function getTierBadge(tier) {
  const map = {
    建议关停: ["badge-shutdown", "🔴 建议关停"],
    高失败预警: ["badge-highfail", "💥 高失败预警"],
    低下载预警: ["badge-lowdl", "🔍 低下载预警"],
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
  if (!md) return '<div class="empty-state">暂无周报内容，请点击左侧【立即执行周度巡检】。</div>';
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
      if (inList) {
        html += "</ul>";
        inList = false;
      }
      const cells = line
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim());
      if (cells.every((c) => /^:?-+:?$/.test(c))) {
        continue;
      }
      if (!inTable) {
        html += "<table><thead><tr>" + cells.map((c) => `<th>${formatInline(c)}</th>`).join("") + "</tr></thead><tbody>";
        inTable = true;
        tableHeaderDone = true;
      } else if (tableHeaderDone) {
        html += "<tr>" + cells.map((c) => `<td>${formatInline(c)}</td>`).join("") + "</tr>";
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
    } else if (/^[-*]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
      if (!inList) {
        html += "<ul>";
        inList = true;
      }
      html += `<li>${formatInline(line.replace(/^([-*]|\d+\.)\s+/, ""))}</li>`;
    } else {
      closeOpenBlocks();
      html += `<p>${formatInline(line)}</p>`;
    }
  }
  closeOpenBlocks();
  return html;
}

// --- Render Dashboard ---
function renderDashboard(data) {
  state.dashboard = data;

  // Header
  document.getElementById("weekPill").textContent = `当前周次：${data.weekLabel}`;
  document.getElementById("enginePill").textContent =
    data.system.llmMode === "live"
      ? `LLM 在线：${data.system.model}`
      : `本地演示引擎 (${data.system.model})`;

  // KPI Cards
  const kpi = data.kpi;
  document.getElementById("kpiTotalChars").textContent = fmtWan(kpi.totalCharsUsed);
  document.getElementById("kpiTotalCustomers").textContent =
    `覆盖 ${kpi.totalCustomers} 家客户 · 总分发 ${fmtWan(kpi.totalVideoViews)} · 健康/潜力 ${kpi.healthyCount + kpi.potentialCount} 家`;

  document.getElementById("kpiFailureRate").textContent = `${kpi.overallFailureRate}%`;
  document.getElementById("kpiFailureSub").textContent =
    `失败 ${fmtNum(kpi.totalTasksFailed)} / 发起 ${fmtNum(kpi.totalTasksSubmitted)} 次 · 高失败预警 ${kpi.highFailCount} 家`;

  document.getElementById("kpiDownloadRate").textContent = `${kpi.overallDownloadRate}%`;
  document.getElementById("kpiDownloadSub").textContent =
    `下载 ${fmtNum(kpi.totalTasksDownloaded)} / 成功 ${fmtNum(kpi.totalTasksSucceeded)} 次 · 低下载预警 ${kpi.lowDownloadCount} 家`;

  document.getElementById("kpiShutdownCount").textContent = `${kpi.shutdownCount} / ${kpi.warningCount} 家`;
  document.getElementById("kpiGraceSub").textContent =
    `空耗占 ${kpi.wasteRatio}% · 宽限 ${kpi.graceCount} 家 · 干预复测 ${kpi.interventionCount} 家`;

  renderCustomerTable();
  renderWeeklyReport();
  renderBdScripts();
  renderTasksTable();
  renderMemoriesList();
}

function renderCustomerTable() {
  const tbody = document.getElementById("customerTableBody");
  const list = (state.dashboard?.evaluations || []).filter((item) =>
    state.activeTierFilter === "ALL" ? true : item.effective_tier === state.activeTierFilter
  );

  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty-state">当前筛选条件下暂无客户数据</td></tr>`;
    return;
  }

  const rules = state.dashboard?.ruleThresholds || {
    minSubmittedForFailureRate: 10,
    highFailureRatePct: 25,
    minSucceededForDownloadRate: 10,
    lowDownloadRatePct: 25,
  };

  tbody.innerHTML = list
    .map((c) => {
      const failBad =
        c.latest_tasks_submitted >= rules.minSubmittedForFailureRate &&
        c.failure_rate >= rules.highFailureRatePct;
      const dlBad =
        c.latest_tasks_succeeded >= rules.minSucceededForDownloadRate &&
        c.download_rate < rules.lowDownloadRatePct;
      const secondaryNotes = Array.isArray(c.secondary_risk_notes) ? c.secondary_risk_notes : [];
      const secondaryPill =
        secondaryNotes.length > 0
          ? `<div class="secondary-risk-pill" title="${escapeHtml(secondaryNotes.join("；"))}">⚠️ +${secondaryNotes.length} 项并发风险</div>`
          : "";
      return `
      <tr>
        <td>
          <div class="customer-name">${escapeHtml(c.customer_name)}</div>
          <span class="ak-code">${escapeHtml(c.ak_id)}</span>
        </td>
        <td>${escapeHtml(c.bd_name)}</td>
        <td class="num">
          <div class="metric-main ${failBad ? "metric-bad" : ""}">
            ${c.failure_rate}%${fmtDeltaTag(c.failure_rate_delta, true)}
          </div>
          <div class="metric-sub">${fmtNum(c.latest_tasks_failed)} / ${fmtNum(c.latest_tasks_submitted)}</div>
        </td>
        <td class="num">
          <div class="metric-main ${dlBad ? "metric-warn" : c.download_rate >= 65 ? "metric-good" : ""}">
            ${c.download_rate}%${fmtDeltaTag(c.download_rate_delta, false)}
          </div>
          <div class="metric-sub">${fmtNum(c.latest_tasks_downloaded)} / ${fmtNum(c.latest_tasks_succeeded)}</div>
        </td>
        <td class="num">
          <div class="metric-main">${fmtWan(c.latest_chars_used)}</div>
          <div class="metric-sub">分发 ${fmtWan(c.latest_video_views)}</div>
        </td>
        <td class="center">${c.consecutive_anomaly_weeks > 0 ? `${c.consecutive_anomaly_weeks} 周` : "-"}</td>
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
    contentEl.innerHTML = '<div class="empty-state">点击左侧【立即执行周度巡检】即可自动生成最新报告。</div>';
    return;
  }

  metaEl.textContent = `工单：${latest.taskId} · 生成于 ${fmtTime(latest.generatedAt)} · 引擎：${latest.model}`;
  contentEl.innerHTML = renderSimpleMarkdown(latest.healthReportMarkdown);
}

function renderBdScripts() {
  const container = document.getElementById("bdScriptsContainer");
  const mdView = document.getElementById("bdScriptsMarkdownView");
  const metaEl = document.getElementById("scriptsMetaInfo");
  const cardsBtn = document.getElementById("scriptsModeCardsBtn");
  const llmBtn = document.getElementById("scriptsModeLlmBtn");

  const cards = state.dashboard?.bdScriptCards || [];
  const latest = state.dashboard?.latestInspection || null;
  const hasLiveLlmScripts = Boolean(latest && latest.llmMode === "live" && latest.bdScriptsMarkdown);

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
    mdView.innerHTML = latest?.bdScriptsMarkdown
      ? renderSimpleMarkdown(latest.bdScriptsMarkdown)
      : '<div class="empty-state">暂无 LLM 生成话术，请先点击【立即执行周度巡检】。</div>';
    return;
  }

  mdView.classList.add("hidden");
  container.classList.remove("hidden");

  if (cards.length === 0) {
    container.innerHTML = '<div class="empty-state">🎉 本周暂无漏斗或算力异常客户，无需 BD 沟通。</div>';
    return;
  }

  container.innerHTML = cards
    .map(
      (card, index) => `
      <article class="bd-card">
        <div class="bd-card-header">
          <div class="bd-card-title">👤 对接 BD：${escapeHtml(card.bd_name)}（涉及 ${card.items.length} 家异常客户）</div>
          <button class="btn btn-primary btn-sm copy-bd-btn" data-index="${index}" type="button">
            📋 一键复制话术
          </button>
        </div>
        <div class="bd-card-body">
          <table class="data-table data-table-compact">
            <thead>
              <tr>
                <th>客户名 / AK</th>
                <th class="num">失败率</th>
                <th class="num">下载率</th>
                <th class="num">消耗 / 分发</th>
                <th>当前状态</th>
              </tr>
            </thead>
            <tbody>
              ${card.items
                .map(
                  (c) => `
                <tr>
                  <td><strong>${escapeHtml(c.customer_name)}</strong> <span class="ak-code">${escapeHtml(c.ak_id)}</span></td>
                  <td class="num">${c.failure_rate}% (${c.latest_tasks_failed}/${c.latest_tasks_submitted})</td>
                  <td class="num">${c.download_rate}% (${c.latest_tasks_downloaded}/${c.latest_tasks_succeeded})</td>
                  <td class="num">${fmtWan(c.latest_chars_used)} / ${fmtWan(c.latest_video_views)}</td>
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
      await copyTextToClipboard(card.scriptText, `已复制发给 ${card.bd_name} 的沟通话术！`);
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
            <span>#${m.id} ${escapeHtml(m.customer_name)}</span>
            <span class="ak-code">${escapeHtml(m.ak_id)}</span>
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

    const done = await pollUntilTaskComplete(data.ack.taskId, "周度巡检完成，报告已更新！");
    if (done?.status === "completed") {
      appendChatMessage(
        "agent",
        `✅ [Worker 执行完毕] 工单 ${done.id} 已完成！右侧【漏斗与客户分级明细】【最新全链路周报】和【排查/挽留话术】已自动刷新。`
      );
    }
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "▶ 立即执行周度巡检";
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
      showToast("业务记忆库已更新，正在刷新客户分级...", "success");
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
    appendChatMessage("agent", `🗑️ 已手动删除记忆规则 #${id}，客户分级表已实时重算。`);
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
  if (!window.confirm("确定要重置为内置的 19 家仿真演示数据集吗？当前导入的自定义 CSV 数据将被覆盖。")) {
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

// --- CSV Import Modal ---
function openCsvModal() {
  document.getElementById("csvImportModal").classList.remove("hidden");
}

function closeCsvModal() {
  document.getElementById("csvImportModal").classList.add("hidden");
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
    document.getElementById("ruleHighBurnChars").value = r.highBurnCharsThreshold;
    document.getElementById("ruleLowViews").value = r.lowViewThreshold;
    document.getElementById("ruleShutdownWeeks").value = r.shutdownConsecutiveWeeks;
    document.getElementById("ruleHighFailPct").value = r.highFailureRatePct;
    document.getElementById("ruleMinSubmitted").value = r.minSubmittedForFailureRate;
    document.getElementById("ruleLowDlPct").value = r.lowDownloadRatePct;
    document.getElementById("ruleMinSucceeded").value = r.minSucceededForDownloadRate;
    document.getElementById("ruleHealthyChars").value = r.healthyCharsThreshold;
    document.getElementById("ruleHealthyViews").value = r.healthyViewsThreshold;
    document.getElementById("rulePotentialMaxChars").value = r.potentialMaxCharsThreshold;
    document.getElementById("rulePotentialViews").value = r.potentialViewsThreshold;
  }
  document.getElementById("rulesModal").classList.remove("hidden");
}

function closeRulesModal() {
  document.getElementById("rulesModal").classList.add("hidden");
}

async function saveRuleThresholds() {
  const payload = {
    highBurnCharsThreshold: Number(document.getElementById("ruleHighBurnChars").value),
    lowViewThreshold: Number(document.getElementById("ruleLowViews").value),
    shutdownConsecutiveWeeks: Number(document.getElementById("ruleShutdownWeeks").value),
    highFailureRatePct: Number(document.getElementById("ruleHighFailPct").value),
    minSubmittedForFailureRate: Number(document.getElementById("ruleMinSubmitted").value),
    lowDownloadRatePct: Number(document.getElementById("ruleLowDlPct").value),
    minSucceededForDownloadRate: Number(document.getElementById("ruleMinSucceeded").value),
    healthyCharsThreshold: Number(document.getElementById("ruleHealthyChars").value),
    healthyViewsThreshold: Number(document.getElementById("ruleHealthyViews").value),
    potentialMaxCharsThreshold: Number(document.getElementById("rulePotentialMaxChars").value),
    potentialViewsThreshold: Number(document.getElementById("rulePotentialViews").value),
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
  // Tabs
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(`pane-${btn.dataset.tab}`).classList.add("active");
    });
  });

  // Tier filters
  document.querySelectorAll(".filter-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      document.querySelectorAll(".filter-pill").forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      state.activeTierFilter = pill.dataset.tier;
      renderCustomerTable();
    });
  });

  // Inspect & Reset Buttons
  document.getElementById("runInspectBtn").addEventListener("click", () => void triggerInspection());
  document.getElementById("resetSeedBtn").addEventListener("click", () => void resetSeedData());

  // Chat Form & Quick Chips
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

  // Copy Report Markdown
  document.getElementById("copyReportBtn").addEventListener("click", () => {
    const md = state.dashboard?.latestInspection?.healthReportMarkdown || "";
    if (!md) {
      showToast("暂无可复制的周报内容", "error");
      return;
    }
    void copyTextToClipboard(md, "已复制完整周度报告 Markdown！");
  });

  // BD Scripts View Switcher & Copy All Markdown
  document.getElementById("scriptsModeCardsBtn").addEventListener("click", () => {
    state.scriptsViewMode = "cards";
    renderBdScripts();
  });
  document.getElementById("scriptsModeLlmBtn").addEventListener("click", () => {
    state.scriptsViewMode = "llm";
    renderBdScripts();
  });
  document.getElementById("copyAllScriptsBtn").addEventListener("click", () => {
    const md = state.dashboard?.latestInspection?.bdScriptsMarkdown || "";
    if (!md) {
      showToast("暂无可复制的完整话术内容", "error");
      return;
    }
    void copyTextToClipboard(md, "已复制完整排查/挽留话术 Markdown！");
  });

  // Rules Modal Controls
  document.getElementById("rulesConfigBtn").addEventListener("click", openRulesModal);
  document.getElementById("rulesModalClose").addEventListener("click", closeRulesModal);
  document.getElementById("rulesSaveBtn").addEventListener("click", () => void saveRuleThresholds());
  document.getElementById("rulesResetBtn").addEventListener("click", () => void resetRulesToDefault());
  document.getElementById("rulesModal").addEventListener("click", (e) => {
    if (e.target.id === "rulesModal") closeRulesModal();
  });

  // Bottom Status Controls
  document.getElementById("refreshBtn").addEventListener("click", async () => {
    await fetchDashboard();
    showToast("控制台数据已刷新", "success");
  });
  document.getElementById("watchdogTestBtn").addEventListener("click", () => void runWatchdogDemo());
  document.getElementById("cleanMemoryBtn").addEventListener("click", () => void cleanExpiredMemories());

  // CSV Modal Controls
  const dropzone = document.getElementById("csvDropzone");
  const fileInput = document.getElementById("csvFileInput");
  document.getElementById("csvImportOpenBtn").addEventListener("click", openCsvModal);
  document.getElementById("csvModalClose").addEventListener("click", closeCsvModal);
  document.getElementById("csvCancelBtn").addEventListener("click", closeCsvModal);
  document.getElementById("csvConfirmImportBtn").addEventListener("click", () => void executeCsvImport());
  document.getElementById("csvImportModal").addEventListener("click", (e) => {
    if (e.target.id === "csvImportModal") closeCsvModal();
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
  // 每 10 秒轻刷新一次后台任务状态
  state.pollingTimer = setInterval(() => {
    void fetchDashboard();
  }, 10000);
});
