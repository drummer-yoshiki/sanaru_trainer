// Sanaru Trainer - Streamlined Google Drive Sync & Question Review Studio

import {
  SUBJECTS,
  escapeHtml,
  getUnitHierarchyLabel,
  validateUnitData
} from "./core.js";
import {
  GitHubStudyStore,
  STORAGE_KEYS,
  loadGitHubConfig,
  saveGitHubConfig
} from "./github.js";

const $ = (id) => document.getElementById(id);

const DEFAULT_DRIVE_FOLDER_ID = "14yBlD5JWnq1-o2oHUfNsAYpeoLrV3j9m";
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const WORKFLOW_FILE = "build-from-drive.yml";

const CHAR_SLOTS = ["normal", "happy", "cheer", "clear"];
const CHAR_LINE_KEYS = [
  "homeIdle",
  "homeProgress",
  "homeGoalDone",
  "correct",
  "combo",
  "wrong",
  "retry",
  "clear",
  "perfect"
];

const state = {
  store: null,
  units: [],
  unit: null, // currently selected unit for editing
  originFilter: "all", // "all" | "textbook" | "arranged" | "needs_review"
  imagePreviewCache: new Map(), // imagePath -> dataUrl
  character: null,
  pendingCharImages: {}, // slot -> { path, dataUrl }
  reports: [],
  focusQuestionId: null,
  pollTimer: null
};

function showToast(message, type = "info") {
  const container = $("toast-container");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.25s ease";
    setTimeout(() => el.remove(), 260);
  }, 3200);
}

function switchTab(tab) {
  ["drive", "reports", "editor", "character"].forEach((t) => {
    $(`panel-${t}`).classList.toggle("hidden", t !== tab);
  });
  document.querySelectorAll(".studio-tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
  });
  if (tab === "editor") {
    renderEditorPanel();
  }
  if (tab === "reports") {
    renderReportsPanel();
  }
}

// ==========================================
// GitHub Connection & Registered Unit List
// ==========================================

async function connectGitHub({ silent = false } = {}) {
  const cfg = loadGitHubConfig();
  $("admin-gh-repo").value = cfg.repository;
  $("admin-gh-token").value = cfg.token;

  if (!cfg.repository || !cfg.token) {
    state.store = null;
    state.units = [];
    state.unit = null;
    $("gh-config-details").open = true;
    $("admin-gh-pill").textContent = "GitHub未接続";
    $("admin-gh-pill").className = "pill pill-orange";
    renderSidebarUnits();
    renderEditorPanel();
    refreshDriveMonitor({ silent: true });
    return;
  }

  try {
    const store = new GitHubStudyStore(cfg.repository, cfg.token);
    await store.verifyPrivate();
    state.store = store;
    const remoteUnits = await store.loadAllUnits();
    state.units = remoteUnits;
    if (remoteUnits.length > 0) {
      localStorage.setItem(STORAGE_KEYS.localUnits, JSON.stringify(remoteUnits));
    } else {
      localStorage.removeItem(STORAGE_KEYS.localUnits);
    }

    $("gh-config-details").open = false;
    $("admin-gh-pill").textContent = `🔐 接続中: ${cfg.repository}`;
    $("admin-gh-pill").className = "pill pill-green";
    renderSidebarUnits();
    refreshDriveMonitor({ silent: true });
    loadReports({ silent: true });
    loadCharacterEditor();
    if (!silent) showToast(`非公開リポジトリに接続しました（${remoteUnits.length}単元）`, "success");
  } catch (err) {
    console.error(err);
    state.store = null;
    state.units = [];
    $("gh-config-details").open = true;
    $("admin-gh-pill").textContent = "GitHub接続エラー";
    $("admin-gh-pill").className = "pill pill-red";
    renderSidebarUnits();
    if (!silent) showToast(err.message, "error");
  }
}

function renderSidebarUnits() {
  $("sidebar-unit-count").textContent = String(state.units.length);
  const listEl = $("sidebar-unit-list");

  if (!state.store) {
    listEl.innerHTML = `<div style="font-size:0.84rem; color:var(--text-muted); padding:8px 0;">上の「非公開GitHub接続設定」から接続してください。</div>`;
    return;
  }
  if (state.units.length === 0) {
    listEl.innerHTML = `<div style="font-size:0.84rem; color:var(--text-muted); padding:8px 0;">まだ登録済みの単元がありません。「DriveからDB構築をキック」で取り込めます。</div>`;
    return;
  }

  listEl.innerHTML = state.units
    .map((u) => {
      const subj = SUBJECTS[u.subject] || SUBJECTS.social;
      const active = state.unit && u.id === state.unit.id;
      const hLabel = getUnitHierarchyLabel(u);
      const arrangedCnt = u.questions.filter((q) => q.origin === "arranged").length;
      const reviewCnt = u.questions.filter((q) => q.needsReview).length;
      return `
        <button type="button" class="unit-list-item ${active ? "active" : ""}" data-unit-id="${escapeHtml(u.id)}">
          <span style="font-size:1.45rem;">${escapeHtml(u.icon || subj.icon)}</span>
          <div style="min-width:0; flex:1;">
            <div class="unit-list-title">${escapeHtml(u.title)}</div>
            <div class="unit-list-sub">${hLabel ? `${escapeHtml(hLabel)} / ` : ""}${subj.name}・${u.questions.length}問${arrangedCnt > 0 ? `・🎲${arrangedCnt}` : ""}${reviewCnt > 0 ? `・⚠️${reviewCnt}` : ""}</div>
          </div>
        </button>
      `;
    })
    .join("");

  listEl.querySelectorAll(".unit-list-item").forEach((btn) => {
    btn.addEventListener("click", () => selectUnitForEdit(btn.dataset.unitId));
  });
}

async function selectUnitForEdit(unitId, { focusQuestionId = null } = {}) {
  const found = state.units.find((u) => u.id === unitId);
  if (!found) {
    showToast("対象の単元が見つかりませんでした（削除済みの可能性があります）。", "error");
    return;
  }
  state.unit = structuredClone(found);
  state.originFilter = "all";
  state.focusQuestionId = focusQuestionId;
  renderSidebarUnits();
  switchTab("editor");
  if (!focusQuestionId) {
    showToast(`「${found.title}」を読み込みました`);
  }

  // Scroll smoothly to reported question card if jumped from reports tab
  if (focusQuestionId) {
    requestAnimationFrame(() => {
      const targetCard = document.querySelector(`.q-editor-card[data-question-id="${CSS.escape(focusQuestionId)}"]`);
      if (targetCard) {
        targetCard.scrollIntoView({ behavior: "smooth", block: "center" });
        targetCard.classList.add("report-target-flash");
        setTimeout(() => targetCard.classList.remove("report-target-flash"), 3200);
      }
    });
  }

  // Preload diagram thumbnails from private repo asynchronously
  if (state.store) {
    const imgPaths = [...new Set(state.unit.questions.map((q) => q.image).filter(Boolean))];
    let loadedAny = false;
    await Promise.all(
      imgPaths.map(async (p) => {
        if (state.imagePreviewCache.has(p)) return;
        const url = await state.store.readAssetDataUrl(p).catch(() => null);
        if (url) {
          state.imagePreviewCache.set(p, url);
          loadedAny = true;
        }
      })
    );
    if (loadedAny && state.unit && state.unit.id === found.id) {
      renderQuestionsEditor();
    }
  }
}

// ==========================================
// Tab 1: Google Drive Sync (GitHub Actions)
// ==========================================

function loadDriveSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.driveSettings);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (!parsed.geminiModel || parsed.geminiModel === "gemini-2.5-flash") {
        parsed.geminiModel = DEFAULT_GEMINI_MODEL;
      }
      return {
        folderId: parsed.folderId || DEFAULT_DRIVE_FOLDER_ID,
        geminiModel: parsed.geminiModel || DEFAULT_GEMINI_MODEL,
        reviewModel: String(parsed.reviewModel || "").trim(),
        questionsPerUnit: Number.isFinite(Number(parsed.questionsPerUnit)) ? Number(parsed.questionsPerUnit) : 12,
        arrangedPerUnit: Number.isFinite(Number(parsed.arrangedPerUnit)) ? Number(parsed.arrangedPerUnit) : 8
      };
    }
  } catch { /* ignore */ }
  return {
    folderId: DEFAULT_DRIVE_FOLDER_ID,
    geminiModel: DEFAULT_GEMINI_MODEL,
    reviewModel: "",
    questionsPerUnit: 12,
    arrangedPerUnit: 8
  };
}

function saveDriveSettings() {
  const folderId = $("drive-folder-id").value.trim() || DEFAULT_DRIVE_FOLDER_ID;
  const geminiModel = $("drive-gemini-model").value.trim() || DEFAULT_GEMINI_MODEL;
  const reviewModel = $("drive-review-model").value.trim();
  const questionsPerUnit = Math.max(4, Math.min(25, Number($("drive-q-count").value) || 12));
  const rawArranged = $("drive-arranged-count").value;
  const arrangedPerUnit = Math.max(0, Math.min(20, rawArranged === "" ? 8 : Number(rawArranged)));
  localStorage.setItem(
    STORAGE_KEYS.driveSettings,
    JSON.stringify({ folderId, geminiModel, reviewModel, questionsPerUnit, arrangedPerUnit })
  );
  $("drive-folder-link").href = `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`;
}

function formatRunStatusBadge(run) {
  if (run.status === "queued") return `<span class="pill pill-orange">⏳ 待機中</span>`;
  if (run.status === "in_progress") return `<span class="pill pill-blue">⚙️ 構築中...</span>`;
  if (run.conclusion === "success") return `<span class="pill pill-green">✅ 完了</span>`;
  if (run.conclusion === "failure") return `<span class="pill pill-red">❌ エラー</span>`;
  return `<span class="pill">${escapeHtml(run.conclusion || run.status || "不明")}</span>`;
}

function formatShortTime(isoStr) {
  if (!isoStr) return "-";
  try {
    const d = new Date(isoStr);
    return d.toLocaleString("ja-JP", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  } catch {
    return isoStr;
  }
}

function stopRunsPolling() {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  $("runs-polling-badge").classList.add("hidden");
}

async function refreshDriveMonitor({ silent = false, continuePolling = false } = {}) {
  const runsEl = $("workflow-runs-list");
  const statusEl = $("build-status-panel");

  if (!state.store) {
    runsEl.innerHTML = `<div style="font-size:0.86rem; color:var(--text-muted);">非公開GitHubへ接続すると、最近の自動構築ジョブと進捗が表示されます。</div>`;
    statusEl.innerHTML = `<div style="font-size:0.86rem; color:var(--text-muted);">非公開GitHubへ接続すると、直近のビルド結果レポートが表示されます。</div>`;
    return;
  }

  let hasActiveRun = false;
  try {
    const runs = await state.store.listWorkflowRuns(WORKFLOW_FILE, 5);
    if (runs.length === 0) {
      runsEl.innerHTML = `<div style="font-size:0.86rem; color:var(--text-muted);">まだ実行履歴がありません。「DriveからDB構築をキック」で初回同期できます。</div>`;
    } else {
      hasActiveRun = runs.some((r) => r.status === "queued" || r.status === "in_progress");
      runsEl.innerHTML = runs
        .map(
          (r) => `
          <div class="run-row">
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              ${formatRunStatusBadge(r)}
              <strong>#${r.run_number}</strong>
              <span style="color:var(--text-muted);">${escapeHtml(formatShortTime(r.created_at))}</span>
            </div>
            <a href="${escapeHtml(r.html_url)}" target="_blank" rel="noopener noreferrer" class="btn btn-sm">ログを見る ↗</a>
          </div>
        `
        )
        .join("");
    }
  } catch (err) {
    if (err.status === 404) {
      runsEl.innerHTML = `<div style="font-size:0.86rem; color:var(--orange-dark);">ワークフロー <code>.github/workflows/${WORKFLOW_FILE}</code> がリポジトリに見つかりません。</div>`;
    } else if (err.status === 403) {
      runsEl.innerHTML = `<div style="font-size:0.86rem; color:var(--red-text);">GitHubトークンに <strong>Actions: Read &amp; Write</strong> 権限が必要です。</div>`;
    } else {
      runsEl.innerHTML = `<div style="font-size:0.86rem; color:var(--red-text);">実行履歴の取得に失敗しました: ${escapeHtml(err.message)}</div>`;
    }
  }

  let lastBuildErrors = 0;
  try {
    const bs = await state.store.readBuildStatus();
    if (!bs) {
      statusEl.innerHTML = `<div style="font-size:0.86rem; color:var(--text-muted);">まだ自動構築レポートがありません。</div>`;
    } else {
      const s = bs.summary || {};
      lastBuildErrors = Number(s.errors || 0);
      const items = Array.isArray(bs.items) ? bs.items : [];
      const retryAlertHtml =
        lastBuildErrors > 0
          ? `
            <div class="retry-alert-banner">
              <div>
                <strong>⚠️ リトライ待ちの単元が ${lastBuildErrors} 件あります</strong>
                <div style="font-size:0.78rem; margin-top:2px;">成功した単元は反映済みです。未完了分は定期実行で自動再試行されるほか、右のボタンですぐ再実行できます。</div>
              </div>
              <button type="button" class="btn btn-sm btn-primary" id="btn-retry-failed-units">🔁 未完了分だけ今すぐ再実行</button>
            </div>
          `
          : "";
      statusEl.innerHTML = `
        ${retryAlertHtml}
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; font-size:0.85rem;">
          <div>
            <strong>最終更新:</strong> ${escapeHtml(formatShortTime(bs.updatedAt))} ／
            構築 <strong>${s.built ?? 0}</strong>・差分スキップ <strong>${s.skipped ?? 0}</strong>・要リトライ <strong style="${lastBuildErrors > 0 ? "color:var(--red-text);" : ""}">${lastBuildErrors}</strong>（全${s.totalUnitsInCatalog ?? 0}単元）
          </div>
          ${bs.runUrl ? `<a href="${escapeHtml(bs.runUrl)}" target="_blank" rel="noopener noreferrer" style="font-weight:800; color:var(--blue-text);">詳細ログ ↗</a>` : ""}
        </div>
        ${
          items.length > 0
            ? `
          <table class="build-table">
            <thead>
              <tr><th>状態</th><th>Driveパス</th><th>単元名</th><th>問題数</th><th>図版</th></tr>
            </thead>
            <tbody>
              ${items
                .map((it) => {
                  const badge =
                    it.status === "built"
                      ? `<span class="pill pill-green">構築</span>`
                      : it.status === "skipped"
                        ? `<span class="pill">差分なし</span>`
                        : `<span class="pill pill-red">🔁 要リトライ</span>`;
                  const qLabel =
                    typeof it.arrangedCount === "number"
                      ? `${it.questionCount ?? "-"}問（📘${it.textbookCount ?? 0} / 🎲${it.arrangedCount}${it.needsReviewCount ? ` / ⚠️${it.needsReviewCount}` : ""}）`
                      : `${it.questionCount ?? "-"}`;
                  return `
                    <tr>
                      <td>${badge}</td>
                      <td><code>${escapeHtml(it.path || "")}</code></td>
                      <td>${escapeHtml(it.title || "")}${it.error ? `<div style="color:var(--red-text); font-size:0.78rem;">${escapeHtml(it.error)}</div>` : ""}</td>
                      <td>${qLabel}</td>
                      <td>${it.diagramCount ?? "-"}</td>
                    </tr>
                  `;
                })
                .join("")}
            </tbody>
          </table>
        `
            : ""
        }
      `;
      const retryBtn = $("btn-retry-failed-units");
      if (retryBtn) {
        retryBtn.addEventListener("click", () => {
          $("drive-build-mode").value = "false";
          $("drive-target-filter").value = "";
          kickDriveBuild();
        });
      }
    }
  } catch { /* ignore */ }

  if (hasActiveRun) {
    $("runs-polling-badge").classList.remove("hidden");
    if (state.pollTimer) clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(() => refreshDriveMonitor({ silent: true, continuePolling: true }), 6000);
  } else {
    const wasPolling = Boolean(state.pollTimer);
    stopRunsPolling();
    if (wasPolling || continuePolling) {
      state.imagePreviewCache.clear();
      const remoteUnits = await state.store.loadAllUnits().catch(() => null);
      if (remoteUnits) {
        state.units = remoteUnits;
        if (remoteUnits.length > 0) {
          localStorage.setItem(STORAGE_KEYS.localUnits, JSON.stringify(remoteUnits));
        }
        renderSidebarUnits();
        await loadReports({ silent: true });
        if (state.unit) {
          const refreshed = remoteUnits.find((u) => u.id === state.unit.id);
          if (refreshed) {
            state.unit = JSON.parse(JSON.stringify(refreshed));
            renderEditorPanel();
          }
        }
        if (lastBuildErrors > 0) {
          showToast(
            `⚠️ 一部の単元（${lastBuildErrors}件）がリトライ待ちです。成功分は反映済みです。`,
            "error"
          );
        } else {
          showToast("🎉 Drive同期ビルドが完了し、最新の単元を読み込みました！", "success");
        }
      }
    } else if (!silent) {
      showToast("実行状況を更新しました");
    }
  }
}

async function kickDriveBuild() {
  if (!state.store) {
    $("gh-config-details").open = true;
    showToast("先に左メニューの「非公開GitHub接続設定」から接続してください。", "error");
    return;
  }
  saveDriveSettings();
  const folderId = $("drive-folder-id").value.trim() || DEFAULT_DRIVE_FOLDER_ID;
  const targetFilter = $("drive-target-filter").value.trim();
  const forceRebuild = $("drive-build-mode").value === "true" ? "true" : "false";
  const geminiModel = $("drive-gemini-model").value.trim() || DEFAULT_GEMINI_MODEL;
  const reviewModel = $("drive-review-model").value.trim();
  const questionsPerUnit = String(Math.max(4, Math.min(25, Number($("drive-q-count").value) || 12)));
  const rawArranged = $("drive-arranged-count").value;
  const arrangedPerUnit = String(Math.max(0, Math.min(20, rawArranged === "" ? 8 : Number(rawArranged))));

  const btn = $("btn-kick-drive-build");
  btn.disabled = true;
  btn.textContent = "⏳ GitHub Actions を起動中...";
  try {
    await state.store.triggerBuildWorkflow({
      workflowFile: WORKFLOW_FILE,
      inputs: {
        drive_folder_id: folderId,
        target_filter: targetFilter,
        force_rebuild: forceRebuild,
        gemini_model: geminiModel,
        review_model: reviewModel,
        questions_per_unit: questionsPerUnit,
        arranged_questions_per_unit: arrangedPerUnit
      }
    });
    showToast("🚀 Drive同期ビルドをキックしました！進行状況を自動監視します。", "success");
    $("runs-polling-badge").classList.remove("hidden");
    if (state.pollTimer) clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(() => refreshDriveMonitor({ silent: true, continuePolling: true }), 3500);
  } catch (err) {
    console.error(err);
    if (err.status === 403 || err.status === 404) {
      showToast(
        "起動に失敗しました。PATに「Actions: Read & Write」権限があるか確認してください。",
        "error"
      );
    } else {
      showToast(`起動エラー: ${err.message}`, "error");
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "🚀 DriveからDB構築をキック";
  }
}

// ==========================================
// Tab 2: Question Issue Reports Inbox
// ==========================================

async function loadReports({ silent = false } = {}) {
  if (!state.store) {
    state.reports = [];
    renderReportsPanel();
    return;
  }
  try {
    const { data } = await state.store.readReports();
    state.reports = Array.isArray(data?.reports) ? data.reports : [];
    renderReportsPanel();
    if (!silent) showToast("問題通報リストを更新しました");
  } catch (err) {
    console.warn("問題通報の読込失敗:", err);
    if (!silent) showToast(`通報の読込に失敗しました: ${err.message}`, "error");
  }
}

function normalizePromptForCompare(text) {
  return String(text || "")
    .replace(/\[([^\]|]+)\|[^\]]+\]/g, "$1")
    .replace(/\s+/g, "")
    .trim();
}

function promptsMatchReport(questionPrompt, reportPrompt) {
  const qp = normalizePromptForCompare(questionPrompt);
  const rp = normalizePromptForCompare(reportPrompt);
  if (!rp) return true;
  if (!qp) return false;
  if (qp === rp || qp.startsWith(rp) || rp.startsWith(qp)) return true;
  const headLen = Math.min(24, qp.length, rp.length);
  return headLen >= 10 && qp.slice(0, headLen) === rp.slice(0, headLen);
}

/**
 * Matches a report to the actual current question in `unit` by verifying prompt text,
 * so rebuilt units whose q1/q2/... IDs shifted never attach stale reports to unrelated questions.
 */
function findQuestionForReport(unit, report) {
  if (!unit || !Array.isArray(unit.questions) || !report) return null;
  const byId = unit.questions.find((q) => q.id === report.questionId);
  if (byId && promptsMatchReport(byId.prompt, report.questionPrompt)) {
    return byId;
  }
  if (report.questionPrompt) {
    const byPrompt = unit.questions.find((q) => promptsMatchReport(q.prompt, report.questionPrompt));
    if (byPrompt) return byPrompt;
  }
  // If unit has not been rebuilt since the report was filed and prompt wasn't saved, fall back to ID
  const unitTime = Date.parse(unit.updatedAt || "");
  const repTime = Date.parse(report.createdAt || "");
  if (byId && !report.questionPrompt && !(unitTime > repTime)) {
    return byId;
  }
  return null;
}

function renderReportsPanel() {
  const openCount = state.reports.filter((r) => r.status === "open").length;
  const badge = $("tab-reports-badge");
  badge.textContent = String(openCount);
  badge.classList.toggle("hidden", openCount === 0);

  const listEl = $("reports-list");
  if (!state.store) {
    listEl.innerHTML = `<div style="font-size:0.86rem; color:var(--text-muted);">非公開GitHubへ接続すると通報一覧が表示されます。</div>`;
    return;
  }

  const showResolved = Boolean($("chk-show-resolved-reports")?.checked);
  const visible = state.reports.filter((r) => showResolved || r.status === "open");

  if (visible.length === 0) {
    listEl.innerHTML = `<div style="font-size:0.88rem; color:var(--text-muted); padding:16px 0; text-align:center;">🎉 未対応の問題通報はありません！</div>`;
    return;
  }

  listEl.innerHTML = visible
    .map((r) => {
      const isOpen = r.status === "open";
      const targetUnit = state.units.find((u) => u.id === r.unitId) || null;
      const matchedQ = targetUnit ? findQuestionForReport(targetUnit, r) : null;
      const isStaleOpen = isOpen && Boolean(targetUnit) && !matchedQ;
      const statusBadge = isOpen
        ? `<span class="pill pill-red">🚩 未対応</span>`
        : r.resolvedBy === "auto_rebuild"
          ? `<span class="pill pill-blue">🔄 再構築で自動解決</span>`
          : `<span class="pill pill-green">✅ 対応済み</span>`;
      return `
        <div class="report-card ${isOpen ? "" : "resolved"}">
          <div class="report-card-head">
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              ${statusBadge}
              <span class="pill pill-orange">${escapeHtml(r.reason || "その他")}</span>
              ${isStaleOpen ? `<span class="pill pill-blue">🔄 単元再構築済み（旧問題）</span>` : ""}
              <strong>${escapeHtml(r.unitTitle || r.unitId)}</strong>
              <span style="font-size:0.78rem; color:var(--text-muted);">(${escapeHtml(matchedQ ? matchedQ.id : r.questionId)})</span>
            </div>
            <span style="font-size:0.78rem; color:var(--text-muted);">${escapeHtml(formatShortTime(r.createdAt))}</span>
          </div>
          ${r.note ? `<div style="font-size:0.86rem; font-weight:800; color:var(--red-text); margin-bottom:8px;">💬 「${escapeHtml(r.note)}」</div>` : ""}
          ${r.resolutionNote ? `<div style="font-size:0.8rem; color:var(--text-muted); margin-bottom:6px;">${escapeHtml(r.resolutionNote)}</div>` : ""}
          <div class="report-prompt-snippet">${escapeHtml(r.questionPrompt || "(問題文なし)")}</div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            ${
              matchedQ
                ? `<button type="button" class="btn btn-sm btn-blue" data-jump-unit="${escapeHtml(r.unitId)}" data-jump-qid="${escapeHtml(matchedQ.id)}">✏️ この問題を修正する →</button>`
                : isStaleOpen
                  ? `<span style="font-size:0.8rem; color:var(--text-muted); align-self:center;">この単元は通報後に再構築され、該当の問題は差し替わっています。</span>`
                  : ""
            }
            ${
              isOpen
                ? `<button type="button" class="btn btn-sm" data-resolve-report="${escapeHtml(r.id)}">✓ 対応済みにする</button>`
                : ""
            }
          </div>
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll("[data-jump-unit]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectUnitForEdit(btn.dataset.jumpUnit, { focusQuestionId: btn.dataset.jumpQid });
    });
  });

  listEl.querySelectorAll("[data-resolve-report]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const repId = btn.dataset.resolveReport;
      btn.disabled = true;
      try {
        const updated = await state.store.resolveQuestionReport(repId);
        state.reports = updated.reports || [];
        renderReportsPanel();
        if (state.unit) renderQuestionsEditor();
        showToast("通報を対応済みにしました", "success");
      } catch (err) {
        showToast(err.message, "error");
        btn.disabled = false;
      }
    });
  });
}

// ==========================================
// Tab 3: Unit & Question Review / Editor
// ==========================================

function renderEditorPanel() {
  const hasUnit = Boolean(state.unit);
  $("editor-empty-state").classList.toggle("hidden", hasUnit);
  $("editor-content").classList.toggle("hidden", !hasUnit);
  if (!hasUnit) return;

  $("unit-subject").value = state.unit.subject || "social";
  $("unit-grade").value = state.unit.grade || "";
  $("unit-category").value = state.unit.category || "";
  $("unit-order").value = String(state.unit.order ?? 1);
  $("unit-title").value = state.unit.title || "";
  $("unit-icon").value = state.unit.icon || "🗺️";
  $("unit-subtitle").value = state.unit.subtitle || "";

  const srcBadge = $("unit-source-badge");
  if (state.unit.source?.provider === "gdrive") {
    const fp = Array.isArray(state.unit.source.folderPath) ? state.unit.source.folderPath.join(" / ") : "";
    srcBadge.textContent = `☁️ ${fp ? `${fp} / ` : ""}${state.unit.source.problemFileName || "Google Drive"}`;
    srcBadge.classList.remove("hidden");
  } else {
    srcBadge.classList.add("hidden");
  }

  renderQuestionsEditor();
}

function readUnitMetaFromForm() {
  if (!state.unit) return;
  state.unit.subject = $("unit-subject").value;
  state.unit.grade = $("unit-grade").value.trim();
  state.unit.category = $("unit-category").value.trim();
  state.unit.order = Number($("unit-order").value) || 1;
  state.unit.title = $("unit-title").value.trim();
  state.unit.icon = $("unit-icon").value.trim() || (state.unit.subject === "science" ? "🔬" : "🗺️");
  state.unit.subtitle = $("unit-subtitle").value.trim();
}

function renderQuestionsEditor() {
  if (!state.unit) return;
  const allQuestions = state.unit.questions;
  const textbookCount = allQuestions.filter((q) => q.origin !== "arranged").length;
  const arrangedCount = allQuestions.filter((q) => q.origin === "arranged").length;
  const reviewCount = allQuestions.filter((q) => q.needsReview).length;
  $("editor-q-count").textContent = String(allQuestions.length);

  // Render origin / review filter pills
  const filterBar = $("editor-origin-filter");
  const filterDefs = [
    { key: "all", label: `すべて (${allQuestions.length})`, cls: "" },
    { key: "textbook", label: `📘 教材ストレート (${textbookCount})`, cls: "" },
    { key: "arranged", label: `🎲 ランダム問題 (${arrangedCount})`, cls: "is-arranged" },
    { key: "needs_review", label: `⚠️ 要確認 (${reviewCount})`, cls: "is-review" }
  ];
  filterBar.innerHTML = filterDefs
    .map(
      (f) => `
      <button type="button" class="origin-filter-btn ${state.originFilter === f.key ? "active" : ""} ${f.cls}" data-origin-filter="${f.key}">
        ${f.label}
      </button>
    `
    )
    .join("");
  filterBar.querySelectorAll("[data-origin-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.originFilter = btn.dataset.originFilter || "all";
      renderQuestionsEditor();
    });
  });

  const container = $("questions-editor-list");
  const visibleEntries = allQuestions
    .map((q, idx) => ({ q, idx }))
    .filter(({ q }) => {
      if (state.originFilter === "arranged") return q.origin === "arranged";
      if (state.originFilter === "textbook") return q.origin !== "arranged";
      if (state.originFilter === "needs_review") return Boolean(q.needsReview);
      return true;
    });

  if (visibleEntries.length === 0) {
    container.innerHTML = `<div class="card" style="text-align:center; color:var(--text-muted); font-size:0.88rem; margin-bottom:14px;">この区分に該当する問題はありません。</div>`;
    return;
  }

  container.innerHTML = visibleEntries
    .map(({ q, idx }) => {
      const isArranged = q.origin === "arranged";
      const previewUrl = q.image ? state.imagePreviewCache.get(q.image) : null;
      let bodyHtml = "";

      if (q.type === "choice") {
        const choices = q.choices || ["", "", "", ""];
        bodyHtml = `
          <div style="margin-top:10px;">
            <label class="field-label">選択肢（正解のラジオボタンにチェック）</label>
            ${choices
              .map(
                (c, ci) => `
              <div class="q-choice-row">
                <input type="radio" name="ans_${idx}" value="${ci}" ${Number(q.answerIndex) === ci ? "checked" : ""} data-q="${idx}" data-field="answerIndex">
                <input type="text" class="input" value="${escapeHtml(c)}" placeholder="選択肢 ${ci + 1}" data-q="${idx}" data-choice="${ci}">
              </div>
            `
              )
              .join("")}
          </div>
        `;
      } else if (q.type === "fill_tiles") {
        bodyHtml = `
          <div class="form-grid-2" style="margin-top:10px;">
            <div>
              <label class="field-label">正解の語句（1行に1つ：[ 1 ], [ 2 ] の順）</label>
              <textarea class="textarea" data-q="${idx}" data-field="blanks">${escapeHtml((q.blanks || []).join("\n"))}</textarea>
            </div>
            <div>
              <label class="field-label">ダミー語句（1行に1つ）</label>
              <textarea class="textarea" data-q="${idx}" data-field="distractors">${escapeHtml((q.distractors || []).join("\n"))}</textarea>
            </div>
          </div>
        `;
      } else {
        bodyHtml = `
          <div style="margin-top:10px;">
            <label class="field-label">正しい順番に並べた項目（1行に1つ・上から1番目）</label>
            <textarea class="textarea" data-q="${idx}" data-field="items">${escapeHtml((q.items || []).join("\n"))}</textarea>
          </div>
        `;
      }

      const imageBlock = q.image
        ? `
          <div class="q-diagram-box">
            ${
              previewUrl
                ? `<img src="${previewUrl}" alt="切り抜き図版">`
                : `<div class="q-diagram-loading">図版を読み込み中... (${escapeHtml(q.image)})</div>`
            }
            <div style="flex:1; min-width:180px;">
              <label class="field-label">図版のキャプション</label>
              <input type="text" class="input" value="${escapeHtml(q.imageCaption || "")}" placeholder="タップで拡大" data-q="${idx}" data-field="imageCaption">
              <div style="margin-top:8px; display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
                <span style="font-size:0.76rem; color:var(--text-muted);">${escapeHtml(q.image)}</span>
                <button type="button" class="btn btn-sm" data-remove-img="${idx}">図版を外す</button>
              </div>
            </div>
          </div>
        `
        : "";

      const openReportsForQ = state.reports.filter(
        (r) =>
          r.status === "open" &&
          r.unitId === state.unit.id &&
          findQuestionForReport(state.unit, r)?.id === q.id
      );
      const reportBanner =
        openReportsForQ.length > 0
          ? `
            <div class="q-report-callout">
              <div>
                <strong>🚩 プレイヤーから通報あり（${openReportsForQ.length}件）:</strong>
                ${openReportsForQ
                  .map((r) => `【${escapeHtml(r.reason)}】${r.note ? `「${escapeHtml(r.note)}」` : ""}`)
                  .join(" ／ ")}
              </div>
              <button type="button" class="btn btn-sm" data-resolve-report-ids="${escapeHtml(openReportsForQ.map((r) => r.id).join(","))}">✓ 通報を対応済みにする</button>
            </div>
          `
          : "";

      const reviewBanner =
        q.needsReview || q.reviewNote
          ? `
            <div class="q-review-callout">
              <div>
                <strong>${q.needsReview ? "⚠️ AI検品（要確認）" : "🔍 AI検品メモ"}:</strong>
                ${escapeHtml(q.reviewNote || "自動検品で修正または注意フラグが付きました。内容を確認してください。")}
              </div>
              ${q.needsReview ? `<button type="button" class="btn btn-sm" data-clear-review="${idx}">✓ 確認済みにする</button>` : ""}
            </div>
          `
          : "";

      return `
        <div class="q-editor-card ${isArranged ? "is-arranged" : ""} ${q.needsReview ? "needs-review" : ""}" data-question-id="${escapeHtml(q.id)}">
          <div class="q-editor-head">
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <strong>第 ${idx + 1} 問</strong>
              <span class="pill ${isArranged ? "pill-purple" : "pill-blue"}">${isArranged ? "🎲 ランダム問題" : "📘 教材"}</span>
              ${openReportsForQ.length > 0 ? `<span class="pill pill-red">🚩 通報あり</span>` : ""}
              ${q.needsReview ? `<span class="pill pill-orange">⚠️ 要確認</span>` : ""}
              <select class="select" style="width:auto; padding:6px 10px;" data-q="${idx}" data-field="origin" title="問題区分">
                <option value="textbook" ${!isArranged ? "selected" : ""}>📘 教材ストレート</option>
                <option value="arranged" ${isArranged ? "selected" : ""}>🎲 ランダム問題</option>
              </select>
              <select class="select" style="width:auto; padding:6px 10px;" data-q="${idx}" data-field="type">
                <option value="choice" ${q.type === "choice" ? "selected" : ""}>4択クイズ</option>
                <option value="fill_tiles" ${q.type === "fill_tiles" ? "selected" : ""}>語群タップ穴うめ</option>
                <option value="order" ${q.type === "order" ? "selected" : ""}>ならべかえ</option>
              </select>
              <input type="text" class="input" style="width:140px; padding:6px 10px;" value="${escapeHtml(q.tag || "")}" placeholder="タグ" data-q="${idx}" data-field="tag">
            </div>
            <div style="display:flex; gap:6px;">
              <button type="button" class="btn btn-sm" data-move-up="${idx}" ${idx === 0 ? "disabled" : ""}>↑</button>
              <button type="button" class="btn btn-sm" data-move-down="${idx}" ${idx === allQuestions.length - 1 ? "disabled" : ""}>↓</button>
              <button type="button" class="btn btn-danger btn-sm" data-del-q="${idx}">削除</button>
            </div>
          </div>

          ${reportBanner}
          ${reviewBanner}

          <div style="margin-bottom:10px;">
            <label class="field-label">問題文</label>
            <textarea class="textarea" style="min-height:68px;" data-q="${idx}" data-field="prompt">${escapeHtml(q.prompt || "")}</textarea>
          </div>

          ${imageBlock}
          ${bodyHtml}

          <div style="margin-top:10px;">
            <label class="field-label">解説（答え合わせ後に表示）</label>
            <input type="text" class="input" value="${escapeHtml(q.explanation || "")}" data-q="${idx}" data-field="explanation">
          </div>
        </div>
      `;
    })
    .join("");

  container.querySelectorAll("[data-q]").forEach((input) => {
    const idx = Number(input.dataset.q);
    const q = state.unit.questions[idx];
    if (!q) return;

    const handler = () => {
      if (input.dataset.choice !== undefined) {
        q.choices[Number(input.dataset.choice)] = input.value;
        return;
      }
      const field = input.dataset.field;
      if (field === "answerIndex") {
        q.answerIndex = Number(input.value);
      } else if (field === "blanks" || field === "distractors" || field === "items") {
        q[field] = input.value.split("\n").map((s) => s.trim()).filter(Boolean);
      } else if (field === "type") {
        q.type = input.value;
        if (q.type === "choice" && !Array.isArray(q.choices)) {
          q.choices = ["", "", "", ""];
          q.answerIndex = 0;
        }
        if (q.type === "fill_tiles" && !Array.isArray(q.blanks)) {
          q.blanks = [""];
          q.distractors = ["", ""];
        }
        if (q.type === "order" && !Array.isArray(q.items)) {
          q.items = ["", "", ""];
        }
        renderQuestionsEditor();
      } else if (field === "origin") {
        q.origin = input.value === "arranged" ? "arranged" : "textbook";
        renderQuestionsEditor();
      } else {
        q[field] = input.value;
      }
    };

    input.addEventListener(input.tagName === "SELECT" || input.type === "radio" ? "change" : "input", handler);
  });

  container.querySelectorAll("[data-resolve-report-ids]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!state.store || !state.unit) return;
      const repIds = String(btn.dataset.resolveReportIds || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (repIds.length === 0) return;
      btn.disabled = true;
      try {
        let updated = null;
        for (const repId of repIds) {
          updated = await state.store.resolveQuestionReport(repId);
        }
        if (updated) state.reports = updated.reports || [];
        renderReportsPanel();
        renderQuestionsEditor();
        showToast("この問題の通報を対応済みにしました", "success");
      } catch (err) {
        showToast(err.message, "error");
        btn.disabled = false;
      }
    });
  });

  container.querySelectorAll("[data-clear-review]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const q = state.unit.questions[Number(btn.dataset.clearReview)];
      if (!q) return;
      q.needsReview = false;
      renderQuestionsEditor();
    });
  });

  container.querySelectorAll("[data-remove-img]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const q = state.unit.questions[Number(btn.dataset.removeImg)];
      if (!q) return;
      q.image = null;
      q.imageCaption = "";
      renderQuestionsEditor();
    });
  });

  container.querySelectorAll("[data-move-up]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const i = Number(btn.dataset.moveUp);
      if (i > 0) {
        [state.unit.questions[i - 1], state.unit.questions[i]] = [state.unit.questions[i], state.unit.questions[i - 1]];
        renderQuestionsEditor();
      }
    });
  });

  container.querySelectorAll("[data-move-down]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const i = Number(btn.dataset.moveDown);
      if (i < state.unit.questions.length - 1) {
        [state.unit.questions[i + 1], state.unit.questions[i]] = [state.unit.questions[i], state.unit.questions[i + 1]];
        renderQuestionsEditor();
      }
    });
  });

  container.querySelectorAll("[data-del-q]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (state.unit.questions.length <= 1) {
        showToast("問題は最低1問必要です。", "error");
        return;
      }
      state.unit.questions.splice(Number(btn.dataset.delQ), 1);
      renderQuestionsEditor();
    });
  });
}

function addNewQuestion(type) {
  if (!state.unit) return;
  const nextNum = state.unit.questions.length + 1;
  const base = {
    id: `q${nextNum}_${Date.now().toString(36).slice(-3)}`,
    type,
    origin: state.originFilter === "arranged" ? "arranged" : "textbook",
    prompt: "",
    image: null,
    imageCaption: "",
    explanation: "",
    tag: ""
  };
  if (type === "choice") state.unit.questions.push({ ...base, choices: ["", "", "", ""], answerIndex: 0 });
  else if (type === "fill_tiles") state.unit.questions.push({ ...base, blanks: ["", ""], distractors: ["", ""] });
  else state.unit.questions.push({ ...base, items: ["", "", ""] });
  renderQuestionsEditor();
}

// ==========================================
// Tab 3: Private Character Partner Editor
// ==========================================

async function loadCharacterEditor() {
  state.character = null;
  state.pendingCharImages = {};
  if (!state.store) return;

  try {
    const cfg = await state.store.readCharacterConfig();
    state.character = cfg || { name: "", images: {}, lines: {} };
    $("char-name").value = state.character.name || "";
    for (const key of CHAR_LINE_KEYS) {
      const arr = state.character.lines?.[key];
      $(`char-lines-${key}`).value = Array.isArray(arr) ? arr.join("\n") : "";
    }
    for (const slot of CHAR_SLOTS) {
      const imgPath = state.character.images?.[slot];
      const previewEl = $(`char-preview-${slot}`);
      if (imgPath) {
        const url = await state.store.readAssetDataUrl(imgPath).catch(() => null);
        previewEl.src = url || "./assets/mascot.svg";
      } else {
        previewEl.src = "./assets/mascot.svg";
      }
    }
  } catch (err) {
    console.warn("応援キャラ設定の読込失敗:", err);
  }
}

async function handleCharacterImageFile(slot, file) {
  if (!file || !file.type.startsWith("image/")) {
    showToast("画像ファイル（PNG / JPG / WebP / SVG）を選んでください。", "error");
    return;
  }
  try {
    let dataUrl;
    let ext = "png";
    if (file.type === "image/svg+xml" || file.name.toLowerCase().endsWith(".svg")) {
      ext = "svg";
      dataUrl = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = reject;
        r.readAsDataURL(file);
      });
    } else {
      // Resize raster image cleanly to crisp <= 320px square PNG for snappy iPad loading
      const rawUrl = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = reject;
        r.readAsDataURL(file);
      });
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = reject;
        i.src = rawUrl;
      });
      const size = 320;
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      const scale = Math.max(size / img.width, size / img.height);
      const dw = img.width * scale;
      const dh = img.height * scale;
      ctx.drawImage(img, (size - dw) / 2, (size - dh) / 2, dw, dh);
      dataUrl = canvas.toDataURL("image/png", 0.92);
    }

    state.pendingCharImages[slot] = { path: `character/${slot}.${ext}`, dataUrl };
    $(`char-preview-${slot}`).src = dataUrl;
    showToast(`「${slot}」の画像をセットしました（下の保存ボタンで反映されます）`);
  } catch (err) {
    showToast(`画像の読込に失敗しました: ${err.message}`, "error");
  }
}

async function saveCharacterSettings() {
  if (!state.store) {
    $("gh-config-details").open = true;
    showToast("先に非公開GitHubへ接続してください。", "error");
    return;
  }
  const btn = $("btn-save-character");
  btn.disabled = true;
  btn.textContent = "⏳ 非公開GitHubへ保存中...";
  try {
    const images = { ...(state.character?.images || {}) };
    const uploads = [];
    for (const slot of CHAR_SLOTS) {
      if (state.pendingCharImages[slot]) {
        images[slot] = state.pendingCharImages[slot].path;
        uploads.push(state.pendingCharImages[slot]);
      }
    }
    const lines = {};
    for (const key of CHAR_LINE_KEYS) {
      lines[key] = $(`char-lines-${key}`)
        .value.split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
    }
    const cfg = {
      version: 1,
      name: $("char-name").value.trim(),
      images,
      lines
    };
    const saved = await state.store.saveCharacterConfig(cfg, uploads);
    state.character = saved;
    state.pendingCharImages = {};
    showToast("🎭 応援キャラ設定を非公開GitHubへ保存しました！子ども用アプリを更新すると反映されます。", "success");
  } catch (err) {
    console.error(err);
    showToast(`保存エラー: ${err.message}`, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "💾 応援キャラ設定を非公開GitHubへ保存";
  }
}

// ==========================================
// Event Bindings & Boot
// ==========================================

function bindEvents() {
  document.querySelectorAll(".studio-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  $("btn-admin-gh-connect").addEventListener("click", async () => {
    saveGitHubConfig($("admin-gh-repo").value, $("admin-gh-token").value);
    await connectGitHub({ silent: false });
  });

  $("btn-reload-units").addEventListener("click", async () => {
    state.imagePreviewCache.clear();
    await connectGitHub({ silent: false });
  });

  $("drive-folder-id").addEventListener("change", saveDriveSettings);
  $("drive-gemini-model").addEventListener("change", saveDriveSettings);
  $("drive-review-model").addEventListener("change", saveDriveSettings);
  $("drive-q-count").addEventListener("change", saveDriveSettings);
  $("drive-arranged-count").addEventListener("change", saveDriveSettings);
  $("btn-kick-drive-build").addEventListener("click", kickDriveBuild);
  $("btn-refresh-runs").addEventListener("click", () => refreshDriveMonitor({ silent: false }));
  $("btn-refresh-reports").addEventListener("click", () => loadReports({ silent: false }));
  $("chk-show-resolved-reports").addEventListener("change", renderReportsPanel);

  // Character Partner Editor bindings
  document.querySelectorAll("[data-pick-char]").forEach((btn) => {
    const slot = btn.dataset.pickChar;
    const input = $(`char-file-${slot}`);
    btn.addEventListener("click", () => {
      input.value = "";
      input.click();
    });
    input.addEventListener("change", (e) => {
      if (e.target.files?.[0]) handleCharacterImageFile(slot, e.target.files[0]);
    });
  });
  $("btn-save-character").addEventListener("click", saveCharacterSettings);

  document.querySelectorAll("[data-add-q]").forEach((btn) => {
    btn.addEventListener("click", () => addNewQuestion(btn.dataset.addQ));
  });

  $("btn-save-github").addEventListener("click", async () => {
    if (!state.store || !state.unit) return;
    const btn = $("btn-save-github");
    btn.disabled = true;
    btn.textContent = "⏳ 保存中...";
    try {
      readUnitMetaFromForm();
      const validated = validateUnitData({ ...state.unit, updatedAt: new Date().toISOString() });
      await state.store.saveUnit(validated, []);
      state.unit = validated;
      await connectGitHub({ silent: true });
      renderEditorPanel();
      showToast(`💾 「${validated.title}」の変更を非公開GitHubへ保存しました！`, "success");
    } catch (err) {
      console.error(err);
      showToast(`保存エラー: ${err.message}`, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "💾 変更を非公開GitHubへ保存";
    }
  });

  $("btn-delete-unit").addEventListener("click", async () => {
    if (!state.store || !state.unit) return;
    if (!confirm(`単元「${state.unit.title || state.unit.id}」を非公開GitHubから削除しますか？`)) return;
    try {
      await state.store.deleteUnit(state.unit.id);
      state.unit = null;
      await connectGitHub({ silent: true });
      renderEditorPanel();
      switchTab("drive");
      showToast("単元を削除しました", "info");
    } catch (err) {
      showToast(err.message, "error");
    }
  });
}

async function boot() {
  try {
    const dCfg = loadDriveSettings();
    $("drive-folder-id").value = dCfg.folderId || DEFAULT_DRIVE_FOLDER_ID;
    $("drive-gemini-model").value = dCfg.geminiModel || DEFAULT_GEMINI_MODEL;
    $("drive-review-model").value = dCfg.reviewModel || "";
    $("drive-q-count").value = String(dCfg.questionsPerUnit ?? 12);
    $("drive-arranged-count").value = String(dCfg.arrangedPerUnit ?? 8);
    $("drive-folder-link").href = `https://drive.google.com/drive/folders/${encodeURIComponent(dCfg.folderId || DEFAULT_DRIVE_FOLDER_ID)}`;

    bindEvents();
    await connectGitHub({ silent: true });
  } catch (err) {
    console.error("Admin studio boot error:", err);
    showToast(`画面の初期化エラー: ${err.message}`, "error");
  }
}

boot();
