// Sanaru Trainer - Streamlined Google Drive Sync & Question Review Studio

import {
  SUBJECTS,
  escapeHtml,
  evaluateAnswer,
  extractVisualPairsFromUnit,
  generateQuestionsFromVisualPairs,
  getUnitHierarchyLabel,
  isFillQuestionUnordered,
  renderRubyText,
  shuffleArray,
  stripRubyMarkup,
  validateUnitData
} from "./core.js";
import {
  GitHubStudyStore,
  STORAGE_KEYS,
  loadGitHubConfig,
  saveGitHubConfig
} from "./github.js";
import { sound } from "./sound.js";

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
  collapsedTreeKeys: new Set(),
  lastRenderedTreeKeys: [],
  activeTab: "drive",
  originFilter: "all", // "all" | "textbook" | "arranged" | "needs_review"
  imagePreviewCache: new Map(), // imagePath -> dataUrl
  character: null,
  pendingCharImages: {}, // slot -> { path, dataUrl }
  reports: [],
  focusQuestionId: null,
  pollTimer: null,
  seed: null, // current unit's seed object (seeds/<unitId>.json)
  seedUnitId: null,
  pendingSeedImages: {}, // imagePath -> { path, dataUrl }
  pendingUnitImages: {}, // imagePath -> { path, dataUrl } (manual question diagram crops)
  cropper: {
    pageIndex: 0,
    zoom: 1,
    pageImg: null, // HTMLImageElement currently rendered on canvas
    localPageDataUrl: null,
    dragging: false,
    mode: null, // "draw" | "move" | "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w"
    startX: 0,
    startY: 0,
    origRect: null,
    rect: null, // { x, y, w, h } in canvas native pixels
    previewRaf: null
  },
  qcrop: {
    targetQIdx: -1,
    pages: [],
    pageIndex: 0,
    zoom: 1,
    pageImg: null,
    dragging: false,
    mode: null,
    startX: 0,
    startY: 0,
    origRect: null,
    rect: null,
    previewRaf: null
  }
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
  state.activeTab = tab;
  ["drive", "reports", "seeds", "editor", "character"].forEach((t) => {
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
  if (tab === "seeds") {
    loadSeedForCurrentUnit();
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
    updateTopbarTestPlayVisibility();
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
    updateTopbarTestPlayVisibility();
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
    updateTopbarTestPlayVisibility();
    renderSidebarUnits();
    if (!silent) showToast(err.message, "error");
  }
}

const SUBJECT_FOLDER_LABELS = new Set(["社会", "社会科", "理科", "理科学", "国語", "国語科"]);

function updateTopbarTestPlayVisibility() {
  const btn = $("btn-topbar-testplay");
  if (!btn) return;
  const hasUnit = Boolean(state.unit && Array.isArray(state.unit.questions) && state.unit.questions.length > 0);
  btn.classList.remove("hidden");
  btn.classList.toggle("btn-primary", hasUnit);
  btn.textContent = hasUnit ? "🎮 テストプレイ" : "🎮 テストプレイ（単元を選択）";
  btn.title = hasUnit
    ? `「${state.unit.title}」を成績に記録せずテストプレイ`
    : "左のツリーから単元を選ぶとテストプレイできます";
}

function getUnitTreeFolderSegments(unit) {
  let raw = [];
  if (Array.isArray(unit.folderPath) && unit.folderPath.length > 0) {
    raw = unit.folderPath.map((s) => String(s || "").trim()).filter(Boolean);
  } else {
    if (unit.grade) raw.push(String(unit.grade).trim());
    if (unit.category) {
      String(unit.category)
        .split("/")
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((s) => raw.push(s));
    }
  }
  return raw.filter((seg) => !SUBJECT_FOLDER_LABELS.has(seg));
}

function getUnitAncestorTreeKeys(unit) {
  const subjKey = SUBJECTS[unit.subject] ? unit.subject : "social";
  const keys = [`subj:${subjKey}`];
  const segs = getUnitTreeFolderSegments(unit);
  let acc = `subj:${subjKey}`;
  for (const seg of segs) {
    acc = `${acc}/${seg}`;
    keys.push(acc);
  }
  return keys;
}

function updateToggleAllTreeButton() {
  const btn = $("btn-toggle-all-tree");
  if (!btn) return;
  const allKeys = state.lastRenderedTreeKeys;
  const allCollapsed = allKeys.length > 0 && allKeys.every((k) => state.collapsedTreeKeys.has(k));
  btn.textContent = allCollapsed ? "📁" : "📂";
  btn.title = allCollapsed ? "ツリーをすべて展開" : "ツリーをすべて折りたたみ";
}

function renderSidebarUnits() {
  $("sidebar-unit-count").textContent = String(state.units.length);
  const listEl = $("sidebar-unit-list");

  if (!state.store) {
    state.lastRenderedTreeKeys = [];
    updateToggleAllTreeButton();
    listEl.innerHTML = `<div style="font-size:0.84rem; color:var(--text-muted); padding:8px 0;">上の「非公開GitHub接続設定」から接続してください。</div>`;
    return;
  }
  if (state.units.length === 0) {
    state.lastRenderedTreeKeys = [];
    updateToggleAllTreeButton();
    listEl.innerHTML = `<div style="font-size:0.84rem; color:var(--text-muted); padding:8px 0;">まだ登録済みの単元がありません。「DriveからDB構築をキック」で取り込めます。</div>`;
    return;
  }

  // Build hierarchical tree: Subject -> Drive Folders -> Units
  const subjectOrder = ["social", "science", "japanese"];
  const subjectRoots = new Map();

  for (const u of state.units) {
    const subjId = SUBJECTS[u.subject] ? u.subject : "social";
    const subjKey = `subj:${subjId}`;
    if (!subjectRoots.has(subjId)) {
      subjectRoots.set(subjId, {
        subjId,
        key: subjKey,
        children: new Map(),
        units: []
      });
    }
    let cursor = subjectRoots.get(subjId);
    const segments = getUnitTreeFolderSegments(u);
    let accKey = subjKey;
    for (const seg of segments) {
      accKey = `${accKey}/${seg}`;
      if (!cursor.children.has(seg)) {
        cursor.children.set(seg, {
          name: seg,
          key: accKey,
          children: new Map(),
          units: []
        });
      }
      cursor = cursor.children.get(seg);
    }
    cursor.units.push(u);
  }

  const countUnits = (node) => {
    let total = node.units.length;
    for (const child of node.children.values()) total += countUnits(child);
    return total;
  };

  const countNeedsReview = (node) => {
    let total = node.units.reduce(
      (sum, u) => sum + (u.questions || []).filter((q) => q.needsReview).length,
      0
    );
    for (const child of node.children.values()) total += countNeedsReview(child);
    return total;
  };

  const renderedKeys = [];

  const renderUnitLeaf = (u) => {
    const subj = SUBJECTS[u.subject] || SUBJECTS.social;
    const active = state.unit && u.id === state.unit.id;
    const arrangedCnt = (u.questions || []).filter((q) => q.origin === "arranged").length;
    const reviewCnt = (u.questions || []).filter((q) => q.needsReview).length;
    return `
      <button type="button" class="unit-list-item tree-leaf ${active ? "active" : ""}" data-unit-id="${escapeHtml(u.id)}">
        <span style="font-size:1.3rem;">${escapeHtml(u.icon || subj.icon)}</span>
        <div style="min-width:0; flex:1;">
          <div class="unit-list-title">${escapeHtml(u.title)}</div>
          <div class="unit-list-sub">${(u.questions || []).length}問${arrangedCnt > 0 ? `・🎲${arrangedCnt}` : ""}${reviewCnt > 0 ? `・⚠️${reviewCnt}` : ""}</div>
        </div>
      </button>
    `;
  };

  const renderFolderChildren = (node) => {
    const sortedFolders = [...node.children.values()].sort((a, b) =>
      a.name.localeCompare(b.name, "ja", { numeric: true })
    );
    const sortedUnits = [...node.units].sort((a, b) =>
      String(a.sourcePath || a.title || "").localeCompare(String(b.sourcePath || b.title || ""), "ja", {
        numeric: true
      })
    );

    const foldersHtml = sortedFolders
      .map((child) => {
        renderedKeys.push(child.key);
        const isOpen = !state.collapsedTreeKeys.has(child.key);
        const total = countUnits(child);
        const rev = countNeedsReview(child);
        return `
          <details class="tree-folder-group" data-tree-key="${escapeHtml(child.key)}" ${isOpen ? "open" : ""}>
            <summary class="tree-folder-summary">
              <span style="display:flex; align-items:center; gap:5px; min-width:0;">
                <span class="tree-caret">▶</span>
                <span>📁</span>
                <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(child.name)}</span>
              </span>
              <span class="tree-count-badge">${total}${rev > 0 ? ` ⚠️${rev}` : ""}</span>
            </summary>
            <div class="tree-folder-children">
              ${renderFolderChildren(child)}
            </div>
          </details>
        `;
      })
      .join("");

    const unitsHtml = sortedUnits.map(renderUnitLeaf).join("");
    return foldersHtml + unitsHtml;
  };

  const orderedSubjIds = [
    ...subjectOrder.filter((id) => subjectRoots.has(id)),
    ...[...subjectRoots.keys()].filter((id) => !subjectOrder.includes(id))
  ];

  listEl.innerHTML = orderedSubjIds
    .map((subjId) => {
      const root = subjectRoots.get(subjId);
      const subj = SUBJECTS[subjId] || SUBJECTS.social;
      renderedKeys.push(root.key);
      const isOpen = !state.collapsedTreeKeys.has(root.key);
      const total = countUnits(root);
      const rev = countNeedsReview(root);
      return `
        <details class="tree-subject-group" data-subject="${escapeHtml(subjId)}" data-tree-key="${escapeHtml(root.key)}" ${isOpen ? "open" : ""}>
          <summary class="tree-subject-summary">
            <span style="display:flex; align-items:center; gap:6px;">
              <span class="tree-caret">▶</span>
              <span>${subj.icon} ${escapeHtml(subj.name)}</span>
            </span>
            <span class="tree-count-badge">${total}単元${rev > 0 ? ` ⚠️${rev}` : ""}</span>
          </summary>
          <div class="tree-subject-children">
            ${renderFolderChildren(root)}
          </div>
        </details>
      `;
    })
    .join("");

  state.lastRenderedTreeKeys = renderedKeys;
  updateToggleAllTreeButton();

  listEl.querySelectorAll("details[data-tree-key]").forEach((det) => {
    det.addEventListener("toggle", () => {
      const k = det.dataset.treeKey;
      if (det.open) state.collapsedTreeKeys.delete(k);
      else state.collapsedTreeKeys.add(k);
      updateToggleAllTreeButton();
    });
  });

  listEl.querySelectorAll(".unit-list-item").forEach((btn) => {
    btn.addEventListener("click", () => selectUnitForEdit(btn.dataset.unitId));
  });
}

async function selectUnitForEdit(unitId, { focusQuestionId = null, targetTab = null } = {}) {
  const found = state.units.find((u) => u.id === unitId);
  if (!found) {
    showToast("対象の単元が見つかりませんでした（削除済みの可能性があります）。", "error");
    return;
  }
  state.unit = structuredClone(found);
  state.pendingUnitImages = {};
  state.originFilter = "all";
  state.focusQuestionId = focusQuestionId;
  // Ensure the selected unit's ancestor subject & folders are expanded
  for (const k of getUnitAncestorTreeKeys(found)) {
    state.collapsedTreeKeys.delete(k);
  }
  updateTopbarTestPlayVisibility();
  renderSidebarUnits();
  const nextTab = focusQuestionId ? "editor" : targetTab || (state.activeTab === "seeds" ? "seeds" : "editor");
  switchTab(nextTab);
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

  // Preload diagram, removedImage, & choiceImage thumbnails from private repo asynchronously
  if (state.store) {
    const imgPaths = [
      ...new Set(
        state.unit.questions.flatMap((q) => [
          ...(q.image ? [q.image] : []),
          ...(q.removedImage ? [q.removedImage] : []),
          ...(Array.isArray(q.choiceImages) ? q.choiceImages.filter(Boolean) : [])
        ])
      )
    ];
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
    if (loadedAny && state.unit && state.unit.id === found.id && state.activeTab === "editor") {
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
// Tab 3: Question Seeds & Visual Pair Cropper
// ==========================================

function createEmptySeed(unit) {
  return {
    version: 1,
    unitId: unit?.id || "",
    title: unit?.title || "",
    updatedAt: new Date().toISOString(),
    pages: [],
    visualPairs: [],
    exercises: [],
    facts: [],
    passages: []
  };
}

async function loadSeedForCurrentUnit({ forceReload = false } = {}) {
  const hasUnit = Boolean(state.unit);
  $("seeds-empty-state").classList.toggle("hidden", hasUnit);
  $("seeds-content").classList.toggle("hidden", !hasUnit);
  if (!hasUnit) return;

  if (!forceReload && state.seed && state.seedUnitId === state.unit.id) {
    renderSeedPanel();
    return;
  }

  state.seedUnitId = state.unit.id;
  state.pendingSeedImages = {};
  state.cropper.pageIndex = 0;
  state.cropper.pageImg = null;
  state.cropper.localPageDataUrl = null;
  state.cropper.rect = null;
  state.cropper.croppedDataUrl = null;
  updateCropPreviewUi(null);

  // Suggest sensible default group name by subject/title
  const groupInput = $("seed-vp-group");
  if (groupInput) {
    if (/地図記号/.test(state.unit.title || "")) groupInput.value = "地図記号";
    else if (state.unit.subject === "science") groupInput.value = "図記号・器具";
    else groupInput.value = "地図記号";
  }

  let seedData = createEmptySeed(state.unit);
  if (state.store) {
    try {
      const { data } = await state.store.readSeed(state.unit.id);
      if (data) {
        seedData = {
          ...seedData,
          ...data,
          pages: Array.isArray(data.pages) ? data.pages : [],
          visualPairs: Array.isArray(data.visualPairs) ? data.visualPairs : [],
          exercises: Array.isArray(data.exercises) ? data.exercises : [],
          facts: Array.isArray(data.facts) ? data.facts : [],
          passages: Array.isArray(data.passages) ? data.passages : []
        };
      }
    } catch (err) {
      console.warn("Seed読込スキップ:", err);
    }
  }
  state.seed = seedData;
  renderSeedPanel();

  // Preload visualPair thumbnails
  if (state.store && seedData.visualPairs.length > 0) {
    let loaded = false;
    await Promise.all(
      seedData.visualPairs.map(async (vp) => {
        if (!vp.image || state.imagePreviewCache.has(vp.image)) return;
        const url = await state.store.readAssetDataUrl(vp.image).catch(() => null);
        if (url) {
          state.imagePreviewCache.set(vp.image, url);
          loaded = true;
        }
      })
    );
    if (loaded && state.seedUnitId === seedData.unitId) {
      renderSeedVisualPairsList();
    }
  }

  // Load first page image onto the cropper canvas if available
  if (seedData.pages.length > 0) {
    await loadSeedCropperPage(0);
  }
}

function renderSeedPanel() {
  if (!state.unit || !state.seed) return;
  $("seed-unit-title").textContent = `🌱 ${state.unit.icon || "🗺️"} ${state.unit.title} — 問題の種`;
  $("seed-summary-pills").innerHTML = `
    <span class="pill pill-green">✂️ 画像ペア ${state.seed.visualPairs.length}件</span>
    <span class="pill pill-blue">📘 練習問題 ${state.seed.exercises.length}件</span>
    <span class="pill pill-purple">💡 知識ポイント ${state.seed.facts.length}件</span>
    ${(state.seed.passages || []).length > 0 ? `<span class="pill pill-orange">📖 読解本文 ${state.seed.passages.length}件</span>` : ""}
    <span class="pill">📄 ページ画像 ${state.seed.pages.length}枚</span>
  `;

  // Page tabs
  const tabsEl = $("seed-page-tabs");
  if (state.seed.pages.length === 0) {
    tabsEl.innerHTML = `<span style="font-size:0.8rem; color:var(--text-muted);">※v3.0でDrive同期すると教材ページがここに表示されます</span>`;
  } else {
    tabsEl.innerHTML = state.seed.pages
      .map(
        (p, idx) => `
        <button type="button" class="btn btn-sm seed-page-btn ${state.cropper.pageIndex === idx ? "active" : ""}" data-seed-page="${idx}">
          p.${p.page || idx + 1}
        </button>
      `
      )
      .join("");
    tabsEl.querySelectorAll("[data-seed-page]").forEach((btn) => {
      btn.addEventListener("click", () => loadSeedCropperPage(Number(btn.dataset.seedPage)));
    });
  }

  renderSeedVisualPairsList();
  renderSeedExercisesList();
  renderSeedFactsList();
  renderSeedPassagesList();
}

async function loadSeedCropperPage(pageIdx) {
  if (!state.seed || !state.seed.pages[pageIdx]) return;
  state.cropper.pageIndex = pageIdx;
  state.cropper.localPageDataUrl = null;
  state.cropper.rect = null;
  state.cropper.croppedDataUrl = null;
  updateCropPreviewUi(null);

  document.querySelectorAll(".seed-page-btn").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.seedPage) === pageIdx);
  });

  const pageMeta = state.seed.pages[pageIdx];
  const imgPath = pageMeta.image;
  let dataUrl = state.imagePreviewCache.get(imgPath);
  if (!dataUrl && state.store) {
    $("seed-crop-empty").classList.remove("hidden");
    $("seed-crop-empty").textContent = `p.${pageMeta.page || pageIdx + 1} を読み込み中...`;
    $("seed-crop-canvas").classList.add("hidden");
    dataUrl = await state.store.readAssetDataUrl(imgPath).catch(() => null);
    if (dataUrl) state.imagePreviewCache.set(imgPath, dataUrl);
  }
  if (!dataUrl) {
    $("seed-crop-empty").classList.remove("hidden");
    $("seed-crop-empty").textContent = "ページ画像を読み込めませんでした。";
    $("seed-crop-canvas").classList.add("hidden");
    return;
  }
  await setCropperImageFromDataUrl(dataUrl);
}

function setCropperImageFromDataUrl(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      state.cropper.pageImg = img;
      state.cropper.rect = null;
      state.cropper.croppedDataUrl = null;
      updateCropPreviewUi(null);
      $("seed-crop-empty").classList.add("hidden");
      $("seed-crop-canvas").classList.remove("hidden");
      redrawSeedCropCanvas();
      resolve();
    };
    img.onerror = () => {
      $("seed-crop-empty").classList.remove("hidden");
      $("seed-crop-empty").textContent = "画像の展開に失敗しました。";
      $("seed-crop-canvas").classList.add("hidden");
      resolve();
    };
    img.src = dataUrl;
  });
}

const CROP_HANDLE_CURSORS = {
  nw: "nwse-resize",
  se: "nwse-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
  n: "ns-resize",
  s: "ns-resize",
  e: "ew-resize",
  w: "ew-resize",
  move: "move",
  draw: "crosshair"
};

function getCropHandlePoints(r) {
  const mx = r.x + r.w / 2;
  const my = r.y + r.h / 2;
  return [
    { id: "nw", x: r.x, y: r.y },
    { id: "n", x: mx, y: r.y },
    { id: "ne", x: r.x + r.w, y: r.y },
    { id: "e", x: r.x + r.w, y: my },
    { id: "se", x: r.x + r.w, y: r.y + r.h },
    { id: "s", x: mx, y: r.y + r.h },
    { id: "sw", x: r.x, y: r.y + r.h },
    { id: "w", x: r.x, y: my }
  ];
}

function getCanvasPxPerCss(canvas) {
  const cssW = Math.max(1, canvas.getBoundingClientRect().width);
  return canvas.width / cssW;
}

function hitTestCropper(canvas, pt) {
  const r = state.cropper.rect;
  if (!r || r.w < 4 || r.h < 4) return "draw";
  const pxPerCss = getCanvasPxPerCss(canvas);
  const hitR = 13 * pxPerCss;
  for (const h of getCropHandlePoints(r)) {
    if (Math.abs(pt.x - h.x) <= hitR && Math.abs(pt.y - h.y) <= hitR) {
      return h.id;
    }
  }
  if (pt.x >= r.x && pt.x <= r.x + r.w && pt.y >= r.y && pt.y <= r.y + r.h) {
    return "move";
  }
  return "draw";
}

function scheduleLiveCropPreview() {
  if (state.cropper.previewRaf) return;
  state.cropper.previewRaf = requestAnimationFrame(() => {
    state.cropper.previewRaf = null;
    const r = state.cropper.rect;
    if (r && r.w >= 8 && r.h >= 8 && state.cropper.pageImg) {
      updateCropPreviewUi(buildSquareCropDataUrl(state.cropper.pageImg, r));
    } else {
      updateCropPreviewUi(null);
    }
  });
}

function redrawSeedCropCanvas() {
  const canvas = $("seed-crop-canvas");
  const img = state.cropper.pageImg;
  if (!canvas || !img) return;
  const ctx = canvas.getContext("2d");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;

  const baseW = Math.min(img.naturalWidth, 680);
  const displayW = Math.round(baseW * state.cropper.zoom);
  canvas.style.width = `${displayW}px`;
  canvas.style.height = "auto";

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0);

  if (state.cropper.rect) {
    const r = state.cropper.rect;
    const pxPerCss = canvas.width / Math.max(1, displayW);
    // Soft dim outside selection
    ctx.save();
    ctx.fillStyle = "rgba(15, 23, 42, 0.28)";
    ctx.fillRect(0, 0, canvas.width, r.y);
    ctx.fillRect(0, r.y + r.h, canvas.width, canvas.height - (r.y + r.h));
    ctx.fillRect(0, r.y, r.x, r.h);
    ctx.fillRect(r.x + r.w, r.y, canvas.width - (r.x + r.w), r.h);

    // Crisp green border
    ctx.strokeStyle = "#16a34a";
    ctx.lineWidth = Math.max(2, 2.2 * pxPerCss);
    ctx.strokeRect(r.x, r.y, r.w, r.h);

    // PowerPoint-style 8 corner & edge resize handles
    if (r.w >= 8 && r.h >= 8) {
      const hs = Math.max(8, 9 * pxPerCss);
      ctx.fillStyle = "#ffffff";
      ctx.strokeStyle = "#15803d";
      ctx.lineWidth = Math.max(1.5, 2 * pxPerCss);
      for (const h of getCropHandlePoints(r)) {
        ctx.fillRect(h.x - hs / 2, h.y - hs / 2, hs, hs);
        ctx.strokeRect(h.x - hs / 2, h.y - hs / 2, hs, hs);
      }
    }
    ctx.restore();
  }
}

function updateCropPreviewUi(dataUrl) {
  const imgEl = $("seed-crop-preview");
  const emptyEl = $("seed-crop-preview-empty");
  const addBtn = $("btn-seed-add-vp");
  if (dataUrl) {
    imgEl.src = dataUrl;
    imgEl.classList.remove("hidden");
    emptyEl.classList.add("hidden");
    addBtn.disabled = false;
  } else {
    imgEl.src = "";
    imgEl.classList.add("hidden");
    emptyEl.classList.remove("hidden");
    addBtn.disabled = true;
  }
}

function buildSquareCropDataUrl(img, rect) {
  const sx = Math.max(0, Math.round(rect.x));
  const sy = Math.max(0, Math.round(rect.y));
  const sw = Math.max(4, Math.min(img.naturalWidth - sx, Math.round(rect.w)));
  const sh = Math.max(4, Math.min(img.naturalHeight - sy, Math.round(rect.h)));

  const target = 260;
  const pad = 26;
  const inner = target - pad * 2;
  const scale = Math.min(inner / sw, inner / sh);
  const dw = Math.round(sw * scale);
  const dh = Math.round(sh * scale);

  const out = document.createElement("canvas");
  out.width = target;
  out.height = target;
  const ctx = out.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, target, target);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, sx, sy, sw, sh, Math.round((target - dw) / 2), Math.round((target - dh) / 2), dw, dh);
  return out.toDataURL("image/png");
}

function getCanvasPointerCoords(canvas, e) {
  const rect = canvas.getBoundingClientRect();
  const x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * canvas.width;
  const y = ((e.clientY - rect.top) / Math.max(1, rect.height)) * canvas.height;
  return {
    x: Math.max(0, Math.min(canvas.width, x)),
    y: Math.max(0, Math.min(canvas.height, y))
  };
}

function addCurrentCropToVisualPairs() {
  if (!state.unit || !state.seed) return;
  const r = state.cropper.rect;
  if (!r || r.w < 8 || r.h < 8 || !state.cropper.pageImg) {
    showToast("先にページ画像上で切り抜き範囲の矩形を置いてください。", "error");
    return;
  }
  const label = $("seed-vp-label").value.trim();
  if (!label) {
    showToast("「意味・正解の名称」を入力してください（例: 図書館）。", "error");
    $("seed-vp-label").focus();
    return;
  }
  const group = $("seed-vp-group").value.trim() || "地図記号";
  const hint = $("seed-vp-hint").value.trim();
  const vpId = `vp_${Date.now().toString(36).slice(-5)}_${Math.random().toString(36).slice(2, 5)}`;
  const imgPath = `assets/${state.unit.id}/${vpId}.png`;

  // Generate final crisp square PNG right at registration time from the adjusted rectangle
  const croppedDataUrl = buildSquareCropDataUrl(state.cropper.pageImg, r);
  state.pendingSeedImages[imgPath] = { path: imgPath, dataUrl: croppedDataUrl };
  state.imagePreviewCache.set(imgPath, croppedDataUrl);

  const pageMeta = state.seed.pages[state.cropper.pageIndex];
  let normBox = null;
  const iw = state.cropper.pageImg.naturalWidth || 1;
  const ih = state.cropper.pageImg.naturalHeight || 1;
  normBox = [
    Math.round((r.y / ih) * 1000),
    Math.round((r.x / iw) * 1000),
    Math.round(((r.y + r.h) / ih) * 1000),
    Math.round(((r.x + r.w) / iw) * 1000)
  ];

  state.seed.visualPairs.push({
    id: vpId,
    group,
    label,
    hint,
    image: imgPath,
    ...(pageMeta ? { sourcePage: pageMeta.page || state.cropper.pageIndex + 1 } : {}),
    ...(normBox ? { box: normBox } : {})
  });

  $("seed-vp-label").value = "";
  $("seed-vp-hint").value = "";
  state.cropper.rect = null;
  updateCropPreviewUi(null);
  redrawSeedCropCanvas();
  renderSeedPanel();
  showToast(`「${label}」を切り出してペア表に追加しました！（まだ保存前です）`, "success");
}

function renderSeedVisualPairsList() {
  if (!state.seed) return;
  const list = state.seed.visualPairs || [];
  $("seed-vp-count").textContent = String(list.length);
  const previewQs = generateQuestionsFromVisualPairs(list);
  $("seed-vp-gen-hint").textContent =
    list.length >= 2
      ? `→ この一覧から ${previewQs.length} 問を自動生成できます（画像→名称${list.length >= 4 ? " ＋ 名称→画像4択" : " ※4件以上で画像4択も解放"}）`
      : "※2件以上登録すると自動で4択問題を作れます（4件以上で「画像4択」も生成！）";

  const container = $("seed-vp-list");
  if (list.length === 0) {
    container.innerHTML = `<div style="font-size:0.84rem; color:var(--text-muted); padding:10px 0;">まだペアが登録されていません。上のページ画像からドラッグして追加できます。</div>`;
    return;
  }

  container.innerHTML = `
    <div style="overflow-x:auto;">
      <table class="seed-vp-table">
        <thead>
          <tr>
            <th style="width:68px;">画像</th>
            <th style="width:120px;">グループ</th>
            <th style="width:170px;">意味（正解）</th>
            <th>特徴・由来ヒント（任意）</th>
            <th style="width:64px;"></th>
          </tr>
        </thead>
        <tbody>
          ${list
            .map((vp, idx) => {
              const thumb = state.imagePreviewCache.get(vp.image);
              return `
                <tr>
                  <td>${thumb ? `<img class="seed-vp-thumb" src="${thumb}" alt="${escapeHtml(vp.label)}">` : `<div class="seed-vp-thumb" style="display:grid;place-items:center;font-size:0.7rem;color:var(--text-muted);">読込中</div>`}</td>
                  <td><input type="text" class="input" style="padding:6px 8px;" value="${escapeHtml(vp.group || "")}" data-vp-idx="${idx}" data-vp-field="group"></td>
                  <td><input type="text" class="input" style="padding:6px 8px;" value="${escapeHtml(vp.label || "")}" data-vp-idx="${idx}" data-vp-field="label"></td>
                  <td><input type="text" class="input" style="padding:6px 8px;" value="${escapeHtml(vp.hint || "")}" placeholder="例: 本を開いた形" data-vp-idx="${idx}" data-vp-field="hint"></td>
                  <td><button type="button" class="btn btn-danger btn-sm" data-del-vp="${idx}">削除</button></td>
                </tr>
              `;
            })
            .join("")}
        </tbody>
      </table>
    </div>
  `;

  container.querySelectorAll("[data-vp-idx]").forEach((inp) => {
    inp.addEventListener("input", () => {
      const vp = state.seed.visualPairs[Number(inp.dataset.vpIdx)];
      if (!vp) return;
      vp[inp.dataset.vpField] = inp.value;
      const qs = generateQuestionsFromVisualPairs(state.seed.visualPairs);
      $("seed-vp-gen-hint").textContent =
        state.seed.visualPairs.length >= 2
          ? `→ この一覧から ${qs.length} 問を自動生成できます`
          : "※2件以上登録すると自動で4択問題を作れます";
    });
  });

  container.querySelectorAll("[data-del-vp]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.delVp);
      const removed = state.seed.visualPairs.splice(idx, 1)[0];
      if (removed?.image) delete state.pendingSeedImages[removed.image];
      renderSeedPanel();
    });
  });
}

function renderSeedExercisesList() {
  if (!state.seed) return;
  const list = state.seed.exercises || [];
  $("seed-ex-count").textContent = String(list.length);
  const container = $("seed-ex-list");
  if (list.length === 0) {
    container.innerHTML = `<div style="font-size:0.84rem; color:var(--text-muted);">まだ練習問題の種がありません（v3.0でDrive同期すると自動抽出されます）。</div>`;
    return;
  }
  container.innerHTML = list
    .map(
      (ex, idx) => `
      <div class="seed-row-card">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:8px; flex-wrap:wrap;">
          <div style="display:flex; gap:8px; align-items:center; flex:1; min-width:200px; flex-wrap:wrap;">
            ${ex.page ? `<span class="pill pill-blue">p.${escapeHtml(ex.page)}</span>` : ""}
            <input type="text" class="input" style="max-width:160px; padding:6px 8px;" value="${escapeHtml(ex.section || "")}" placeholder="例: 基本問題 1" data-ex-idx="${idx}" data-ex-field="section">
            <input type="text" class="input" style="max-width:140px; padding:6px 8px;" value="${escapeHtml(ex.tag || "")}" placeholder="タグ" data-ex-idx="${idx}" data-ex-field="tag">
          </div>
          <button type="button" class="btn btn-danger btn-sm" data-del-ex="${idx}">削除</button>
        </div>
        <div class="form-grid-2">
          <div>
            <label class="field-label">問題内容</label>
            <textarea class="textarea" style="min-height:58px;" data-ex-idx="${idx}" data-ex-field="prompt">${escapeHtml(ex.prompt || "")}</textarea>
          </div>
          <div>
            <label class="field-label">解答・ポイント</label>
            <textarea class="textarea" style="min-height:58px;" data-ex-idx="${idx}" data-ex-field="answer">${escapeHtml(ex.answer || "")}</textarea>
          </div>
        </div>
      </div>
    `
    )
    .join("");

  container.querySelectorAll("[data-ex-idx]").forEach((el) => {
    el.addEventListener("input", () => {
      const ex = state.seed.exercises[Number(el.dataset.exIdx)];
      if (!ex) return;
      ex[el.dataset.exField] = el.value;
      state.seed.userEditedExercises = true;
    });
  });
  container.querySelectorAll("[data-del-ex]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.seed.exercises.splice(Number(btn.dataset.delEx), 1);
      state.seed.userEditedExercises = true;
      renderSeedPanel();
    });
  });
}

function renderSeedFactsList() {
  if (!state.seed) return;
  const list = state.seed.facts || [];
  $("seed-fact-count").textContent = String(list.length);
  const container = $("seed-fact-list");
  if (list.length === 0) {
    container.innerHTML = `<div style="font-size:0.84rem; color:var(--text-muted);">まだ知識ポイントの種がありません（v3.0でDrive同期すると自動抽出されます）。</div>`;
    return;
  }
  container.innerHTML = list
    .map(
      (f, idx) => `
      <div class="seed-row-card">
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
          <input type="text" class="input" style="width:140px; padding:6px 8px;" value="${escapeHtml(f.topic || "")}" placeholder="テーマ" data-fact-idx="${idx}" data-fact-field="topic">
          <input type="text" class="input" style="flex:1; min-width:220px; padding:6px 8px;" value="${escapeHtml(f.statement || "")}" placeholder="知識ポイント" data-fact-idx="${idx}" data-fact-field="statement">
          <button type="button" class="btn btn-danger btn-sm" data-del-fact="${idx}">削除</button>
        </div>
      </div>
    `
    )
    .join("");

  container.querySelectorAll("[data-fact-idx]").forEach((el) => {
    el.addEventListener("input", () => {
      const f = state.seed.facts[Number(el.dataset.factIdx)];
      if (!f) return;
      f[el.dataset.factField] = el.value;
      state.seed.userEditedFacts = true;
    });
  });
  container.querySelectorAll("[data-del-fact]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.seed.facts.splice(Number(btn.dataset.delFact), 1);
      state.seed.userEditedFacts = true;
      renderSeedPanel();
    });
  });
}

function renderSeedPassagesList() {
  if (!state.seed) return;
  const list = state.seed.passages || [];
  $("seed-passage-count").textContent = String(list.length);
  const container = $("seed-passage-list");
  if (list.length === 0) {
    container.innerHTML = `<div style="font-size:0.84rem; color:var(--text-muted);">まだ読解本文はありません（国語単元を v3.2 以降でDrive同期すると複数ページにまたがる本文も自動抽出されます）。</div>`;
    return;
  }
  container.innerHTML = list
    .map(
      (psg, idx) => `
      <div class="seed-row-card">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:8px; flex-wrap:wrap;">
          <input type="text" class="input" style="flex:1; min-width:200px; padding:6px 8px;" value="${escapeHtml(psg.title || "")}" placeholder="例: 文章1（説明的文章）" data-psg-idx="${idx}" data-psg-field="title">
          <button type="button" class="btn btn-danger btn-sm" data-del-psg="${idx}">削除</button>
        </div>
        <textarea class="textarea" style="min-height:110px; line-height:1.7;" placeholder="抽出した読解本文（[1段落] 〜 のように段落番号付き）" data-psg-idx="${idx}" data-psg-field="text">${escapeHtml(psg.text || "")}</textarea>
      </div>
    `
    )
    .join("");

  container.querySelectorAll("[data-psg-idx]").forEach((el) => {
    el.addEventListener("input", () => {
      const p = state.seed.passages[Number(el.dataset.psgIdx)];
      if (!p) return;
      p[el.dataset.psgField] = el.value;
      state.seed.userEditedPassages = true;
    });
  });
  container.querySelectorAll("[data-del-psg]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.seed.passages.splice(Number(btn.dataset.delPsg), 1);
      state.seed.userEditedPassages = true;
      renderSeedPanel();
    });
  });
}

async function saveSeedData({ applyVisualPairsToUnit = false } = {}) {
  if (!state.store || !state.unit || !state.seed) {
    showToast("先に非公開GitHubへ接続して単元を選択してください。", "error");
    return;
  }
  const btnApply = $("btn-seed-save-and-apply");
  const btnOnly = $("btn-seed-save-only");
  btnApply.disabled = true;
  btnOnly.disabled = true;
  const origText = btnApply.textContent;
  btnApply.textContent = applyVisualPairsToUnit ? "⏳ 保存＆問題を生成中..." : "⏳ 保存中...";

  try {
    const uploads = Object.values(state.pendingSeedImages);
    const savedSeed = await state.store.saveSeed(state.unit.id, state.seed, uploads);
    state.seed = savedSeed;
    state.pendingSeedImages = {};

    if (applyVisualPairsToUnit) {
      const generated = generateQuestionsFromVisualPairs(savedSeed.visualPairs);
      // Keep all non-visual_pair questions intact, replace old visual_pair questions cleanly
      const kept = (state.unit.questions || []).filter((q) => q.sourceType !== "visual_pair");
      const mergedQuestions = [...kept, ...generated];
      const validated = validateUnitData({
        ...state.unit,
        updatedAt: new Date().toISOString(),
        questions: mergedQuestions
      });
      await state.store.saveUnit(validated, []);
      state.unit = validated;
      const unitIdx = state.units.findIndex((u) => u.id === validated.id);
      if (unitIdx >= 0) state.units[unitIdx] = structuredClone(validated);
      localStorage.setItem(STORAGE_KEYS.localUnits, JSON.stringify(state.units));
      renderSidebarUnits();
      showToast(
        `⚡ 種を保存し、画像ペア問題 ${generated.length} 問を「${validated.title}」へ即時反映しました！`,
        "success"
      );
    } else {
      showToast(`💾 「${state.unit.title}」の種データを保存しました！`, "success");
    }
    renderSeedPanel();
  } catch (err) {
    console.error(err);
    showToast(`種の保存エラー: ${err.message}`, "error");
  } finally {
    btnApply.disabled = false;
    btnOnly.disabled = false;
    btnApply.textContent = origText;
  }
}

// ==========================================
// Tab 4: Unit & Question Review / Editor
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
  state.unit.icon = $("unit-icon").value.trim() || SUBJECTS[state.unit.subject]?.icon || "🗺️";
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
        const choiceImgs = Array.isArray(q.choiceImages) ? q.choiceImages : [];
        bodyHtml = `
          <div style="margin-top:10px;">
            <label class="field-label">選択肢（正解のラジオボタンにチェック）${q.choiceMode === "image" ? " — 🖼️ 画像4択モード" : ""}</label>
            ${choices
              .map((c, ci) => {
                const cImgPath = choiceImgs[ci];
                const cImgUrl = cImgPath ? state.imagePreviewCache.get(cImgPath) : null;
                return `
              <div class="q-choice-row">
                <input type="radio" name="ans_${idx}" value="${ci}" ${Number(q.answerIndex) === ci ? "checked" : ""} data-q="${idx}" data-field="answerIndex">
                ${cImgUrl ? `<img class="q-choice-thumb" src="${cImgUrl}" alt="選択肢${ci + 1}">` : ""}
                <input type="text" class="input" value="${escapeHtml(c)}" placeholder="選択肢 ${ci + 1}" data-q="${idx}" data-choice="${ci}">
              </div>
            `;
              })
              .join("")}
          </div>
        `;
      } else if (q.type === "fill_tiles") {
        const isUnordered = isFillQuestionUnordered(q);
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
          <label style="display:inline-flex; align-items:center; gap:8px; margin-top:8px; font-size:0.84rem; font-weight:800; color:var(--text); cursor:pointer;">
            <input type="checkbox" data-q="${idx}" data-field="unorderedBlanks" ${isUnordered ? "checked" : ""}>
            🔀 順不同で正解にする（例：「[ 1 ]、[ 2 ]、東海」のように順番を入れ替えても正解になる問題）
          </label>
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
                <div style="display:flex; gap:6px; flex-wrap:wrap;">
                  <button type="button" class="btn btn-sm btn-blue" data-crop-q-img="${idx}">✂️ ページから切り直す</button>
                  <button type="button" class="btn btn-sm" data-remove-img="${idx}">図版を外す</button>
                </div>
              </div>
            </div>
          </div>
        `
        : `
          <div style="margin-bottom:10px;">
            <button type="button" class="btn btn-sm" data-crop-q-img="${idx}">✂️ 教材ページから図版を切り抜いて添付</button>
          </div>
        `;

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

      const removedPreviewUrl = q.removedImage ? state.imagePreviewCache.get(q.removedImage) : null;
      const removedImgRestoreHtml =
        q.removedImage && !q.image
          ? `
            <div class="q-removed-img-row">
              ${
                removedPreviewUrl
                  ? `<img src="${removedPreviewUrl}" alt="AIが外した図版">`
                  : `<span style="font-size:0.76rem; color:var(--text-muted);">(${escapeHtml(q.removedImage)})</span>`
              }
              <div style="flex:1; min-width:180px; font-size:0.8rem;">
                AI検品が「ネタバレ図版」と判断して外した図です。<strong>必要な図版であれば1クリックで戻せます</strong>（戻すと自動で再構築保護🔒もONになります）。
              </div>
              <button type="button" class="btn btn-sm btn-primary" data-restore-removed-img="${idx}">↩️ この図版を問題に戻す</button>
            </div>
          `
          : "";

      const reviewBanner =
        q.needsReview || q.reviewNote || (q.removedImage && !q.image)
          ? `
            <div class="q-review-callout">
              <div style="flex:1; min-width:200px;">
                <strong>${q.needsReview ? "⚠️ AI検品（要確認）" : "🔍 AI検品メモ"}:</strong>
                ${escapeHtml(q.reviewNote || "自動検品で修正または注意フラグが付きました。内容を確認してください。")}
              </div>
              <div style="display:flex; gap:6px; flex-wrap:wrap;">
                ${!q.image && !q.removedImage ? `<button type="button" class="btn btn-sm btn-blue" data-crop-q-img="${idx}">✂️ ページから図版を付ける</button>` : ""}
                ${q.needsReview ? `<button type="button" class="btn btn-sm" data-clear-review="${idx}">✓ 確認済みにする</button>` : ""}
              </div>
              ${removedImgRestoreHtml}
            </div>
          `
          : "";

      return `
        <div class="q-editor-card ${isArranged ? "is-arranged" : ""} ${q.needsReview ? "needs-review" : ""}" data-question-id="${escapeHtml(q.id)}">
          <div class="q-editor-head">
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <strong>第 ${idx + 1} 問</strong>
              <span class="pill ${isArranged ? "pill-purple" : "pill-blue"}">${isArranged ? "🎲 ランダム問題" : "📘 教材"}</span>
              ${q.sourceType === "visual_pair" ? `<span class="pill pill-green">✂️ 画像ペア自動生成</span>` : ""}
              ${q.choiceMode === "image" ? `<span class="pill pill-blue">🖼️ 画像4択</span>` : ""}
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
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              <button type="button" class="btn btn-sm q-lock-btn ${q.locked ? "is-locked" : ""}" data-toggle-lock="${idx}" title="ONにするとCIで強制再構築してもこの問題が残ります">
                ${q.locked ? "🔒 再構築保護中" : "🔓 保護なし"}
              </button>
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

          <details style="margin-bottom:10px;" ${q.passage ? "open" : ""}>
            <summary style="cursor:pointer; font-size:0.82rem; font-weight:800; color:#7c2d12;">
              📖 読解本文（抜粋）${q.passage ? `：${escapeHtml(q.passageTitle || "設定あり")}（${q.passage.length}文字）` : "を追加する（国語の長文・段落参照問題用）"}
            </summary>
            <div style="margin-top:8px; padding:10px; border-radius:8px; background:#fffdf7; border:1.5px solid #e7dcc8;">
              <div style="margin-bottom:8px;">
                <label class="field-label">本文の見出し（例: 読解本文・1〜2段落）</label>
                <input type="text" class="input" value="${escapeHtml(q.passageTitle || "")}" placeholder="読解本文（抜粋）" data-q="${idx}" data-field="passageTitle">
              </div>
              <div>
                <label class="field-label">本文抜粋（<code>**傍線部**</code> で赤下線ハイライト、<code>[漢字|かんじ]</code> でふりがな対応）</label>
                <textarea class="textarea" style="min-height:96px; line-height:1.7;" placeholder="この設問を解くのに必要な該当段落・前後文脈を入力" data-q="${idx}" data-field="passage">${escapeHtml(q.passage || "")}</textarea>
              </div>
            </div>
          </details>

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
      // Automatically mark manually edited non-visual_pair questions as protected from CI overwrite
      if (q.sourceType !== "visual_pair" && !q.locked) {
        q.locked = true;
        const lockBtn = container.querySelector(`[data-toggle-lock="${idx}"]`);
        if (lockBtn) {
          lockBtn.classList.add("is-locked");
          lockBtn.textContent = "🔒 再構築保護中";
        }
      }
      if (input.dataset.choice !== undefined) {
        q.choices[Number(input.dataset.choice)] = input.value;
        return;
      }
      const field = input.dataset.field;
      if (field === "answerIndex") {
        q.answerIndex = Number(input.value);
      } else if (field === "unorderedBlanks") {
        q.unorderedBlanks = Boolean(input.checked);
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

    input.addEventListener(
      input.tagName === "SELECT" || input.type === "radio" || input.type === "checkbox" ? "change" : "input",
      handler
    );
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

  container.querySelectorAll("[data-toggle-lock]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const q = state.unit.questions[Number(btn.dataset.toggleLock)];
      if (!q) return;
      q.locked = !q.locked;
      renderQuestionsEditor();
      showToast(
        q.locked ? "🔒 この問題をCI再構築からの上書き保護ONにしました" : "🔓 上書き保護を解除しました",
        "info"
      );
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

  container.querySelectorAll("[data-restore-removed-img]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const q = state.unit.questions[Number(btn.dataset.restoreRemovedImg)];
      if (!q || !q.removedImage) return;
      q.image = q.removedImage;
      q.imageCaption = q.removedImageCaption || "資料の図（タップで拡大）";
      delete q.removedImage;
      delete q.removedImageCaption;
      q.needsReview = false;
      q.reviewNote = "";
      q.locked = true;
      renderQuestionsEditor();
      showToast("↩️ 外された図版を戻し、再構築保護🔒をONにしました！「変更を非公開GitHubへ保存」で確定してください。", "success");
    });
  });

  container.querySelectorAll("[data-crop-q-img]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openQuestionCropModal(Number(btn.dataset.cropQImg));
    });
  });

  container.querySelectorAll("[data-remove-img]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const q = state.unit.questions[Number(btn.dataset.removeImg)];
      if (!q) return;
      q.image = null;
      q.imageCaption = "";
      q.locked = true;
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
    locked: true,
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
// Question Diagram Crop Modal (Any Question)
// ==========================================

function buildNaturalCropDataUrl(img, rect, maxEdge = 1100) {
  const sx = Math.max(0, Math.round(rect.x));
  const sy = Math.max(0, Math.round(rect.y));
  const sw = Math.max(4, Math.min(img.naturalWidth - sx, Math.round(rect.w)));
  const sh = Math.max(4, Math.min(img.naturalHeight - sy, Math.round(rect.h)));
  const scale = Math.min(1, maxEdge / Math.max(sw, sh));
  const dw = Math.max(4, Math.round(sw * scale));
  const dh = Math.max(4, Math.round(sh * scale));
  const out = document.createElement("canvas");
  out.width = dw;
  out.height = dh;
  const ctx = out.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, dw, dh);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);
  return out.toDataURL("image/png");
}

function hitTestRectWithCanvas(canvas, rect, pt) {
  if (!rect || rect.w < 4 || rect.h < 4) return "draw";
  const pxPerCss = getCanvasPxPerCss(canvas);
  const hitR = 13 * pxPerCss;
  for (const h of getCropHandlePoints(rect)) {
    if (Math.abs(pt.x - h.x) <= hitR && Math.abs(pt.y - h.y) <= hitR) return h.id;
  }
  if (pt.x >= rect.x && pt.x <= rect.x + rect.w && pt.y >= rect.y && pt.y <= rect.y + rect.h) {
    return "move";
  }
  return "draw";
}

function redrawQcropCanvas() {
  const canvas = $("qcrop-canvas");
  const img = state.qcrop.pageImg;
  if (!canvas || !img) return;
  const ctx = canvas.getContext("2d");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const baseW = Math.min(img.naturalWidth, 680);
  const displayW = Math.round(baseW * state.qcrop.zoom);
  canvas.style.width = `${displayW}px`;
  canvas.style.height = "auto";
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0);

  if (state.qcrop.rect) {
    const r = state.qcrop.rect;
    const pxPerCss = canvas.width / Math.max(1, displayW);
    ctx.save();
    ctx.fillStyle = "rgba(15, 23, 42, 0.28)";
    ctx.fillRect(0, 0, canvas.width, r.y);
    ctx.fillRect(0, r.y + r.h, canvas.width, canvas.height - (r.y + r.h));
    ctx.fillRect(0, r.y, r.x, r.h);
    ctx.fillRect(r.x + r.w, r.y, canvas.width - (r.x + r.w), r.h);
    ctx.strokeStyle = "#16a34a";
    ctx.lineWidth = Math.max(2, 2.2 * pxPerCss);
    ctx.strokeRect(r.x, r.y, r.w, r.h);
    if (r.w >= 8 && r.h >= 8) {
      const hs = Math.max(8, 9 * pxPerCss);
      ctx.fillStyle = "#ffffff";
      ctx.strokeStyle = "#15803d";
      ctx.lineWidth = Math.max(1.5, 2 * pxPerCss);
      for (const h of getCropHandlePoints(r)) {
        ctx.fillRect(h.x - hs / 2, h.y - hs / 2, hs, hs);
        ctx.strokeRect(h.x - hs / 2, h.y - hs / 2, hs, hs);
      }
    }
    ctx.restore();
  }
}

function updateQcropPreviewUi(dataUrl) {
  const imgEl = $("qcrop-preview");
  const emptyEl = $("qcrop-preview-empty");
  const applyBtn = $("btn-qcrop-apply");
  if (dataUrl) {
    imgEl.src = dataUrl;
    imgEl.classList.remove("hidden");
    emptyEl.classList.add("hidden");
    applyBtn.disabled = false;
  } else {
    imgEl.src = "";
    imgEl.classList.add("hidden");
    emptyEl.classList.remove("hidden");
    applyBtn.disabled = true;
  }
}

function scheduleQcropLivePreview() {
  if (state.qcrop.previewRaf) return;
  state.qcrop.previewRaf = requestAnimationFrame(() => {
    state.qcrop.previewRaf = null;
    const r = state.qcrop.rect;
    if (r && r.w >= 8 && r.h >= 8 && state.qcrop.pageImg) {
      updateQcropPreviewUi(buildNaturalCropDataUrl(state.qcrop.pageImg, r, 480));
    } else {
      updateQcropPreviewUi(null);
    }
  });
}

async function loadQcropPage(pageIdx) {
  const pages = state.qcrop.pages || [];
  if (!pages[pageIdx]) return;
  state.qcrop.pageIndex = pageIdx;
  state.qcrop.rect = null;
  updateQcropPreviewUi(null);
  document.querySelectorAll("[data-qcrop-page]").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.qcropPage) === pageIdx);
  });
  const meta = pages[pageIdx];
  let dataUrl = state.imagePreviewCache.get(meta.image);
  if (!dataUrl && state.store) {
    $("qcrop-empty").classList.remove("hidden");
    $("qcrop-empty").textContent = `p.${meta.page || pageIdx + 1} を読み込み中...`;
    $("qcrop-canvas").classList.add("hidden");
    dataUrl = await state.store.readAssetDataUrl(meta.image).catch(() => null);
    if (dataUrl) state.imagePreviewCache.set(meta.image, dataUrl);
  }
  if (!dataUrl) {
    $("qcrop-empty").classList.remove("hidden");
    $("qcrop-empty").textContent = "ページ画像を読み込めませんでした。";
    $("qcrop-canvas").classList.add("hidden");
    return;
  }
  await new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      state.qcrop.pageImg = img;
      $("qcrop-empty").classList.add("hidden");
      $("qcrop-canvas").classList.remove("hidden");
      redrawQcropCanvas();
      resolve();
    };
    img.onerror = () => resolve();
    img.src = dataUrl;
  });
}

async function openQuestionCropModal(qIdx) {
  if (!state.unit || !state.unit.questions[qIdx]) return;
  const q = state.unit.questions[qIdx];
  state.qcrop.targetQIdx = qIdx;
  state.qcrop.rect = null;
  state.qcrop.zoom = 1;
  state.qcrop.pageImg = null;
  $("qcrop-zoom-range").value = "100";
  $("btn-qcrop-zoom-reset").textContent = "100%";
  $("qcrop-modal-title").textContent = `✂️ 第 ${qIdx + 1} 問に教材ページから図版を切り抜いて添付`;
  $("qcrop-caption-input").value = q.imageCaption || q.removedImageCaption || "資料の図（タップで拡大）";
  updateQcropPreviewUi(null);
  $("qcrop-modal").classList.remove("hidden");

  // Load pages list from seed (reusing state.seed if already loaded for this unit)
  let pages = state.seed && state.seedUnitId === state.unit.id ? state.seed.pages || [] : [];
  if (pages.length === 0 && state.store) {
    $("qcrop-empty").classList.remove("hidden");
    $("qcrop-empty").textContent = "教材ページ一覧を読み込み中...";
    $("qcrop-canvas").classList.add("hidden");
    const { data } = await state.store.readSeed(state.unit.id).catch(() => ({ data: null }));
    if (data && Array.isArray(data.pages)) pages = data.pages;
  }
  state.qcrop.pages = pages;

  const tabsEl = $("qcrop-page-tabs");
  if (pages.length === 0) {
    tabsEl.innerHTML = "";
    $("qcrop-empty").classList.remove("hidden");
    $("qcrop-empty").textContent = "この単元の教材ページ画像がまだ生成されていません。先に「Drive同期」で v3.0 以降を実行してください。";
    $("qcrop-canvas").classList.add("hidden");
    return;
  }
  tabsEl.innerHTML = pages
    .map(
      (p, idx) =>
        `<button type="button" class="btn btn-sm seed-page-btn ${idx === 0 ? "active" : ""}" data-qcrop-page="${idx}">p.${p.page || idx + 1}</button>`
    )
    .join("");
  tabsEl.querySelectorAll("[data-qcrop-page]").forEach((btn) => {
    btn.addEventListener("click", () => loadQcropPage(Number(btn.dataset.qcropPage)));
  });
  await loadQcropPage(0);
}

// ==========================================
// Git Commit History Restore (Time Machine)
// ==========================================

async function openFileHistoryModal(kind) {
  if (!state.store || !state.unit) {
    showToast("先に非公開GitHubへ接続して単元を選択してください。", "error");
    return;
  }
  const isSeed = kind === "seed";
  const path = isSeed ? `seeds/${state.unit.id}.json` : `units/${state.unit.id}.json`;
  $("history-modal-title").textContent = isSeed
    ? `🕘 「${state.unit.title}」の種データ履歴（${path}）`
    : `🕘 「${state.unit.title}」の問題データ履歴（${path}）`;
  $("history-modal-list").innerHTML = `<div style="font-size:0.86rem; color:var(--text-muted); padding:12px 0;">⏳ GitHubから履歴を取得中...</div>`;
  $("history-modal").classList.remove("hidden");

  try {
    const commits = await state.store.listFileHistory(path, 15);
    if (commits.length === 0) {
      $("history-modal-list").innerHTML = `<div style="font-size:0.86rem; color:var(--text-muted); padding:12px 0;">このファイルの保存履歴はまだありません。</div>`;
      return;
    }
    $("history-modal-list").innerHTML = commits
      .map(
        (c, idx) => `
        <div class="history-row">
          <div style="min-width:0; flex:1;">
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:2px;">
              <strong>${escapeHtml(formatShortTime(c.date))}</strong>
              <span class="pill">${escapeHtml(c.shortSha)}</span>
              ${idx === 0 ? `<span class="pill pill-green">最新</span>` : ""}
            </div>
            <div style="font-size:0.82rem; color:var(--text-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
              ${escapeHtml(c.message || "(コミットメッセージなし)")}
            </div>
          </div>
          <button type="button" class="btn btn-sm btn-blue" data-restore-sha="${escapeHtml(c.sha)}">
            この時点を復元
          </button>
        </div>
      `
      )
      .join("");

    $("history-modal-list").querySelectorAll("[data-restore-sha]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const sha = btn.dataset.restoreSha;
        btn.disabled = true;
        btn.textContent = "復元中...";
        try {
          const snapshot = await state.store.readJsonFileAtRef(path, sha);
          if (isSeed) {
            state.seed = {
              ...createEmptySeed(state.unit),
              ...snapshot,
              pages: Array.isArray(snapshot.pages) ? snapshot.pages : state.seed?.pages || [],
              visualPairs: Array.isArray(snapshot.visualPairs) ? snapshot.visualPairs : [],
              exercises: Array.isArray(snapshot.exercises) ? snapshot.exercises : [],
              facts: Array.isArray(snapshot.facts) ? snapshot.facts : []
            };
            state.pendingSeedImages = {};
            renderSeedPanel();
            // Preload restored visualPair thumbnails
            await Promise.all(
              state.seed.visualPairs.map(async (vp) => {
                if (!vp.image || state.imagePreviewCache.has(vp.image)) return;
                const url = await state.store.readAssetDataUrl(vp.image).catch(() => null);
                if (url) state.imagePreviewCache.set(vp.image, url);
              })
            );
            renderSeedVisualPairsList();
            $("history-modal").classList.add("hidden");
            showToast(
              `🕘 過去の種データ（${sha.slice(0, 7)}）を読み込みました！内容を確認して「種だけ保存」または「即時反映」で確定してください。`,
              "success"
            );
          } else {
            const restoredUnit = validateUnitData(snapshot);
            state.unit = restoredUnit;
            renderEditorPanel();
            $("history-modal").classList.add("hidden");
            showToast(
              `🕘 過去の問題データ（${sha.slice(0, 7)}）を読み込みました！内容を確認して「変更を非公開GitHubへ保存」で確定してください。`,
              "success"
            );
          }
        } catch (err) {
          console.error(err);
          showToast(`履歴の復元に失敗しました: ${err.message}`, "error");
          btn.disabled = false;
          btn.textContent = "この時点を復元";
        }
      });
    });
  } catch (err) {
    $("history-modal-list").innerHTML = `<div style="font-size:0.86rem; color:var(--red-text); padding:12px 0;">履歴の取得に失敗しました: ${escapeHtml(err.message)}</div>`;
  }
}

// ==========================================
// Zero-Impact Test Play Engine (No Progress Saved)
// ==========================================

const tpState = {
  active: false,
  unit: null,
  mode: "ordered", // "ordered" | "random" | "karuta"
  showRuby: true,
  verticalPassage: false,
  entries: [],
  index: 0,
  phase: "answering", // "answering" | "feedback" | "summary"
  currentAnswer: null,
  activeBlankIndex: 0,
  checkedResults: new Map(), // entryIdx -> boolean
  karuta: null,
  karutaTimer: null,
  karutaRefillTimer: null,
  karutaRevealTimers: []
};

const TP_KARUTA_REVEAL_MS = 700;

function clearTestPlayKarutaTimer() {
  if (tpState.karutaTimer) {
    clearInterval(tpState.karutaTimer);
    tpState.karutaTimer = null;
  }
  if (tpState.karutaRefillTimer) {
    clearTimeout(tpState.karutaRefillTimer);
    tpState.karutaRefillTimer = null;
  }
  if (Array.isArray(tpState.karutaRevealTimers)) {
    tpState.karutaRevealTimers.forEach((id) => clearTimeout(id));
    tpState.karutaRevealTimers = [];
  }
}

async function resolveTestPlayImage(path) {
  if (!path) return null;
  if (path.startsWith("data:") || path.startsWith("http")) return path;
  if (state.imagePreviewCache.has(path)) return state.imagePreviewCache.get(path);
  if (!state.store) return null;
  const url = await state.store.readAssetDataUrl(path).catch(() => null);
  if (url) state.imagePreviewCache.set(path, url);
  return url;
}

function formatTestPlayPassageHtml(text) {
  const raw = String(text || "");
  const parts = raw.split(/(\*\*[^*]+\*\*)/g);
  return parts
    .map((part) => {
      if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
        const inner = part.slice(2, -2);
        return `<span class="tp-passage-highlight">${renderRubyText(inner, tpState.showRuby)}</span>`;
      }
      return renderRubyText(part, tpState.showRuby);
    })
    .join("");
}

function getTestPlayFormattedAnswer(q) {
  if (q.type === "choice") {
    return renderRubyText(q.choices?.[q.answerIndex] || "", tpState.showRuby);
  }
  if (q.type === "fill_tiles") {
    return (q.blanks || [])
      .map((b, i) => `[${i + 1}] ${renderRubyText(b, tpState.showRuby)}`)
      .join(" / ");
  }
  if (q.type === "order") {
    return (q.items || []).map((it) => renderRubyText(it, tpState.showRuby)).join(" → ");
  }
  return "";
}

function buildTestPlayEntry(q, origIdx) {
  let displayChoices = null;
  let displayTiles = null;
  if (q.type === "choice") {
    const imgs = Array.isArray(q.choiceImages) ? q.choiceImages : [];
    displayChoices = shuffleArray(
      (q.choices || []).map((label, idx) => ({
        label,
        image: imgs[idx] || null,
        origIndex: idx
      }))
    );
  } else if (q.type === "fill_tiles") {
    const pool = [...(q.blanks || []), ...(q.distractors || [])];
    displayTiles = shuffleArray(pool.map((label, idx) => ({ id: `tp_t${idx}`, label })));
  } else if (q.type === "order") {
    displayTiles = shuffleArray((q.items || []).map((label, idx) => ({ id: `tp_o${idx}`, label })));
    if ((q.items || []).length >= 2 && displayTiles.every((t, i) => t.label === q.items[i])) {
      [displayTiles[0], displayTiles[1]] = [displayTiles[1], displayTiles[0]];
    }
  }
  return {
    origIdx,
    question: q,
    displayChoices,
    displayTiles
  };
}

function openTestPlay(initialMode = "ordered") {
  if (!state.unit) {
    showToast("先に左のツリーから単元を選択してください。", "error");
    return;
  }
  if (state.activeTab === "editor") {
    readUnitMetaFromForm();
  }
  const questions = Array.isArray(state.unit.questions) ? state.unit.questions : [];
  if (questions.length === 0) {
    showToast("この単元にはテストプレイできる問題がありません。", "error");
    return;
  }

  clearTestPlayKarutaTimer();
  tpState.active = true;
  tpState.unit = structuredClone(state.unit);
  tpState.verticalPassage = false;

  const pairs = extractVisualPairsFromUnit(tpState.unit);
  const karutaBtn = $("btn-tp-mode-karuta");
  karutaBtn.classList.toggle("hidden", pairs.length < 4);
  if (pairs.length >= 4) {
    karutaBtn.textContent = `🃏 カルタ（${pairs.length}ペア）`;
  }

  $("tp-unit-title").textContent = tpState.unit.title || tpState.unit.id;
  $("btn-tp-ruby").textContent = `ルビ: ${tpState.showRuby ? "ON" : "OFF"}`;
  $("testplay-overlay").classList.remove("hidden");

  const startMode = initialMode === "karuta" && pairs.length >= 4 ? "karuta" : initialMode === "random" ? "random" : "ordered";
  startTestPlayMode(startMode);
}

function closeTestPlay() {
  clearTestPlayKarutaTimer();
  tpState.active = false;
  tpState.karuta = null;
  $("tp-lightbox").classList.add("hidden");
  $("testplay-overlay").classList.add("hidden");
}

function updateTestPlayModeButtons() {
  document.querySelectorAll("[data-tp-mode]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tpMode === tpState.mode);
  });
}

function updateTestPlayNavBar() {
  const navBar = $("tp-nav-bar");
  const isKaruta = tpState.mode === "karuta";
  navBar.classList.toggle("hidden", isKaruta);
  if (isKaruta) return;

  const total = tpState.entries.length;
  const select = $("tp-jump-select");
  if (select.options.length !== total) {
    select.innerHTML = tpState.entries
      .map((entry, i) => {
        const q = entry.question;
        const tag = q.origin === "arranged" ? "🎲" : "📘";
        const snippet = stripRubyMarkup(q.prompt || "").replace(/\s+/g, " ").slice(0, 18);
        return `<option value="${i}">第${i + 1}問 / ${total} (${tag} ${escapeHtml(snippet)}${snippet.length >= 18 ? "…" : ""})</option>`;
      })
      .join("");
  }
  select.value = String(Math.min(tpState.index, Math.max(0, total - 1)));
  $("btn-tp-prev").disabled = tpState.index <= 0;
  $("btn-tp-next").disabled = tpState.index >= total - 1;

  const checkedCount = tpState.checkedResults.size;
  let correctCount = 0;
  for (const ok of tpState.checkedResults.values()) {
    if (ok) correctCount += 1;
  }
  $("tp-score-summary").textContent = `確認済み ${checkedCount}/${total}・正解 ${correctCount}`;
}

function startTestPlayMode(mode) {
  clearTestPlayKarutaTimer();
  tpState.mode = mode;
  tpState.karuta = null;
  updateTestPlayModeButtons();

  if (mode === "karuta") {
    $("tp-footer").classList.add("hidden");
    updateTestPlayNavBar();
    startTestPlayKaruta();
    return;
  }

  const baseEntries = (tpState.unit.questions || []).map((q, idx) => buildTestPlayEntry(q, idx));
  tpState.entries = mode === "random" ? shuffleArray(baseEntries) : baseEntries;
  tpState.index = 0;
  tpState.phase = "answering";
  tpState.checkedResults = new Map();

  $("tp-jump-select").innerHTML = "";
  $("tp-footer").classList.remove("hidden");
  renderTestPlayQuestion();
}

function jumpToTestPlayIndex(nextIndex) {
  if (tpState.mode === "karuta") return;
  const maxIdx = tpState.entries.length - 1;
  if (nextIndex < 0 || nextIndex > maxIdx) return;
  tpState.index = nextIndex;
  tpState.phase = "answering";
  $("tp-footer").classList.remove("hidden");
  renderTestPlayQuestion();
}

function isTestPlayReadyToCheck(q) {
  if (q.type === "choice") return tpState.currentAnswer !== null;
  if (q.type === "fill_tiles") {
    return Array.isArray(tpState.currentAnswer) && tpState.currentAnswer.every((v) => v !== null);
  }
  if (q.type === "order") {
    return Array.isArray(tpState.currentAnswer) && tpState.currentAnswer.length === (q.items || []).length;
  }
  return false;
}

function syncTestPlayActionButton() {
  const entry = tpState.entries[tpState.index];
  if (!entry || tpState.phase !== "answering") return;
  $("btn-tp-action").disabled = !isTestPlayReadyToCheck(entry.question);
}

async function renderTestPlayQuestion() {
  if (!tpState.active || tpState.mode === "karuta") return;
  const entry = tpState.entries[tpState.index];
  if (!entry) return;
  const q = entry.question;
  tpState.phase = "answering";

  if (q.type === "choice") {
    tpState.currentAnswer = null;
  } else if (q.type === "fill_tiles") {
    tpState.currentAnswer = Array((q.blanks || []).length).fill(null);
    tpState.activeBlankIndex = 0;
  } else if (q.type === "order") {
    tpState.currentAnswer = [];
  }

  updateTestPlayNavBar();

  const footer = $("tp-footer");
  footer.className = "tp-footer";
  $("tp-feedback").innerHTML = `<span style="color:var(--text-muted); font-size:0.84rem;">回答を選んで「こたえあわせ」を押してください（記録には残りません）</span>`;
  const actionBtn = $("btn-tp-action");
  actionBtn.textContent = "こたえあわせ";
  actionBtn.className = "btn btn-primary btn-lg";
  actionBtn.disabled = true;

  const imgSrc = q.image ? await resolveTestPlayImage(q.image) : null;
  let resolvedChoiceImages = null;
  if (q.type === "choice" && Array.isArray(entry.displayChoices) && entry.displayChoices.some((c) => Boolean(c.image))) {
    resolvedChoiceImages = await Promise.all(
      entry.displayChoices.map((c) => (c.image ? resolveTestPlayImage(c.image) : Promise.resolve(null)))
    );
  }
  // Guard against mode switch or close during async image load
  if (!tpState.active || tpState.mode === "karuta" || tpState.entries[tpState.index] !== entry) return;

  const typeLabel =
    q.type === "choice"
      ? q.choiceMode === "image"
        ? "画像4択クイズ"
        : "4択クイズ"
      : q.type === "fill_tiles"
        ? "語群タップ穴うめ"
        : "ならべかえ";

  const hasPassage = Boolean(q.passage && String(q.passage).trim());
  const hasMedia = Boolean(imgSrc || hasPassage);

  const passageHtml = hasPassage
    ? `
      <div class="tp-passage-card">
        <div class="tp-passage-head">
          <span>📖 ${escapeHtml(q.passageTitle || "読解本文（抜粋）")}</span>
          <button type="button" class="btn btn-sm" id="tp-toggle-passage-dir">
            ${tpState.verticalPassage ? "横書きにする" : "縦書きにする"}
          </button>
        </div>
        <div class="tp-passage-body ${tpState.verticalPassage ? "vertical" : ""}" id="tp-passage-body">
          ${formatTestPlayPassageHtml(q.passage)}
        </div>
      </div>
    `
    : "";

  const imageHtml = imgSrc
    ? `
      <div class="tp-image-card" id="tp-image-card" title="タップで拡大">
        <img src="${imgSrc}" alt="問題の図">
        <div style="font-size:0.8rem; color:var(--text-muted); margin-top:6px;">🔍 ${escapeHtml(q.imageCaption || "タップすると大きく見られます")}</div>
      </div>
    `
    : "";

  const stage = $("tp-stage");
  stage.innerHTML = `
    <div class="tp-q-layout ${hasMedia ? "has-media" : ""}">
      ${hasMedia ? `<div class="tp-media-col">${passageHtml}${imageHtml}</div>` : ""}
      <div>
        <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:4px;">
          <span class="pill pill-blue">${typeLabel}</span>
          ${isFillQuestionUnordered(q) ? `<span class="pill pill-green">🔀 順不同OK</span>` : ""}
          ${q.origin === "arranged" ? `<span class="pill pill-purple">🎲 ランダム問題</span>` : `<span class="pill">📘 教材</span>`}
          ${q.tag ? `<span class="pill">${escapeHtml(q.tag)}</span>` : ""}
          ${q.needsReview ? `<span class="pill pill-orange">⚠️ 要確認</span>` : ""}
          <span style="font-size:0.78rem; color:var(--text-muted); margin-left:auto;">ID: ${escapeHtml(q.id || "")}</span>
        </div>
        <div class="tp-prompt" id="tp-prompt"></div>
        <div id="tp-interaction"></div>
      </div>
    </div>
  `;

  if (imgSrc) {
    $("tp-image-card").addEventListener("click", () => {
      $("tp-lightbox-img").src = imgSrc;
      $("tp-lightbox").classList.remove("hidden");
    });
  }
  const dirBtn = $("tp-toggle-passage-dir");
  if (dirBtn) {
    dirBtn.addEventListener("click", () => {
      tpState.verticalPassage = !tpState.verticalPassage;
      const body = $("tp-passage-body");
      if (body) body.classList.toggle("vertical", tpState.verticalPassage);
      dirBtn.textContent = tpState.verticalPassage ? "横書きにする" : "縦書きにする";
    });
  }

  if (q.type === "choice") {
    $("tp-prompt").innerHTML = renderRubyText(q.prompt, tpState.showRuby);
    renderTestPlayChoiceUI(entry, resolvedChoiceImages);
  } else if (q.type === "fill_tiles") {
    renderTestPlayFillUI(entry);
  } else if (q.type === "order") {
    $("tp-prompt").innerHTML = renderRubyText(q.prompt, tpState.showRuby);
    renderTestPlayOrderUI(entry);
  }
}

function renderTestPlayChoiceUI(entry, resolvedChoiceImages) {
  const q = entry.question;
  const letters = ["A", "B", "C", "D", "E", "F"];
  const isImageGrid =
    q.choiceMode === "image" && Array.isArray(resolvedChoiceImages) && resolvedChoiceImages.some(Boolean);
  const host = $("tp-interaction");

  host.innerHTML = `
    <div class="tp-choices ${isImageGrid ? "images-grid" : ""}" id="tp-choices-wrap">
      ${entry.displayChoices
        .map((ch, i) => {
          const cImg = resolvedChoiceImages?.[i];
          if (isImageGrid && cImg) {
            return `
              <button type="button" class="tp-choice-btn is-img" data-orig-index="${ch.origIndex}">
                <span class="pill" style="position:absolute; top:8px; left:8px;">${letters[i] || i + 1}</span>
                <img src="${cImg}" alt="選択肢${letters[i] || i + 1}">
                <span class="tp-choice-reveal">${renderRubyText(ch.label, tpState.showRuby)}</span>
              </button>
            `;
          }
          return `
            <button type="button" class="tp-choice-btn" data-orig-index="${ch.origIndex}">
              <span class="pill">${letters[i] || i + 1}</span>
              <span>${renderRubyText(ch.label, tpState.showRuby)}</span>
            </button>
          `;
        })
        .join("")}
    </div>
  `;

  host.querySelectorAll(".tp-choice-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (tpState.phase !== "answering") return;
      sound.tap();
      tpState.currentAnswer = Number(btn.dataset.origIndex);
      host.querySelectorAll(".tp-choice-btn").forEach((b) => b.classList.remove("selected"));
      btn.classList.add("selected");
      syncTestPlayActionButton();
    });
  });
}

function renderTestPlayFillUI(entry) {
  const q = entry.question;
  const promptEl = $("tp-prompt");
  const host = $("tp-interaction");

  const renderPromptWithBlanks = () => {
    const raw = String(q.prompt || "");
    const parts = raw.split(/(\[\s*\d+\s*\])/g);
    let fallbackBlank = 0;
    promptEl.innerHTML = parts
      .map((part) => {
        const m = part.match(/^\[\s*(\d+)\s*\]$/);
        if (!m) return renderRubyText(part, tpState.showRuby);
        const blankIdx = Math.max(0, Math.min((q.blanks || []).length - 1, Number(m[1]) - 1));
        fallbackBlank += 1;
        const val = tpState.currentAnswer[blankIdx];
        const active = tpState.activeBlankIndex === blankIdx;
        return `<button type="button" class="tp-blank-slot ${val ? "filled" : ""} ${active ? "active" : ""}" data-blank-idx="${blankIdx}">${
          val ? renderRubyText(val, tpState.showRuby) : `（ ${blankIdx + 1} ）`
        }</button>`;
      })
      .join("");
    if (fallbackBlank === 0 && (q.blanks || []).length > 0) {
      promptEl.innerHTML +=
        `<div style="margin-top:8px;">` +
        q.blanks
          .map((_, idx) => {
            const val = tpState.currentAnswer[idx];
            const active = tpState.activeBlankIndex === idx;
            return `<button type="button" class="tp-blank-slot ${val ? "filled" : ""} ${active ? "active" : ""}" data-blank-idx="${idx}">${
              val ? renderRubyText(val, tpState.showRuby) : `（ ${idx + 1} ）`
            }</button>`;
          })
          .join("") +
        `</div>`;
    }

    promptEl.querySelectorAll(".tp-blank-slot").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (tpState.phase !== "answering") return;
        sound.tap();
        const idx = Number(btn.dataset.blankIdx);
        if (tpState.currentAnswer[idx] !== null) {
          tpState.currentAnswer[idx] = null;
        }
        tpState.activeBlankIndex = idx;
        renderPromptWithBlanks();
        renderTiles();
        syncTestPlayActionButton();
      });
    });
  };

  const renderTiles = () => {
    const usedCounts = {};
    tpState.currentAnswer.forEach((v) => {
      if (v !== null) usedCounts[v] = (usedCounts[v] || 0) + 1;
    });
    const consumed = {};
    host.innerHTML = `
      <div class="tp-tile-bank">
        ${entry.displayTiles
          .map((t) => {
            consumed[t.label] = (consumed[t.label] || 0) + 1;
            const isUsed = consumed[t.label] <= (usedCounts[t.label] || 0);
            return `<button type="button" class="tp-word-tile ${isUsed ? "used" : ""}" data-tile-label="${escapeHtml(t.label)}">${renderRubyText(t.label, tpState.showRuby)}</button>`;
          })
          .join("")}
      </div>
    `;
    host.querySelectorAll(".tp-word-tile").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (tpState.phase !== "answering") return;
        sound.tap();
        const label = btn.dataset.tileLabel;
        let targetIdx = tpState.activeBlankIndex;
        if (targetIdx < 0 || targetIdx >= tpState.currentAnswer.length || tpState.currentAnswer[targetIdx] !== null) {
          targetIdx = tpState.currentAnswer.findIndex((v) => v === null);
        }
        if (targetIdx === -1) return;
        tpState.currentAnswer[targetIdx] = label;
        const nextEmpty = tpState.currentAnswer.findIndex((v) => v === null);
        tpState.activeBlankIndex = nextEmpty === -1 ? targetIdx : nextEmpty;
        renderPromptWithBlanks();
        renderTiles();
        syncTestPlayActionButton();
      });
    });
  };

  renderPromptWithBlanks();
  renderTiles();
}

function renderTestPlayOrderUI(entry) {
  const host = $("tp-interaction");
  const rerender = () => {
    const usedIds = new Set(tpState.currentAnswer.map((t) => t.id));
    host.innerHTML = `
      <div class="tp-order-box">
        ${
          tpState.currentAnswer.length === 0
            ? `<div style="font-size:0.86rem; color:var(--text-muted); padding:10px; text-align:center;">下のカードをタップして正しい順番に並べてください</div>`
            : tpState.currentAnswer
                .map(
                  (t, i) => `
                  <button type="button" class="tp-word-tile" data-remove-order="${i}" style="text-align:left;">
                    <strong>${i + 1}.</strong> ${renderRubyText(t.label, tpState.showRuby)}
                  </button>
                `
                )
                .join("")
        }
      </div>
      <div class="tp-tile-bank">
        ${entry.displayTiles
          .map(
            (t) => `
            <button type="button" class="tp-word-tile ${usedIds.has(t.id) ? "used" : ""}" data-add-order="${escapeHtml(t.id)}">
              ${renderRubyText(t.label, tpState.showRuby)}
            </button>
          `
          )
          .join("")}
      </div>
    `;
    host.querySelectorAll("[data-remove-order]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (tpState.phase !== "answering") return;
        sound.tap();
        tpState.currentAnswer.splice(Number(btn.dataset.removeOrder), 1);
        rerender();
        syncTestPlayActionButton();
      });
    });
    host.querySelectorAll("[data-add-order]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (tpState.phase !== "answering") return;
        sound.tap();
        const tile = entry.displayTiles.find((t) => t.id === btn.dataset.addOrder);
        if (!tile) return;
        tpState.currentAnswer.push(tile);
        rerender();
        syncTestPlayActionButton();
      });
    });
  };
  rerender();
}

function handleTestPlayAction() {
  if (!tpState.active || tpState.mode === "karuta") return;
  const entry = tpState.entries[tpState.index];
  if (!entry) return;
  const q = entry.question;

  if (tpState.phase === "answering") {
    const payload = q.type === "order" ? tpState.currentAnswer.map((t) => t.label) : tpState.currentAnswer;
    const isCorrect = evaluateAnswer(q, payload);
    tpState.phase = "feedback";
    tpState.checkedResults.set(tpState.index, isCorrect);
    updateTestPlayNavBar();

    if (q.type === "choice") {
      const wrap = $("tp-choices-wrap");
      if (wrap) wrap.classList.add("revealed");
      document.querySelectorAll("#tp-stage .tp-choice-btn").forEach((btn) => {
        btn.disabled = true;
        const idx = Number(btn.dataset.origIndex);
        if (idx === q.answerIndex) btn.classList.add("correct");
        else if (idx === tpState.currentAnswer && !isCorrect) btn.classList.add("wrong");
      });
    }

    const footer = $("tp-footer");
    const actionBtn = $("btn-tp-action");
    if (isCorrect) {
      sound.correct(1);
      footer.className = "tp-footer correct";
      actionBtn.className = "btn btn-primary btn-lg";
      $("tp-feedback").innerHTML = `
        <div style="color:#166534;">🎉 せいかい！</div>
        ${q.explanation ? `<div style="font-weight:600; font-size:0.86rem; color:#1e293b; margin-top:4px;">${renderRubyText(q.explanation, tpState.showRuby)}</div>` : ""}
      `;
    } else {
      sound.wrong();
      footer.className = "tp-footer wrong";
      actionBtn.className = "btn btn-danger btn-lg";
      $("tp-feedback").innerHTML = `
        <div style="color:#991b1b;">❌ 不正解 — <strong>せいかい：</strong>${getTestPlayFormattedAnswer(q)}</div>
        ${q.explanation ? `<div style="font-weight:600; font-size:0.86rem; color:#475569; margin-top:4px;">${renderRubyText(q.explanation, tpState.showRuby)}</div>` : ""}
      `;
    }
    actionBtn.textContent = tpState.index >= tpState.entries.length - 1 ? "テスト結果を見る" : "つぎの問題へ →";
    actionBtn.disabled = false;
    return;
  }

  if (tpState.phase === "feedback") {
    sound.tap();
    if (tpState.index >= tpState.entries.length - 1) {
      renderTestPlaySummary();
    } else {
      tpState.index += 1;
      renderTestPlayQuestion();
    }
  }
}

function renderTestPlaySummary() {
  tpState.phase = "summary";
  sound.fanfare();
  $("tp-footer").classList.add("hidden");
  const total = tpState.entries.length;
  const checked = tpState.checkedResults.size;
  let correct = 0;
  for (const ok of tpState.checkedResults.values()) {
    if (ok) correct += 1;
  }
  const acc = checked > 0 ? Math.round((correct / checked) * 100) : 0;

  $("tp-stage").innerHTML = `
    <div class="card" style="max-width:560px; margin:20px auto; text-align:center; padding:28px 22px;">
      <div style="font-size:2.4rem; margin-bottom:6px;">🧪</div>
      <h2 style="margin:0 0 6px;">テストプレイ完了！</h2>
      <p style="margin:0 0 16px; color:var(--text-muted); font-size:0.9rem;">
        ${escapeHtml(tpState.unit?.title || "")}（全${total}問）
      </p>
      <div style="display:grid; grid-template-columns:repeat(3,1fr); gap:10px; margin-bottom:18px;">
        <div class="card" style="padding:12px;">
          <div style="font-size:1.35rem; font-weight:900; color:var(--blue-text);">${checked} / ${total}</div>
          <div style="font-size:0.78rem; color:var(--text-muted);">確認した問題</div>
        </div>
        <div class="card" style="padding:12px;">
          <div style="font-size:1.35rem; font-weight:900; color:#16a34a;">${correct}</div>
          <div style="font-size:0.78rem; color:var(--text-muted);">正解数</div>
        </div>
        <div class="card" style="padding:12px;">
          <div style="font-size:1.35rem; font-weight:900; color:#d97706;">${acc}%</div>
          <div style="font-size:0.78rem; color:var(--text-muted);">正解率</div>
        </div>
      </div>
      <div class="pill pill-orange" style="margin-bottom:18px;">※ テストプレイのため、子どもの学習記録（XP・連続日数・SRS）には一切保存されていません</div>
      <div style="display:flex; justify-content:center; gap:10px; flex-wrap:wrap;">
        <button type="button" class="btn btn-primary" id="btn-tp-replay">🔁 もう一度テストする</button>
        <button type="button" class="btn" id="btn-tp-done">✕ テスト終了</button>
      </div>
    </div>
  `;
  $("btn-tp-replay").addEventListener("click", () => startTestPlayMode(tpState.mode));
  $("btn-tp-done").addEventListener("click", closeTestPlay);
}

// --- Test Play Karuta (Zero-Impact Match Madness) ---
async function startTestPlayKaruta() {
  const pairs = extractVisualPairsFromUnit(tpState.unit);
  if (pairs.length < 4) {
    showToast("カルタには図版ペアが4件以上必要です。", "error");
    startTestPlayMode("ordered");
    return;
  }

  $("tp-stage").innerHTML = `<div style="text-align:center; padding:48px 16px; color:var(--text-muted);">⏳ カルタ画像を準備中...</div>`;
  const resolved = await Promise.all(
    pairs.map(async (p) => ({ ...p, imgSrc: await resolveTestPlayImage(p.image) }))
  );
  const usable = resolved.filter((p) => Boolean(p.imgSrc));
  if (!tpState.active || tpState.mode !== "karuta") return;
  if (usable.length < 4) {
    showToast("読み込める図版画像が4件未満のためカルタを開始できません。", "error");
    startTestPlayMode("ordered");
    return;
  }

  const slotCount = Math.min(5, usable.length);
  const deck = shuffleArray(usable);
  const initial = deck.slice(0, slotCount);
  const queue = deck.slice(slotCount);

  const leftSlots = shuffleArray(initial.map((p) => ({ pair: p, state: "idle", popIn: true })));
  const rightSlots = shuffleArray(initial.map((p) => ({ pair: p, state: "idle", popIn: true })));

  tpState.karuta = {
    totalPairs: usable.length,
    queue,
    leftSlots,
    rightSlots,
    pendingLeft: [],
    pendingRight: [],
    selectedLeft: null,
    selectedRight: null,
    matches: 0,
    mistakes: 0,
    combo: 0,
    timeLeft: 60,
    finished: false
  };

  renderTestPlayKarutaBoard();
  clearTestPlayKarutaTimer();
  tpState.karutaTimer = setInterval(() => {
    const k = tpState.karuta;
    if (!k || k.finished) {
      clearTestPlayKarutaTimer();
      return;
    }
    k.timeLeft = Math.max(0, k.timeLeft - 1);
    const timerEl = $("tp-karuta-timer");
    if (timerEl) timerEl.textContent = `⏱️ ${k.timeLeft}秒`;
    if (k.timeLeft <= 0) {
      finishTestPlayKaruta("timeout");
    }
  }, 1000);
}

function refillTestPlayKarutaSlots() {
  if (tpState.karutaRefillTimer) {
    clearTimeout(tpState.karutaRefillTimer);
    tpState.karutaRefillTimer = null;
  }
  const k = tpState.karuta;
  if (!tpState.active || !k || k.finished) return;

  // If another matched pair is mid-flash, wait for it so all empty slots refill together
  if (k.leftSlots.some((s) => s && s.state === "matched")) return;

  const count = Math.min(k.pendingLeft.length, k.pendingRight.length, k.queue.length);
  if (count <= 0) return;

  const shuffledLeft = shuffleArray([...k.pendingLeft]);
  const shuffledRight = shuffleArray([...k.pendingRight]);
  const lIndices = shuffledLeft.slice(0, count);
  const rIndices = shuffledRight.slice(0, count);
  k.pendingLeft = shuffledLeft.slice(count);
  k.pendingRight = shuffledRight.slice(count);

  const newPairs = k.queue.splice(0, count);
  const rightShuffled = shuffleArray([...newPairs]);
  const appearAt = Date.now();
  const spawnedLeft = [];
  const spawnedRight = [];

  for (let i = 0; i < newPairs.length; i += 1) {
    const lObj = { pair: newPairs[i], state: "appearing", popIn: false, appearAt };
    const rObj = { pair: rightShuffled[i], state: "appearing", popIn: false, appearAt };
    k.leftSlots[lIndices[i]] = lObj;
    k.rightSlots[rIndices[i]] = rObj;
    spawnedLeft.push({ idx: lIndices[i], obj: lObj });
    spawnedRight.push({ idx: rIndices[i], obj: rObj });
  }
  renderTestPlayKarutaBoard();

  const tid = setTimeout(() => {
    tpState.karutaRevealTimers = tpState.karutaRevealTimers.filter((id) => id !== tid);
    if (!tpState.active || tpState.karuta !== k || k.finished) return;
    const stage = $("tp-stage");
    for (const { idx, obj } of spawnedLeft) {
      if (k.leftSlots[idx] === obj && obj.state === "appearing") {
        obj.state = "idle";
        const btn = stage?.querySelector(`[data-tp-kl="${idx}"]`);
        if (btn) {
          btn.classList.remove("appearing");
          btn.style.animationDelay = "";
          btn.disabled = false;
        }
      }
    }
    for (const { idx, obj } of spawnedRight) {
      if (k.rightSlots[idx] === obj && obj.state === "appearing") {
        obj.state = "idle";
        const btn = stage?.querySelector(`[data-tp-kr="${idx}"]`);
        if (btn) {
          btn.classList.remove("appearing");
          btn.style.animationDelay = "";
          btn.disabled = false;
        }
      }
    }
  }, TP_KARUTA_REVEAL_MS);
  tpState.karutaRevealTimers.push(tid);
}

function scheduleTestPlayKarutaRefill() {
  if (tpState.karutaRefillTimer) {
    clearTimeout(tpState.karutaRefillTimer);
    tpState.karutaRefillTimer = null;
  }
  const k = tpState.karuta;
  if (!tpState.active || !k || k.finished || k.queue.length === 0) return;

  const emptyCount = Math.min(k.pendingLeft.length, k.pendingRight.length);
  if (emptyCount <= 0) return;
  if (k.leftSlots.some((s) => s && s.state === "matched")) return;

  const activeCount = k.leftSlots.filter(
    (s) => s && (s.state === "idle" || s.state === "appearing")
  ).length;
  if (activeCount === 0) {
    refillTestPlayKarutaSlots();
    return;
  }

  const delayMs = emptyCount >= 3 ? 180 : emptyCount === 2 ? 450 : 2000;
  tpState.karutaRefillTimer = setTimeout(refillTestPlayKarutaSlots, delayMs);
}

function renderTestPlayKarutaBoard() {
  const k = tpState.karuta;
  if (!k) return;
  const remain = k.totalPairs - k.matches;

  $("tp-stage").innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; max-width:720px; margin:0 auto 14px;">
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <span class="pill pill-blue" id="tp-karuta-timer">⏱️ ${k.timeLeft}秒</span>
        <span class="pill pill-green">✅ ${k.matches} / ${k.totalPairs} ペア（のこり ${remain}）</span>
        ${k.combo >= 2 ? `<span class="pill pill-orange">🔥 ${k.combo}連続</span>` : ""}
      </div>
      <button type="button" class="btn btn-sm" id="btn-tp-karuta-restart">🔁 やり直す</button>
    </div>
    <div class="tp-karuta-board">
      <div class="tp-karuta-col">
        ${k.leftSlots
          .map((slot, i) => {
            if (!slot) return `<div class="tp-karuta-card empty-slot">✨</div>`;
            const cls = [
              "tp-karuta-card",
              k.selectedLeft === i ? "selected" : "",
              slot.state === "matched" ? "matched" : "",
              slot.state === "wrong" ? "wrong" : "",
              slot.state === "appearing" ? "appearing" : "",
              slot.popIn ? "pop-in" : ""
            ]
              .filter(Boolean)
              .join(" ");
            const appearStyle =
              slot.state === "appearing" && slot.appearAt
                ? ` style="animation-delay:-${Math.min(TP_KARUTA_REVEAL_MS - 16, Math.max(0, Date.now() - slot.appearAt))}ms"`
                : "";
            return `<button type="button" class="${cls}" data-tp-kl="${i}"${appearStyle} ${slot.state !== "idle" ? "disabled" : ""}><img src="${slot.pair.imgSrc}" alt=""></button>`;
          })
          .join("")}
      </div>
      <div class="tp-karuta-col">
        ${k.rightSlots
          .map((slot, i) => {
            if (!slot) return `<div class="tp-karuta-card empty-slot">✨</div>`;
            const cls = [
              "tp-karuta-card",
              k.selectedRight === i ? "selected" : "",
              slot.state === "matched" ? "matched" : "",
              slot.state === "wrong" ? "wrong" : "",
              slot.state === "appearing" ? "appearing" : "",
              slot.popIn ? "pop-in" : ""
            ]
              .filter(Boolean)
              .join(" ");
            const appearStyle =
              slot.state === "appearing" && slot.appearAt
                ? ` style="animation-delay:-${Math.min(TP_KARUTA_REVEAL_MS - 16, Math.max(0, Date.now() - slot.appearAt))}ms"`
                : "";
            return `<button type="button" class="${cls}" data-tp-kr="${i}"${appearStyle} ${slot.state !== "idle" ? "disabled" : ""}>${renderRubyText(slot.pair.label, tpState.showRuby)}</button>`;
          })
          .join("")}
      </div>
    </div>
  `;

  k.leftSlots.forEach((s) => { if (s) s.popIn = false; });
  k.rightSlots.forEach((s) => { if (s) s.popIn = false; });

  $("btn-tp-karuta-restart").addEventListener("click", () => startTestPlayKaruta());
  $("tp-stage").querySelectorAll("[data-tp-kl]").forEach((btn) => {
    btn.addEventListener("click", () => handleTestPlayKarutaTap("left", Number(btn.dataset.tpKl)));
  });
  $("tp-stage").querySelectorAll("[data-tp-kr]").forEach((btn) => {
    btn.addEventListener("click", () => handleTestPlayKarutaTap("right", Number(btn.dataset.tpKr)));
  });
}

function handleTestPlayKarutaTap(side, idx) {
  const k = tpState.karuta;
  if (!k || k.finished) return;
  const slot = side === "left" ? k.leftSlots[idx] : k.rightSlots[idx];
  if (!slot || slot.state !== "idle") return;

  sound.tap();
  if (side === "left") {
    k.selectedLeft = k.selectedLeft === idx ? null : idx;
  } else {
    k.selectedRight = k.selectedRight === idx ? null : idx;
  }

  if (k.selectedLeft === null || k.selectedRight === null) {
    renderTestPlayKarutaBoard();
    return;
  }

  const li = k.selectedLeft;
  const ri = k.selectedRight;
  const leftSlot = k.leftSlots[li];
  const rightSlot = k.rightSlots[ri];
  k.selectedLeft = null;
  k.selectedRight = null;
  if (!leftSlot || !rightSlot || leftSlot.state !== "idle" || rightSlot.state !== "idle") return;

  if (leftSlot.pair.id === rightSlot.pair.id) {
    k.matches += 1;
    k.combo += 1;
    sound.correct(k.combo);
    leftSlot.state = "matched";
    rightSlot.state = "matched";
    if (tpState.karutaRefillTimer) {
      clearTimeout(tpState.karutaRefillTimer);
      tpState.karutaRefillTimer = null;
    }
    renderTestPlayKarutaBoard();

    setTimeout(() => {
      if (!tpState.active || tpState.karuta !== k || k.finished) return;
      if (k.matches >= k.totalPairs) {
        finishTestPlayKaruta("cleared");
        return;
      }
      k.leftSlots[li] = null;
      k.rightSlots[ri] = null;
      k.pendingLeft.push(li);
      k.pendingRight.push(ri);
      renderTestPlayKarutaBoard();
      scheduleTestPlayKarutaRefill();
    }, 240);
  } else {
    k.mistakes += 1;
    k.combo = 0;
    sound.wrong();
    leftSlot.state = "wrong";
    rightSlot.state = "wrong";
    renderTestPlayKarutaBoard();

    setTimeout(() => {
      if (!tpState.active || tpState.karuta !== k || k.finished) return;
      if (k.leftSlots[li] && k.leftSlots[li].state === "wrong") k.leftSlots[li].state = "idle";
      if (k.rightSlots[ri] && k.rightSlots[ri].state === "wrong") k.rightSlots[ri].state = "idle";
      renderTestPlayKarutaBoard();
    }, 340);
  }
}

function finishTestPlayKaruta(reason) {
  const k = tpState.karuta;
  if (!k || k.finished) return;
  k.finished = true;
  clearTestPlayKarutaTimer();
  sound.fanfare();

  const heading = reason === "cleared" ? "🎉 全ペア達成！" : "⏰ タイムアップ！";
  $("tp-stage").innerHTML = `
    <div class="card" style="max-width:520px; margin:20px auto; text-align:center; padding:26px 20px;">
      <div style="font-size:2.3rem; margin-bottom:6px;">🃏</div>
      <h2 style="margin:0 0 8px;">${heading}</h2>
      <p style="margin:0 0 14px; font-size:0.95rem;">
        マッチ数：<strong>${k.matches} / ${k.totalPairs} ペア</strong> ／ ミス：<strong>${k.mistakes}回</strong> ／ 残り時間：<strong>${k.timeLeft}秒</strong>
      </p>
      <div class="pill pill-orange" style="margin-bottom:18px;">※ テストプレイのため、ベスト記録・XPには一切保存されていません</div>
      <div style="display:flex; justify-content:center; gap:10px; flex-wrap:wrap;">
        <button type="button" class="btn btn-primary" id="btn-tp-karuta-again">🔁 もう1回テスト</button>
        <button type="button" class="btn" id="btn-tp-karuta-close">✕ テスト終了</button>
      </div>
    </div>
  `;
  $("btn-tp-karuta-again").addEventListener("click", () => startTestPlayKaruta());
  $("btn-tp-karuta-close").addEventListener("click", closeTestPlay);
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

  $("btn-toggle-all-tree").addEventListener("click", () => {
    const allKeys = state.lastRenderedTreeKeys;
    if (allKeys.length === 0) return;
    const allCollapsed = allKeys.every((k) => state.collapsedTreeKeys.has(k));
    if (allCollapsed) {
      state.collapsedTreeKeys.clear();
    } else {
      state.collapsedTreeKeys = new Set(allKeys);
    }
    renderSidebarUnits();
  });

  // Zero-impact Test Play bindings
  $("btn-topbar-testplay").addEventListener("click", () => openTestPlay("ordered"));
  $("btn-editor-testplay").addEventListener("click", () => openTestPlay("ordered"));
  $("btn-seed-testplay").addEventListener("click", () => openTestPlay("ordered"));
  $("btn-tp-close").addEventListener("click", closeTestPlay);
  document.querySelectorAll("[data-tp-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!tpState.active) return;
      startTestPlayMode(btn.dataset.tpMode);
    });
  });
  $("btn-tp-ruby").addEventListener("click", () => {
    tpState.showRuby = !tpState.showRuby;
    $("btn-tp-ruby").textContent = `ルビ: ${tpState.showRuby ? "ON" : "OFF"}`;
    if (!tpState.active) return;
    if (tpState.mode === "karuta") {
      renderTestPlayKarutaBoard();
    } else if (tpState.phase !== "summary") {
      renderTestPlayQuestion();
    }
  });
  $("btn-tp-prev").addEventListener("click", () => jumpToTestPlayIndex(tpState.index - 1));
  $("btn-tp-next").addEventListener("click", () => jumpToTestPlayIndex(tpState.index + 1));
  $("tp-jump-select").addEventListener("change", (e) => jumpToTestPlayIndex(Number(e.target.value)));
  $("btn-tp-edit-current").addEventListener("click", () => {
    const entry = tpState.entries[tpState.index];
    const qId = entry?.question?.id;
    closeTestPlay();
    if (!state.unit) return;
    state.originFilter = "all";
    switchTab("editor");
    if (qId) {
      requestAnimationFrame(() => {
        const card = document.querySelector(`.q-editor-card[data-question-id="${CSS.escape(qId)}"]`);
        if (card) {
          card.scrollIntoView({ behavior: "smooth", block: "center" });
          card.classList.add("report-target-flash");
          setTimeout(() => card.classList.remove("report-target-flash"), 2800);
        }
      });
    }
  });
  $("btn-tp-action").addEventListener("click", handleTestPlayAction);
  $("btn-tp-lightbox-close").addEventListener("click", () => $("tp-lightbox").classList.add("hidden"));
  $("tp-lightbox").addEventListener("click", (e) => {
    if (e.target === $("tp-lightbox")) $("tp-lightbox").classList.add("hidden");
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!$("tp-lightbox").classList.contains("hidden")) {
      $("tp-lightbox").classList.add("hidden");
    } else if (tpState.active) {
      closeTestPlay();
    }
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

  // Seed Editor & PowerPoint-style PDF Drag-Cropper bindings
  $("btn-open-unit-seeds").addEventListener("click", () => switchTab("seeds"));
  $("btn-seed-history").addEventListener("click", () => openFileHistoryModal("seed"));
  $("btn-unit-history").addEventListener("click", () => openFileHistoryModal("unit"));
  $("btn-close-history-modal").addEventListener("click", () => $("history-modal").classList.add("hidden"));
  $("history-modal").addEventListener("click", (e) => {
    if (e.target === $("history-modal")) $("history-modal").classList.add("hidden");
  });

  $("btn-seed-save-only").addEventListener("click", () => saveSeedData({ applyVisualPairsToUnit: false }));
  $("btn-seed-save-and-apply").addEventListener("click", () => saveSeedData({ applyVisualPairsToUnit: true }));
  $("btn-seed-add-vp").addEventListener("click", addCurrentCropToVisualPairs);
  $("btn-seed-clear-crop").addEventListener("click", () => {
    state.cropper.rect = null;
    updateCropPreviewUi(null);
    redrawSeedCropCanvas();
  });
  ["seed-vp-label", "seed-vp-hint"].forEach((id) => {
    $(id).addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        addCurrentCropToVisualPairs();
      }
    });
  });

  $("btn-seed-pick-local-img").addEventListener("click", () => {
    const inp = $("seed-local-img-input");
    inp.value = "";
    inp.click();
  });
  $("seed-local-img-input").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      state.cropper.localPageDataUrl = String(reader.result || "");
      setCropperImageFromDataUrl(state.cropper.localPageDataUrl);
    };
    reader.readAsDataURL(file);
  });

  const setSeedCropZoom = (nextZoom, focalClientPt = null) => {
    const clamped = Math.round(Math.max(0.5, Math.min(4.0, nextZoom)) * 100) / 100;
    const prevZoom = state.cropper.zoom || 1;
    const stage = $("seed-crop-stage");
    let relX = 0;
    let relY = 0;
    let offsetInStageX = stage.clientWidth / 2;
    let offsetInStageY = stage.clientHeight / 2;
    if (focalClientPt) {
      const sRect = stage.getBoundingClientRect();
      offsetInStageX = focalClientPt.x - sRect.left;
      offsetInStageY = focalClientPt.y - sRect.top;
    }
    relX = stage.scrollLeft + offsetInStageX;
    relY = stage.scrollTop + offsetInStageY;

    state.cropper.zoom = clamped;
    const pct = Math.round(clamped * 100);
    $("seed-zoom-range").value = String(pct);
    $("btn-seed-zoom-reset").textContent = `${pct}%`;
    redrawSeedCropCanvas();

    if (prevZoom > 0 && state.cropper.pageImg) {
      const ratio = clamped / prevZoom;
      stage.scrollLeft = Math.max(0, Math.round(relX * ratio - offsetInStageX));
      stage.scrollTop = Math.max(0, Math.round(relY * ratio - offsetInStageY));
    }
  };

  $("btn-seed-zoom-out").addEventListener("click", () => setSeedCropZoom(state.cropper.zoom - 0.25));
  $("btn-seed-zoom-in").addEventListener("click", () => setSeedCropZoom(state.cropper.zoom + 0.25));
  $("btn-seed-zoom-reset").addEventListener("click", () => setSeedCropZoom(1));
  $("seed-zoom-range").addEventListener("input", (e) => {
    setSeedCropZoom(Number(e.target.value) / 100);
  });
  $("seed-crop-stage").addEventListener(
    "wheel",
    (e) => {
      if (!state.cropper.pageImg) return;
      if (!e.shiftKey && !e.ctrlKey) return;
      e.preventDefault();
      // On Windows/macOS, Shift+Wheel often shifts vertical deltaY into deltaX
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (delta === 0) return;
      const factor = delta < 0 ? 1.15 : 1 / 1.15;
      setSeedCropZoom(state.cropper.zoom * factor, { x: e.clientX, y: e.clientY });
    },
    { passive: false }
  );

  const cropCanvas = $("seed-crop-canvas");
  cropCanvas.addEventListener("pointerdown", (e) => {
    if (!state.cropper.pageImg) return;
    e.preventDefault();
    cropCanvas.setPointerCapture(e.pointerId);
    const pt = getCanvasPointerCoords(cropCanvas, e);
    const hit = hitTestCropper(cropCanvas, pt);
    state.cropper.dragging = true;
    state.cropper.mode = hit;
    state.cropper.startX = pt.x;
    state.cropper.startY = pt.y;
    if (hit === "draw") {
      state.cropper.origRect = null;
      state.cropper.rect = { x: pt.x, y: pt.y, w: 0, h: 0 };
    } else {
      state.cropper.origRect = { ...state.cropper.rect };
    }
    cropCanvas.style.cursor = CROP_HANDLE_CURSORS[hit] || "crosshair";
    redrawSeedCropCanvas();
  });
  cropCanvas.addEventListener("pointermove", (e) => {
    if (!state.cropper.pageImg) return;
    const pt = getCanvasPointerCoords(cropCanvas, e);
    if (!state.cropper.dragging) {
      const hover = hitTestCropper(cropCanvas, pt);
      cropCanvas.style.cursor = CROP_HANDLE_CURSORS[hover] || "crosshair";
      return;
    }
    e.preventDefault();
    const cw = cropCanvas.width;
    const ch = cropCanvas.height;
    const mode = state.cropper.mode;
    const dx = pt.x - state.cropper.startX;
    const dy = pt.y - state.cropper.startY;

    if (mode === "draw") {
      const x = Math.min(state.cropper.startX, pt.x);
      const y = Math.min(state.cropper.startY, pt.y);
      const w = Math.abs(pt.x - state.cropper.startX);
      const h = Math.abs(pt.y - state.cropper.startY);
      state.cropper.rect = { x, y, w, h };
    } else if (mode === "move" && state.cropper.origRect) {
      const o = state.cropper.origRect;
      const nx = Math.max(0, Math.min(cw - o.w, o.x + dx));
      const ny = Math.max(0, Math.min(ch - o.h, o.y + dy));
      state.cropper.rect = { x: nx, y: ny, w: o.w, h: o.h };
    } else if (state.cropper.origRect) {
      const o = state.cropper.origRect;
      let x1 = o.x;
      let y1 = o.y;
      let x2 = o.x + o.w;
      let y2 = o.y + o.h;
      if (mode.includes("w")) x1 = Math.max(0, Math.min(cw, o.x + dx));
      if (mode.includes("e")) x2 = Math.max(0, Math.min(cw, o.x + o.w + dx));
      if (mode.includes("n")) y1 = Math.max(0, Math.min(ch, o.y + dy));
      if (mode.includes("s")) y2 = Math.max(0, Math.min(ch, o.y + o.h + dy));
      const rx = Math.min(x1, x2);
      const ry = Math.min(y1, y2);
      const rw = Math.max(8, Math.abs(x2 - x1));
      const rh = Math.max(8, Math.abs(y2 - y1));
      state.cropper.rect = {
        x: Math.max(0, Math.min(cw - rw, rx)),
        y: Math.max(0, Math.min(ch - rh, ry)),
        w: rw,
        h: rh
      };
    }
    redrawSeedCropCanvas();
    scheduleLiveCropPreview();
  });
  const finishCropDrag = (e) => {
    if (!state.cropper.dragging) return;
    const finishedMode = state.cropper.mode;
    state.cropper.dragging = false;
    state.cropper.mode = null;
    state.cropper.origRect = null;
    try { cropCanvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    const r = state.cropper.rect;
    if (r && r.w >= 8 && r.h >= 8 && state.cropper.pageImg) {
      redrawSeedCropCanvas();
      updateCropPreviewUi(buildSquareCropDataUrl(state.cropper.pageImg, r));
      if (finishedMode === "draw" && !$("seed-vp-label").value.trim()) {
        $("seed-vp-label").focus();
      }
    } else {
      state.cropper.rect = null;
      updateCropPreviewUi(null);
      redrawSeedCropCanvas();
    }
  };
  cropCanvas.addEventListener("pointerup", finishCropDrag);
  cropCanvas.addEventListener("pointercancel", finishCropDrag);

  // Keyboard arrow-key micro-nudge for the active crop box (Shift = 10px, normal = 2px)
  document.addEventListener("keydown", (e) => {
    if (state.activeTab !== "seeds" || !state.cropper.rect || !state.cropper.pageImg) return;
    const tag = (document.activeElement?.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    const step = e.shiftKey ? 10 : 2;
    const r = state.cropper.rect;
    const cw = state.cropper.pageImg.naturalWidth;
    const ch = state.cropper.pageImg.naturalHeight;
    let moved = false;
    if (e.key === "ArrowLeft") { r.x = Math.max(0, r.x - step); moved = true; }
    else if (e.key === "ArrowRight") { r.x = Math.min(cw - r.w, r.x + step); moved = true; }
    else if (e.key === "ArrowUp") { r.y = Math.max(0, r.y - step); moved = true; }
    else if (e.key === "ArrowDown") { r.y = Math.min(ch - r.h, r.y + step); moved = true; }
    if (moved) {
      e.preventDefault();
      redrawSeedCropCanvas();
      scheduleLiveCropPreview();
    }
  });

  $("btn-seed-add-ex").addEventListener("click", () => {
    if (!state.seed) return;
    state.seed.exercises.push({
      id: `ex_${Date.now().toString(36)}`,
      section: `練習問題 ${state.seed.exercises.length + 1}`,
      prompt: "",
      answer: "",
      tag: ""
    });
    state.seed.userEditedExercises = true;
    renderSeedPanel();
  });
  $("btn-seed-add-fact").addEventListener("click", () => {
    if (!state.seed) return;
    state.seed.facts.push({
      id: `fact_${Date.now().toString(36)}`,
      topic: "",
      statement: ""
    });
    state.seed.userEditedFacts = true;
    renderSeedPanel();
  });
  $("btn-seed-add-passage").addEventListener("click", () => {
    if (!state.seed) return;
    if (!Array.isArray(state.seed.passages)) state.seed.passages = [];
    state.seed.passages.push({
      id: `psg_${Date.now().toString(36)}`,
      title: `文章 ${state.seed.passages.length + 1}`,
      text: ""
    });
    state.seed.userEditedPassages = true;
    renderSeedPanel();
  });

  document.querySelectorAll("[data-add-q]").forEach((btn) => {
    btn.addEventListener("click", () => addNewQuestion(btn.dataset.addQ));
  });

  // Question Diagram Crop Modal bindings
  $("btn-close-qcrop-modal").addEventListener("click", () => $("qcrop-modal").classList.add("hidden"));
  $("qcrop-modal").addEventListener("click", (e) => {
    if (e.target === $("qcrop-modal")) $("qcrop-modal").classList.add("hidden");
  });
  const setQcropZoom = (nextZoom, focalClientPt = null) => {
    const clamped = Math.round(Math.max(0.5, Math.min(4.0, nextZoom)) * 100) / 100;
    const prevZoom = state.qcrop.zoom || 1;
    const stage = $("qcrop-stage");
    let offsetInStageX = stage.clientWidth / 2;
    let offsetInStageY = stage.clientHeight / 2;
    if (focalClientPt) {
      const sRect = stage.getBoundingClientRect();
      offsetInStageX = focalClientPt.x - sRect.left;
      offsetInStageY = focalClientPt.y - sRect.top;
    }
    const relX = stage.scrollLeft + offsetInStageX;
    const relY = stage.scrollTop + offsetInStageY;
    state.qcrop.zoom = clamped;
    const pct = Math.round(clamped * 100);
    $("qcrop-zoom-range").value = String(pct);
    $("btn-qcrop-zoom-reset").textContent = `${pct}%`;
    redrawQcropCanvas();
    if (prevZoom > 0 && state.qcrop.pageImg) {
      const ratio = clamped / prevZoom;
      stage.scrollLeft = Math.max(0, Math.round(relX * ratio - offsetInStageX));
      stage.scrollTop = Math.max(0, Math.round(relY * ratio - offsetInStageY));
    }
  };
  $("btn-qcrop-zoom-out").addEventListener("click", () => setQcropZoom(state.qcrop.zoom - 0.25));
  $("btn-qcrop-zoom-in").addEventListener("click", () => setQcropZoom(state.qcrop.zoom + 0.25));
  $("btn-qcrop-zoom-reset").addEventListener("click", () => setQcropZoom(1));
  $("qcrop-zoom-range").addEventListener("input", (e) => setQcropZoom(Number(e.target.value) / 100));
  $("qcrop-stage").addEventListener(
    "wheel",
    (e) => {
      if (!state.qcrop.pageImg || (!e.shiftKey && !e.ctrlKey)) return;
      e.preventDefault();
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (delta === 0) return;
      setQcropZoom(state.qcrop.zoom * (delta < 0 ? 1.15 : 1 / 1.15), { x: e.clientX, y: e.clientY });
    },
    { passive: false }
  );

  const qcropCanvas = $("qcrop-canvas");
  qcropCanvas.addEventListener("pointerdown", (e) => {
    if (!state.qcrop.pageImg) return;
    e.preventDefault();
    qcropCanvas.setPointerCapture(e.pointerId);
    const pt = getCanvasPointerCoords(qcropCanvas, e);
    const hit = hitTestRectWithCanvas(qcropCanvas, state.qcrop.rect, pt);
    state.qcrop.dragging = true;
    state.qcrop.mode = hit;
    state.qcrop.startX = pt.x;
    state.qcrop.startY = pt.y;
    if (hit === "draw") {
      state.qcrop.origRect = null;
      state.qcrop.rect = { x: pt.x, y: pt.y, w: 0, h: 0 };
    } else {
      state.qcrop.origRect = { ...state.qcrop.rect };
    }
    qcropCanvas.style.cursor = CROP_HANDLE_CURSORS[hit] || "crosshair";
    redrawQcropCanvas();
  });
  qcropCanvas.addEventListener("pointermove", (e) => {
    if (!state.qcrop.pageImg) return;
    const pt = getCanvasPointerCoords(qcropCanvas, e);
    if (!state.qcrop.dragging) {
      const hover = hitTestRectWithCanvas(qcropCanvas, state.qcrop.rect, pt);
      qcropCanvas.style.cursor = CROP_HANDLE_CURSORS[hover] || "crosshair";
      return;
    }
    e.preventDefault();
    const cw = qcropCanvas.width;
    const ch = qcropCanvas.height;
    const mode = state.qcrop.mode;
    const dx = pt.x - state.qcrop.startX;
    const dy = pt.y - state.qcrop.startY;
    if (mode === "draw") {
      state.qcrop.rect = {
        x: Math.min(state.qcrop.startX, pt.x),
        y: Math.min(state.qcrop.startY, pt.y),
        w: Math.abs(pt.x - state.qcrop.startX),
        h: Math.abs(pt.y - state.qcrop.startY)
      };
    } else if (mode === "move" && state.qcrop.origRect) {
      const o = state.qcrop.origRect;
      state.qcrop.rect = {
        x: Math.max(0, Math.min(cw - o.w, o.x + dx)),
        y: Math.max(0, Math.min(ch - o.h, o.y + dy)),
        w: o.w,
        h: o.h
      };
    } else if (state.qcrop.origRect) {
      const o = state.qcrop.origRect;
      let x1 = o.x;
      let y1 = o.y;
      let x2 = o.x + o.w;
      let y2 = o.y + o.h;
      if (mode.includes("w")) x1 = Math.max(0, Math.min(cw, o.x + dx));
      if (mode.includes("e")) x2 = Math.max(0, Math.min(cw, o.x + o.w + dx));
      if (mode.includes("n")) y1 = Math.max(0, Math.min(ch, o.y + dy));
      if (mode.includes("s")) y2 = Math.max(0, Math.min(ch, o.y + o.h + dy));
      const rx = Math.min(x1, x2);
      const ry = Math.min(y1, y2);
      const rw = Math.max(8, Math.abs(x2 - x1));
      const rh = Math.max(8, Math.abs(y2 - y1));
      state.qcrop.rect = {
        x: Math.max(0, Math.min(cw - rw, rx)),
        y: Math.max(0, Math.min(ch - rh, ry)),
        w: rw,
        h: rh
      };
    }
    redrawQcropCanvas();
    scheduleQcropLivePreview();
  });
  const finishQcropDrag = (e) => {
    if (!state.qcrop.dragging) return;
    state.qcrop.dragging = false;
    state.qcrop.mode = null;
    state.qcrop.origRect = null;
    try { qcropCanvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    const r = state.qcrop.rect;
    if (r && r.w >= 8 && r.h >= 8 && state.qcrop.pageImg) {
      redrawQcropCanvas();
      updateQcropPreviewUi(buildNaturalCropDataUrl(state.qcrop.pageImg, r, 480));
    } else {
      state.qcrop.rect = null;
      updateQcropPreviewUi(null);
      redrawQcropCanvas();
    }
  };
  qcropCanvas.addEventListener("pointerup", finishQcropDrag);
  qcropCanvas.addEventListener("pointercancel", finishQcropDrag);

  $("btn-qcrop-apply").addEventListener("click", () => {
    const q = state.unit?.questions?.[state.qcrop.targetQIdx];
    const r = state.qcrop.rect;
    if (!q || !r || r.w < 8 || r.h < 8 || !state.qcrop.pageImg) return;
    const dataUrl = buildNaturalCropDataUrl(state.qcrop.pageImg, r, 1100);
    const fname = `manual_${Date.now().toString(36).slice(-5)}_${Math.random().toString(36).slice(2, 5)}.png`;
    const imgPath = `assets/${state.unit.id}/${fname}`;
    state.pendingUnitImages[imgPath] = { path: imgPath, dataUrl };
    state.imagePreviewCache.set(imgPath, dataUrl);
    q.image = imgPath;
    q.imageCaption = $("qcrop-caption-input").value.trim() || "資料の図（タップで拡大）";
    delete q.removedImage;
    delete q.removedImageCaption;
    q.needsReview = false;
    q.reviewNote = "";
    q.locked = true;
    $("qcrop-modal").classList.add("hidden");
    renderQuestionsEditor();
    showToast("✂️ 図版を切り抜いて添付しました（再構築保護🔒ON）。下の「変更を非公開GitHubへ保存」で確定してください！", "success");
  });

  $("btn-save-github").addEventListener("click", async () => {
    if (!state.store || !state.unit) return;
    const btn = $("btn-save-github");
    btn.disabled = true;
    btn.textContent = "⏳ 保存中...";
    try {
      readUnitMetaFromForm();
      const validated = validateUnitData({ ...state.unit, updatedAt: new Date().toISOString() });
      const uploads = Object.values(state.pendingUnitImages);
      await state.store.saveUnit(validated, uploads);
      state.pendingUnitImages = {};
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
      updateTopbarTestPlayVisibility();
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
