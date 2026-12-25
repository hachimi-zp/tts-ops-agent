const state = {
  dashboard: null,
  activeTierFilter: "ALL",
  scriptsViewMode: "auto", // "auto" | "cards" | "llm"
  selectedPresetId: "general_ai_api",
  csvModalTab: "single", // "single" | "multi"
  multiTables: [],
  importTemplates: [],
  replayPeriod: null,
  chatSessionId: `web_${Date.now()}`,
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

  renderPeriodReplaySelector(data);
  document.getElementById("enginePill").textContent =
    data.system.llmMode === "live"
      ? `LLM 在线：${data.system.model}`
      : `本地演示引擎 (${data.system.model})`;

  updatePrivacyHeaderButton(data.privacySettings);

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

  const customAlertPill = document.getElementById("filterCustomAlertPill");
  if (customAlertPill) {
    const cnt = kpi.customAlertCount || 0;
    customAlertPill.textContent = cnt > 0 ? `🎯 自定义预警 (${cnt})` : "🎯 自定义预警";
  }

  renderEntityTable();
  renderWeeklyReport();
  renderOwnerScripts();
  renderTasksTable();
  renderMemoriesList();
  renderImportBatchesTable(data.importBatches || []);
}

function renderEntityTable() {
  const tbody = document.getElementById("entityTableBody");
  const d = getDomain();
  const list = (state.dashboard?.evaluations || []).filter((item) => {
    if (state.activeTierFilter === "ALL") return true;
    if (state.activeTierFilter === "CUSTOM_ALERT") {
      return Array.isArray(item.custom_alert_hits) && item.custom_alert_hits.length > 0;
    }
    return item.effective_tier === state.activeTierFilter;
  });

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

  const visibleCap = state.entityTableLimit || 200;
  const visibleList = list.slice(0, visibleCap);

  tbody.innerHTML = visibleList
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
      const segPill =
        c.segment && c.segment !== "Standard"
          ? ` <span class="badge badge-potential" style="font-size:10px;padding:1px 6px;">${escapeHtml(c.segment)}</span>`
          : "";
      const activeCustomDefs = (state.dashboard?.customMetrics || []).slice(0, 3);
      const customPillsHtml =
        activeCustomDefs.length > 0 && c.custom_metrics
          ? `<div class="custom-metric-pills">${activeCustomDefs
              .filter((m) => c.custom_metrics[m.key] !== undefined)
              .map((m) => {
                const v = c.custom_metrics[m.key];
                const dp = c.custom_metric_delta_pct?.[m.key];
                const dpStr =
                  dp !== null && dp !== undefined ? ` (${dp >= 0 ? "+" : ""}${dp}%)` : "";
                return `<span class="custom-metric-pill">${escapeHtml(m.label)}: <strong>${fmtNum(v)}</strong>${escapeHtml(m.unit)}${dpStr}</span>`;
              })
              .join("")}</div>`
          : "";
      const customAlertBadge =
        Array.isArray(c.custom_alert_hits) && c.custom_alert_hits.length > 0
          ? c.custom_alert_hits
              .slice(0, 2)
              .map((h) => `<div class="secondary-risk-pill" title="${escapeHtml(h.summary)}">🎯 ${escapeHtml(h.name)}</div>`)
              .join("")
          : "";
      return `
      <tr class="clickable-row" data-entity-id="${escapeHtml(c.id)}" title="点击查看近 4 期趋势图与快捷记忆操作">
        <td>
          <div class="customer-name">${escapeHtml(c.name)}${segPill}</div>
          <span class="ak-code">${escapeHtml(c.id)}</span>
          ${customPillsHtml}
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
        <td>${getTierBadge(c.effective_tier)}${customAlertBadge}${secondaryPill}</td>
        <td>${escapeHtml(c.recommended_action)}</td>
      </tr>
    `;
    })
    .join("");

  if (list.length > visibleList.length) {
    tbody.insertAdjacentHTML(
      "beforeend",
      `<tr><td colspan="8" class="center" style="padding:12px;">
        <button type="button" class="btn btn-outline btn-sm" id="loadMoreEntitiesBtn">
          当前已展示前 ${visibleList.length} / ${list.length} 条 · 点击加载更多（+200）
        </button>
      </td></tr>`
    );
    document.getElementById("loadMoreEntitiesBtn")?.addEventListener("click", () => {
      state.entityTableLimit = visibleCap + 200;
      renderEntityTable();
    });
  }

  tbody.querySelectorAll(".clickable-row").forEach((tr) => {
    tr.addEventListener("click", () => {
      const entityId = tr.dataset.entityId;
      if (entityId) openEntityDrawer(entityId);
    });
  });
}

function buildDualLineTrendSvg(points, seriesA, seriesB, formatVal) {
  const width = 460;
  const height = 148;
  const padL = 42;
  const padR = 16;
  const padT = 16;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  if (!points || points.length === 0) {
    return '<div class="empty-state" style="padding:16px;">暂无历史走势数据</div>';
  }

  const allVals = [
    ...points.map((p) => Number(p[seriesA.key] || 0)),
    ...points.map((p) => Number(p[seriesB.key] || 0)),
  ];
  const maxVal = Math.max(seriesA.fixedMax || 0, ...allVals, 1);

  const xOf = (idx) =>
    points.length === 1 ? padL + plotW / 2 : padL + (idx / (points.length - 1)) * plotW;
  const yOf = (val) => padT + plotH - (val / maxVal) * plotH;

  const polyOf = (key) =>
    points.map((p, i) => `${xOf(i).toFixed(1)},${yOf(Number(p[key] || 0)).toFixed(1)}`).join(" ");

  const gridLines = [0, 0.5, 1]
    .map((ratio) => {
      const y = (padT + plotH * (1 - ratio)).toFixed(1);
      const label = formatVal(maxVal * ratio);
      return `<line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="#e2e8f0" stroke-dasharray="3,3" />
              <text x="${padL - 6}" y="${Number(y) + 3}" text-anchor="end" font-size="10" fill="#94a3b8">${escapeHtml(label)}</text>`;
    })
    .join("");

  const xLabels = points
    .map(
      (p, i) =>
        `<text x="${xOf(i).toFixed(1)}" y="${height - 8}" text-anchor="middle" font-size="10" fill="#64748b">${escapeHtml(
          p.period
        )}</text>`
    )
    .join("");

  const dotsOf = (key, color) =>
    points
      .map((p, i) => {
        const val = Number(p[key] || 0);
        const cx = xOf(i).toFixed(1);
        const cy = yOf(val).toFixed(1);
        return `<circle cx="${cx}" cy="${cy}" r="3.5" fill="${color}" stroke="#fff" stroke-width="1.5">
                  <title>${escapeHtml(p.period)}: ${escapeHtml(formatVal(val))}</title>
                </circle>`;
      })
      .join("");

  return `
    <div class="svg-chart-legend">
      <span><i style="background:${seriesA.color}"></i>${escapeHtml(seriesA.label)}</span>
      <span><i style="background:${seriesB.color}"></i>${escapeHtml(seriesB.label)}</span>
    </div>
    <svg viewBox="0 0 ${width} ${height}" class="trend-svg" role="img">
      ${gridLines}
      ${xLabels}
      <polyline fill="none" stroke="${seriesA.color}" stroke-width="2.2" points="${polyOf(seriesA.key)}" />
      <polyline fill="none" stroke="${seriesB.color}" stroke-width="2.2" points="${polyOf(seriesB.key)}" />
      ${dotsOf(seriesA.key, seriesA.color)}
      ${dotsOf(seriesB.key, seriesB.color)}
    </svg>
  `;
}

function openEntityDrawer(entityId) {
  const list = state.dashboard?.evaluations || [];
  const entity = list.find((e) => e.id === entityId);
  if (!entity) return;

  const d = getDomain();
  document.getElementById("drawerEntityTitle").textContent = `${entity.name}`;
  document.getElementById("drawerEntitySub").textContent =
    `${d.idLabel}: ${entity.id} · ${d.ownerLabel}: ${entity.owner} · 最新周期: ${entity.latest_period}`;

  const histPoints = (entity.history || []).slice(-8).map((h) => ({
    period: h.period,
    usage: h.usage,
    outcome: h.outcome,
    submitted: h.submitted,
    failed: h.failed,
    succeeded: h.succeeded,
    adopted: h.adopted,
    failure_rate: h.submitted > 0 ? Number(((h.failed / h.submitted) * 100).toFixed(1)) : 0,
    adoption_rate: h.succeeded > 0 ? Number(((h.adopted / h.succeeded) * 100).toFixed(1)) : 0,
  }));

  const funnelSvg = buildDualLineTrendSvg(
    histPoints,
    { key: "failure_rate", label: "失败率 (%)", color: "#dc2626", fixedMax: 100 },
    { key: "adoption_rate", label: `${d.adoptionRateLabel} (%)`, color: "#2563eb", fixedMax: 100 },
    (v) => `${Math.round(v)}%`
  );

  const usageSvg = buildDualLineTrendSvg(
    histPoints,
    { key: "usage", label: `${d.usageLabel} (${d.usageUnit})`, color: "#7c3aed" },
    { key: "outcome", label: `${d.outcomeLabel} (${d.outcomeUnit})`, color: "#059669" },
    (v) => fmtWan(Math.round(v))
  );

  const activeMemsHtml =
    entity.active_memory_rules && entity.active_memory_rules.length > 0
      ? entity.active_memory_rules
          .map(
            (m) =>
              `<div class="drawer-mem-item">
                <strong>#${m.id} [${m.rule_type === "intervention_watch" ? "🩺 干预复测" : "🟣 宽限防误杀"}]</strong>
                <span>至 ${escapeHtml(m.valid_until)}</span>
                <div class="metric-sub">${escapeHtml(m.reason)}</div>
              </div>`
          )
          .join("")
      : '<div class="metric-sub">当前暂无生效记忆规则</div>';

  const histTableRows = [...histPoints]
    .reverse()
    .map(
      (h) => `
      <tr>
        <td><code>${escapeHtml(h.period)}</code></td>
        <td class="num">${h.failure_rate}% (${h.failed}/${h.submitted})</td>
        <td class="num">${h.adoption_rate}% (${h.adopted}/${h.succeeded})</td>
        <td class="num">${fmtWan(h.usage)} / ${fmtWan(h.outcome)}</td>
      </tr>`
    )
    .join("");

  const customMetricDefs = state.dashboard?.customMetrics || [];
  const customMetricKeys =
    customMetricDefs.length > 0
      ? customMetricDefs.map((m) => m.key)
      : Object.keys(entity.custom_metrics || {});
  let customMetricsDrawerHtml = "";
  if (customMetricKeys.length > 0) {
    const kpiCardsHtml = customMetricKeys
      .slice(0, 6)
      .map((k) => {
        const def = customMetricDefs.find((m) => m.key === k) || { label: k, unit: "" };
        const val = entity.custom_metrics?.[k] ?? 0;
        const dp = entity.custom_metric_delta_pct?.[k];
        const dpTag =
          dp !== null && dp !== undefined
            ? `<div class="metric-sub">周环比 ${dp >= 0 ? "+" : ""}${dp}%</div>`
            : "";
        return `
          <div class="drawer-custom-kpi">
            <div class="metric-sub">${escapeHtml(def.label)}</div>
            <div class="metric-main">${fmtNum(val)} ${escapeHtml(def.unit)}</div>
            ${dpTag}
          </div>`;
      })
      .join("");

    const cmHist = (entity.history || []).slice(-8).map((h) => ({
      period: h.period,
      m0: Number(h.custom_metrics?.[customMetricKeys[0]] || 0),
      m1: customMetricKeys[1] ? Number(h.custom_metrics?.[customMetricKeys[1]] || 0) : 0,
    }));
    const d0 = customMetricDefs.find((m) => m.key === customMetricKeys[0]) || { label: customMetricKeys[0], unit: "" };
    const d1 = customMetricKeys[1]
      ? customMetricDefs.find((m) => m.key === customMetricKeys[1]) || { label: customMetricKeys[1], unit: "" }
      : { label: "—", unit: "" };
    const customSvg = buildDualLineTrendSvg(
      cmHist,
      { key: "m0", label: `${d0.label}${d0.unit ? ` (${d0.unit})` : ""}`, color: "#0284c7" },
      { key: "m1", label: customMetricKeys[1] ? `${d1.label}${d1.unit ? ` (${d1.unit})` : ""}` : "（单指标）", color: "#d97706" },
      (v) => fmtWan(Math.round(v))
    );
    customMetricsDrawerHtml = `
      <div class="drawer-section">
        <h4>📊 自定义核心指标与近周期走势</h4>
        <div class="drawer-custom-grid">${kpiCardsHtml}</div>
        ${customSvg}
      </div>`;
  }

  const customAlertHitsHtml =
    Array.isArray(entity.custom_alert_hits) && entity.custom_alert_hits.length > 0
      ? `<div class="drawer-section">
          <h4>🎯 命中自定义预警规则</h4>
          ${entity.custom_alert_hits
            .map(
              (h) =>
                `<div class="drawer-mem-item">
                  <strong>【${escapeHtml(h.name)}】</strong>
                  <div class="metric-sub">${escapeHtml(h.summary)}</div>
                  <div class="metric-sub">建议：${escapeHtml(h.actionNote)}</div>
                </div>`
            )
            .join("")}
         </div>`
      : "";

  const alertReasons = Array.isArray(entity.alert_reasons) ? entity.alert_reasons : [];
  const alertTraceHtml =
    alertReasons.length > 0
      ? `<div class="drawer-section">
          <h4>🔎 告警原因追溯（为什么系统判定该状态？）</h4>
          <div class="metric-sub" style="margin-bottom:6px;">
            生效规则来源：<strong>${escapeHtml(entity.applied_policy_source || "全局阈值")}</strong> · 原始分级：<strong>${escapeHtml(entity.raw_tier)}</strong> → 最终分级：<strong>${escapeHtml(entity.effective_tier)}</strong>
          </div>
          <div class="alert-trace-list">
            ${alertReasons
              .map((tr) => {
                const cls =
                  tr.severity === "critical"
                    ? "trace-critical"
                    : tr.severity === "info"
                    ? "trace-info"
                    : "";
                return `
                <div class="alert-trace-card ${cls}">
                  <div class="alert-trace-head">
                    <strong>${escapeHtml(tr.title)}</strong>
                    <span class="badge badge-normal">${escapeHtml(tr.ruleSource)}</span>
                  </div>
                  <div class="alert-trace-meta">
                    <div><strong>实际值：</strong>${escapeHtml(tr.actualValue)}</div>
                    <div><strong>触发红线：</strong>${escapeHtml(tr.thresholdValue)}</div>
                    <div><strong>追溯说明：</strong>${escapeHtml(tr.explanation)}</div>
                  </div>
                </div>`;
              })
              .join("")}
          </div>
         </div>`
      : `<div class="drawer-section">
          <h4>🔎 告警原因追溯</h4>
          <div class="metric-sub">当前周期未触发任何异常告警红线（生效规则：${escapeHtml(entity.applied_policy_source || "全局阈值")}）。</div>
         </div>`;

  const body = document.getElementById("drawerBody");
  body.innerHTML = `
    <div class="drawer-section">
      <div class="drawer-tier-row">
        ${getTierBadge(entity.effective_tier)}
        ${(entity.risk_tags || [])
          .map((tag) => `<span class="secondary-risk-pill">${escapeHtml(tag)}</span>`)
          .join("")}
      </div>
      <p class="drawer-action-box">${escapeHtml(entity.recommended_action)}</p>
    </div>

    ${alertTraceHtml}
    ${customAlertHitsHtml}
    ${customMetricsDrawerHtml}

    <div class="drawer-section">
      <h4>📈 漏斗健康趋势（失败率 vs ${escapeHtml(d.adoptionRateLabel)}）</h4>
      ${funnelSvg}
    </div>

    <div class="drawer-section">
      <h4>📊 资源与产出趋势（${escapeHtml(d.usageLabel)} vs ${escapeHtml(d.outcomeLabel)}）</h4>
      ${usageSvg}
    </div>

    <div class="drawer-section">
      <h4>🗂️ 历史周期明细</h4>
      <table class="data-table data-table-compact">
        <thead>
          <tr>
            <th>周期</th>
            <th class="num">失败率</th>
            <th class="num">${escapeHtml(d.adoptionRateLabel)}</th>
            <th class="num">消耗 / 产出</th>
          </tr>
        </thead>
        <tbody>${histTableRows}</tbody>
      </table>
    </div>

    <div class="drawer-section">
      <h4>🧠 当前生效记忆 & 快捷录入</h4>
      ${activeMemsHtml}
      <form id="drawerQuickMemForm" class="drawer-mem-form">
        <div class="rules-form-grid">
          <div class="rule-field">
            <label class="form-label">记忆类型</label>
            <select id="drawerMemType" class="text-input">
              <option value="intervention_watch" ${
                entity.raw_tier === "高失败预警" || entity.raw_tier === "低采纳预警" ? "selected" : ""
              }>🩺 干预复测观察 (intervention_watch)</option>
              <option value="grace_period" ${
                entity.raw_tier === "建议关停" || entity.raw_tier === "空耗预警" ? "selected" : ""
              }>🟣 宽限期防误杀 (grace_period)</option>
            </select>
          </div>
          <div class="rule-field">
            <label class="form-label">观察周数</label>
            <input type="number" id="drawerMemWeeks" class="text-input" value="2" min="1" max="12" />
          </div>
        </div>
        <div class="rule-field" style="margin-top:8px;">
          <label class="form-label">业务备注 / 排查动作</label>
          <input type="text" id="drawerMemReason" class="text-input" placeholder="例如：已联系研发排查限流并向客户同步新版文档，观察2周" />
        </div>
        <div style="margin-top:8px;display:flex;justify-content:flex-end;">
          <button type="submit" class="btn btn-primary btn-sm">💾 写入记忆并刷新分级</button>
        </div>
      </form>
    </div>
  `;

  document.getElementById("drawerQuickMemForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const reason = document.getElementById("drawerMemReason").value.trim();
    if (!reason) {
      showToast("请填写业务备注或排查动作", "error");
      return;
    }
    const ruleType = document.getElementById("drawerMemType").value;
    const weeks = Number(document.getElementById("drawerMemWeeks").value) || 2;
    try {
      const resp = await fetch("/api/memory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target_id: entity.id,
          target_name: entity.name,
          rule_type: ruleType,
          weeks,
          reason,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error(data.error || "写入记忆失败");
      showToast(data.message, "success");
      appendChatMessage("agent", `🧠 [详情抽屉快捷录入] ${data.message}`);
      await fetchDashboard();
      openEntityDrawer(entity.id);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.getElementById("entityDrawerBackdrop").classList.remove("hidden");
}

function closeEntityDrawer() {
  document.getElementById("entityDrawerBackdrop").classList.add("hidden");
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
async function fetchDashboard(periodOverride) {
  if (periodOverride !== undefined) {
    state.replayPeriod = periodOverride || null;
  }
  const qs = state.replayPeriod ? `?period=${encodeURIComponent(state.replayPeriod)}` : "";
  const resp = await fetch(`/api/dashboard${qs}`);
  const data = await resp.json();
  if (!data.isHistoricalReplay) {
    state.replayPeriod = null;
  }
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

async function sendChatMessage(message, extraOpts = {}) {
  const text = String(message || "").trim();
  if (!text && !extraOpts.confirmPending && !extraOpts.cancelPending) return;

  if (text) {
    appendChatMessage("user", text);
    const inputEl = document.getElementById("chatInput");
    inputEl.value = "";
  }

  try {
    const resp = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: text,
        sessionId: state.chatSessionId,
        confirmPending: Boolean(extraOpts.confirmPending),
        cancelPending: Boolean(extraOpts.cancelPending),
      }),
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

    if (data.pendingAction) {
      appendPendingActionConfirmCard(data.pendingAction);
    }

    if (
      data.intent === "add_memory" ||
      data.intent === "delete_memory" ||
      data.intent === "purge_expired_memory" ||
      data.intent === "confirm_action"
    ) {
      showToast("操作已生效，正在刷新看板...", "success");
      await fetchDashboard();
      if (data.taskAck?.taskId) {
        await pollUntilTaskComplete(data.taskAck.taskId, "巡检完成，报告已更新！");
      }
    } else if (data.intent === "trigger_inspection" && data.taskAck?.taskId) {
      await pollUntilTaskComplete(data.taskAck.taskId, "巡检完成，报告已更新！");
    }
  } catch (err) {
    appendChatMessage("agent", `❌ 处理失败：${err.message}`);
    showToast(err.message, "error");
  }
}

function appendPendingActionConfirmCard(action) {
  const container = document.getElementById("chatMessages");
  const card = document.createElement("div");
  card.className = "chat-bubble chat-bubble-agent";
  card.innerHTML = `
    <div class="bubble-author">⚡ 待确认写操作（Human-in-the-loop）</div>
    <div class="bubble-body">
      <div>${escapeHtml(action.summary || "确认执行此操作？")}</div>
      <div style="margin-top:8px;display:flex;gap:8px;">
        <button type="button" class="btn btn-primary btn-sm confirm-action-btn">✅ 确认执行</button>
        <button type="button" class="btn btn-outline btn-sm cancel-action-btn">✕ 取消</button>
      </div>
    </div>
  `;
  card.querySelector(".confirm-action-btn").addEventListener("click", () => {
    card.querySelectorAll("button").forEach((b) => (b.disabled = true));
    void sendChatMessage("", { confirmPending: true });
  });
  card.querySelector(".cancel-action-btn").addEventListener("click", () => {
    card.querySelectorAll("button").forEach((b) => (b.disabled = true));
    void sendChatMessage("", { cancelPending: true });
  });
  container.appendChild(card);
  container.scrollTop = container.scrollHeight;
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
    void fetchImportTemplates();
    renderMultiTablesList();
  }
}

async function fetchImportTemplates() {
  try {
    const resp = await fetch("/api/import-templates");
    const data = await resp.json();
    if (resp.ok && data.ok) {
      state.importTemplates = data.templates || [];
      renderImportTemplatesSelect();
    }
  } catch {
    // ignore
  }
}

function renderImportTemplatesSelect() {
  const sel = document.getElementById("multiTemplateSelect");
  if (!sel) return;
  const prevVal = sel.value;
  sel.innerHTML =
    `<option value="">（选择已保存的字段映射模板 · 共 ${state.importTemplates.length} 套）</option>` +
    state.importTemplates
      .map(
        (tpl) =>
          `<option value="${tpl.id}">${escapeHtml(tpl.name)}（${tpl.tables.length} 张表 · ${tpl.joinStrategy}）</option>`
      )
      .join("");
  if (prevVal && state.importTemplates.some((t) => String(t.id) === prevVal)) {
    sel.value = prevVal;
  }
}

async function saveCurrentMultiTemplate() {
  const validTables = state.multiTables.filter((t) => t.headers && t.headers.length > 0);
  if (validTables.length === 0) {
    showToast("请先添加并解析至少 1 张表再保存模板", "error");
    return;
  }
  const name = window.prompt("请为这套多表主键与字段映射方案命名：", "每周多表标准映射");
  if (!name || !name.trim()) return;
  const joinInput = document.querySelector('input[name="multiJoinStrategy"]:checked');
  try {
    const resp = await fetch("/api/import-templates", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: name.trim(),
        joinStrategy: joinInput ? joinInput.value : "fact_left",
        tables: validTables.map((t) => ({
          tableName: t.tableName,
          role: t.role,
          joinKeyColumn: t.joinKeyColumn || undefined,
          periodColumn: t.periodColumn || undefined,
          defaultPeriod: t.defaultPeriod || undefined,
          columnMapping: t.customMapping && Object.keys(t.customMapping).length > 0 ? t.customMapping : undefined,
          customMetricColumns:
            Array.isArray(t.customMetricColumns) && t.customMetricColumns.length > 0
              ? t.customMetricColumns
              : undefined,
          eventPivot: t.eventPivot?.enabled ? t.eventPivot : undefined,
        })),
      }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || "保存模板失败");
    await fetchImportTemplates();
    document.getElementById("multiTemplateSelect").value = String(data.template.id);
    showToast(data.message, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

function applySelectedMultiTemplate() {
  const sel = document.getElementById("multiTemplateSelect");
  const tplId = Number(sel?.value);
  const tpl = state.importTemplates.find((t) => t.id === tplId);
  if (!tpl) {
    showToast("请先选择一套已保存的映射模板", "error");
    return;
  }
  if (state.multiTables.length === 0) {
    showToast("请先拖入 CSV 文件后再套用模板", "error");
    return;
  }

  const stratRadio = document.querySelector(
    `input[name="multiJoinStrategy"][value="${tpl.joinStrategy}"]`
  );
  if (stratRadio) stratRadio.checked = true;

  let appliedCount = 0;
  state.multiTables.forEach((tbl, idx) => {
    const cfg =
      tpl.tables.find((c) => c.tableName === tbl.tableName) || tpl.tables[idx];
    if (!cfg) return;
    if (cfg.role === "dimension" || cfg.role === "fact") tbl.role = cfg.role;
    if (cfg.joinKeyColumn && tbl.headers.includes(cfg.joinKeyColumn)) {
      tbl.joinKeyColumn = cfg.joinKeyColumn;
    }
    if (cfg.periodColumn && tbl.headers.includes(cfg.periodColumn)) {
      tbl.periodColumn = cfg.periodColumn;
    }
    if (cfg.defaultPeriod) {
      tbl.defaultPeriod = cfg.defaultPeriod;
    }
    if (cfg.columnMapping) {
      const nextMap = {};
      for (const [k, v] of Object.entries(cfg.columnMapping)) {
        if (v && tbl.headers.includes(v)) nextMap[k] = v;
      }
      tbl.customMapping = nextMap;
    }
    if (Array.isArray(cfg.customMetricColumns)) {
      tbl.customMetricColumns = cfg.customMetricColumns.filter((c) => tbl.headers.includes(c.columnName));
    }
    if (cfg.eventPivot && cfg.eventPivot.enabled && tbl.headers.includes(cfg.eventPivot.eventTypeColumn)) {
      tbl.eventPivot = JSON.parse(JSON.stringify(cfg.eventPivot));
    }
    appliedCount++;
  });

  renderMultiTablesList();
  showToast(`已将模板「${tpl.name}」套用到 ${appliedCount} 张表！`, "success");
}

async function deleteSelectedMultiTemplate() {
  const sel = document.getElementById("multiTemplateSelect");
  const tplId = Number(sel?.value);
  if (!tplId) {
    showToast("请先选择要删除的模板", "error");
    return;
  }
  try {
    const resp = await fetch(`/api/import-templates/${tplId}`, { method: "DELETE" });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || "删除模板失败");
    await fetchImportTemplates();
    showToast(data.message, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

function openCsvModal() {
  document.getElementById("csvImportModal").classList.remove("hidden");
  switchCsvModalTab(state.csvModalTab || "single");
}

function closeCsvModal() {
  document.getElementById("csvImportModal").classList.add("hidden");
}

function buildDefaultEventPivotState(suggested) {
  if (!suggested) return null;
  return {
    enabled: false,
    eventTypeColumn: suggested.eventTypeColumn || "",
    amountColumn: suggested.amountColumn || "",
    valueMappings: (suggested.distinctValues || []).map((v) => ({
      value: v.value,
      count: v.count,
      action: v.suggestedAction || "ignore",
      customMetricKey: v.suggestedCustomMetricKey || "",
      customMetricUnit: v.suggestedCustomMetricUnit || "",
    })),
  };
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
      defaultPeriod: info.suggestedDefaultPeriod || "",
      joinKeyWarning: info.joinKeyWarning || "",
      detectedMapping: info.detectedMapping || {},
      candidateNumericColumns: info.candidateNumericColumns || [],
      suggestedEventPivot: info.suggestedEventPivot || null,
      eventPivot: buildDefaultEventPivotState(info.suggestedEventPivot),
      customMetricColumns: [],
      customMapping: {},
      showMapping: false,
      showCustomMetrics: false,
      showEventPivot: false,
      editingText: false,
    });
    document.getElementById("multiPreviewBox").classList.add("hidden");
    renderMultiTablesList();
  } catch (err) {
    showToast(err.message, "error");
  }
}

function stripExcelBlankCsvLines(text) {
  const rawLines = String(text || "").split(/\r?\n/);
  const kept = [];
  for (let i = 0; i < rawLines.length; i++) {
    if (!/^[\s,"']*$/.test(rawLines[i])) {
      kept.push(rawLines[i]);
    }
  }
  return kept.join("\n");
}

async function readCsvFileSmartBrowser(file) {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let text = "";
  let encoding = "utf-8";
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    text = new TextDecoder("utf-8").decode(bytes.subarray(3));
  } else {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      text = new TextDecoder("gb18030").decode(bytes);
      encoding = "gb18030";
    }
  }
  return { text: stripExcelBlankCsvLines(text), encoding };
}

async function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function extractXlsxSheetsFromFile(file) {
  const buf = await file.arrayBuffer();
  const base64Data = await arrayBufferToBase64(buf);
  const resp = await fetch("/api/import-xlsx/sheets", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fileName: file.name, base64Data }),
  });
  const data = await resp.json();
  if (!resp.ok || !data.ok) throw new Error(data.error || `解析 Excel ${file.name} 失败`);
  return data.sheets || [];
}

function handleMultiCsvFilesSelected(fileList) {
  const files = Array.from(fileList || []);
  for (const file of files) {
    void (async () => {
      try {
        if (/\.xlsx$/i.test(file.name)) {
          const sheets = await extractXlsxSheetsFromFile(file);
          let loaded = 0;
          let skippedSummary = 0;
          for (const s of sheets) {
            if (!s.csvText || !s.csvText.trim() || s.rowCount === 0) {
              skippedSummary++;
              continue;
            }
            // 若单文件 Sheet 较多（>4），优先加载能识别出主键列的业务表，跳过纯汇总透视表避免干扰
            if (sheets.length > 4 && s.inspected && !s.inspected.suggestedJoinKey) {
              skippedSummary++;
              continue;
            }
            if (s.inspected) {
              state.multiTables.push({
                uid: `tbl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                tableName: `${file.name}#${s.name}`,
                csvText: s.csvText,
                headers: s.inspected.headers || [],
                rowCount: s.inspected.rowCount || 0,
                role: s.inspected.suggestedRole || "auto",
                joinKeyColumn: s.inspected.suggestedJoinKey || "",
                periodColumn: s.inspected.suggestedPeriodColumn || "",
                defaultPeriod: s.inspected.suggestedDefaultPeriod || "",
                joinKeyWarning: s.inspected.joinKeyWarning || "",
                detectedMapping: s.inspected.detectedMapping || {},
                candidateNumericColumns: s.inspected.candidateNumericColumns || [],
                suggestedEventPivot: s.inspected.suggestedEventPivot || null,
                eventPivot: buildDefaultEventPivotState(s.inspected.suggestedEventPivot),
                customMetricColumns: [],
                customMapping: {},
                showMapping: false,
                showCustomMetrics: false,
                showEventPivot: false,
                editingText: false,
              });
            } else {
              await addMultiTableFromText(`${file.name}#${s.name}`, s.csvText);
            }
            loaded++;
          }
          renderMultiTablesList();
          const skipHint = skippedSummary > 0 ? `（已自动过滤 ${skippedSummary} 张无主键汇总透视表）` : "";
          showToast(`已从 Excel「${file.name}」拆出 ${loaded} 张工作表${skipHint}！`, "success");
          return;
        }
        const { text, encoding } = await readCsvFileSmartBrowser(file);
        await addMultiTableFromText(file.name, text);
        if (encoding === "gb18030") {
          showToast(`已自动识别 GBK/GB18030 编码并无乱码读取 ${file.name}`, "success");
        }
      } catch (err) {
        showToast(err.message || `读取 ${file.name} 失败`, "error");
      }
    })();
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
    customMapping: {},
    showMapping: false,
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

      const mappedTags = Object.entries({ ...(t.detectedMapping || {}), ...(t.customMapping || {}) })
        .map(([k, v]) => `<span class="ak-code">${escapeHtml(k)} ← ${escapeHtml(v)}</span>`)
        .join(" ");

      const mappableFields = [
        ["name", "名称 (name)"],
        ["owner", "负责人 (owner)"],
        ["segment", "客群分层 (segment)"],
        ["usage", "消耗量 (usage)"],
        ["outcome", "有效产出 (outcome)"],
        ["submitted", "发起数 (submitted)"],
        ["failed", "失败数 (failed)"],
        ["succeeded", "成功数 (succeeded)"],
        ["adopted", "采纳/下载 (adopted)"],
      ];

      const customMappingHtml = t.showMapping
        ? `<div class="multi-custom-mapping-grid">
            ${mappableFields
              .map(([fieldKey, fieldLabel]) => {
                const currentVal = (t.customMapping && t.customMapping[fieldKey]) || "";
                const opts =
                  `<option value="">（自动：${escapeHtml(
                    (t.detectedMapping && t.detectedMapping[fieldKey]) || "未命中"
                  )}）</option>` +
                  (t.headers || [])
                    .map(
                      (h) =>
                        `<option value="${escapeHtml(h)}" ${h === currentVal ? "selected" : ""}>${escapeHtml(h)}</option>`
                    )
                    .join("");
                return `
                  <div class="rule-field">
                    <label class="form-label">${fieldLabel}</label>
                    <select class="text-input multi-colmap-select" data-uid="${escapeHtml(t.uid)}" data-field="${fieldKey}">${opts}</select>
                  </div>`;
              })
              .join("")}
           </div>`
        : "";

      const pivotBannerHtml =
        t.role === "fact" && t.eventPivot && !t.eventPivot.enabled
          ? `<div class="pivot-banner-hint">
              <span>🧾 检测到这是原始流水表（列 <strong>${escapeHtml(t.eventPivot.eventTypeColumn)}</strong> 含 ${t.eventPivot.valueMappings.length} 种状态），可一键自动按事件算账替代透视表</span>
              <button type="button" class="btn btn-primary btn-sm multi-enable-pivot-btn" data-uid="${escapeHtml(t.uid)}">开启流水自动算账</button>
             </div>`
          : "";

      const pivotActionOptions = [
        ["usage_and_submit", "算入消耗 + 发起任务(+1)"],
        ["rollback_and_fail", "算入失败/回滚(+1) 并冲减净消耗"],
        ["custom_metric_sum", "计入自定义指标（按数值求和）"],
        ["custom_metric_count", "计入自定义指标（按笔数计次）"],
        ["submit_only", "仅计入发起任务(+1)"],
        ["success_only", "仅计入成功任务(+1)"],
        ["fail_only", "仅计入失败任务(+1)"],
        ["adopt_only", "仅计入采纳/下载(+1)"],
        ["outcome_only", "计入有效产出（按数值求和）"],
        ["ignore", "忽略该类流水"],
      ];

      const eventPivotHtml =
        t.role === "fact" && t.eventPivot && (t.eventPivot.enabled || t.showEventPivot)
          ? `<div class="pivot-config-box">
              <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
                <label class="checkbox-inline" style="margin:0;">
                  <input type="checkbox" class="multi-pivot-enabled" data-uid="${escapeHtml(t.uid)}" ${t.eventPivot.enabled ? "checked" : ""} />
                  <strong>🧾 启用原始流水按事件自动算账</strong>
                </label>
                <span class="metric-sub">事件列：${escapeHtml(t.eventPivot.eventTypeColumn)} · 数值列：${escapeHtml(t.eventPivot.amountColumn || "无")}</span>
              </div>
              ${t.eventPivot.valueMappings
                .map((m, mIdx) => {
                  const needsKey = m.action === "custom_metric_sum" || m.action === "custom_metric_count";
                  const optsHtml = pivotActionOptions
                    .map(([val, lbl]) => `<option value="${val}" ${m.action === val ? "selected" : ""}>${lbl}</option>`)
                    .join("");
                  return `
                    <div class="pivot-val-row">
                      <span><strong>${escapeHtml(m.value)}</strong> <span class="metric-sub">(${m.count || ""}条样本)</span></span>
                      <select class="text-input multi-pivot-action" data-uid="${escapeHtml(t.uid)}" data-midx="${mIdx}">${optsHtml}</select>
                      ${
                        needsKey
                          ? `<input type="text" class="text-input multi-pivot-cmkey" data-uid="${escapeHtml(t.uid)}" data-midx="${mIdx}" value="${escapeHtml(m.customMetricKey || "")}" placeholder="自定义指标名" />`
                          : '<span class="metric-sub">—</span>'
                      }
                    </div>`;
                })
                .join("")}
            </div>`
          : "";

      const selectedCmList = Array.isArray(t.customMetricColumns) ? t.customMetricColumns : [];
      const customMetricsPickerHtml =
        t.role === "fact" && t.showCustomMetrics && (t.candidateNumericColumns || []).length > 0
          ? `<div class="custom-metrics-picker">
              <div class="metric-sub" style="margin-bottom:6px;">勾选你关心的任意数字列作为<strong>自定义核心指标</strong>（最多 6 个，将展示在看板、趋势抽屉与自定义预警中）：</div>
              ${(t.candidateNumericColumns || [])
                .map((col) => {
                  const chosen = selectedCmList.find((x) => x.columnName === col.columnName);
                  return `
                    <div class="custom-metric-opt-row">
                      <label class="checkbox-inline" style="margin:0;">
                        <input type="checkbox" class="multi-cm-check" data-uid="${escapeHtml(t.uid)}" data-col="${escapeHtml(col.columnName)}" ${chosen ? "checked" : ""} />
                        <span>${escapeHtml(col.columnName)} <span class="metric-sub">(例: ${escapeHtml(col.sampleValue)})</span></span>
                      </label>
                      <select class="text-input multi-cm-agg" data-uid="${escapeHtml(t.uid)}" data-col="${escapeHtml(col.columnName)}" ${chosen ? "" : "disabled"}>
                        <option value="sum" ${(chosen?.aggregation || "sum") === "sum" ? "selected" : ""}>按周求和</option>
                        <option value="avg" ${chosen?.aggregation === "avg" ? "selected" : ""}>按周均值</option>
                        <option value="max" ${chosen?.aggregation === "max" ? "selected" : ""}>按周最大</option>
                      </select>
                      <input type="text" class="text-input multi-cm-unit" data-uid="${escapeHtml(t.uid)}" data-col="${escapeHtml(col.columnName)}" value="${escapeHtml(chosen?.unit || "")}" placeholder="单位(可选)" ${chosen ? "" : "disabled"} />
                    </div>`;
                })
                .join("")}
            </div>`
          : "";

      return `
      <div class="multi-table-card" data-uid="${escapeHtml(t.uid)}">
        <div class="multi-table-card-head">
          <div class="multi-table-title">
            <strong>#${index + 1} ${escapeHtml(t.tableName)}</strong>
            ${roleBadge}
            <span class="metric-sub">${t.rowCount} 行 · ${t.headers.length} 列</span>
          </div>
          <div class="panel-btn-group">
            ${
              t.role === "fact" && (t.candidateNumericColumns || []).length > 0
                ? `<button type="button" class="btn btn-outline btn-sm multi-toggle-cm-btn" data-uid="${escapeHtml(t.uid)}">
                    📊 自定义指标${selectedCmList.length > 0 ? ` (${selectedCmList.length})` : ""}
                   </button>`
                : ""
            }
            ${
              t.role === "fact" && t.eventPivot
                ? `<button type="button" class="btn btn-outline btn-sm multi-toggle-pivot-btn" data-uid="${escapeHtml(t.uid)}">
                    🧾 ${t.eventPivot.enabled ? "流水算账已开" : "流水算账"}
                   </button>`
                : ""
            }
            ${
              t.headers.length > 0
                ? `<button type="button" class="btn btn-outline btn-sm multi-toggle-map-btn" data-uid="${escapeHtml(t.uid)}">
                    ${t.showMapping ? "收起列映射" : "🧩 列映射"}
                   </button>`
                : ""
            }
            <button type="button" class="btn btn-outline btn-sm multi-toggle-edit-btn" data-uid="${escapeHtml(t.uid)}">
              ${t.editingText ? "收起内容" : "编辑/粘贴"}
            </button>
            <button type="button" class="btn btn-danger-ghost multi-remove-btn" data-uid="${escapeHtml(t.uid)}">移除</button>
          </div>
        </div>

        ${
          t.headers.length > 0
            ? `
        ${pivotBannerHtml}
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
            <label class="form-label">周期列（period / 日期）</label>
            <select class="text-input multi-period-select" data-uid="${escapeHtml(t.uid)}">${periodOptions}</select>
          </div>
          ${
            !t.periodColumn
              ? `<div class="rule-field">
                  <label class="form-label">默认周期（无周期列时使用）</label>
                  <input type="text" class="text-input multi-defperiod-input" data-uid="${escapeHtml(t.uid)}" value="${escapeHtml(t.defaultPeriod || "")}" placeholder="如 2026-W48 或 2026-11-24" />
                 </div>`
              : ""
          }`
              : ""
          }
        </div>
        ${t.joinKeyWarning ? `<div class="secondary-risk-pill" style="margin-bottom:6px;">⚠️ ${escapeHtml(t.joinKeyWarning)}</div>` : ""}
        <div class="multi-mapped-tags">${mappedTags || '<span class="metric-sub">将按上方主键列关联</span>'}</div>
        ${eventPivotHtml}
        ${customMetricsPickerHtml}
        ${customMappingHtml}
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

  container.querySelectorAll(".multi-toggle-map-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = state.multiTables.find((item) => item.uid === btn.dataset.uid);
      if (target) {
        target.showMapping = !target.showMapping;
        renderMultiTablesList();
      }
    });
  });

  container.querySelectorAll(".multi-toggle-cm-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = state.multiTables.find((item) => item.uid === btn.dataset.uid);
      if (target) {
        target.showCustomMetrics = !target.showCustomMetrics;
        renderMultiTablesList();
      }
    });
  });

  container.querySelectorAll(".multi-toggle-pivot-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = state.multiTables.find((item) => item.uid === btn.dataset.uid);
      if (target) {
        target.showEventPivot = !target.showEventPivot;
        renderMultiTablesList();
      }
    });
  });

  container.querySelectorAll(".multi-enable-pivot-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = state.multiTables.find((item) => item.uid === btn.dataset.uid);
      if (target && target.eventPivot) {
        target.eventPivot.enabled = true;
        target.showEventPivot = true;
        renderMultiTablesList();
      }
    });
  });

  container.querySelectorAll(".multi-pivot-enabled").forEach((chk) => {
    chk.addEventListener("change", () => {
      const target = state.multiTables.find((item) => item.uid === chk.dataset.uid);
      if (target && target.eventPivot) {
        target.eventPivot.enabled = chk.checked;
        renderMultiTablesList();
      }
    });
  });

  container.querySelectorAll(".multi-pivot-action").forEach((sel) => {
    sel.addEventListener("change", () => {
      const target = state.multiTables.find((item) => item.uid === sel.dataset.uid);
      const idx = Number(sel.dataset.midx);
      if (target?.eventPivot?.valueMappings?.[idx]) {
        target.eventPivot.valueMappings[idx].action = sel.value;
        if (
          (sel.value === "custom_metric_sum" || sel.value === "custom_metric_count") &&
          !target.eventPivot.valueMappings[idx].customMetricKey
        ) {
          target.eventPivot.valueMappings[idx].customMetricKey =
            target.eventPivot.valueMappings[idx].value;
        }
        renderMultiTablesList();
      }
    });
  });

  container.querySelectorAll(".multi-pivot-cmkey").forEach((inp) => {
    inp.addEventListener("input", () => {
      const target = state.multiTables.find((item) => item.uid === inp.dataset.uid);
      const idx = Number(inp.dataset.midx);
      if (target?.eventPivot?.valueMappings?.[idx]) {
        target.eventPivot.valueMappings[idx].customMetricKey = inp.value.trim();
      }
    });
  });

  container.querySelectorAll(".multi-cm-check").forEach((chk) => {
    chk.addEventListener("change", () => {
      const target = state.multiTables.find((item) => item.uid === chk.dataset.uid);
      const colName = chk.dataset.col;
      if (!target || !colName) return;
      target.customMetricColumns = Array.isArray(target.customMetricColumns)
        ? target.customMetricColumns
        : [];
      if (chk.checked) {
        if (target.customMetricColumns.length >= 6) {
          chk.checked = false;
          showToast("每张表最多选择 6 个自定义核心指标", "error");
          return;
        }
        if (!target.customMetricColumns.some((x) => x.columnName === colName)) {
          target.customMetricColumns.push({
            columnName: colName,
            key: colName,
            label: colName,
            unit: "",
            aggregation: "sum",
          });
        }
      } else {
        target.customMetricColumns = target.customMetricColumns.filter(
          (x) => x.columnName !== colName
        );
      }
      renderMultiTablesList();
    });
  });

  container.querySelectorAll(".multi-cm-agg").forEach((sel) => {
    sel.addEventListener("change", () => {
      const target = state.multiTables.find((item) => item.uid === sel.dataset.uid);
      const item = target?.customMetricColumns?.find((x) => x.columnName === sel.dataset.col);
      if (item) item.aggregation = sel.value;
    });
  });

  container.querySelectorAll(".multi-cm-unit").forEach((inp) => {
    inp.addEventListener("input", () => {
      const target = state.multiTables.find((item) => item.uid === inp.dataset.uid);
      const item = target?.customMetricColumns?.find((x) => x.columnName === inp.dataset.col);
      if (item) item.unit = inp.value.trim();
    });
  });

  container.querySelectorAll(".multi-colmap-select").forEach((sel) => {
    sel.addEventListener("change", () => {
      const target = state.multiTables.find((item) => item.uid === sel.dataset.uid);
      const field = sel.dataset.field;
      if (!target || !field) return;
      target.customMapping = target.customMapping || {};
      if (sel.value) {
        target.customMapping[field] = sel.value;
      } else {
        delete target.customMapping[field];
      }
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
      if (target) {
        target.periodColumn = sel.value;
        renderMultiTablesList();
      }
    });
  });

  container.querySelectorAll(".multi-defperiod-input").forEach((inp) => {
    inp.addEventListener("input", () => {
      const target = state.multiTables.find((item) => item.uid === inp.dataset.uid);
      if (target) target.defaultPeriod = inp.value.trim();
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
        target.defaultPeriod = info.suggestedDefaultPeriod || "";
        target.joinKeyWarning = info.joinKeyWarning || "";
        target.detectedMapping = info.detectedMapping || {};
        target.candidateNumericColumns = info.candidateNumericColumns || [];
        target.suggestedEventPivot = info.suggestedEventPivot || null;
        target.eventPivot = buildDefaultEventPivotState(info.suggestedEventPivot);
        target.customMetricColumns = [];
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
      defaultPeriod: t.role === "fact" && !t.periodColumn && t.defaultPeriod ? t.defaultPeriod : undefined,
      columnMapping:
        t.customMapping && Object.keys(t.customMapping).length > 0 ? t.customMapping : undefined,
      customMetricColumns:
        t.role === "fact" && Array.isArray(t.customMetricColumns) && t.customMetricColumns.length > 0
          ? t.customMetricColumns
          : undefined,
      eventPivot: t.role === "fact" && t.eventPivot?.enabled ? t.eventPivot : undefined,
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
    const reconcileHtml = renderReconciliationCardHtml(data.quality?.reconciliation);
    const previewIssuesHtml = renderRowIssuesTableHtml(data.quality?.rowIssues || [], 12);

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
      ${reconcileHtml}
      ${warnHtml}
      ${previewIssuesHtml}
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

let loadedSingleXlsxSheets = [];

function handleCsvFileSelected(file) {
  if (!file) return;
  const sheetBar = document.getElementById("singleXlsxSheetBar");
  const sheetSel = document.getElementById("singleXlsxSheetSelect");
  void (async () => {
    try {
      if (/\.xlsx$/i.test(file.name)) {
        const sheets = await extractXlsxSheetsFromFile(file);
        loadedSingleXlsxSheets = sheets;
        if (sheets.length === 0) throw new Error("该 Excel 未包含有效工作表");
        sheetSel.innerHTML = sheets
          .map((s, idx) => `<option value="${idx}">${escapeHtml(s.name)}（${s.rowCount} 行）</option>`)
          .join("");
        sheetBar.classList.toggle("hidden", sheets.length <= 1);
        document.getElementById("csvPasteArea").value = sheets[0].csvText || "";
        document.getElementById("csvFileNameHint").textContent = `已加载 Excel：${file.name}（共 ${sheets.length} 个 Sheet，当前：${sheets[0].name}）`;
        showToast(`已解析 Excel ${file.name}，当前预览 Sheet「${sheets[0].name}」`, "success");
        return;
      }
      loadedSingleXlsxSheets = [];
      sheetBar.classList.add("hidden");
      const { text, encoding } = await readCsvFileSmartBrowser(file);
      document.getElementById("csvPasteArea").value = text;
      document.getElementById("csvFileNameHint").textContent = `已加载文件：${file.name}（${(
        file.size / 1024
      ).toFixed(1)} KB · ${encoding.toUpperCase()}）`;
      showToast(
        encoding === "gb18030"
          ? `已自动将 GBK/GB18030 文件 ${file.name} 转码为 UTF-8，确认无误后点击导入`
          : `已读取 ${file.name}，确认无误后点击导入`,
        "success"
      );
    } catch (err) {
      showToast(err.message || "读取本地文件失败", "error");
    }
  })();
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
    document.getElementById("ruleFailJumpPct").value = r.failureRateJumpAlertPct ?? 15;
    document.getElementById("ruleAdoptDropPct").value = r.adoptionRateDropAlertPct ?? 25;
    document.getElementById("ruleHealthyUsage").value = r.healthyUsageThreshold;
    document.getElementById("ruleHealthyOutcome").value = r.healthyOutcomeThreshold;
    document.getElementById("rulePotentialMaxUsage").value = r.potentialMaxUsageThreshold;
    document.getElementById("rulePotentialOutcome").value = r.potentialOutcomeThreshold;
  }
  renderSegmentPoliciesList();
  renderCustomAlertsSection();
  renderRuleVersionsList();
  document.getElementById("rulesModal").classList.remove("hidden");
}

function getAvailableAlertMetricOptions() {
  const d = getDomain();
  const base = [
    { key: "usage", label: `${d.usageLabel} (内置)` },
    { key: "outcome", label: `${d.outcomeLabel} (内置)` },
    { key: "submitted", label: `${d.submittedLabel} (内置)` },
    { key: "failed", label: `${d.failedLabel} (内置)` },
    { key: "succeeded", label: `${d.succeededLabel} (内置)` },
    { key: "adopted", label: `${d.adoptedLabel} (内置)` },
    { key: "failure_rate", label: "失败率 % (内置)" },
    { key: "adoption_rate", label: `${d.adoptionRateLabel} % (内置)` },
  ];
  const customs = (state.dashboard?.customMetrics || []).map((m) => ({
    key: m.key,
    label: `📊 ${m.label}${m.unit ? ` (${m.unit})` : ""} [自定义]`,
  }));
  return [...customs, ...base];
}

function renderCustomAlertsSection() {
  const listBox = document.getElementById("customAlertsList");
  const sel1 = document.getElementById("caMetric1");
  const sel2 = document.getElementById("caMetric2");
  if (!listBox || !sel1 || !sel2) return;

  const metricOpts = getAvailableAlertMetricOptions();
  sel1.innerHTML = metricOpts
    .map((m) => `<option value="${escapeHtml(m.key)}">${escapeHtml(m.label)}</option>`)
    .join("");
  sel2.innerHTML =
    '<option value="">（无第二条件）</option>' +
    metricOpts
      .map((m) => `<option value="${escapeHtml(m.key)}">${escapeHtml(m.label)}</option>`)
      .join("");

  const rules = state.dashboard?.customAlertRules || [];
  if (rules.length === 0) {
    listBox.innerHTML = '<div class="metric-sub">暂无自定义预警条件，可在下方像搭积木一样添加“如果……就报警”规则</div>';
    return;
  }

  const opText = (op) =>
    ({
      ">": ">",
      ">=": "≥",
      "<": "<",
      "<=": "≤",
      "==": "=",
      delta_up_pct: "周环比上涨 ≥",
      delta_down_pct: "周环比下跌 ≥",
    }[op] || op);

  listBox.innerHTML = rules
    .map((r) => {
      const condDesc = (r.conditions || [])
        .map(
          (c) =>
            `${c.metricKey} ${opText(c.operator)} ${c.value}${
              c.operator === "delta_up_pct" || c.operator === "delta_down_pct" ? "%" : ""
            }`
        )
        .join(" 且 ");
      return `
        <div class="segment-policy-item">
          <span><strong>🎯 ${escapeHtml(r.name)}</strong>：<code>${escapeHtml(condDesc)}</code>${
            r.actionNote ? ` <span class="metric-sub">· ${escapeHtml(r.actionNote)}</span>` : ""
          }</span>
          <button type="button" class="btn btn-danger-ghost del-ca-btn" data-id="${r.id}">删除</button>
        </div>`;
    })
    .join("");

  listBox.querySelectorAll(".del-ca-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = Number(btn.dataset.id);
      if (!id) return;
      try {
        const resp = await fetch(`/api/custom-alerts/${id}`, { method: "DELETE" });
        const data = await resp.json();
        if (!resp.ok || !data.ok) throw new Error(data.error || "删除自定义预警失败");
        showToast(data.message, "success");
        await fetchDashboard();
        renderCustomAlertsSection();
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });
}

async function addCustomAlertRuleFromModal() {
  const name = document.getElementById("caNameInput").value.trim();
  const actionNote = document.getElementById("caActionInput").value.trim();
  const m1 = document.getElementById("caMetric1").value;
  const op1 = document.getElementById("caOp1").value;
  const v1Raw = document.getElementById("caVal1").value.trim();
  if (!name) {
    showToast("请填写自定义预警规则名称", "error");
    return;
  }
  if (!m1 || v1Raw === "") {
    showToast("请填写条件 1 的指标与阈值", "error");
    return;
  }
  const conditions = [{ metricKey: m1, operator: op1, value: Number(v1Raw) }];

  const m2 = document.getElementById("caMetric2").value;
  const op2 = document.getElementById("caOp2").value;
  const v2Raw = document.getElementById("caVal2").value.trim();
  if (m2 && v2Raw !== "") {
    conditions.push({ metricKey: m2, operator: op2, value: Number(v2Raw) });
  }

  try {
    const resp = await fetch("/api/custom-alerts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, actionNote, conditions }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || "新增自定义预警失败");
    document.getElementById("caNameInput").value = "";
    document.getElementById("caActionInput").value = "";
    document.getElementById("caVal1").value = "";
    document.getElementById("caVal2").value = "";
    showToast(data.message, "success");
    await fetchDashboard();
    renderCustomAlertsSection();
  } catch (err) {
    showToast(err.message, "error");
  }
}

function renderSegmentPoliciesList() {
  const box = document.getElementById("segmentPoliciesList");
  if (!box) return;
  const policies = state.dashboard?.segmentPolicies || [];
  if (policies.length === 0) {
    box.innerHTML = '<div class="metric-sub">暂无客群分层专属覆盖（所有主体均按全局阈值判定）</div>';
    return;
  }
  box.innerHTML = policies
    .map(
      (p) => `
      <div class="segment-policy-item">
        <span><strong>${escapeHtml(p.segment)}</strong>：<code>${escapeHtml(JSON.stringify(p.thresholds))}</code></span>
        <button type="button" class="btn btn-danger-ghost del-seg-btn" data-seg="${escapeHtml(p.segment)}">删除</button>
      </div>`
    )
    .join("");
  box.querySelectorAll(".del-seg-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const seg = btn.dataset.seg;
      if (!seg) return;
      try {
        const resp = await fetch(`/api/rules/segments/${encodeURIComponent(seg)}`, { method: "DELETE" });
        const data = await resp.json();
        if (!resp.ok || !data.ok) throw new Error(data.error || "删除分层失败");
        showToast(data.message, "success");
        await fetchDashboard();
        renderSegmentPoliciesList();
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });
}

async function saveSegmentPolicyFromModal() {
  const seg = document.getElementById("segNameInput").value.trim();
  const highBurn = document.getElementById("segHighBurnInput").value.trim();
  const failPct = document.getElementById("segFailPctInput").value.trim();
  if (!seg) {
    showToast("请输入客群分层名称（如 KA 或 Trial）", "error");
    return;
  }
  const thresholds = {};
  if (highBurn) thresholds.highBurnUsageThreshold = Number(highBurn);
  if (failPct) thresholds.highFailureRatePct = Number(failPct);
  if (Object.keys(thresholds).length === 0) {
    showToast("请至少填写一项分层覆盖阈值", "error");
    return;
  }
  try {
    const resp = await fetch("/api/rules/segments", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ segment: seg, thresholds }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || "保存分层策略失败");
    document.getElementById("segNameInput").value = "";
    document.getElementById("segHighBurnInput").value = "";
    document.getElementById("segFailPctInput").value = "";
    showToast(data.message, "success");
    await fetchDashboard();
    renderSegmentPoliciesList();
  } catch (err) {
    showToast(err.message, "error");
  }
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
    failureRateJumpAlertPct: Number(document.getElementById("ruleFailJumpPct").value),
    adoptionRateDropAlertPct: Number(document.getElementById("ruleAdoptDropPct").value),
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

// --- Privacy Shield & Local Backup Modal ---
function updatePrivacyHeaderButton(settings) {
  const btn = document.getElementById("privacyBackupBtn");
  if (!btn) return;
  const enabled = settings ? settings.maskLlmEnabled !== false : true;
  btn.textContent = enabled ? "🛡️ 脱敏已开 · 备份" : "⚠️ 脱敏已关 · 备份";
  btn.classList.toggle("btn-shield-on", enabled);
  btn.classList.toggle("btn-shield-off", !enabled);
}

function fmtBytes(bytes) {
  const n = Number(bytes || 0);
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function renderLocalBackupsList(backups) {
  const box = document.getElementById("localBackupsList");
  if (!box) return;
  const list = Array.isArray(backups) ? backups : [];
  if (list.length === 0) {
    box.innerHTML =
      '<div class="empty-state" style="padding:12px;">暂无自动快照（每次重置演示数据或从文件恢复前，系统会自动帮你存一份）</div>';
    return;
  }

  box.innerHTML = list
    .map(
      (b) => `
      <div class="local-backup-item">
        <div class="local-backup-meta">
          <code>${escapeHtml(b.fileName)}</code>
          <span class="metric-sub">保存时间：${escapeHtml(fmtTime(b.updatedAt))} · 大小：${escapeHtml(fmtBytes(b.sizeBytes))}</span>
        </div>
        <button type="button" class="btn btn-outline btn-sm restore-local-backup-btn" data-file="${escapeHtml(b.fileName)}">
          ♻️ 恢复此快照
        </button>
      </div>`
    )
    .join("");

  box.querySelectorAll(".restore-local-backup-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const fileName = btn.dataset.file;
      if (fileName) void restoreFromLocalBackup(fileName);
    });
  });
}

async function refreshLocalBackups() {
  try {
    const resp = await fetch("/api/backup/local");
    const data = await resp.json();
    if (resp.ok && data.ok) {
      renderLocalBackupsList(data.backups);
    }
  } catch {
    // ignore
  }
}

function openPrivacyBackupModal() {
  const settings = state.dashboard?.privacySettings || {
    maskLlmEnabled: true,
    maskEmailsAndPhones: true,
    autoBackupBeforeReset: true,
  };
  document.getElementById("privMaskLlm").checked = settings.maskLlmEnabled !== false;
  document.getElementById("privMaskPii").checked = settings.maskEmailsAndPhones !== false;
  document.getElementById("privAutoBackup").checked = settings.autoBackupBeforeReset !== false;
  document.getElementById("backupRestoreFileInput").value = "";
  renderLocalBackupsList(state.dashboard?.localBackups || []);
  document.getElementById("privacyBackupModal").classList.remove("hidden");
  void refreshLocalBackups();
}

function closePrivacyBackupModal() {
  document.getElementById("privacyBackupModal").classList.add("hidden");
}

async function savePrivacySettingsFromModal() {
  const btn = document.getElementById("privacySaveBtn");
  btn.disabled = true;
  try {
    const payload = {
      maskLlmEnabled: document.getElementById("privMaskLlm").checked,
      maskEmailsAndPhones: document.getElementById("privMaskPii").checked,
      autoBackupBeforeReset: document.getElementById("privAutoBackup").checked,
    };
    const resp = await fetch("/api/privacy", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || "保存隐私设置失败");
    }
    if (state.dashboard) {
      state.dashboard.privacySettings = data.privacySettings;
    }
    updatePrivacyHeaderButton(data.privacySettings);
    showToast(data.message || "安全设置已保存", "success");
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
  }
}

function downloadFullBackupFile() {
  const link = document.createElement("a");
  link.href = "/api/backup/export";
  link.download = "";
  document.body.appendChild(link);
  link.click();
  link.remove();
  showToast("正在下载完整数据备份文件 (.json)...", "success");
}

async function restoreFromUploadedBackupFile() {
  const input = document.getElementById("backupRestoreFileInput");
  const file = input.files?.[0];
  if (!file) {
    showToast("请先选择一个本助手导出的 .json 备份文件", "error");
    return;
  }
  const ok = window.confirm(
    `确定从备份文件「${file.name}」恢复数据吗？\n\n放心：恢复前系统会自动把当前数据备份成一份本地快照，万一选错随时可以撤销。`
  );
  if (!ok) return;

  const btn = document.getElementById("backupRestoreBtn");
  btn.disabled = true;
  btn.textContent = "⏳ 恢复中...";
  try {
    const text = await file.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("所选文件不是合法的 JSON 格式");
    }
    const resp = await fetch("/api/backup/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshot: parsed }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || "恢复备份失败");
    }
    renderLocalBackupsList(data.localBackups || []);
    closePrivacyBackupModal();
    appendChatMessage("agent", `♻️ [备份恢复] ${data.message}`);
    if (data.ack?.taskId) {
      await pollUntilTaskComplete(data.ack.taskId, "备份数据已恢复，看板已刷新！");
    } else {
      await fetchDashboard();
      showToast(data.message, "success");
    }
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "♻️ 从备份文件恢复";
  }
}

async function restoreFromLocalBackup(fileName) {
  const ok = window.confirm(
    `确定一键恢复本地快照「${fileName}」吗？恢复后将自动重新巡检并刷新看板。`
  );
  if (!ok) return;

  try {
    const resp = await fetch("/api/backup/local/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || "恢复快照失败");
    }
    closePrivacyBackupModal();
    appendChatMessage("agent", `♻️ [本地快照恢复] ${data.message}`);
    if (data.ack?.taskId) {
      await pollUntilTaskComplete(data.ack.taskId, "本地快照已恢复，看板已刷新！");
    } else {
      await fetchDashboard();
      showToast(data.message, "success");
    }
  } catch (err) {
    showToast(err.message, "error");
  }
}

// --- P0: Reconciliation Card, Row-Level Issue Locator, Import Batches & Metric Glossary ---
let currentDetailBatch = null;

function renderReconciliationCardHtml(rec) {
  if (!rec || !rec.enabled) return "";
  const isBal = Boolean(rec.isBalanced);
  const notesHtml = (rec.notes || []).map((n) => `<div>• ${escapeHtml(n)}</div>`).join("");
  return `
    <div class="reconcile-card ${isBal ? "" : "reconcile-warn"}">
      <div class="reconcile-head">
        ${isBal ? "✅ 流水金额与条数双维度对账平衡" : "⚠️ 流水对账提醒（存在未映射状态或差额，请核对）"}
      </div>
      <div><strong>对账公式：</strong>${escapeHtml(rec.balanceFormula || "")}</div>
      <div class="reconcile-metrics-row">
        <span class="reconcile-pill">总流水：<strong>${fmtNum(rec.totalLedgerRows)}</strong> 条</span>
        <span class="reconcile-pill">已记账：<strong>${fmtNum(rec.accountedRows)}</strong> 条</span>
        <span class="reconcile-pill">规则忽略：<strong>${fmtNum(rec.ignoredRows)}</strong> 条</span>
        <span class="reconcile-pill">未映射：<strong>${fmtNum(rec.unmappedRows)}</strong> 条</span>
        ${rec.absConvertedCount > 0 ? `<span class="reconcile-pill">负号转正：<strong>${fmtNum(rec.absConvertedCount)}</strong> 条</span>` : ""}
      </div>
      ${notesHtml ? `<div style="margin-top:6px;line-height:1.5;">${notesHtml}</div>` : ""}
    </div>
  `;
}

function renderRowIssuesTableHtml(issues, maxRows = 30) {
  const list = Array.isArray(issues) ? issues : [];
  if (list.length === 0) return "";
  const shown = list.slice(0, maxRows);
  const rowsHtml = shown
    .map(
      (it) => `
      <tr>
        <td>${escapeHtml(it.tableName || "-")}</td>
        <td class="num"><strong>第 ${it.rowNumber} 行</strong></td>
        <td><code>${escapeHtml(it.entityId || "-")}</code></td>
        <td>${escapeHtml(it.columnName || "-")}</td>
        <td><code>${escapeHtml(it.rawValue || "(空)")}</code></td>
        <td>
          <div>${it.severity === "error" ? "🔴" : "⚠️"} ${escapeHtml(it.message)}</div>
          <div class="metric-sub">${escapeHtml(it.resolution)}</div>
        </td>
      </tr>`
    )
    .join("");
  return `
    <div class="issue-locator-box">
      <div class="metric-sub" style="margin-bottom:4px;">
        <strong>📍 异常行定位明细</strong>（展示前 ${shown.length} 条 / 共 ${list.length} 条，方便直接回原表核对修改）：
      </div>
      <div class="table-wrap table-wrap-compact" style="max-height:220px;">
        <table class="data-table data-table-compact">
          <thead>
            <tr>
              <th>来源表</th>
              <th class="num">行号</th>
              <th>主体 ID</th>
              <th>列名</th>
              <th>原始值</th>
              <th>问题描述与自动处理方式</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    </div>
  `;
}

function renderImportBatchesTable(batches) {
  const tbody = document.getElementById("importBatchesBody");
  if (!tbody) return;
  const list = Array.isArray(batches) ? batches : [];
  if (list.length === 0) {
    tbody.innerHTML =
      '<tr><td colspan="7" class="empty-state">暂无导入批次记录（导入任意 CSV / Excel 后将自动留痕）</td></tr>';
    return;
  }

  tbody.innerHTML = list
    .map((b) => {
      const filesText = (b.sourceNames || []).join(" + ") || "-";
      const modeBadge =
        b.mode === "replace"
          ? '<span class="badge badge-warning">全量替换</span>'
          : '<span class="badge badge-healthy">增量保护</span>';
      const protNote =
        b.protectedFields && b.protectedFields.length > 0
          ? `<div class="metric-sub">已保护：${escapeHtml(b.protectedFields.slice(0, 3).join("、"))}${b.protectedFields.length > 3 ? "等" : ""}</div>`
          : "";
      let recBadge = '<span class="metric-sub">普通汇总表</span>';
      if (b.reconciliation?.enabled) {
        recBadge = b.reconciliation.isBalanced
          ? '<span class="badge badge-healthy">✅ 对账平衡</span>'
          : '<span class="badge badge-shutdown">⚠️ 对账待核查</span>';
      }
      const issueBadge =
        b.issueCount > 0
          ? `<span class="badge badge-warning">⚠️ ${b.issueCount} 处异常行</span>`
          : '<span class="badge badge-healthy">0 异常</span>';
      const rollbackBtn = b.rolledBack
        ? '<span class="metric-sub">已撤回</span>'
        : b.rollbackSnapshotFile
        ? `<button type="button" class="btn btn-outline btn-sm rollback-batch-btn" data-batch="${escapeHtml(b.batchId)}">↩️ 撤回</button>`
        : "";

      return `
        <tr>
          <td>
            <div>${escapeHtml(fmtTime(b.createdAt))}</div>
            <div class="metric-sub"><code>${escapeHtml(b.batchId)}</code></div>
          </td>
          <td>${escapeHtml(filesText)}</td>
          <td>${modeBadge}${protNote}</td>
          <td class="num">
            <strong>${b.importedRows}</strong>
            <span class="metric-sub">（+${b.insertedRows} / ~${b.updatedRows}${b.skippedRows > 0 ? ` / 跳过${b.skippedRows}` : ""}）</span>
          </td>
          <td>${recBadge}</td>
          <td>${issueBadge}</td>
          <td>
            <div class="panel-btn-group">
              <button type="button" class="btn btn-outline btn-sm view-batch-btn" data-batch="${escapeHtml(b.batchId)}">🔍 体检详情</button>
              ${rollbackBtn}
            </div>
          </td>
        </tr>`;
    })
    .join("");

  tbody.querySelectorAll(".view-batch-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.batch;
      const found = list.find((item) => item.batchId === id);
      if (found) openBatchDetailModal(found);
    });
  });

  tbody.querySelectorAll(".rollback-batch-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.batch;
      if (id) void executeRollbackBatch(id);
    });
  });
}

function openBatchDetailModal(batch) {
  currentDetailBatch = batch;
  document.getElementById("batchDetailTitle").textContent = `🔍 导入批次体检：${batch.batchId}`;
  document.getElementById("batchDetailSub").textContent =
    `导入时间：${fmtTime(batch.createdAt)} · 来源：${(batch.sourceNames || []).join(" + ")} · 模式：${
      batch.mode === "replace" ? "全量替换" : "增量保护合并"
    }`;

  const protHtml =
    batch.protectedFields && batch.protectedFields.length > 0
      ? `<div class="safety-section" style="margin-bottom:10px;">
           <div class="safety-section-title">🛡️ 本次增量更新已自动保护的原有字段（未被归零或覆盖）</div>
           <div class="reconcile-metrics-row" style="margin-top:6px;">
             ${batch.protectedFields.map((f) => `<span class="reconcile-pill">${escapeHtml(f)}</span>`).join("")}
           </div>
         </div>`
      : "";

  const recHtml = renderReconciliationCardHtml(batch.reconciliation);
  const issuesHtml =
    batch.rowIssues && batch.rowIssues.length > 0
      ? renderRowIssuesTableHtml(batch.rowIssues, 100)
      : '<div class="empty-state" style="padding:14px;">✅ 本次导入未发现任何缺失主键、非法数字或漏斗越界异常行！</div>';

  document.getElementById("batchDetailBody").innerHTML = `
    <div class="reconcile-metrics-row" style="margin-bottom:10px;">
      <span class="reconcile-pill">入库汇总行：<strong>${batch.importedRows}</strong></span>
      <span class="reconcile-pill">新增行：<strong>${batch.insertedRows}</strong></span>
      <span class="reconcile-pill">更新行：<strong>${batch.updatedRows}</strong></span>
      <span class="reconcile-pill">跳过行：<strong>${batch.skippedRows}</strong></span>
      <span class="reconcile-pill">异常行总计：<strong>${batch.issueCount}</strong></span>
    </div>
    ${protHtml}
    ${recHtml}
    ${issuesHtml}
  `;

  document.getElementById("batchDetailModal").classList.remove("hidden");
}

function closeBatchDetailModal() {
  document.getElementById("batchDetailModal").classList.add("hidden");
}

async function executeRollbackBatch(batchId) {
  const ok = window.confirm(
    `确定一键撤回导入批次「${batchId}」吗？\n\n撤回后将恢复到该次导入之前的完整数据状态，并自动重新巡检。`
  );
  if (!ok) return;
  try {
    const resp = await fetch(`/api/import-batches/${encodeURIComponent(batchId)}/rollback`, {
      method: "POST",
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || "撤回批次失败");
    }
    appendChatMessage("agent", `↩️ [导入批次已撤回] ${data.message}`);
    if (data.ack?.taskId) {
      await pollUntilTaskComplete(data.ack.taskId, "导入批次已撤回，看板已恢复！");
    } else {
      await fetchDashboard();
      showToast(data.message, "success");
    }
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function openGlossaryModal() {
  const box = document.getElementById("glossaryContentBox");
  const sub = document.getElementById("glossarySubtitle");
  let glossary = state.dashboard?.metricGlossary;
  if (!glossary) {
    try {
      const resp = await fetch("/api/metrics/glossary");
      const data = await resp.json();
      if (resp.ok && data.ok) glossary = data.glossary;
    } catch {
      // ignore
    }
  }
  const catNames = {
    core_kpi: "大盘核心 KPI",
    funnel: "漏斗与周环比",
    tier_rule: "预警分级判定",
    data_governance: "防误报与对账口径",
    custom_metric: "自定义业务指标",
  };
  if (sub && glossary?.presetName) {
    sub.textContent = `当前业务场景：${glossary.presetName} · 所有数字、分子分母与缺失值口径完全透明`;
  }
  const items = glossary?.items || [];
  box.innerHTML = items
    .map(
      (it) => `
      <div class="glossary-card">
        <div class="glossary-card-head">
          <strong>${escapeHtml(it.name)}</strong>
          <span class="badge badge-normal">${escapeHtml(catNames[it.category] || it.category)}</span>
        </div>
        <div class="glossary-formula">${escapeHtml(it.formula)}</div>
        <div class="glossary-meta">
          ${it.numerator ? `<div><strong>分子：</strong>${escapeHtml(it.numerator)} ｜ <strong>分母：</strong>${escapeHtml(it.denominator || "-")}</div>` : ""}
          <div><strong>业务说明：</strong>${escapeHtml(it.description)}</div>
          <div><strong>缺失值/防误报口径：</strong>${escapeHtml(it.missingValuePolicy)}</div>
        </div>
      </div>`
    )
    .join("");
  document.getElementById("glossaryModal").classList.remove("hidden");
}

function closeGlossaryModal() {
  document.getElementById("glossaryModal").classList.add("hidden");
}

// --- v1.0: Historical Period Replay & Rule Version History ---
function renderPeriodReplaySelector(data) {
  const sel = document.getElementById("periodReplaySelect");
  const banner = document.getElementById("replayBanner");
  const bannerText = document.getElementById("replayBannerText");
  if (!sel) return;

  const periods = Array.isArray(data.availablePeriods) && data.availablePeriods.length > 0
    ? data.availablePeriods
    : [data.periodLabel];
  const latest = data.latestPeriod || periods[0];

  sel.innerHTML = periods
    .map((p) => {
      const label = p === latest ? `当前周期：${p}（最新）` : `🕰️ 历史回放：${p}`;
      return `<option value="${escapeHtml(p)}" ${p === data.periodLabel ? "selected" : ""}>${escapeHtml(label)}</option>`;
    })
    .join("");

  const isReplay = Boolean(data.isHistoricalReplay);
  sel.classList.toggle("is-replay", isReplay);
  if (banner) {
    banner.classList.toggle("hidden", !isReplay);
    if (isReplay && bannerText) {
      bannerText.textContent = `🕰️ 历史数据回放模式：当前正在回放 ${data.periodLabel} 周期的完整大盘、分级明细、告警原因追溯与沟通话术（不改动最新数据）`;
    }
  }
}

function renderRuleVersionsList() {
  const box = document.getElementById("ruleVersionsList");
  if (!box) return;
  const versions = state.dashboard?.ruleVersions || [];
  if (versions.length === 0) {
    box.innerHTML = '<div class="metric-sub">暂无规则版本历史</div>';
    return;
  }

  box.innerHTML = versions
    .map((v, idx) => {
      const th = v.ruleThresholds || {};
      const segCount = (v.segmentPolicies || []).length;
      const caCount = (v.customAlertRules || []).length;
      const isLatest = idx === 0;
      return `
        <div class="segment-policy-item">
          <span>
            <strong>v${v.version}</strong>${isLatest ? ' <span class="badge badge-healthy">当前生效</span>' : ""}
            · ${escapeHtml(v.changeSummary)}
            <span class="metric-sub">（${escapeHtml(fmtTime(v.createdAt))} · 失败≥${th.highFailureRatePct ?? "-"}% / 采纳<${th.lowAdoptionRatePct ?? "-"}% · 分层${segCount}条 · 自定义${caCount}条）</span>
          </span>
          ${
            isLatest
              ? '<span class="metric-sub">—</span>'
              : `<button type="button" class="btn btn-outline btn-sm rollback-rule-ver-btn" data-ver="${v.version}">↩️ 回滚此版本</button>`
          }
        </div>`;
    })
    .join("");

  box.querySelectorAll(".rollback-rule-ver-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const ver = Number(btn.dataset.ver);
      if (!ver) return;
      const ok = window.confirm(`确定一键回滚全局阈值、客群分层策略和自定义预警到规则版本 v${ver} 吗？`);
      if (!ok) return;
      btn.disabled = true;
      try {
        const resp = await fetch(`/api/rules/versions/${ver}/rollback`, { method: "POST" });
        const data = await resp.json();
        if (!resp.ok || !data.ok) throw new Error(data.error || "规则版本回滚失败");
        showToast(data.message, "success");
        await fetchDashboard();
        openRulesModal();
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
  document.getElementById("segSaveBtn").addEventListener("click", () => void saveSegmentPolicyFromModal());
  document.getElementById("caAddBtn").addEventListener("click", () => void addCustomAlertRuleFromModal());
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
  document.getElementById("multiApplyTemplateBtn").addEventListener("click", applySelectedMultiTemplate);
  document.getElementById("multiSaveTemplateBtn").addEventListener("click", () => void saveCurrentMultiTemplate());
  document.getElementById("multiDeleteTemplateBtn").addEventListener("click", () => void deleteSelectedMultiTemplate());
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
  document.getElementById("singleXlsxSheetSelect").addEventListener("change", (e) => {
    const idx = Number(e.target.value);
    const s = loadedSingleXlsxSheets[idx];
    if (s) {
      document.getElementById("csvPasteArea").value = s.csvText || "";
      showToast(`已切换至工作表「${s.name}」（${s.rowCount} 行）`, "success");
    }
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

  // Detail Drawer Close Controls
  document.getElementById("drawerCloseBtn").addEventListener("click", closeEntityDrawer);
  document.getElementById("entityDrawerBackdrop").addEventListener("click", (e) => {
    if (e.target.id === "entityDrawerBackdrop") closeEntityDrawer();
  });

  // Privacy Shield & Local Backup Modal Controls
  document.getElementById("privacyBackupBtn").addEventListener("click", openPrivacyBackupModal);
  document.getElementById("privacyBackupModalClose").addEventListener("click", closePrivacyBackupModal);
  document.getElementById("privacyBackupDoneBtn").addEventListener("click", closePrivacyBackupModal);
  document.getElementById("privacySaveBtn").addEventListener("click", () => void savePrivacySettingsFromModal());
  document.getElementById("backupDownloadBtn").addEventListener("click", downloadFullBackupFile);
  document.getElementById("backupRestoreBtn").addEventListener("click", () => void restoreFromUploadedBackupFile());
  document.getElementById("refreshLocalBackupsBtn").addEventListener("click", () => void refreshLocalBackups());
  document.getElementById("privacyBackupModal").addEventListener("click", (e) => {
    if (e.target.id === "privacyBackupModal") closePrivacyBackupModal();
  });

  // Metric Glossary & Import Batch Controls
  document.getElementById("glossaryOpenBtn").addEventListener("click", () => void openGlossaryModal());
  document.getElementById("openGlossaryFromBatchBtn").addEventListener("click", () => void openGlossaryModal());
  document.getElementById("glossaryModalClose").addEventListener("click", closeGlossaryModal);
  document.getElementById("glossaryDoneBtn").addEventListener("click", closeGlossaryModal);
  document.getElementById("glossaryModal").addEventListener("click", (e) => {
    if (e.target.id === "glossaryModal") closeGlossaryModal();
  });

  document.getElementById("batchDetailModalClose").addEventListener("click", closeBatchDetailModal);
  document.getElementById("batchDetailDoneBtn").addEventListener("click", closeBatchDetailModal);
  document.getElementById("batchDetailModal").addEventListener("click", (e) => {
    if (e.target.id === "batchDetailModal") closeBatchDetailModal();
  });
  document.getElementById("batchCopyIssuesBtn").addEventListener("click", () => {
    const issues = currentDetailBatch?.rowIssues || [];
    if (issues.length === 0) {
      showToast("当前批次无异常行可复制", "info");
      return;
    }
    const text = issues
      .map(
        (it) =>
          `[${it.tableName} 第${it.rowNumber}行] ID=${it.entityId || "-"} 列=${it.columnName || "-"} 原值=${it.rawValue || "(空)"} -> ${it.message}（${it.resolution}）`
      )
      .join("\n");
    void copyTextToClipboard(text, `已复制 ${issues.length} 条异常行定位清单！`);
  });
  document.getElementById("refreshBatchesBtn").addEventListener("click", async () => {
    await fetchDashboard();
    showToast("导入批次列表已刷新", "success");
  });

  // Historical Period Replay Controls
  document.getElementById("periodReplaySelect").addEventListener("change", async (e) => {
    const chosen = e.target.value;
    const latest = state.dashboard?.latestPeriod;
    await fetchDashboard(chosen && chosen !== latest ? chosen : null);
    showToast(
      chosen && chosen !== latest
        ? `已切换至历史周期 ${chosen} 回放视图`
        : "已回到最新周期视图",
      "success"
    );
  });
  document.getElementById("exitReplayBtn").addEventListener("click", async () => {
    await fetchDashboard(null);
    showToast("已退出历史回放，回到最新周期", "success");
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
