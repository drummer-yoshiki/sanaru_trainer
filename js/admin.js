// Study Quest - Parent Upload, Scan Crop & Question Editor Studio

import {
  SUBJECTS,
  escapeHtml,
  extractJsonFromText,
  getUnitHierarchyLabel,
  validateUnitData
} from "./core.js";
import {
  GitHubStudyStore,
  STORAGE_KEYS,
  loadGitHubConfig,
  saveGitHubConfig
} from "./github.js";
import { ScanCropper } from "./cropper.js";

const $ = (id) => document.getElementById(id);

const DEFAULT_DRIVE_FOLDER_ID = "14yBlD5JWnq1-o2oHUfNsAYpeoLrV3j9m";
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const WORKFLOW_FILE = "build-from-drive.yml";

const state = {
  store: null,
  units: [],
  scans: [], // { id, name, dataUrl, img }
  activeScanId: null,
  assets: [], // { name, path, dataUrl } for currently edited unit
  unit: createEmptyUnit("social", []),
  isExistingOnRemote: false,
  pollTimer: null,
  bulkImportTarget: "local" // "local" | "github"
};

let cropper = null;
let pdfjsLibPromise = null;

function createEmptyUnit(subject = "social", existingUnits = []) {
  const num = Array.isArray(existingUnits)
    ? existingUnits.filter((u) => u.subject === subject).length + 1
    : 1;
  return {
    id: `${subject}_unit_${Date.now().toString(36).slice(-4)}`,
    subject,
    grade: "",
    category: "",
    folderPath: [],
    title: "",
    subtitle: "",
    icon: subject === "science" ? "🔬" : "🗾",
    order: num,
    questions: [
      {
        id: "q1",
        type: "choice",
        prompt: "",
        image: null,
        imageCaption: "",
        choices: ["", "", "", ""],
        answerIndex: 0,
        explanation: "",
        tag: ""
      }
    ]
  };
}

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
  }, 3000);
}

function switchStep(step) {
  ["drive", "scan", "ai", "editor"].forEach((s) => {
    $(`panel-${s}`).classList.toggle("hidden", s !== step);
  });
  document.querySelectorAll(".studio-tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.step === step);
  });
  if (step === "editor") {
    syncUnitFormFromState();
    renderQuestionsEditor();
  }
}

// ==========================================
// GitHub Connection & Sidebar Units
// ==========================================

function loadLocalUnits() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.localUnits);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch { /* ignore */ }
  return [];
}

function saveLocalUnits(units) {
  localStorage.setItem(STORAGE_KEYS.localUnits, JSON.stringify(units));
}

async function connectGitHub({ silent = false } = {}) {
  const cfg = loadGitHubConfig();
  $("admin-gh-repo").value = cfg.repository;
  $("admin-gh-token").value = cfg.token;

  if (!cfg.repository || !cfg.token) {
    state.store = null;
    state.units = loadLocalUnits();
    $("admin-gh-pill").textContent = "GitHub未接続（登録待ち）";
    $("admin-gh-pill").className = "pill pill-orange";
    renderSidebarUnits();
    return;
  }

  try {
    const store = new GitHubStudyStore(cfg.repository, cfg.token);
    await store.verifyPrivate();
    state.store = store;
    const remoteUnits = await store.loadAllUnits();
    state.units = remoteUnits;
    if (remoteUnits.length > 0) saveLocalUnits(remoteUnits);
    else localStorage.removeItem(STORAGE_KEYS.localUnits);

    $("admin-gh-pill").textContent = `🔐 接続中: ${cfg.repository}`;
    $("admin-gh-pill").className = "pill pill-green";
    renderSidebarUnits();
    refreshDriveMonitor({ silent: true });
    if (!silent) showToast(`非公開リポジトリに接続しました（${remoteUnits.length}単元）`, "success");
  } catch (err) {
    console.error(err);
    state.store = null;
    state.units = loadLocalUnits();
    $("admin-gh-pill").textContent = "GitHub接続エラー";
    $("admin-gh-pill").className = "pill pill-red";
    renderSidebarUnits();
    if (!silent) showToast(err.message, "error");
  }
}

function renderSidebarUnits() {
  const listEl = $("sidebar-unit-list");
  if (state.units.length === 0) {
    listEl.innerHTML = `<div style="font-size:0.84rem; color:var(--text-muted); padding:8px 0;">登録済みの単元はありません。「Drive自動同期」または「＋ 新規」から問題を登録してください。</div>`;
    return;
  }

  listEl.innerHTML = state.units
    .map((u) => {
      const subj = SUBJECTS[u.subject] || SUBJECTS.social;
      const active = u.id === state.unit.id;
      const hLabel = getUnitHierarchyLabel(u);
      return `
        <button type="button" class="unit-list-item ${active ? "active" : ""}" data-unit-id="${escapeHtml(u.id)}">
          <span style="font-size:1.5rem;">${escapeHtml(u.icon || subj.icon)}</span>
          <div style="min-width:0; flex:1;">
            <div class="unit-list-title">${escapeHtml(u.title)}</div>
            <div class="unit-list-sub">${hLabel ? `${escapeHtml(hLabel)} / ` : ""}${subj.name}・${u.questions.length}問</div>
          </div>
        </button>
      `;
    })
    .join("");

  listEl.querySelectorAll(".unit-list-item").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const found = state.units.find((u) => u.id === btn.dataset.unitId);
      if (!found) return;
      state.unit = structuredClone(found);
      state.isExistingOnRemote = Boolean(state.store);
      state.assets = [];
      // Populate existing image references so dropdown & thumbnails stay valid
      const seenImgs = new Set();
      for (const q of state.unit.questions) {
        if (q.image && !seenImgs.has(q.image)) {
          seenImgs.add(q.image);
          let resolvedUrl = q.image.startsWith("data:") ? q.image : null;
          if (!resolvedUrl && state.store) {
            resolvedUrl = await state.store.readAssetDataUrl(q.image).catch(() => null);
          }
          state.assets.push({
            name: q.image.startsWith("data:") ? `図版_${seenImgs.size}` : q.image.split("/").pop(),
            path: q.image,
            dataUrl: resolvedUrl,
            isRemoteExisting: !q.image.startsWith("data:")
          });
        }
      }
      renderSidebarUnits();
      renderAssetGallery();
      syncUnitFormFromState();
      renderQuestionsEditor();
      $("btn-delete-unit").classList.remove("hidden");
      switchStep("editor");
      showToast(`「${found.title}」を読み込みました`);
    });
  });
}

// ==========================================
// Step 0: Google Drive Auto-Sync (GitHub Actions)
// ==========================================

function loadDriveSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.driveSettings);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (!parsed.geminiModel || parsed.geminiModel === "gemini-2.5-flash") {
        parsed.geminiModel = DEFAULT_GEMINI_MODEL;
      }
      return parsed;
    }
  } catch { /* ignore */ }
  return {
    folderId: DEFAULT_DRIVE_FOLDER_ID,
    geminiModel: DEFAULT_GEMINI_MODEL,
    questionsPerUnit: 15
  };
}

function saveDriveSettings() {
  const folderId = $("drive-folder-id").value.trim() || DEFAULT_DRIVE_FOLDER_ID;
  const geminiModel = $("drive-gemini-model").value.trim() || DEFAULT_GEMINI_MODEL;
  const questionsPerUnit = Math.max(6, Math.min(25, Number($("drive-q-count").value) || 15));
  localStorage.setItem(
    STORAGE_KEYS.driveSettings,
    JSON.stringify({ folderId, geminiModel, questionsPerUnit })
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
      runsEl.innerHTML = `<div style="font-size:0.86rem; color:var(--orange-dark);">ワークフロー <code>.github/workflows/${WORKFLOW_FILE}</code> がまだ非公開リポジトリに配置されていません。README の手順で <code>private_repo_starter/</code> のファイルをリポジトリへ配置してください。</div>`;
    } else if (err.status === 403) {
      runsEl.innerHTML = `<div style="font-size:0.86rem; color:var(--red-text);">GitHubトークンに <strong>Actions: Read &amp; Write</strong> 権限がありません。トークン権限を追加してください。</div>`;
    } else {
      runsEl.innerHTML = `<div style="font-size:0.86rem; color:var(--red-text);">実行履歴の取得に失敗しました: ${escapeHtml(err.message)}</div>`;
    }
  }

  // Load build_status.json
  try {
    const bs = await state.store.readBuildStatus();
    if (!bs) {
      statusEl.innerHTML = `<div style="font-size:0.86rem; color:var(--text-muted);">まだ自動構築レポートがありません。</div>`;
    } else {
      const s = bs.summary || {};
      const items = Array.isArray(bs.items) ? bs.items : [];
      statusEl.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; font-size:0.85rem;">
          <div>
            <strong>更新:</strong> ${escapeHtml(formatShortTime(bs.updatedAt))} ／
            構築 <strong>${s.built ?? 0}</strong>・差分スキップ <strong>${s.skipped ?? 0}</strong>・エラー <strong>${s.errors ?? 0}</strong>（総単元 ${s.totalUnitsInCatalog ?? 0}）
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
                        : `<span class="pill pill-red">エラー</span>`;
                  return `
                    <tr>
                      <td>${badge}</td>
                      <td><code>${escapeHtml(it.path || "")}</code></td>
                      <td>${escapeHtml(it.title || "")}${it.error ? `<div style="color:var(--red-text); font-size:0.78rem;">${escapeHtml(it.error)}</div>` : ""}</td>
                      <td>${it.questionCount ?? "-"}</td>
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
      // Reload freshly built units from private repo automatically!
      const remoteUnits = await state.store.loadAllUnits().catch(() => null);
      if (remoteUnits) {
        state.units = remoteUnits;
        if (remoteUnits.length > 0) saveLocalUnits(remoteUnits);
        renderSidebarUnits();
        showToast("🎉 Drive同期ビルドが完了し、最新の単元一覧を読み込みました！", "success");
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
  const questionsPerUnit = String(Math.max(6, Math.min(25, Number($("drive-q-count").value) || 15)));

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
        questions_per_unit: questionsPerUnit
      }
    });
    showToast("🚀 Drive同期ビルドをキックしました！進行状況を自動監視します。", "success");
    $("runs-polling-badge").classList.remove("hidden");
    // Give GitHub a couple seconds to register the queued workflow run
    if (state.pollTimer) clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(() => refreshDriveMonitor({ silent: true, continuePolling: true }), 3500);
  } catch (err) {
    console.error(err);
    if (err.status === 403 || err.status === 404) {
      showToast(
        "起動に失敗しました。PATに「Actions: Read & Write」権限があるか、非公開リポジトリに build-from-drive.yml が配置済みか確認してください。",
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

async function handleBulkJsonImport(fileList, target) {
  const files = Array.from(fileList || []).filter((f) => f.name.toLowerCase().endsWith(".json"));
  if (files.length === 0) {
    showToast("JSONファイル（.json）を選択してください。", "error");
    return;
  }
  if (target === "github" && !state.store) {
    $("gh-config-details").open = true;
    showToast("先に左メニューから非公開GitHubへ接続してください。", "error");
    return;
  }

  let okCount = 0;
  for (const file of files) {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.units) ? parsed.units : [parsed];
      for (const rawUnit of list) {
        if (!rawUnit || !Array.isArray(rawUnit.questions)) continue;
        const validated = validateUnitData(rawUnit);
        if (target === "github") {
          await state.store.saveUnit(validated, []);
        }
        state.units = state.units.filter((u) => u.id !== validated.id);
        state.units.push(validated);
        okCount += 1;
      }
    } catch (err) {
      console.error(err);
      showToast(`${file.name} の読込エラー: ${err.message}`, "error");
    }
  }

  state.units.sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
  saveLocalUnits(state.units);
  renderSidebarUnits();
  if (okCount > 0) {
    showToast(
      target === "github"
        ? `🚀 ${okCount}単元を非公開GitHubリポジトリへ一括公開しました！`
        : `💾 ${okCount}単元をこの端末に登録しました！子ども用アプリですぐ試せます。`,
      "success"
    );
  }
}

// ==========================================
// Step 1: Scan Upload & Crop Studio
// ==========================================

async function loadPdfJs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import("https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.min.mjs").then((mod) => {
      mod.GlobalWorkerOptions.workerSrc =
        "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.worker.min.mjs";
      return mod;
    });
  }
  return pdfjsLibPromise;
}

async function renderPdfToScans(file) {
  showToast(`PDF「${file.name}」のページを展開中...`);
  const pdfjsLib = await loadPdfJs();
  const buffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buffer }).promise;
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const viewport = page.getViewport({ scale: 1.6 });
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext("2d");
    await page.render({ canvasContext: ctx, viewport }).promise;
    const dataUrl = canvas.toDataURL("image/png");
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = dataUrl;
    });
    const id = `scan_${Date.now()}_${p}_${Math.random().toString(36).slice(2, 5)}`;
    state.scans.push({ id, name: `${file.name} p.${p}`, dataUrl, img });
    if (!state.activeScanId) selectScan(id);
    renderScanThumbs();
  }
  showToast(`PDF「${file.name}」の全${pdf.numPages}ページを読み込みました！`, "success");
}

async function handleScanFiles(fileList) {
  const allFiles = Array.from(fileList || []);
  const imgFiles = allFiles.filter((f) => f.type.startsWith("image/"));
  const pdfFiles = allFiles.filter((f) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf"));

  if (imgFiles.length === 0 && pdfFiles.length === 0) {
    showToast("画像ファイル（PNG / JPG / WebP）または PDF を選択してください。", "error");
    return;
  }

  for (const pdfFile of pdfFiles) {
    try {
      await renderPdfToScans(pdfFile);
    } catch (err) {
      console.error(err);
      showToast(`PDFの読み込みに失敗しました: ${err.message}`, "error");
    }
  }

  imgFiles.forEach((file) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result;
      const img = new Image();
      img.onload = () => {
        const id = `scan_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        state.scans.push({ id, name: file.name, dataUrl, img });
        if (!state.activeScanId) {
          selectScan(id);
        }
        renderScanThumbs();
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}

function selectScan(scanId) {
  const found = state.scans.find((s) => s.id === scanId);
  if (!found) return;
  state.activeScanId = scanId;
  $("cropper-area").classList.remove("hidden");
  cropper.loadImage(found.img);
  renderScanThumbs();
}

function renderScanThumbs() {
  const el = $("scan-thumbs");
  el.innerHTML = state.scans
    .map(
      (s, i) => `
      <div class="scan-thumb ${s.id === state.activeScanId ? "active" : ""}" data-scan-id="${s.id}">
        <img src="${s.dataUrl}" alt="${escapeHtml(s.name)}">
        <span>p.${i + 1} ${escapeHtml(s.name)}</span>
      </div>
    `
    )
    .join("");

  el.querySelectorAll(".scan-thumb").forEach((card) => {
    card.addEventListener("click", () => selectScan(card.dataset.scanId));
  });
}

function renderAssetGallery() {
  $("asset-count").textContent = String(state.assets.length);
  const el = $("asset-gallery");
  if (state.assets.length === 0) {
    el.innerHTML = `<div style="font-size:0.84rem; color:var(--text-muted);">まだ切り抜き図版はありません。</div>`;
    return;
  }

  el.innerHTML = state.assets
    .map(
      (a, idx) => `
      <div class="asset-card">
        ${a.dataUrl ? `<img src="${a.dataUrl}" alt="${escapeHtml(a.name)}">` : `<div style="height:112px; display:grid; place-items:center; background:var(--surface-soft); border-radius:8px; font-size:0.8rem; color:var(--text-muted);">GitHub上の図版<br>${escapeHtml(a.name)}</div>`}
        <div class="asset-name">${escapeHtml(a.name)}</div>
        <button type="button" class="btn btn-danger btn-sm" data-del-asset="${idx}">削除</button>
      </div>
    `
    )
    .join("");

  el.querySelectorAll("[data-del-asset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.delAsset);
      const removed = state.assets.splice(idx, 1)[0];
      if (removed) {
        for (const q of state.unit.questions) {
          if (q.image === removed.path) q.image = null;
        }
      }
      renderAssetGallery();
    });
  });
}

// ==========================================
// Step 2: AI Prompt & Gemini Direct Generate
// ==========================================

function buildAiPrompt() {
  const subject = $("ai-prompt-subject").value;
  const count = Math.max(3, Math.min(30, Number($("ai-prompt-count").value) || 10));
  const subjLabel = subject === "science" ? "理科" : "社会";
  const assetHint =
    state.assets.length > 0
      ? `\nなお、図版問題に使える切り抜き画像パスは以下の通りです。図を参照する問題の "image" に該当パスを指定し、不要な問題は null にしてください:\n${state.assets.map((a) => `- ${a.path}`).join("\n")}\n`
      : `\n図や地図を使わない問題の "image" は null にしてください。\n`;

  return `添付した小学高学年向けの${subjLabel}教材（佐鳴学院テキスト・ワーク等）のスキャン画像を読み取り、Duolingo風の反復記憶クイズアプリ用のJSONデータを作成してください。

【作成ルール】
1. 出力は必ず有効なJSONオブジェクトのみ（\`\`\`json ... \`\`\` で囲んでOK）。
2. 問題数は約${count}問。重要語句・因果関係・時代順・実験条件・図表の読み取りをバランスよく出題すること。
3. 出題形式（type）は以下の3種類を混ぜること：
   - "choice"（4択クイズ：choicesに4つ、answerIndexに0〜3の正解番号）
   - "fill_tiles"（語群タップ穴埋め：問題文の空欄を [ 1 ] [ 2 ] とし、blanksに正解配列、distractorsにダミー語句2〜3個）
   - "order"（並べ替え：itemsに正しい順番の配列3〜4個）
4. 小学5〜6年生に難しい漢字や地名・歴史用語には [漢字|かんじ] の形式でふりがなを付けること（例：[黒潮|くろしお]、[聖徳太子|しょうとくたいし]）。
5. すべての問題に、子どもが読んで「なるほど！」と思える簡潔でわかりやすい解説（explanation）を付けること。
6. 問題ページの解答欄や設問番号の近くに手書きの「◎」「○」が書かれている場合がありますが、これらは完全に無視してください。解答ページを正として正解・解説を確認すること。
${assetHint}
【JSONスキーマ例】
{
  "id": "${subject}_topic_slug",
  "subject": "${subject}",
  "title": "単元タイトル",
  "subtitle": "出題範囲の短い説明",
  "icon": "${subject === "science" ? "🔬" : "🗾"}",
  "order": 1,
  "questions": [
    {
      "id": "q1",
      "type": "choice",
      "prompt": "問題文...",
      "image": null,
      "imageCaption": "",
      "choices": ["選択肢1", "選択肢2", "選択肢3", "選択肢4"],
      "answerIndex": 0,
      "explanation": "わかりやすい解説...",
      "tag": "小単元タグ"
    },
    {
      "id": "q2",
      "type": "fill_tiles",
      "prompt": "710年に都が [ 1 ] に移され、[ 2 ] 時代が始まりました。",
      "image": null,
      "blanks": ["平城京", "奈良"],
      "distractors": ["平安京", "飛鳥", "鎌倉"],
      "explanation": "わかりやすい解説...",
      "tag": "小単元タグ"
    },
    {
      "id": "q3",
      "type": "order",
      "prompt": "古い時代から新しい時代へならべましょう。",
      "image": null,
      "items": ["縄文時代", "弥生時代", "古墳時代"],
      "explanation": "わかりやすい解説...",
      "tag": "時代順"
    }
  ]
}`;
}

async function generateWithGeminiApi() {
  const apiKey = $("gemini-api-key").value.trim();
  const model = $("gemini-model").value.trim() || DEFAULT_GEMINI_MODEL;
  if (!apiKey) {
    showToast("Gemini APIキーを入力してください。", "error");
    return;
  }
  if (state.scans.length === 0) {
    showToast("先にステップ①でスキャン画像を1枚以上読み込んでください。", "error");
    return;
  }
  localStorage.setItem(STORAGE_KEYS.geminiKey, apiKey);

  const btn = $("btn-gemini-generate");
  btn.disabled = true;
  btn.textContent = "⏳ スキャン画像を解析中...";

  try {
    const parts = [{ text: buildAiPrompt() }];
    for (const scan of state.scans.slice(0, 6)) {
      const match = scan.dataUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (match) {
        parts.push({ inline_data: { mime_type: match[1], data: match[2] } });
      }
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: { responseMimeType: "application/json" }
      })
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Gemini APIエラー (HTTP ${res.status}): ${errText.slice(0, 140)}`);
    }
    const json = await res.json();
    const text = json?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("\n") || "";
    if (!text) throw new Error("AIから応答テキストが返りませんでした。");
    $("json-import-area").value = text;
    showToast("問題JSONを生成しました！内容を確認して取り込んでください。", "success");
  } catch (err) {
    console.error(err);
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "🪄 読み込んだスキャン画像から問題JSONを自動生成";
  }
}

// ==========================================
// Step 3: Unit & Question Editor
// ==========================================

function syncUnitFormFromState() {
  $("unit-subject").value = state.unit.subject || "social";
  $("unit-id").value = state.unit.id || "";
  $("unit-order").value = String(state.unit.order ?? 1);
  $("unit-grade").value = state.unit.grade || "";
  $("unit-category").value = state.unit.category || "";
  $("unit-title").value = state.unit.title || "";
  $("unit-icon").value = state.unit.icon || "🗾";
  $("unit-subtitle").value = state.unit.subtitle || "";

  const srcBadge = $("unit-source-badge");
  if (state.unit.source?.provider === "gdrive") {
    const fp = Array.isArray(state.unit.source.folderPath) ? state.unit.source.folderPath.join(" / ") : "";
    srcBadge.textContent = `☁️ Google Drive連携済み: ${fp ? `${fp} / ` : ""}${state.unit.source.problemFileName || ""}`;
    srcBadge.classList.remove("hidden");
  } else {
    srcBadge.classList.add("hidden");
  }
}

function readUnitMetaFromForm() {
  state.unit.subject = $("unit-subject").value;
  state.unit.id = $("unit-id").value.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  state.unit.order = Number($("unit-order").value) || 1;
  state.unit.grade = $("unit-grade").value.trim();
  state.unit.category = $("unit-category").value.trim();
  state.unit.title = $("unit-title").value.trim();
  state.unit.icon = $("unit-icon").value.trim() || (state.unit.subject === "science" ? "🔬" : "🗾");
  state.unit.subtitle = $("unit-subtitle").value.trim();
}

function renderQuestionsEditor() {
  $("editor-q-count").textContent = String(state.unit.questions.length);
  const container = $("questions-editor-list");

  const assetOptionsHtml = (selectedPath) => {
    const opts = [`<option value="">（図版なし）</option>`];
    for (const a of state.assets) {
      opts.push(
        `<option value="${escapeHtml(a.path)}" ${selectedPath === a.path ? "selected" : ""}>🖼️ ${escapeHtml(a.name)}</option>`
      );
    }
    if (selectedPath && !state.assets.some((a) => a.path === selectedPath)) {
      opts.push(`<option value="${escapeHtml(selectedPath)}" selected>🖼️ ${escapeHtml(selectedPath.slice(0, 40))}</option>`);
    }
    return opts.join("");
  };

  container.innerHTML = state.unit.questions
    .map((q, idx) => {
      const previewAsset = state.assets.find((a) => a.path === q.image);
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
              <textarea class="textarea" data-q="${idx}" data-field="blanks" placeholder="平城京\n東大寺">${escapeHtml((q.blanks || []).join("\n"))}</textarea>
            </div>
            <div>
              <label class="field-label">ダミー語句（1行に1つ・2〜3個）</label>
              <textarea class="textarea" data-q="${idx}" data-field="distractors" placeholder="平安京\n法隆寺">${escapeHtml((q.distractors || []).join("\n"))}</textarea>
            </div>
          </div>
        `;
      } else {
        bodyHtml = `
          <div style="margin-top:10px;">
            <label class="field-label">正しい順番に並べた項目（1行に1つ・上から1番目）</label>
            <textarea class="textarea" data-q="${idx}" data-field="items" placeholder="縄文時代\n弥生時代\n古墳時代">${escapeHtml((q.items || []).join("\n"))}</textarea>
          </div>
        `;
      }

      return `
        <div class="q-editor-card" data-q-card="${idx}">
          <div class="q-editor-head">
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <strong>第 ${idx + 1} 問</strong>
              <select class="select" style="width:auto; padding:6px 10px;" data-q="${idx}" data-field="type">
                <option value="choice" ${q.type === "choice" ? "selected" : ""}>4択クイズ</option>
                <option value="fill_tiles" ${q.type === "fill_tiles" ? "selected" : ""}>語群タップ穴うめ</option>
                <option value="order" ${q.type === "order" ? "selected" : ""}>ならべかえ</option>
              </select>
              <input type="text" class="input" style="width:150px; padding:6px 10px;" value="${escapeHtml(q.tag || "")}" placeholder="タグ（例: 海流）" data-q="${idx}" data-field="tag">
            </div>
            <div style="display:flex; gap:6px;">
              <button type="button" class="btn btn-sm" data-move-up="${idx}" ${idx === 0 ? "disabled" : ""}>↑</button>
              <button type="button" class="btn btn-sm" data-move-down="${idx}" ${idx === state.unit.questions.length - 1 ? "disabled" : ""}>↓</button>
              <button type="button" class="btn btn-danger btn-sm" data-del-q="${idx}">削除</button>
            </div>
          </div>

          <div style="margin-bottom:10px;">
            <label class="field-label">問題文</label>
            <textarea class="textarea" style="min-height:68px;" data-q="${idx}" data-field="prompt" placeholder="問題文を入力...">${escapeHtml(q.prompt || "")}</textarea>
          </div>

          <div class="form-grid-2" style="align-items:center;">
            <div>
              <label class="field-label">図・地図・グラフ画像（任意）</label>
              <select class="select" data-q="${idx}" data-field="image">
                ${assetOptionsHtml(q.image)}
              </select>
            </div>
            <div>
              <label class="field-label">画像の補足メモ（任意）</label>
              <input type="text" class="input" value="${escapeHtml(q.imageCaption || "")}" placeholder="例: タップで大きく見られます" data-q="${idx}" data-field="imageCaption">
            </div>
          </div>
          ${previewAsset?.dataUrl ? `<img src="${previewAsset.dataUrl}" style="max-height:120px; border-radius:8px; margin-top:8px; border:1px solid var(--border);">` : ""}

          ${bodyHtml}

          <div style="margin-top:10px;">
            <label class="field-label">解説（答え合わせ後に表示）</label>
            <input type="text" class="input" value="${escapeHtml(q.explanation || "")}" placeholder="子どもが読んでわかりやすい解説..." data-q="${idx}" data-field="explanation">
          </div>
        </div>
      `;
    })
    .join("");

  // Bind field inputs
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
      } else if (field === "image") {
        q.image = input.value || null;
        renderQuestionsEditor();
      } else {
        q[field] = input.value;
      }
    };

    input.addEventListener(input.tagName === "SELECT" || input.type === "radio" ? "change" : "input", handler);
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
  const nextNum = state.unit.questions.length + 1;
  const base = {
    id: `q${nextNum}_${Date.now().toString(36).slice(-3)}`,
    type,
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

function buildValidatedUnitForSave({ embedAssetsLocally = false } = {}) {
  readUnitMetaFromForm();
  const unitClone = structuredClone(state.unit);
  unitClone.updatedAt = new Date().toISOString();

  // Rewrite relative asset paths to match current unit id cleanly
  const uploadAssets = [];
  for (const a of state.assets) {
    if (!a.dataUrl || a.isRemoteExisting) continue;
    const cleanName = a.name.replace(/[^a-zA-Z0-9_.-]/g, "_");
    const targetPath = `assets/${unitClone.id}/${cleanName.endsWith(".png") ? cleanName : `${cleanName}.png`}`;
    for (const q of unitClone.questions) {
      if (q.image === a.path) {
        q.image = embedAssetsLocally ? a.dataUrl : targetPath;
      }
    }
    if (!embedAssetsLocally) {
      uploadAssets.push({ path: targetPath, dataUrl: a.dataUrl });
    }
  }

  const validated = validateUnitData(unitClone);
  return { validated, uploadAssets };
}

// ==========================================
// Event Bindings & Boot
// ==========================================

function bindEvents() {
  document.querySelectorAll(".studio-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchStep(btn.dataset.step));
  });

  // Google Drive Sync / GitHub Actions
  $("drive-folder-id").addEventListener("change", saveDriveSettings);
  $("drive-gemini-model").addEventListener("change", saveDriveSettings);
  $("drive-q-count").addEventListener("change", saveDriveSettings);
  $("btn-kick-drive-build").addEventListener("click", kickDriveBuild);
  $("btn-refresh-runs").addEventListener("click", () => refreshDriveMonitor({ silent: false }));

  // Bulk JSON import
  const bulkInput = $("bulk-json-input");
  $("btn-bulk-import-local").addEventListener("click", () => {
    state.bulkImportTarget = "local";
    bulkInput.value = "";
    bulkInput.click();
  });
  $("btn-bulk-import-github").addEventListener("click", () => {
    state.bulkImportTarget = "github";
    bulkInput.value = "";
    bulkInput.click();
  });
  bulkInput.addEventListener("change", (e) => handleBulkJsonImport(e.target.files, state.bulkImportTarget));

  $("btn-new-unit").addEventListener("click", () => {
    state.unit = createEmptyUnit($("unit-subject")?.value || "social", state.units);
    state.assets = [];
    state.isExistingOnRemote = false;
    $("btn-delete-unit").classList.add("hidden");
    renderSidebarUnits();
    renderAssetGallery();
    syncUnitFormFromState();
    renderQuestionsEditor();
    showToast("新しい単元を作成しました");
  });

  // GitHub config
  $("btn-admin-gh-connect").addEventListener("click", async () => {
    saveGitHubConfig($("admin-gh-repo").value, $("admin-gh-token").value);
    await connectGitHub({ silent: false });
  });

  // Dropzone
  const dz = $("scan-dropzone");
  const fileInput = $("scan-file-input");
  dz.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", (e) => handleScanFiles(e.target.files));
  dz.addEventListener("dragover", (e) => {
    e.preventDefault();
    dz.classList.add("dragover");
  });
  dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
  dz.addEventListener("drop", (e) => {
    e.preventDefault();
    dz.classList.remove("dragover");
    handleScanFiles(e.dataTransfer.files);
  });

  // Cropper tools
  document.querySelectorAll("[data-tool]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-tool]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      cropper.setTool(btn.dataset.tool);
    });
  });

  $("stamp-label-select").addEventListener("change", (e) => cropper.setStampLabel(e.target.value));
  $("btn-crop-undo").addEventListener("click", () => cropper.undoAnnotation());
  $("btn-crop-clear").addEventListener("click", () => cropper.clearSelection());

  $("btn-save-crop").addEventListener("click", () => {
    try {
      const dataUrl = cropper.exportCroppedDataUrl({ maxEdge: 1000, mimeType: "image/png" });
      const rawName = $("asset-filename-input").value.trim() || `fig_${state.assets.length + 1}`;
      const cleanName = rawName.replace(/[^a-zA-Z0-9_-]/g, "_") + ".png";
      const path = `assets/${state.unit.id || "unit"}/${cleanName}`;
      state.assets.push({ name: cleanName, path, dataUrl });
      $("asset-filename-input").value = "";
      cropper.clearSelection();
      renderAssetGallery();
      showToast(`図版「${cleanName}」を追加しました！`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // AI prompt & import
  $("btn-copy-prompt").addEventListener("click", async () => {
    const text = buildAiPrompt();
    try {
      await navigator.clipboard.writeText(text);
      showToast("AI用プロンプトをクリップボードにコピーしました！", "success");
    } catch {
      $("json-import-area").value = text;
      showToast("プロンプトを下欄に出力しました（手動でコピーしてください）", "info");
    }
  });

  $("btn-gemini-generate").addEventListener("click", generateWithGeminiApi);

  $("btn-import-replace").addEventListener("click", () => {
    try {
      const parsed = extractJsonFromText($("json-import-area").value);
      const validated = validateUnitData(parsed);
      state.unit = validated;
      syncUnitFormFromState();
      renderQuestionsEditor();
      switchStep("editor");
      showToast(`「${validated.title}」（${validated.questions.length}問）を取り込みました！`, "success");
    } catch (err) {
      showToast(`JSON読込エラー: ${err.message}`, "error");
    }
  });

  $("btn-import-append").addEventListener("click", () => {
    try {
      const parsed = extractJsonFromText($("json-import-area").value);
      const validated = validateUnitData({ ...state.unit, title: state.unit.title || "仮単元", id: state.unit.id || "temp", questions: parsed.questions || [] });
      const offset = state.unit.questions.length;
      for (let i = 0; i < validated.questions.length; i++) {
        state.unit.questions.push({ ...validated.questions[i], id: `q${offset + i + 1}_${Date.now().toString(36).slice(-2)}` });
      }
      renderQuestionsEditor();
      switchStep("editor");
      showToast(`${validated.questions.length}問を追加しました！`, "success");
    } catch (err) {
      showToast(`JSON追加エラー: ${err.message}`, "error");
    }
  });

  $("btn-export-json").addEventListener("click", async () => {
    try {
      const { validated } = buildValidatedUnitForSave({ embedAssetsLocally: false });
      const text = JSON.stringify(validated, null, 2);
      $("json-import-area").value = text;
      await navigator.clipboard.writeText(text).catch(() => {});
      showToast("現在の単元JSONをコピーしました", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // Add questions
  document.querySelectorAll("[data-add-q]").forEach((btn) => {
    btn.addEventListener("click", () => addNewQuestion(btn.dataset.addQ));
  });

  // Save locally for immediate testing
  $("btn-save-local").addEventListener("click", () => {
    try {
      const { validated } = buildValidatedUnitForSave({ embedAssetsLocally: true });
      const others = state.units.filter((u) => u.id !== validated.id);
      others.push(validated);
      others.sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
      state.units = others;
      saveLocalUnits(state.units);
      renderSidebarUnits();
      showToast(`「${validated.title}」をこの端末に保存しました！子ども用アプリですぐ試せます。`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // Publish to private GitHub repo
  $("btn-publish-github").addEventListener("click", async () => {
    if (!state.store) {
      $("gh-config-details").open = true;
      showToast("先に左メニューの「非公開GitHub接続設定」から接続してください。", "error");
      return;
    }
    const btn = $("btn-publish-github");
    btn.disabled = true;
    btn.textContent = "⏳ GitHubへアップロード中...";
    try {
      const { validated, uploadAssets } = buildValidatedUnitForSave({ embedAssetsLocally: false });
      await state.store.saveUnit(validated, uploadAssets);
      state.unit = validated;
      state.isExistingOnRemote = true;
      $("btn-delete-unit").classList.remove("hidden");
      await connectGitHub({ silent: true });
      showToast(`🚀 「${validated.title}」を非公開GitHubへ公開しました！iPadですぐ遊べます。`, "success");
    } catch (err) {
      console.error(err);
      showToast(`公開エラー: ${err.message}`, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "🚀 非公開GitHubへ公開（アップロード）";
    }
  });

  // Download JSON
  $("btn-download-json").addEventListener("click", () => {
    try {
      const { validated } = buildValidatedUnitForSave({ embedAssetsLocally: false });
      const blob = new Blob([JSON.stringify(validated, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${validated.id}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // Delete unit
  $("btn-delete-unit").addEventListener("click", async () => {
    if (!confirm(`単元「${state.unit.title || state.unit.id}」を削除しますか？`)) return;
    try {
      if (state.store && state.isExistingOnRemote) {
        await state.store.deleteUnit(state.unit.id);
      }
      state.units = state.units.filter((u) => u.id !== state.unit.id);
      saveLocalUnits(state.units);
      state.unit = createEmptyUnit("social", state.units);
      state.assets = [];
      state.isExistingOnRemote = false;
      $("btn-delete-unit").classList.add("hidden");
      renderSidebarUnits();
      syncUnitFormFromState();
      renderQuestionsEditor();
      showToast("単元を削除しました", "info");
    } catch (err) {
      showToast(err.message, "error");
    }
  });
}

async function boot() {
  try {
    cropper = new ScanCropper($("scan-canvas"));
    const savedGeminiKey = localStorage.getItem(STORAGE_KEYS.geminiKey);
    if (savedGeminiKey) $("gemini-api-key").value = savedGeminiKey;

    const dCfg = loadDriveSettings();
    $("drive-folder-id").value = dCfg.folderId || DEFAULT_DRIVE_FOLDER_ID;
    $("drive-gemini-model").value = dCfg.geminiModel || DEFAULT_GEMINI_MODEL;
    $("drive-q-count").value = String(dCfg.questionsPerUnit || 15);
    $("drive-folder-link").href = `https://drive.google.com/drive/folders/${encodeURIComponent(dCfg.folderId || DEFAULT_DRIVE_FOLDER_ID)}`;

    bindEvents();
    await connectGitHub({ silent: true });
    syncUnitFormFromState();
    renderAssetGallery();
    renderQuestionsEditor();
  } catch (err) {
    console.error("Admin studio boot error:", err);
    showToast(`画面の初期化エラー: ${err.message}`, "error");
  }
}

boot();
