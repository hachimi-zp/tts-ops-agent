const state = {
  dashboard: null,
  activeTierFilter: "ALL",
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

function showToast(message, type = "info") {
  const container = document.getElementById("toastContainer");
  const el = document.createElement("div");
  el.className = `toast ${type === "success" ? "toast-success" : type === "error" ? "toast-error" : ""}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function getTierBadge(tier) {
  const map = {
    建议关停: ["badge-shutdown", "🔴 建议关停"],
    空耗预警: ["badge-warning", "🟠 空耗预警"],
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
  document.getElementById("kpiTotalChars").textContent = fmtWan(data.kpi.totalCharsUsed);
  document.getElementById("kpiTotalCustomers").textContent =
    `覆盖 ${data.kpi.totalCustomers} 家客户 · 精确 ${fmtNum(data.kpi.totalCharsUsed)} 字符`;

  document.getElementById("kpiTotalViews").textContent = fmtWan(data.kpi.totalVideoViews);
  document.getElementById("kpiHealthySub").textContent =
    `健康高产 ${data.kpi.healthyCount} 家 · 潜力观察 ${data.kpi.potentialCount} 家`;

  document.getElementById("kpiAbnormalCount").textContent = `${data.kpi.abnormalCustomerCount} 家`;
  document.getElementById("kpiWasteRatio").textContent =
    `空耗预警 ${data.kpi.warningCount} 家 · 高风险算力占 ${data.kpi.wasteRatio}%`;

  document.getElementById("kpiShutdownCount").textContent = `${data.kpi.shutdownCount} 家`;
  document.getElementById("kpiGraceSub").textContent =
    `跨周记忆防误杀豁免：${data.kpi.graceCount} 家`;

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
    tbody.innerHTML = `<tr><td colspan="7" class="empty-state">当前筛选条件下暂无客户数据</td></tr>`;
    return;
  }

  tbody.innerHTML = list
    .map(
      (c) => `
      <tr>
        <td>
          <div class="customer-name">${escapeHtml(c.customer_name)}</div>
          <span class="ak-code">${escapeHtml(c.ak_id)}</span>
        </td>
        <td>${escapeHtml(c.bd_name)}</td>
        <td class="num">${fmtNum(c.latest_chars_used)}</td>
        <td class="num">${fmtNum(c.latest_video_views)}</td>
        <td class="center">${c.consecutive_anomaly_weeks > 0 ? `${c.consecutive_anomaly_weeks} 周` : "-"}</td>
        <td>${getTierBadge(c.effective_tier)}</td>
        <td>${escapeHtml(c.recommended_action)}</td>
      </tr>
    `
    )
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
  const cards = state.dashboard?.bdScriptCards || [];

  if (cards.length === 0) {
    container.innerHTML = '<div class="empty-state">🎉 本周暂无异常消耗客户，无需 BD 沟通。</div>';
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
                <th class="num">本周消耗</th>
                <th class="num">分发量</th>
                <th class="center">异常周数</th>
                <th>当前状态</th>
              </tr>
            </thead>
            <tbody>
              ${card.items
                .map(
                  (c) => `
                <tr>
                  <td><strong>${escapeHtml(c.customer_name)}</strong> <span class="ak-code">${escapeHtml(c.ak_id)}</span></td>
                  <td class="num">${fmtNum(c.latest_chars_used)}</td>
                  <td class="num">${fmtNum(c.latest_video_views)}</td>
                  <td class="center">${c.consecutive_anomaly_weeks} 周</td>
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
      '<div class="empty-state">📭 当前暂无生效记忆规则。可在左侧对话窗口直接输入宽限期指令。</div>';
    return;
  }

  container.innerHTML = memories
    .map(
      (m) => `
      <div class="memory-item">
        <div>
          <div class="memory-item-title">
            <span>#${m.id} ${escapeHtml(m.customer_name)}</span>
            <span class="ak-code">${escapeHtml(m.ak_id)}</span>
            <span class="badge ${m.status_label === "生效中" ? "badge-grace" : "badge-warning"}">${escapeHtml(m.status_label)}</span>
            <span class="badge badge-normal">截止 ${escapeHtml(m.valid_until)}</span>
          </div>
          <div class="memory-item-reason">${escapeHtml(m.reason)}</div>
        </div>
        <button class="btn btn-danger-ghost delete-memory-btn" data-id="${m.id}" type="button">删除</button>
      </div>
    `
    )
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

    // 轮询等待 Worker 完成并刷新整个控制台
    for (let i = 0; i < 20; i++) {
      const snap = await fetchDashboard();
      const target = snap.tasks.find((t) => t.id === data.ack.taskId);
      if (target && (target.status === "completed" || target.status === "failed")) {
        if (target.status === "completed") {
          appendChatMessage(
            "agent",
            `✅ [Worker 执行完毕] 工单 ${target.id} 已完成！右侧【最新周度报告】和【BD 沟通话术】已自动刷新。`
          );
          showToast("周度巡检完成，报告已更新！", "success");
        } else {
          showToast(`任务失败：${target.error_message}`, "error");
        }
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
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

    appendChatMessage("agent", data.reply);

    if (data.intent === "add_memory" || data.intent === "delete_memory" || data.intent === "purge_expired_memory") {
      showToast("业务记忆库已更新，正在刷新客户分级...", "success");
      await fetchDashboard();
    } else if (data.intent === "trigger_inspection") {
      setTimeout(() => void fetchDashboard(), 800);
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
    jsonEl.textContent = JSON.stringify(data.cardPayload, null, 2);
    showToast(data.dryRun ? "已生成飞书告警卡片预览" : "已成功推送至飞书群！", "success");
  } catch (err) {
    previewBox.classList.remove("hidden");
    statusEl.textContent = `❌ ${err.message}`;
    jsonEl.textContent = "";
    showToast(err.message, "error");
  }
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

  // Inspect Button
  document.getElementById("runInspectBtn").addEventListener("click", () => void triggerInspection());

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

  // Bottom Status Controls
  document.getElementById("refreshBtn").addEventListener("click", async () => {
    await fetchDashboard();
    showToast("控制台数据已刷新", "success");
  });
  document.getElementById("watchdogTestBtn").addEventListener("click", () => void runWatchdogDemo());
  document.getElementById("cleanMemoryBtn").addEventListener("click", () => void cleanExpiredMemories());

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
