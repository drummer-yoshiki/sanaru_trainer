// Study Quest - Child iPad Learning App Controller

import {
  BADGE_DEFINITIONS,
  SUBJECTS,
  addDaysToDateKey,
  advanceSession,
  applyKarutaCompletion,
  applySequenceStepOutcomes,
  applySessionResult,
  buildSequenceDrill,
  calculateUnitMastery,
  createSessionState,
  escapeHtml,
  extractCurriculumSections,
  extractVisualPairsFromUnit,
  formatDateKey,
  getEffectiveStreak,
  getLevelInfo,
  getQuestionKey,
  getSequenceStepSummary,
  getUnitDisplayTitle,
  getUnitSection,
  getUnitSubfolderGroup,
  groupUnitsBySubfolder,
  isFillQuestionUnordered,
  isQuestionDue,
  isQuestionReportedOpen,
  isQuestionWeak,
  newProgressData,
  normalizeFocusPlan,
  normalizeSequenceLabel,
  renderRubyText,
  selectSessionQuestions,
  shuffleArray,
  skipCurrentSessionQuestion,
  stripRubyMarkup,
  submitSessionAnswer,
  validateProgressData
} from "./core.js?v=41";
import {
  GitHubStudyStore,
  STORAGE_KEYS,
  loadGitHubConfig,
  saveGitHubConfig
} from "./github.js?v=41";
import { sound } from "./sound.js?v=41";

const URL_PARAMS = new URLSearchParams(location.search);
const IS_TESTPLAY = URL_PARAMS.get("testplay") === "1";
const TESTPLAY_UNIT_ID = URL_PARAMS.get("unit") || "";
const TESTPLAY_DRAFT_KEY = "sanaru_testplay_draft";

const state = {
  view: "home",
  section: "", // Active Duolingo-style Section (e.g. "5年", "6年", "おまけ")
  hierarchyFilter: "all", // Subfolder group filter inside active Section
  units: [],
  draftImages: new Map(), // imagePath -> dataUrl (unsaved crops from Admin Studio test play)
  progress: newProgressData(),
  settings: {
    sessionCount: 7,
    showRuby: true,
    soundEnabled: true,
    verticalPassage: false,
    selectedSection: ""
  },
  store: null,
  syncMode: "demo", // "demo" | "online" | "error"
  selectedUnitForModal: null,
  session: null,
  sessionPhase: "answering", // "answering" | "feedback" | "result"
  currentAnswer: null,
  activeBlankIndex: 0,
  calYear: new Date().getFullYear(),
  calMonth: new Date().getMonth(), // 0..11
  calSelectedDateKey: formatDateKey(),
  character: null, // Loaded exclusively from private repo character.json
  characterImages: {
    normal: null,
    happy: null,
    cheer: null,
    clear: null
  },
  selectedReportReason: "選択肢・答えがおかしい",
  openReports: [],
  focusPlan: normalizeFocusPlan(null)
};

function pickPartnerLine(slotKey, fallbacks = [], vars = {}) {
  const customList = state.character?.lines?.[slotKey];
  const pool = Array.isArray(customList) && customList.length > 0 ? customList : fallbacks;
  if (!pool || pool.length === 0) return "";
  let chosen = String(pool[Math.floor(Math.random() * pool.length)]);
  for (const [k, v] of Object.entries(vars)) {
    chosen = chosen.replaceAll(`{${k}}`, String(v));
  }
  return chosen;
}

function getPartnerImage(slot = "normal") {
  return (
    state.characterImages[slot] ||
    state.characterImages.normal ||
    "./assets/mascot.svg"
  );
}

async function loadPrivateCharacter(store) {
  state.character = null;
  state.characterImages = { normal: null, happy: null, cheer: null, clear: null };
  if (!store) return;
  try {
    const cfg = await store.readCharacterConfig();
    if (!cfg) return;
    state.character = cfg;
    const imgs = cfg.images || {};
    await Promise.all(
      ["normal", "happy", "cheer", "clear"].map(async (slot) => {
        if (!imgs[slot]) return;
        const url = await store.readAssetDataUrl(imgs[slot]).catch(() => null);
        if (url) state.characterImages[slot] = url;
      })
    );
  } catch (err) {
    console.warn("応援キャラ設定の読み込みをスキップしました:", err);
  }
}

const $ = (id) => document.getElementById(id);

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
  }, 2600);
}

function loadLocalSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.settings);
    if (raw) {
      const parsed = JSON.parse(raw);
      state.settings = { ...state.settings, ...parsed };
    }
  } catch { /* ignore */ }
  sound.setEnabled(state.settings.soundEnabled);
}

function saveLocalSettings() {
  sound.setEnabled(state.settings.soundEnabled);
  if (IS_TESTPLAY) return;
  localStorage.setItem(STORAGE_KEYS.settings, JSON.stringify(state.settings));
}

function loadLocalProgress() {
  if (IS_TESTPLAY) {
    state.progress = newProgressData();
    return;
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.progress);
    if (raw) state.progress = validateProgressData(JSON.parse(raw));
  } catch {
    state.progress = newProgressData();
  }
}

function saveLocalProgress() {
  if (IS_TESTPLAY) return;
  localStorage.setItem(STORAGE_KEYS.progress, JSON.stringify(state.progress));
}

function loadCachedLocalUnits() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.localUnits);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch { /* ignore */ }
  return null;
}

function loadCachedOpenReports() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.openReports);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter((r) => r && r.status === "open");
    }
  } catch { /* ignore */ }
  return [];
}

function saveCachedOpenReports() {
  if (IS_TESTPLAY) return;
  try {
    localStorage.setItem(STORAGE_KEYS.openReports, JSON.stringify(state.openReports || []));
  } catch { /* ignore */ }
}

function loadCachedFocusPlan() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.focusPlan);
    if (raw) return normalizeFocusPlan(JSON.parse(raw));
  } catch { /* ignore */ }
  return normalizeFocusPlan(null);
}

function saveCachedFocusPlan() {
  if (IS_TESTPLAY) return;
  try {
    localStorage.setItem(STORAGE_KEYS.focusPlan, JSON.stringify(state.focusPlan || normalizeFocusPlan(null)));
  } catch { /* ignore */ }
}

function applyTestPlayDraftOverlay() {
  if (!IS_TESTPLAY) return;
  try {
    const raw = sessionStorage.getItem(TESTPLAY_DRAFT_KEY);
    if (!raw) return;
    const draft = JSON.parse(raw);
    if (draft?.images && typeof draft.images === "object") {
      for (const [k, v] of Object.entries(draft.images)) {
        if (k && typeof v === "string") state.draftImages.set(k, v);
      }
    }
    if (draft?.unit && draft.unit.id) {
      const idx = state.units.findIndex((u) => u.id === draft.unit.id);
      if (idx >= 0) state.units[idx] = draft.unit;
      else state.units.unshift(draft.unit);
    }
    if (draft?.focusPlan && typeof draft.focusPlan === "object") {
      state.focusPlan = normalizeFocusPlan(draft.focusPlan);
    }
  } catch { /* ignore */ }
}

function setSyncStatus(mode, label) {
  state.syncMode = mode;
  const dot = $("sync-dot");
  dot.className = `sync-dot ${mode}`;
  $("sync-label").textContent = label;
}

async function initGitHubAndLoadData({ silent = true } = {}) {
  const cfg = loadGitHubConfig();
  $("gh-repo").value = cfg.repository;
  $("gh-token").value = cfg.token;

  if (!cfg.repository || !cfg.token) {
    state.store = null;
    const localUnits = loadCachedLocalUnits();
    state.units = localUnits && localUnits.length ? localUnits : [];
    applyTestPlayDraftOverlay();
    setSyncStatus("demo", IS_TESTPLAY ? "🧪 テスト中" : localUnits && localUnits.length ? "ローカル" : "登録待ち");
    renderAll();
    return;
  }

  try {
    setSyncStatus("demo", "同期中...");
    const store = new GitHubStudyStore(cfg.repository, cfg.token);
    await store.verifyPrivate();
    state.store = store;

    if (IS_TESTPLAY) {
      const [remoteUnits, remoteReportsRes, remoteFocusRes] = await Promise.all([
        store.loadAllUnits(),
        store.readReports().catch(() => null),
        store.readFocusPlan().catch(() => null),
        loadPrivateCharacter(store)
      ]);
      if (remoteReportsRes?.data && Array.isArray(remoteReportsRes.data.reports)) {
        state.openReports = remoteReportsRes.data.reports.filter((r) => r && r.status === "open");
      }
      if (remoteFocusRes?.data) {
        state.focusPlan = normalizeFocusPlan(remoteFocusRes.data);
      }
      state.units = remoteUnits;
      applyTestPlayDraftOverlay();
      setSyncStatus("online", "🧪 テスト中");
      renderAll();
      return;
    }

    const [remoteUnits, syncedProgress, remoteReportsRes, remoteFocusRes] = await Promise.all([
      store.loadAllUnits(),
      store.syncProgress(state.progress),
      store.readReports().catch(() => null),
      store.readFocusPlan().catch(() => null),
      loadPrivateCharacter(store)
    ]);

    state.progress = syncedProgress.data;
    saveLocalProgress();

    if (remoteReportsRes?.data && Array.isArray(remoteReportsRes.data.reports)) {
      state.openReports = remoteReportsRes.data.reports.filter((r) => r && r.status === "open");
      saveCachedOpenReports();
    }
    if (remoteFocusRes?.data) {
      state.focusPlan = normalizeFocusPlan(remoteFocusRes.data);
      saveCachedFocusPlan();
    }

    state.units = remoteUnits;
    if (remoteUnits.length > 0) {
      localStorage.setItem(STORAGE_KEYS.localUnits, JSON.stringify(remoteUnits));
    } else {
      localStorage.removeItem(STORAGE_KEYS.localUnits);
    }

    setSyncStatus("online", "同期OK");
    $("gh-status-msg").textContent = `接続中: ${cfg.repository}（登録単元 ${remoteUnits.length} 件）`;
    if (!silent) showToast("GitHubリポジトリと同期しました！", "success");
  } catch (err) {
    console.error(err);
    setSyncStatus("error", "オフライン");
    $("gh-status-msg").textContent = `接続エラー: ${err.message}`;
    const cached = loadCachedLocalUnits();
    state.units = cached && cached.length ? cached : [];
    applyTestPlayDraftOverlay();
    if (!silent) showToast(err.message, "error");
  }
  renderAll();
}

async function resolveImageSrc(imagePath) {
  if (!imagePath) return null;
  if (state.draftImages.has(imagePath)) {
    return state.draftImages.get(imagePath);
  }
  if (imagePath.startsWith("data:") || imagePath.startsWith("blob:") || imagePath.startsWith("http")) {
    return imagePath;
  }
  if (state.store) {
    try {
      return await state.store.readAssetDataUrl(imagePath);
    } catch (err) {
      console.warn("画像の読み込み失敗:", err);
      return null;
    }
  }
  return imagePath;
}

// ==========================================
// Rendering: Header, Home, Stats, Settings
// ==========================================

function renderHeader() {
  const todayKey = formatDateKey();
  const streak = getEffectiveStreak(state.progress.profile, todayKey);
  const lvl = getLevelInfo(state.progress.profile.xp);

  $("hdr-streak").textContent = String(streak);
  $("hdr-xp").textContent = String(state.progress.profile.xp);
  $("hdr-level").textContent = String(lvl.level);

  const dayLog = state.progress.dailyLog[todayKey] || { xp: 0 };
  const goal = state.progress.profile.dailyGoalXp || 60;
  const pct = Math.min(100, Math.round((dayLog.xp / goal) * 100));
  $("daily-xp-now").textContent = String(dayLog.xp);
  $("daily-xp-goal").textContent = String(goal);
  $("daily-progress-fill").style.width = `${pct}%`;

  const mascotEl = $("daily-goal-mascot");
  mascotEl.src = dayLog.xp >= goal ? getPartnerImage("happy") : getPartnerImage("normal");

  const namePill = $("partner-name-pill");
  if (state.character?.name) {
    namePill.textContent = state.character.name;
    namePill.classList.remove("hidden");
  } else {
    namePill.classList.add("hidden");
  }

  if (dayLog.xp >= goal) {
    $("daily-goal-message").textContent = pickPartnerLine("homeGoalDone", [
      "🎉 今日の目標クリア！すごいぞ！"
    ]);
  } else if (dayLog.xp > 0) {
    const remain = goal - dayLog.xp;
    $("daily-goal-message").textContent = pickPartnerLine(
      "homeProgress",
      [`あと {remain} XP で今日の目標クリア！`],
      { remain }
    );
  } else {
    $("daily-goal-message").textContent = pickPartnerLine("homeIdle", [
      "今日も1レッスンやってストリークを伸ばそう！"
    ]);
  }
}

function getAllCandidates({ sectionFilter = null, groupFilter = null, unitIdsFilter = null } = {}) {
  const idSet = Array.isArray(unitIdsFilter) ? new Set(unitIdsFilter) : null;
  const list = [];
  for (const unit of state.units) {
    if (idSet && !idSet.has(unit.id)) continue;
    if (sectionFilter && getUnitSection(unit) !== sectionFilter) continue;
    if (groupFilter && groupFilter !== "all" && getUnitSubfolderGroup(unit) !== groupFilter) continue;
    const dispTitle = getUnitDisplayTitle(unit);
    for (const q of unit.questions) {
      if (isQuestionReportedOpen(unit, q, state.openReports)) continue;
      list.push({ unitId: unit.id, unitTitle: dispTitle, subject: unit.subject, question: q });
    }
  }
  return list;
}

function getActiveFocusUnits() {
  const plan = state.focusPlan;
  if (!plan || !plan.enabled || !Array.isArray(plan.unitIds) || plan.unitIds.length === 0) {
    return [];
  }
  const byId = new Map(state.units.map((u) => [u.id, u]));
  return plan.unitIds.map((id) => byId.get(id)).filter(Boolean);
}

function renderUnitNodeCardHtml(unit, idx, todayKey, { showGroupBadge = false } = {}) {
  const circumference = 2 * Math.PI * 50;
  const offsets = ["", "offset-left", "", "offset-right"];
  const subj = SUBJECTS[unit.subject] || SUBJECTS.social;
  const m = calculateUnitMastery(unit, state.progress, todayKey);
  const dispTitle = getUnitDisplayTitle(unit);
  const offsetClass = offsets[idx % offsets.length];
  const dashOffset = circumference * (1 - m.percent / 100);
  const circleClass = m.stars >= 3 ? "mastered" : unit.subject;
  const starsHtml = [1, 2, 3]
    .map((n) => `<span class="${n <= m.stars ? "" : "unit-star-empty"}">⭐</span>`)
    .join("");
  const karutaCount = extractVisualPairsFromUnit(unit).length;
  const seqCount = Array.isArray(unit.sequences) ? unit.sequences.length : 0;
  const groupBadge = showGroupBadge
    ? `${getUnitSection(unit)} ／ ${getUnitSubfolderGroup(unit)}`
    : "";

  return `
    <div class="unit-node-row ${offsetClass}">
      <div class="unit-stars">${starsHtml}</div>
      <button type="button" class="unit-node-btn" data-unit-id="${escapeHtml(unit.id)}" aria-label="${escapeHtml(dispTitle)}">
        <svg class="unit-ring-svg" viewBox="0 0 112 112">
          <circle class="unit-ring-bg" cx="56" cy="56" r="50"></circle>
          <circle class="unit-ring-fg" cx="56" cy="56" r="50"
            stroke-dasharray="${circumference.toFixed(1)}"
            stroke-dashoffset="${dashOffset.toFixed(1)}"></circle>
        </svg>
        <div class="unit-circle ${circleClass}">${escapeHtml(unit.icon || subj.icon)}</div>
      </button>
      <div class="unit-label">
        ${groupBadge ? `<div class="unit-hierarchy-badge">${escapeHtml(groupBadge)}</div>` : ""}
        <div class="unit-label-title">${escapeHtml(dispTitle)}</div>
        <div class="unit-label-meta">
          <span>マスター ${m.percent}%</span>
          <span>・全${m.total}問</span>
          ${seqCount > 0 ? `<span style="color:#7c3aed;">・🤸順番</span>` : ""}
          ${karutaCount >= 4 ? `<span style="color:#d97706;">・🃏カルタ</span>` : ""}
          ${m.weak > 0 ? `<span style="color:var(--red-dark);">・苦手${m.weak}</span>` : ""}
        </div>
      </div>
    </div>
  `;
}

function renderFocusHomeBanner(todayKey = formatDateKey()) {
  const banner = $("focus-home-banner");
  const focusUnits = getActiveFocusUnits();
  if (focusUnits.length === 0) {
    banner.classList.add("hidden");
    banner.innerHTML = "";
    return;
  }

  const plan = state.focusPlan;
  const masteries = focusUnits.map((u) => calculateUnitMastery(u, state.progress, todayKey));
  const avgPct = Math.round(masteries.reduce((s, m) => s + m.percent, 0) / focusUnits.length);
  const star3Count = masteries.filter((m) => m.stars >= 3).length;
  const previewChips = focusUnits
    .slice(0, 3)
    .map((u) => `<span class="focus-home-chip">${escapeHtml(getUnitDisplayTitle(u))}</span>`)
    .join("");
  const extraChip =
    focusUnits.length > 3 ? `<span class="focus-home-chip">ほか ${focusUnits.length - 3}単元</span>` : "";

  const avatarSrc = getPartnerImage(star3Count === focusUnits.length ? "clear" : avgPct > 0 ? "happy" : "normal");

  banner.classList.remove("hidden");
  banner.innerHTML = `
    <div class="focus-home-top">
      <span class="focus-home-kicker">🎯 いまの重点カリキュラム</span>
      <span class="focus-home-kicker">${star3Count === focusUnits.length ? "👑 完全制覇！" : `★3達成 ${star3Count} / ${focusUnits.length}単元（${avgPct}%）`}</span>
    </div>
    <div class="focus-home-partner-row">
      <img class="focus-home-avatar" src="${avatarSrc}" alt="応援パートナー">
      <div style="min-width:0; flex:1;">
        <h2 class="focus-home-title">${escapeHtml(plan.title || "重点カリキュラム")}</h2>
        ${plan.note ? `<p class="focus-home-note" style="margin-bottom:0;">${escapeHtml(plan.note)}</p>` : ""}
      </div>
    </div>
    <div class="focus-home-progress-track">
      <div class="focus-home-progress-fill" style="width:${avgPct}%"></div>
    </div>
    <div class="focus-home-footer">
      <div class="focus-home-chips">${previewChips}${extraChip}</div>
      <span class="focus-home-cta">一覧を開く →</span>
    </div>
  `;
}

function renderFocusView() {
  const todayKey = formatDateKey();
  const focusUnits = getActiveFocusUnits();
  if (focusUnits.length === 0) {
    switchView("home");
    return;
  }

  const plan = state.focusPlan;
  const planTitle = plan.title || "重点カリキュラム";
  const masteries = focusUnits.map((u) => calculateUnitMastery(u, state.progress, todayKey));
  const avgPct = Math.round(masteries.reduce((s, m) => s + m.percent, 0) / focusUnits.length);
  const star3Count = masteries.filter((m) => m.stars >= 3).length;
  const remainUnits = Math.max(0, focusUnits.length - star3Count);
  const earnedStars = masteries.reduce((s, m) => s + m.stars, 0);
  const maxStars = focusUnits.length * 3;
  const isComplete = star3Count === focusUnits.length && focusUnits.length > 0;

  let rankBadge = "🔥 チャレンジ中！";
  if (isComplete) rankBadge = "👑 COMPLETE!! 完全制覇！";
  else if (avgPct >= 80) rankBadge = "✨ ゴール目前！あと少し！";
  else if (avgPct >= 50) rankBadge = "⚡ 折り返し突破！絶好調！";
  else if (avgPct > 0) rankBadge = "🚀 いいスタート！";

  const partnerSlot = isComplete ? "clear" : avgPct > 0 ? "happy" : "normal";
  const partnerImg = getPartnerImage(partnerSlot);
  const partnerName = state.character?.name || "応援パートナー";
  const speechVars = { title: planTitle, percent: avgPct, remain: remainUnits };
  const speechText = isComplete
    ? pickPartnerLine(
        "focusComplete",
        [
          "うおおお！「{title}」完全制覇だー！！本番も絶対に大丈夫だぜ！！👑🎉",
          "やりきったな！！「{title}」全単元★3達成！最高にかっこいいぞ！🏆✨"
        ],
        speechVars
      )
    : avgPct > 0
      ? pickPartnerLine(
          "focusProgress",
          [
            "いい調子だ！いま達成率 {percent}%！あと {remain} 単元で「{title}」完全制覇だぞ！🔥",
            "ナイスペース！「{title}」も着実に進んでるな！このまま一気に★3まで行こう！✨"
          ],
          speechVars
        )
      : pickPartnerLine(
          "focusStart",
          [
            "よしっ！「{title}」一緒に乗り切ろうぜ！まずは1単元目からスタートだ！🔥",
            "おっ、「{title}」の時間だな！オレがついてるから絶対できるぞ！行こう！✨"
          ],
          speechVars
        );

  const ringCirc = 2 * Math.PI * 48;
  const ringOffset = ringCirc * (1 - avgPct / 100);

  const headerEl = $("focus-page-header");
  headerEl.classList.toggle("is-complete", isComplete);
  headerEl.innerHTML = `
    <div class="focus-home-top">
      <span class="focus-home-kicker">🎯 重点カリキュラム</span>
      <span class="focus-home-kicker">${rankBadge}</span>
    </div>

    <div class="focus-hero-grid">
      <div style="min-width:0;">
        <h2 style="margin:4px 0 4px; font-size:1.42rem; font-weight:900; line-height:1.3;">${escapeHtml(planTitle)}</h2>
        ${plan.note ? `<p style="margin:0; font-size:0.9rem; opacity:0.95; font-weight:700;">${escapeHtml(plan.note)}</p>` : ""}
        <div class="focus-hero-stats">
          <div class="focus-hero-stat">
            <div class="focus-hero-stat-val">⭐ ${earnedStars} / ${maxStars}</div>
            <div class="focus-hero-stat-lbl">獲得スター</div>
          </div>
          <div class="focus-hero-stat">
            <div class="focus-hero-stat-val">👑 ${star3Count} / ${focusUnits.length}</div>
            <div class="focus-hero-stat-lbl">★3マスター</div>
          </div>
          <div class="focus-hero-stat">
            <div class="focus-hero-stat-val">${isComplete ? "🎉 達成!" : `あと ${remainUnits}単元`}</div>
            <div class="focus-hero-stat-lbl">${isComplete ? "完全制覇" : "制覇まで"}</div>
          </div>
        </div>
      </div>

      <div class="focus-ring-wrap" aria-label="全体達成率 ${avgPct}%">
        <svg class="focus-ring-svg" viewBox="0 0 118 118">
          <circle class="focus-ring-bg" cx="59" cy="59" r="48"></circle>
          <circle class="focus-ring-fg" cx="59" cy="59" r="48"
            stroke-dasharray="${ringCirc.toFixed(1)}"
            stroke-dashoffset="${ringOffset.toFixed(1)}"></circle>
        </svg>
        <div class="focus-ring-center">
          <div class="focus-ring-pct">${avgPct}%</div>
          <div class="focus-ring-lbl">全体達成率</div>
        </div>
      </div>
    </div>

    <div class="focus-milestone-wrap">
      <div class="focus-milestone-track">
        <div class="focus-milestone-fill" style="width:${avgPct}%"></div>
      </div>
      <div class="focus-milestone-labels">
        <span>START</span>
        <span>${avgPct >= 25 ? "🌟" : "○"} 25%</span>
        <span>${avgPct >= 50 ? "🌟" : "○"} 50%</span>
        <span>${avgPct >= 75 ? "🌟" : "○"} 75%</span>
        <span>${isComplete ? "👑" : "🏁"} 100%</span>
      </div>
    </div>

    <div class="focus-partner-box">
      <img class="focus-partner-avatar" src="${partnerImg}" alt="${escapeHtml(partnerName)}">
      <div class="focus-partner-bubble">
        <div class="focus-partner-name">${escapeHtml(partnerName)}</div>
        <div>「${escapeHtml(speechText)}」</div>
      </div>
    </div>
  `;

  // Scoped review banner for the focus units only
  const focusCandidates = getAllCandidates({ unitIdsFilter: focusUnits.map((u) => u.id) });
  let weakCount = 0;
  let dueCount = 0;
  for (const item of focusCandidates) {
    const rec = state.progress.questions[getQuestionKey(item.unitId, item.question.id)];
    if (!rec) continue;
    if (isQuestionWeak(rec)) weakCount += 1;
    else if (isQuestionDue(rec, todayKey)) dueCount += 1;
  }
  const revBanner = $("focus-review-banner");
  if (weakCount + dueCount > 0) {
    revBanner.classList.remove("hidden");
    $("focus-review-desc").textContent =
      `重点範囲に 苦手 ${weakCount}問・復習タイミング ${dueCount}問 があります。テスト前に一気に潰そう！`;
  } else {
    revBanner.classList.add("hidden");
  }

  const pathEl = $("focus-unit-path");
  const focusSections = extractCurriculumSections(focusUnits);
  pathEl.innerHTML = focusSections
    .map((sec) => {
      const groups = groupUnitsBySubfolder(sec.units);
      return groups
        .map((grp) => {
          const subj = SUBJECTS[grp.subject] || SUBJECTS.social;
          const masteredInGroup = grp.units.filter(
            (u) => calculateUnitMastery(u, state.progress, todayKey).stars >= 3
          ).length;
          const nodesHtml = grp.units
            .map((u, idx) => renderUnitNodeCardHtml(u, idx, todayKey, { showGroupBadge: false }))
            .join("");
          return `
            <div class="curriculum-group-section">
              <div class="subject-header-banner ${escapeHtml(grp.subject)}">
                <div>
                  <h2>${subj.icon} ${escapeHtml(grp.label)}</h2>
                  <p>${escapeHtml(sec.label)} ／ ★3マスター ${masteredInGroup} / ${grp.units.length}単元</p>
                </div>
                <span class="pill" style="background: rgba(255,255,255,0.25); color: #fff;">${grp.units.length}単元</span>
              </div>
              ${nodesHtml}
            </div>
          `;
        })
        .join("");
    })
    .join("");
  pathEl.querySelectorAll(".unit-node-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      sound.tap();
      openUnitModal(btn.dataset.unitId);
    });
  });
}

function renderHome() {
  const todayKey = formatDateKey();
  renderFocusHomeBanner(todayKey);
  const sections = extractCurriculumSections(state.units);
  const sectionTabsEl = $("section-tabs");
  const sectionCountEl = $("section-unit-count");

  if (sections.length === 0) {
    sectionTabsEl.innerHTML = "";
    sectionCountEl.textContent = "0単元";
    $("hierarchy-filter-bar").classList.add("hidden");
    $("review-banner").classList.add("hidden");
    $("unit-path").innerHTML = `
      <div class="card" style="text-align:center; max-width:480px;">
        <div style="font-size:2.4rem; margin-bottom:8px;">📚</div>
        <div style="font-weight:900; margin-bottom:6px;">まだ問題が登録されていません</div>
        <div style="font-size:0.9rem; color:var(--text-muted);">
          設定タブの「今すぐ教材・進捗を同期」から最新の教材を読み込んでください。
        </div>
      </div>
    `;
    return;
  }

  // Restore last selected section (from memory or saved settings), falling back to the first section
  const validSectionIds = new Set(sections.map((s) => s.id));
  if (!state.section || !validSectionIds.has(state.section)) {
    if (state.settings.selectedSection && validSectionIds.has(state.settings.selectedSection)) {
      state.section = state.settings.selectedSection;
    } else {
      state.section = sections[0].id;
    }
  }
  const activeSectionObj = sections.find((s) => s.id === state.section) || sections[0];
  state.section = activeSectionObj.id;

  sectionTabsEl.innerHTML = sections
    .map((sec, idx) => {
      const isActive = sec.id === state.section;
      const isBonus = sec.id === "おまけ";
      const prefix = isBonus ? "" : `セクション${idx + 1}：`;
      return `
        <button type="button" class="section-tab-btn ${isActive ? "active" : ""} ${isBonus ? "is-bonus" : ""}" data-section-id="${escapeHtml(sec.id)}" role="tab" aria-selected="${isActive ? "true" : "false"}">
          <span>${sec.icon}</span>
          <span>${escapeHtml(prefix + sec.label)}</span>
          <span style="font-size:0.78rem; opacity:0.85;">(${sec.units.length})</span>
        </button>
      `;
    })
    .join("");

  sectionTabsEl.querySelectorAll("[data-section-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextSec = btn.dataset.sectionId;
      if (!nextSec || nextSec === state.section) return;
      sound.tap();
      state.section = nextSec;
      state.hierarchyFilter = "all";
      state.settings.selectedSection = nextSec;
      saveLocalSettings();
      renderHome();
    });
  });

  const sectionUnits = activeSectionObj.units;
  sectionCountEl.textContent = `${sectionUnits.length}単元`;

  // Subfolder groups within the selected section (e.g. "社会", "理科", "文系（上）- 社会", "文系（下）- 国語")
  const allGroups = groupUnitsBySubfolder(sectionUnits);
  const validGroupLabels = new Set(allGroups.map((g) => g.label));
  if (state.hierarchyFilter !== "all" && !validGroupLabels.has(state.hierarchyFilter)) {
    state.hierarchyFilter = "all";
  }

  const filterBar = $("hierarchy-filter-bar");
  if (allGroups.length > 1) {
    filterBar.classList.remove("hidden");
    const chips = [{ key: "all", label: `すべて (${sectionUnits.length})` }].concat(
      allGroups.map((g) => ({
        key: g.label,
        label: `${g.label} (${g.units.length})`
      }))
    );
    filterBar.innerHTML = chips
      .map(
        (c) => `
        <button type="button" class="filter-chip ${state.hierarchyFilter === c.key ? "active" : ""}" data-filter-key="${escapeHtml(c.key)}">
          ${escapeHtml(c.label)}
        </button>
      `
      )
      .join("");
    filterBar.querySelectorAll(".filter-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        sound.tap();
        state.hierarchyFilter = btn.dataset.filterKey || "all";
        renderHome();
      });
    });
  } else {
    filterBar.classList.add("hidden");
    filterBar.innerHTML = "";
  }

  // Review / Weak banner scoped to current Section (and subfolder filter if active)
  const scopedCandidates = getAllCandidates({
    sectionFilter: state.section,
    groupFilter: state.hierarchyFilter
  });
  let weakCount = 0;
  let dueCount = 0;
  for (const item of scopedCandidates) {
    const rec = state.progress.questions[getQuestionKey(item.unitId, item.question.id)];
    if (!rec) continue;
    if (isQuestionWeak(rec)) weakCount += 1;
    else if (isQuestionDue(rec, todayKey)) dueCount += 1;
  }

  const reviewBanner = $("review-banner");
  if (weakCount + dueCount > 0) {
    reviewBanner.classList.remove("hidden");
    const scopeLabel =
      state.hierarchyFilter !== "all" ? `${state.section}・${state.hierarchyFilter}` : state.section;
    $("review-banner-desc").textContent =
      `${scopeLabel}に 苦手 ${weakCount}問・復習タイミング ${dueCount}問 があります。ここで一気に定着させよう！`;
  } else {
    reviewBanner.classList.add("hidden");
  }

  const visibleGroups =
    state.hierarchyFilter === "all"
      ? allGroups
      : allGroups.filter((g) => g.label === state.hierarchyFilter);

  const circumference = 2 * Math.PI * 50;
  const offsets = ["", "offset-left", "", "offset-right"];

  const pathEl = $("unit-path");
  pathEl.innerHTML = visibleGroups
    .map((grp) => {
      const subj = SUBJECTS[grp.subject] || SUBJECTS.social;
      const masteredInGroup = grp.units.filter(
        (u) => calculateUnitMastery(u, state.progress, todayKey).stars >= 3
      ).length;
      const nodesHtml = grp.units
        .map((unit, idx) => {
          const m = calculateUnitMastery(unit, state.progress, todayKey);
          const dispTitle = getUnitDisplayTitle(unit);
          const offsetClass = offsets[idx % offsets.length];
          const dashOffset = circumference * (1 - m.percent / 100);
          const circleClass = m.stars >= 3 ? "mastered" : unit.subject;
          const starsHtml = [1, 2, 3]
            .map((n) => `<span class="${n <= m.stars ? "" : "unit-star-empty"}">⭐</span>`)
            .join("");

          const karutaCount = extractVisualPairsFromUnit(unit).length;
          const seqCount = Array.isArray(unit.sequences) ? unit.sequences.length : 0;
          return `
            <div class="unit-node-row ${offsetClass}">
              <div class="unit-stars">${starsHtml}</div>
              <button type="button" class="unit-node-btn" data-unit-id="${escapeHtml(unit.id)}" aria-label="${escapeHtml(dispTitle)}">
                <svg class="unit-ring-svg" viewBox="0 0 112 112">
                  <circle class="unit-ring-bg" cx="56" cy="56" r="50"></circle>
                  <circle class="unit-ring-fg" cx="56" cy="56" r="50"
                    stroke-dasharray="${circumference.toFixed(1)}"
                    stroke-dashoffset="${dashOffset.toFixed(1)}"></circle>
                </svg>
                <div class="unit-circle ${circleClass}">${escapeHtml(unit.icon || subj.icon)}</div>
              </button>
              <div class="unit-label">
                <div class="unit-label-title">${escapeHtml(dispTitle)}</div>
                <div class="unit-label-meta">
                  <span>マスター ${m.percent}%</span>
                  <span>・全${m.total}問</span>
                  ${seqCount > 0 ? `<span style="color:#7c3aed;">・🤸順番</span>` : ""}
                  ${karutaCount >= 4 ? `<span style="color:#d97706;">・🃏カルタ</span>` : ""}
                  ${m.weak > 0 ? `<span style="color:var(--red-dark);">・苦手${m.weak}</span>` : ""}
                </div>
              </div>
            </div>
          `;
        })
        .join("");

      return `
        <div class="curriculum-group-section">
          <div class="subject-header-banner ${escapeHtml(grp.subject)}">
            <div>
              <h2>${subj.icon} ${escapeHtml(grp.label)}</h2>
              <p>${escapeHtml(state.section)} ／ ★3マスター ${masteredInGroup} / ${grp.units.length}単元</p>
            </div>
            <span class="pill" style="background: rgba(255,255,255,0.25); color: #fff;">${grp.units.length}単元</span>
          </div>
          ${nodesHtml}
        </div>
      `;
    })
    .join("");

  pathEl.querySelectorAll(".unit-node-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      sound.tap();
      openUnitModal(btn.dataset.unitId);
    });
  });
}

function renderStats() {
  const todayKey = formatDateKey();
  const lvl = getLevelInfo(state.progress.profile.xp);
  $("stats-level").textContent = String(lvl.level);
  $("stats-title").textContent = lvl.title;
  $("stats-total-xp").textContent = String(state.progress.profile.xp);
  $("stats-longest-streak").textContent = String(state.progress.profile.longestStreak);
  $("stats-sessions").textContent = String(state.progress.profile.sessionsCompleted);
  $("stats-next-level").textContent = `次のレベルまで ${lvl.requiredForNext - lvl.currentXpInLevel} XP`;
  $("stats-level-bar").style.width = `${Math.round(lvl.progressRatio * 100)}%`;

  // Duolingo-style monthly streak calendar
  renderMonthlyCalendar(todayKey);

  // Weak questions list
  const weakItems = [];
  for (const c of getAllCandidates()) {
    const rec = state.progress.questions[getQuestionKey(c.unitId, c.question.id)];
    if (rec && isQuestionWeak(rec)) {
      weakItems.push({ ...c, rec });
    }
  }
  weakItems.sort((a, b) => (b.rec.wrong - a.rec.wrong) || (a.rec.box - b.rec.box));

  const weakBtn = $("btn-stats-weak-start");
  weakBtn.classList.toggle("hidden", weakItems.length === 0);

  const weakEl = $("weak-list");
  if (weakItems.length === 0) {
    weakEl.innerHTML = `<div style="color:var(--text-muted); font-weight:700; padding:8px 0;">現在「苦手」な問題はありません！この調子！🎉</div>`;
  } else {
    weakEl.innerHTML = weakItems
      .slice(0, 8)
      .map(
        (w) => `
        <div class="weak-item">
          <div style="display:flex; justify-content:space-between; gap:8px; margin-bottom:4px;">
            <span class="pill ${w.subject === "science" ? "pill-blue" : w.subject === "bonus" ? "pill-purple" : "pill-green"}">${escapeHtml(w.unitTitle)}</span>
            <span style="font-size:0.8rem; font-weight:800; color:var(--red-text);">間違い ${w.rec.wrong}回</span>
          </div>
          <div style="font-weight:800; font-size:0.94rem;">${renderRubyText(w.question.prompt, state.settings.showRuby)}</div>
        </div>
      `
      )
      .join("");
  }

  // Badges
  const earned = new Set(state.progress.badges);
  $("badges-grid").innerHTML = BADGE_DEFINITIONS.map((b) => {
    const ok = earned.has(b.id);
    return `
      <div class="badge-card ${ok ? "earned" : "locked"}">
        <div class="badge-icon">${b.icon}</div>
        <div class="badge-title">${escapeHtml(b.title)}</div>
        <div class="badge-desc">${escapeHtml(b.desc)}</div>
      </div>
    `;
  }).join("");
}

function renderMonthlyCalendar(todayKey = formatDateKey()) {
  const year = state.calYear;
  const month = state.calMonth; // 0..11
  const now = new Date();
  const isCurrentOrFutureMonth =
    year > now.getFullYear() || (year === now.getFullYear() && month >= now.getMonth());

  $("cal-month-label").textContent = `${year}年${month + 1}月`;
  $("cal-next-month").disabled = isCurrentOrFutureMonth;

  const firstDow = new Date(year, month, 1).getDay(); // 0=Sun..6=Sat
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  const hasStudied = (dk) => Boolean(state.progress.dailyLog[dk]?.xp > 0);
  let studiedDaysInMonth = 0;

  const cells = [];
  for (let i = 0; i < firstDow; i++) {
    cells.push(`<div class="cal-cell empty" aria-hidden="true"></div>`);
  }

  for (let day = 1; day <= daysInMonth; day++) {
    const dk = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const dow = (firstDow + day - 1) % 7;
    const studied = hasStudied(dk);
    if (studied) studiedDaysInMonth += 1;

    const isToday = dk === todayKey;
    const isFuture = dk > todayKey;
    const isSelected = dk === state.calSelectedDateKey;

    let streakClass = "";
    if (studied) {
      const prevStudied = dow > 0 && day > 1 && hasStudied(addDaysToDateKey(dk, -1));
      const nextStudied = dow < 6 && day < daysInMonth && hasStudied(addDaysToDateKey(dk, 1));
      if (prevStudied && nextStudied) streakClass = "streak-mid";
      else if (prevStudied) streakClass = "streak-end";
      else if (nextStudied) streakClass = "streak-start";
    }

    const cls = [
      "cal-cell",
      studied ? "studied" : "",
      streakClass,
      isToday ? "today" : "",
      isFuture ? "future" : "",
      isSelected ? "selected" : ""
    ]
      .filter(Boolean)
      .join(" ");

    cells.push(`
      <button type="button" class="${cls}" data-cal-date="${dk}" aria-label="${month + 1}月${day}日">
        <span class="cal-num">${day}</span>
      </button>
    `);
  }

  $("cal-month-summary").textContent = `🔥 この月 ${studiedDaysInMonth}日`;
  const gridEl = $("calendar-grid");
  gridEl.innerHTML = cells.join("");

  gridEl.querySelectorAll("[data-cal-date]").forEach((btn) => {
    btn.addEventListener("click", () => {
      sound.tap();
      state.calSelectedDateKey = btn.dataset.calDate;
      renderMonthlyCalendar(todayKey);
    });
  });

  // Update selected day detail bar
  const detailEl = $("cal-day-detail");
  const selKey = state.calSelectedDateKey;
  if (selKey) {
    const [, sm, sd] = selKey.split("-");
    const log = state.progress.dailyLog[selKey];
    if (log && log.xp > 0) {
      detailEl.className = "cal-day-detail has-log";
      detailEl.textContent = `🔥 ${Number(sm)}月${Number(sd)}日：${log.xp} XP（${log.sessions || 1}レッスン・${log.questions || 0}問クリア！）`;
    } else {
      detailEl.className = "cal-day-detail";
      detailEl.textContent = `${Number(sm)}月${Number(sd)}日：学習記録はありません`;
    }
  } else {
    detailEl.className = "cal-day-detail";
    detailEl.textContent = "日付をタップするとその日のXPが見られます";
  }
}

function renderSettings() {
  const syncSeg = (containerId, currentVal) => {
    $(containerId)
      .querySelectorAll(".seg-btn")
      .forEach((btn) => btn.classList.toggle("active", btn.dataset.val === String(currentVal)));
  };
  syncSeg("seg-session-count", state.settings.sessionCount);
  syncSeg("seg-daily-goal", state.progress.profile.dailyGoalXp || 60);
  syncSeg("seg-ruby", state.settings.showRuby);
  syncSeg("seg-sound", state.settings.soundEnabled);
}

function renderAll() {
  renderHeader();
  if (state.view === "home") renderHome();
  if (state.view === "focus") renderFocusView();
  if (state.view === "stats") renderStats();
  if (state.view === "settings") renderSettings();
}

function switchView(viewName) {
  state.view = viewName;
  ["home", "focus", "stats", "settings"].forEach((v) => {
    $(`view-${v}`).classList.toggle("hidden", v !== viewName);
  });
  const navHighlight = viewName === "focus" ? "home" : viewName;
  document.querySelectorAll(".nav-item").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === navHighlight);
  });
  renderAll();
}

// ==========================================
// Unit Modal & Session Engine
// ==========================================

function openUnitModal(unitId) {
  const unit = state.units.find((u) => u.id === unitId);
  if (!unit) return;
  state.selectedUnitForModal = unit;
  const m = calculateUnitMastery(unit, state.progress);

  $("um-icon").textContent = unit.icon || SUBJECTS[unit.subject]?.icon || "📘";
  const secLabel = getUnitSection(unit);
  const subGroup = getUnitSubfolderGroup(unit);
  const hLabel = subGroup ? `${secLabel} ／ ${subGroup}` : secLabel;
  const umHierarchy = $("um-hierarchy");
  if (hLabel) {
    umHierarchy.textContent = hLabel;
    umHierarchy.classList.remove("hidden");
  } else {
    umHierarchy.classList.add("hidden");
  }
  $("um-title").textContent = getUnitDisplayTitle(unit);
  const reportedSkippedCount = unit.questions.filter((q) =>
    isQuestionReportedOpen(unit, q, state.openReports)
  ).length;
  const subText = unit.subtitle || `${SUBJECTS[unit.subject]?.name}の単元`;
  $("um-subtitle").textContent =
    reportedSkippedCount > 0 ? `${subText}（※通報中の${reportedSkippedCount}問は一時スキップ中）` : subText;
  $("um-mastery").textContent = `${m.percent}%`;
  $("um-total").textContent = `${Math.max(0, m.total - reportedSkippedCount)}問`;
  $("um-weak").textContent = `${m.weak}問`;

  const stageBanner = $("um-stage-banner");
  const activeUnseen = Math.max(0, m.unseen - reportedSkippedCount);
  const activeUnmastered = Math.max(0, m.unmastered - reportedSkippedCount);
  stageBanner.classList.toggle("is-mastered", m.stars >= 3);
  if (m.stars >= 3) {
    stageBanner.textContent = "👑 ★3マスター達成！復習で記憶をキープしよう";
  } else if (m.stars === 0) {
    stageBanner.textContent = `⭐ ★1を目指して：まずは基本問題から！（未挑戦 残り${activeUnseen}問）`;
  } else if (m.stars === 1) {
    stageBanner.textContent =
      activeUnseen > 0
        ? `⭐ ★2を目指して：いろんな形式で全問チャレンジ！（未挑戦 残り${activeUnseen}問）`
        : `⭐ ★2を目指して：全問クリア済み！定着アップ中（★3まで 残り${activeUnmastered}問）`;
  } else {
    stageBanner.textContent =
      activeUnseen > 0
        ? `🌟 ★3を目指して：未挑戦 残り${activeUnseen}問＋未定着を総仕上げ！`
        : `🌟 ★3を目指して：未定着を優先して総仕上げ！（マスターまで 残り${activeUnmastered}問）`;
  }

  const seqList = Array.isArray(unit.sequences) ? unit.sequences : [];
  const seqBtn = $("um-sequence-btn");
  seqBtn.classList.toggle("hidden", seqList.length === 0);
  if (seqList.length > 0) {
    const names = seqList.map((s) => s.title).join("・");
    seqBtn.textContent = `🤸 順番マスター（${names}）`;
  }
  $("um-start-btn").textContent = seqList.length > 0 ? "▶ 通常クイズ形式で解く" : "▶ 学習スタート！";

  const weakBtn = $("um-weak-btn");
  weakBtn.classList.toggle("hidden", m.weak === 0);

  const karutaPairs = extractVisualPairsFromUnit(unit);
  const karutaBtn = $("um-karuta-btn");
  karutaBtn.classList.toggle("hidden", karutaPairs.length < 4);
  if (karutaPairs.length >= 4) {
    const kBest = Number(state.progress.unitStats?.[unit.id]?.karutaBest || 0);
    karutaBtn.textContent = `🃏 無限カルタ（${karutaPairs.length}ペア${kBest > 0 ? `・ベスト${kBest}` : ""}）に挑戦！`;
  }

  const arrangedCount = unit.questions.filter(
    (q) => q.origin === "arranged" && !isQuestionReportedOpen(unit, q, state.openReports)
  ).length;
  const arrangedBtn = $("um-arranged-btn");
  arrangedBtn.classList.toggle("hidden", arrangedCount === 0);
  if (arrangedCount > 0) {
    arrangedBtn.textContent = `🎲 ランダム問題（${arrangedCount}問）に挑戦`;
  }
  $("unit-modal").classList.remove("hidden");
}

function closeUnitModal() {
  $("unit-modal").classList.add("hidden");
  state.selectedUnitForModal = null;
}

function startSession({ mode, unit = null, sectionFilter = null, groupFilter = null, unitIdsFilter = null, originFilter = null }) {
  closeUnitModal();
  const dispTitle = unit ? getUnitDisplayTitle(unit) : "";
  let candidates = unit
    ? unit.questions
        .filter((q) => !isQuestionReportedOpen(unit, q, state.openReports))
        .map((q) => ({ unitId: unit.id, unitTitle: dispTitle, subject: unit.subject, question: q }))
    : getAllCandidates({ sectionFilter, groupFilter, unitIdsFilter });

  if (originFilter === "arranged") {
    candidates = candidates.filter((c) => c.question.origin === "arranged");
  }

  const unitStars = unit ? calculateUnitMastery(unit, state.progress).stars : null;
  const selected = selectSessionQuestions(candidates, state.progress, {
    count: state.settings.sessionCount,
    mode,
    unitStars
  });

  if (selected.length === 0) {
    showToast("出題できる問題がありませんでした。", "info");
    return;
  }

  state.session = createSessionState(selected, {
    mode,
    unitId: unit ? unit.id : null,
    unitTitle: unit ? dispTitle : mode === "weak" ? "苦手特訓" : "今日の復習"
  });
  state.sessionPhase = "answering";

  document.body.classList.add("in-session");
  $("session-overlay").classList.remove("hidden");
  $("result-screen").classList.add("hidden");
  $("session-stage").classList.remove("hidden");
  $("session-footer").classList.remove("hidden");
  $("session-report-btn").classList.remove("hidden");

  renderCurrentQuestion();
}

function exitSession() {
  document.body.classList.remove("in-session");
  $("session-overlay").classList.add("hidden");
  state.session = null;
  renderAll();
}

async function renderCurrentQuestion() {
  const session = state.session;
  if (!session || session.finished) return;

  const entry = session.queue[session.currentIndex];
  const q = entry.question;
  state.sessionPhase = "answering";

  // Initialize answer state per question type
  if (q.type === "choice") {
    state.currentAnswer = null;
  } else if (q.type === "fill_tiles") {
    state.currentAnswer = Array(q.blanks.length).fill(null);
    state.activeBlankIndex = 0;
  } else if (q.type === "order") {
    state.currentAnswer = [];
  }

  // Progress bar & combo
  const ratio = Math.min(100, Math.round((session.completedUnique / Math.max(1, session.totalUnique)) * 100));
  $("session-progress-fill").style.width = `${ratio}%`;
  const comboEl = $("session-combo");
  if (session.combo >= 2) {
    comboEl.classList.remove("hidden");
    comboEl.textContent = `🔥 ${session.combo}連続!`;
  } else {
    comboEl.classList.add("hidden");
  }

  // Reset footer
  const footer = $("session-footer");
  footer.className = "session-footer";
  $("feedback-content").innerHTML = "";
  const actionBtn = $("session-action-btn");
  actionBtn.textContent = "答え合わせ";
  actionBtn.className = "btn btn-primary btn-lg";
  actionBtn.disabled = true;

  // Resolve question image & optional choice images (for image 4-choice mode)
  const imgSrc = q.image ? await resolveImageSrc(q.image) : null;
  if (q.type === "choice" && Array.isArray(entry.displayChoices)) {
    const hasChoiceImgs = entry.displayChoices.some((ch) => Boolean(ch.image));
    if (hasChoiceImgs) {
      entry.resolvedChoiceImages = await Promise.all(
        entry.displayChoices.map((ch) => (ch.image ? resolveImageSrc(ch.image) : Promise.resolve(null)))
      );
    } else {
      entry.resolvedChoiceImages = null;
    }
  }
  const typeLabel =
    q.type === "choice"
      ? q.choiceMode === "image"
        ? "画像4択クイズ"
        : "4択クイズ"
      : q.type === "fill_tiles"
        ? "語群タップ穴埋め"
        : "並べ替え";

  const retryText = pickPartnerLine("retry", ["先ほど間違えた問題に再チャレンジ！"]);
  const hasPassage = Boolean(q.passage && String(q.passage).trim());
  const hasMediaCol = Boolean(imgSrc || hasPassage);
  const isVertical = Boolean(state.settings.verticalPassage);

  const passageCardHtml = hasPassage
    ? `
      <div class="question-passage-card">
        <div class="question-passage-head">
          <span class="question-passage-title">📖 ${escapeHtml(q.passageTitle || "読解本文（抜粋）")}</span>
          <button type="button" class="passage-mode-btn" id="btn-toggle-passage-dir">
            ${isVertical ? "横書きにする" : "縦書きにする"}
          </button>
        </div>
        <div class="question-passage-body ${isVertical ? "vertical" : ""}" id="q-passage-body">
          ${formatPassageHtml(q.passage)}
        </div>
      </div>
    `
    : "";

  const imageCardHtml = imgSrc
    ? `
      <div class="question-image-card" id="q-image-card" title="タップで拡大">
        <img src="${imgSrc}" alt="問題の図">
        <div class="question-image-caption">🔍 ${escapeHtml(q.imageCaption || "タップすると大きく見られます")}</div>
      </div>
    `
    : "";

  const stage = $("session-stage");
  stage.innerHTML = `
    ${entry.isRetry ? `<div class="retry-banner">🔁 ${escapeHtml(retryText)}</div>` : ""}
    <div class="question-layout ${hasMediaCol ? "has-image" : ""}">
      ${hasMediaCol ? `<div class="question-media-col">${passageCardHtml}${imageCardHtml}</div>` : ""}
      <div class="question-main">
        <div class="question-kicker">
          <span class="pill pill-blue">${typeLabel}</span>
          ${isFillQuestionUnordered(q) ? `<span class="pill pill-green">🔀 順不同OK</span>` : ""}
          ${q.origin === "arranged" ? `<span class="pill pill-purple">🎲 ランダム問題</span>` : ""}
          ${q.tag ? `<span class="pill">${escapeHtml(q.tag)}</span>` : ""}
        </div>
        <div class="question-prompt" id="q-prompt"></div>
        <div id="q-interaction"></div>
      </div>
    </div>
  `;

  if (imgSrc) {
    $("q-image-card").addEventListener("click", () => {
      $("lightbox-img").src = imgSrc;
      $("lightbox").classList.remove("hidden");
    });
  }

  if (hasPassage) {
    const dirBtn = $("btn-toggle-passage-dir");
    const bodyEl = $("q-passage-body");
    if (dirBtn && bodyEl) {
      dirBtn.addEventListener("click", () => {
        sound.tap();
        state.settings.verticalPassage = !state.settings.verticalPassage;
        saveLocalSettings();
        const v = state.settings.verticalPassage;
        bodyEl.classList.toggle("vertical", v);
        dirBtn.textContent = v ? "横書きにする" : "縦書きにする";
      });
    }
  }

  renderQuestionInteraction(entry);
}

function formatPassageHtml(text) {
  const html = renderRubyText(text, state.settings.showRuby);
  return html.replace(/\*\*([^*]+)\*\*/g, '<span class="passage-highlight">$1</span>');
}

function formatPromptWithBold(text) {
  const html = renderRubyText(text, state.settings.showRuby);
  return html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

function renderQuestionInteraction(entry) {
  const q = entry.question;
  const promptEl = $("q-prompt");
  const container = $("q-interaction");

  if (q.type === "choice") {
    promptEl.innerHTML = formatPromptWithBold(q.prompt);
    const isImageChoice =
      q.choiceMode === "image" &&
      Array.isArray(entry.resolvedChoiceImages) &&
      entry.resolvedChoiceImages.some(Boolean);

    if (isImageChoice) {
      container.innerHTML = `
        <div class="choices-grid choices-grid-images" id="choice-images-grid">
          ${entry.displayChoices
            .map((ch, idx) => {
              const src = entry.resolvedChoiceImages[idx];
              return `
                <button type="button" class="choice-btn choice-btn-image" data-orig-index="${ch.origIndex}">
                  <span class="choice-num">${idx + 1}</span>
                  <div class="choice-img-wrap">
                    ${src ? `<img src="${src}" alt="選択肢${idx + 1}">` : `<span style="color:var(--text-muted);">画像読込エラー</span>`}
                  </div>
                  <div class="choice-img-reveal-label">${renderRubyText(ch.label, state.settings.showRuby)}</div>
                </button>
              `;
            })
            .join("")}
        </div>
      `;
    } else {
      container.innerHTML = `
        <div class="choices-grid">
          ${entry.displayChoices
            .map(
              (ch, idx) => `
            <button type="button" class="choice-btn" data-orig-index="${ch.origIndex}">
              <span class="choice-num">${idx + 1}</span>
              <span>${renderRubyText(ch.label, state.settings.showRuby)}</span>
            </button>
          `
            )
            .join("")}
        </div>
      `;
    }
    container.querySelectorAll(".choice-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (state.sessionPhase !== "answering") return;
        sound.tap();
        state.currentAnswer = Number(btn.dataset.origIndex);
        container.querySelectorAll(".choice-btn").forEach((b) => b.classList.remove("selected"));
        btn.classList.add("selected");
        $("session-action-btn").disabled = false;
      });
    });
    return;
  }

  if (q.type === "fill_tiles") {
    const renderFill = () => {
      // Replace `[ 1 ]`, `[ 2 ]` markers in prompt with interactive slots
      let blankIdx = 0;
      const rawHtml = formatPromptWithBold(q.prompt);
      const replaced = rawHtml.replace(/\[\s*\d+\s*\]/g, () => {
        const i = blankIdx++;
        const val = state.currentAnswer[i];
        const isActive = i === state.activeBlankIndex;
        const label = val ? renderRubyText(val, state.settings.showRuby) : `（ ${i + 1} ）`;
        return `<button type="button" class="blank-slot ${val ? "filled" : ""} ${isActive ? "active" : ""}" data-blank-index="${i}">${label}</button>`;
      });
      // If prompt had no `[ 1 ]` markers, append slots automatically
      if (blankIdx === 0) {
        const extraSlots = q.blanks
          .map((_, i) => {
            const val = state.currentAnswer[i];
            const label = val ? renderRubyText(val, state.settings.showRuby) : `（ ${i + 1} ）`;
            return `<button type="button" class="blank-slot ${val ? "filled" : ""} ${i === state.activeBlankIndex ? "active" : ""}" data-blank-index="${i}">${label}</button>`;
          })
          .join(" ");
        promptEl.innerHTML = `${rawHtml}<div style="margin-top:12px;">${extraSlots}</div>`;
      } else {
        promptEl.innerHTML = replaced;
      }

      // Track used tile counts so duplicate words work cleanly
      const usedCounts = {};
      for (const ans of state.currentAnswer) {
        if (ans) usedCounts[ans] = (usedCounts[ans] || 0) + 1;
      }
      const tempCounts = { ...usedCounts };

      container.innerHTML = `
        <div style="font-size:0.86rem; color:var(--text-muted); font-weight:700; margin-bottom:8px;">
          下の語群をタップして空欄に入れよう（空欄をタップすると外せます）
        </div>
        <div class="tile-bank">
          ${entry.displayTiles
            .map((t) => {
              let isUsed = false;
              if (tempCounts[t.label] > 0) {
                isUsed = true;
                tempCounts[t.label] -= 1;
              }
              return `<button type="button" class="word-tile ${isUsed ? "used" : ""}" data-tile-label="${escapeHtml(t.label)}">${renderRubyText(t.label, state.settings.showRuby)}</button>`;
            })
            .join("")}
        </div>
      `;

      promptEl.querySelectorAll(".blank-slot").forEach((slotBtn) => {
        slotBtn.addEventListener("click", () => {
          if (state.sessionPhase !== "answering") return;
          sound.tap();
          const idx = Number(slotBtn.dataset.blankIndex);
          if (state.currentAnswer[idx] !== null) {
            state.currentAnswer[idx] = null;
          }
          state.activeBlankIndex = idx;
          renderFill();
        });
      });

      container.querySelectorAll(".word-tile").forEach((tileBtn) => {
        tileBtn.addEventListener("click", () => {
          if (state.sessionPhase !== "answering") return;
          sound.tap();
          const label = tileBtn.dataset.tileLabel;
          let targetIdx = state.activeBlankIndex;
          if (state.currentAnswer[targetIdx] !== null) {
            const firstEmpty = state.currentAnswer.findIndex((v) => v === null);
            if (firstEmpty === -1) return;
            targetIdx = firstEmpty;
          }
          state.currentAnswer[targetIdx] = label;
          const nextEmpty = state.currentAnswer.findIndex((v) => v === null);
          if (nextEmpty !== -1) state.activeBlankIndex = nextEmpty;
          renderFill();
        });
      });

      $("session-action-btn").disabled = state.currentAnswer.some((v) => v === null);
    };

    renderFill();
    return;
  }

  if (q.type === "order") {
    promptEl.innerHTML = formatPromptWithBold(q.prompt);
    const renderOrder = () => {
      const chosen = state.currentAnswer;
      const chosenSet = new Set(chosen.map((c) => c.id));

      container.innerHTML = `
        <div class="order-answer-box">
          ${
            chosen.length === 0
              ? `<div class="order-placeholder">下のカードを正しい順にタップして並べよう</div>`
              : chosen
                  .map(
                    (c, idx) => `
                  <button type="button" class="order-slot-item" data-remove-idx="${idx}">
                    <span class="order-step-badge">${idx + 1}</span>
                    <span>${renderRubyText(c.label, state.settings.showRuby)}</span>
                  </button>
                `
                  )
                  .join("")
          }
        </div>
        <div class="tile-bank">
          ${entry.displayTiles
            .map(
              (t) => `
              <button type="button" class="word-tile ${chosenSet.has(t.id) ? "used" : ""}" data-tile-id="${escapeHtml(t.id)}">
                ${renderRubyText(t.label, state.settings.showRuby)}
              </button>
            `
            )
            .join("")}
        </div>
      `;

      container.querySelectorAll(".order-slot-item").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (state.sessionPhase !== "answering") return;
          sound.tap();
          const idx = Number(btn.dataset.removeIdx);
          state.currentAnswer.splice(idx, 1);
          renderOrder();
        });
      });

      container.querySelectorAll(".word-tile").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (state.sessionPhase !== "answering") return;
          sound.tap();
          const tile = entry.displayTiles.find((t) => t.id === btn.dataset.tileId);
          if (!tile) return;
          state.currentAnswer.push(tile);
          renderOrder();
        });
      });

      $("session-action-btn").disabled = state.currentAnswer.length !== q.items.length;
    };
    renderOrder();
  }
}

function getFormattedCorrectAnswer(q) {
  if (q.type === "choice") return renderRubyText(q.choices[q.answerIndex], state.settings.showRuby);
  if (q.type === "fill_tiles") {
    const joined = q.blanks.map((b, i) => `(${i + 1}) ${renderRubyText(b, state.settings.showRuby)}`).join(" ／ ");
    return isFillQuestionUnordered(q) ? `${joined}（順不同）` : joined;
  }
  if (q.type === "order") {
    return q.items.map((it) => renderRubyText(it, state.settings.showRuby)).join(" → ");
  }
  return "";
}

function handleSessionAction() {
  const session = state.session;
  if (!session) return;

  if (state.sessionPhase === "answering") {
    const entry = session.queue[session.currentIndex];
    const q = entry.question;
    const payload =
      q.type === "order" ? state.currentAnswer.map((t) => t.label) : state.currentAnswer;

    const result = submitSessionAnswer(session, payload);
    state.sessionPhase = "feedback";

    // Highlight choice buttons if applicable (and reveal labels on image-choice cards)
    if (q.type === "choice") {
      const imgGrid = $("choice-images-grid");
      if (imgGrid) imgGrid.classList.add("revealed");
      document.querySelectorAll(".choice-btn").forEach((btn) => {
        btn.disabled = true;
        const idx = Number(btn.dataset.origIndex);
        if (idx === q.answerIndex) btn.classList.add("correct");
        else if (idx === state.currentAnswer && !result.isCorrect) btn.classList.add("wrong");
      });
    }

    const footer = $("session-footer");
    const actionBtn = $("session-action-btn");
    if (result.isCorrect) {
      sound.correct(result.combo);
      footer.className = "session-footer correct";
      actionBtn.className = "btn btn-primary btn-lg";
      const msg =
        result.combo >= 3
          ? pickPartnerLine("combo", ["すごい連続正解！絶好調だ！🔥", "止まらないな！ナイス連続！✨"], {
              combo: result.combo
            })
          : pickPartnerLine("correct", ["正解！🎉", "バッチリ！✨", "お見事！👏", "すごいぞ！🔥"]);
      const avatarHtml = state.character
        ? `<img class="feedback-avatar" src="${getPartnerImage("happy")}" alt="">`
        : "";
      $("feedback-content").innerHTML = `
        <div class="feedback-partner-row">
          ${avatarHtml}
          <div>
            <div class="feedback-heading">${escapeHtml(msg)} ${result.combo >= 2 ? `<span class="pill pill-orange">${result.combo}連続!</span>` : ""}</div>
            ${q.explanation ? `<div class="feedback-detail">${renderRubyText(q.explanation, state.settings.showRuby)}</div>` : ""}
          </div>
        </div>
      `;
    } else {
      sound.wrong();
      footer.className = "session-footer wrong";
      actionBtn.className = "btn btn-danger btn-lg";
      const wrongMsg = pickPartnerLine("wrong", ["惜しい！あとでもう1回チャレンジしよう"]);
      const avatarHtml = state.character
        ? `<img class="feedback-avatar" src="${getPartnerImage("cheer")}" alt="">`
        : "";
      $("feedback-content").innerHTML = `
        <div class="feedback-partner-row">
          ${avatarHtml}
          <div>
            <div class="feedback-heading">${escapeHtml(wrongMsg)}</div>
            <div class="feedback-detail">
              <strong>正解：</strong>${getFormattedCorrectAnswer(q)}
              ${q.explanation ? `<br><span style="color:#475569;">${renderRubyText(q.explanation, state.settings.showRuby)}</span>` : ""}
            </div>
          </div>
        </div>
      `;
    }

    actionBtn.textContent = "次へ →";
    actionBtn.disabled = false;

    const ratio = Math.min(100, Math.round((session.completedUnique / Math.max(1, session.totalUnique)) * 100));
    $("session-progress-fill").style.width = `${ratio}%`;
    return;
  }

  if (state.sessionPhase === "feedback") {
    sound.tap();
    const step = advanceSession(session);
    if (step.finished) {
      finishSession();
    } else {
      if (step.enteredRetry) {
        showToast("間違えた問題に再チャレンジ！", "info");
      }
      renderCurrentQuestion();
    }
  }
}

async function finishSession() {
  state.sessionPhase = "result";
  sound.fanfare();
  launchConfetti();

  const { progress, summary } = applySessionResult(state.progress, state.session, state.units);
  state.progress = progress;
  saveLocalProgress();

  // Background sync with GitHub if connected (NEVER sync in Test Play mode!)
  if (state.store && !IS_TESTPLAY) {
    state.store
      .syncProgress(state.progress)
      .then((res) => {
        state.progress = res.data;
        saveLocalProgress();
        setSyncStatus("online", "同期OK");
      })
      .catch((err) => {
        console.warn("進捗の自動同期に失敗:", err);
        setSyncStatus("error", "未同期");
      });
  }

  $("session-progress-fill").style.width = "100%";
  $("session-stage").classList.add("hidden");
  $("session-footer").classList.add("hidden");
  $("session-report-btn").classList.add("hidden");

  const resEl = $("result-screen");
  resEl.classList.remove("hidden");
  const clearSpeech = summary.isPerfect
    ? pickPartnerLine("perfect", ["パーフェクト達成！完璧すぎるぞ！👑"])
    : pickPartnerLine("clear", [`${state.session.unitTitle} をやりきったね！お疲れさま！🎉`]);
  resEl.innerHTML = `
    <img class="result-mascot" src="${getPartnerImage("clear")}" alt="クリア！">
    ${state.character ? `<div class="result-partner-speech">「${escapeHtml(clearSpeech)}」</div>` : ""}
    <h2 class="result-title">${summary.isPerfect ? "👑 パーフェクトクリア！" : "🎉 レッスンクリア！"}</h2>
    <p class="result-subtitle">${escapeHtml(state.session.unitTitle)} をやりきったよ！</p>

    <div class="result-stats-grid">
      <div class="result-stat-card gold">
        <div class="result-stat-value">+${summary.earnedXp}</div>
        <div class="result-stat-label">獲得 XP</div>
      </div>
      <div class="result-stat-card green">
        <div class="result-stat-value">${summary.accuracy}%</div>
        <div class="result-stat-label">初回正解率</div>
      </div>
      <div class="result-stat-card orange">
        <div class="result-stat-value">🔥 ${summary.streak}日</div>
        <div class="result-stat-label">連続記録</div>
      </div>
    </div>

    ${
      summary.leveledUp
        ? `<div class="card" style="background:#eff6ff; border-color:var(--blue); margin-bottom:16px;">
            <div style="font-size:1.2rem; font-weight:900; color:var(--blue-text);">🎊 レベルアップ！ Lv.${summary.newLevel}「${escapeHtml(summary.newTitle)}」</div>
          </div>`
        : ""
    }

    ${
      summary.newlyEarnedBadges.length > 0
        ? `<div class="card" style="background:#fffbeb; border-color:var(--gold); margin-bottom:16px;">
            <div style="font-weight:900; margin-bottom:8px;">🏆 新しいバッジをゲット！</div>
            <div style="display:flex; justify-content:center; gap:10px; flex-wrap:wrap;">
              ${summary.newlyEarnedBadges.map((b) => `<span class="pill pill-orange">${b.icon} ${escapeHtml(b.title)}</span>`).join("")}
            </div>
          </div>`
        : ""
    }

    <div style="display:flex; flex-direction:column; gap:10px; margin-top:20px;">
      <button type="button" class="btn btn-primary btn-lg btn-block" id="btn-result-done">ホームに戻る</button>
    </div>
  `;

  $("btn-result-done").addEventListener("click", () => {
    sound.tap();
    exitSession();
  });
}

// Lightweight Confetti Celebration
function launchConfetti() {
  const canvas = $("confetti-canvas");
  canvas.classList.remove("hidden");
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
  const ctx = canvas.getContext("2d");
  const colors = ["#58cc02", "#1cb0f6", "#ffc800", "#ff9600", "#a855f7", "#ff4b4b"];
  const pieces = Array.from({ length: 90 }, () => ({
    x: Math.random() * canvas.width,
    y: -20 - Math.random() * canvas.height * 0.4,
    w: 8 + Math.random() * 7,
    h: 5 + Math.random() * 6,
    color: colors[Math.floor(Math.random() * colors.length)],
    vx: (Math.random() - 0.5) * 4,
    vy: 3 + Math.random() * 4,
    rot: Math.random() * Math.PI * 2,
    vrot: (Math.random() - 0.5) * 0.2
  }));

  let frames = 0;
  function tick() {
    frames += 1;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const p of pieces) {
      p.x += p.vx;
      p.y += p.vy;
      p.rot += p.vrot;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      ctx.restore();
    }
    if (frames < 130) {
      requestAnimationFrame(tick);
    } else {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      canvas.classList.add("hidden");
    }
  }
  requestAnimationFrame(tick);
}

// ==========================================
// 無限カルタ (Duolingo Match Madness Engine)
// ==========================================

const karutaState = {
  unit: null,
  pairs: [],
  imageMap: new Map(), // imagePath -> resolved src URL
  timedMode: true,
  durationSec: 60,
  remainingSec: 60,
  phase: "lobby", // "lobby" | "playing" | "result"
  rows: 5,
  leftSlots: [], // { pair, status: "active"|"matched"|"empty", popIn: boolean }
  rightSlots: [],
  pendingLeft: [], // cleared slot indices awaiting staggered refill
  pendingRight: [],
  selectedLeft: null,
  selectedRight: null,
  matches: 0,
  mistakes: 0,
  combo: 0,
  maxCombo: 0,
  missedMap: new Map(), // pair.id -> pair
  deckQueue: [],
  timerId: null,
  refillTimerId: null,
  revealTimers: []
};

const KARUTA_REVEAL_MS = 700;
const KARUTA_STAGGER_MS = 220;

function clearKarutaTimers() {
  if (karutaState.timerId) {
    clearInterval(karutaState.timerId);
    karutaState.timerId = null;
  }
  if (karutaState.refillTimerId) {
    clearTimeout(karutaState.refillTimerId);
    karutaState.refillTimerId = null;
  }
  if (Array.isArray(karutaState.revealTimers)) {
    karutaState.revealTimers.forEach((id) => clearTimeout(id));
    karutaState.revealTimers = [];
  }
}

function exitKaruta() {
  clearKarutaTimers();
  document.body.classList.remove("in-session");
  $("karuta-overlay").classList.add("hidden");
  karutaState.phase = "lobby";
  karutaState.unit = null;
  renderAll();
}

function updateKarutaHud() {
  const timerEl = $("karuta-timer-pill");
  if (karutaState.phase === "playing" && karutaState.timedMode) {
    timerEl.textContent = `⏱️ 残り ${karutaState.remainingSec}秒`;
    timerEl.classList.toggle("urgent", karutaState.remainingSec <= 10);
  } else if (karutaState.timedMode) {
    timerEl.textContent = `⏱️ ${karutaState.durationSec}秒`;
    timerEl.classList.remove("urgent");
  } else {
    timerEl.textContent = "∞ のんびり";
    timerEl.classList.remove("urgent");
  }

  const totalPairs = karutaState.pairs.length;
  $("karuta-score-pill").textContent =
    totalPairs > 0 ? `🃏 ${karutaState.matches} / ${totalPairs}ペア` : `🃏 ${karutaState.matches}ペア`;
  const comboEl = $("karuta-combo");
  if (karutaState.combo >= 2 && karutaState.phase === "playing") {
    comboEl.classList.remove("hidden");
    comboEl.textContent = `🔥 ${karutaState.combo}連続!`;
  } else {
    comboEl.classList.add("hidden");
  }
  $("karuta-finish-btn").classList.toggle(
    "hidden",
    !(karutaState.phase === "playing" && !karutaState.timedMode)
  );
}

async function openKarutaLobby(unit) {
  if (!unit) return;
  const pairs = extractVisualPairsFromUnit(unit);
  if (pairs.length < 4) {
    showToast("無限カルタには4ペア以上の画像ペアが必要です。", "info");
    return;
  }
  closeUnitModal();
  clearKarutaTimers();

  karutaState.unit = unit;
  karutaState.pairs = pairs;
  karutaState.imageMap = new Map();
  karutaState.phase = "lobby";
  karutaState.matches = 0;
  karutaState.mistakes = 0;
  karutaState.combo = 0;
  karutaState.maxCombo = 0;
  karutaState.missedMap = new Map();

  document.body.classList.add("in-session");
  $("karuta-overlay").classList.remove("hidden");
  updateKarutaHud();
  renderKarutaLobby({ loading: true });

  // Preload all symbol images in parallel so gameplay has 0ms lag
  await Promise.all(
    pairs.map(async (p) => {
      const src = await resolveImageSrc(p.image).catch(() => null);
      if (src) karutaState.imageMap.set(p.image, src);
    })
  );
  if (karutaState.unit?.id === unit.id && karutaState.phase === "lobby") {
    renderKarutaLobby({ loading: false });
  }
}

function renderKarutaLobby({ loading = false } = {}) {
  const unit = karutaState.unit;
  if (!unit) return;
  const best = Number(state.progress.unitStats?.[unit.id]?.karutaBest || 0);
  const groupName = karutaState.pairs[0]?.group || "図記号";
  const avatarHtml = state.character
    ? `<img class="result-mascot" style="width:92px; height:92px;" src="${getPartnerImage("normal")}" alt="">`
    : `<div style="font-size:3rem; margin-bottom:8px;">🃏</div>`;

  $("karuta-stage").innerHTML = `
    <div class="card karuta-lobby">
      ${avatarHtml}
      <h2 style="margin:0 0 6px; font-size:1.35rem; font-weight:900;">🃏 無限カルタ：${escapeHtml(groupName)}</h2>
      <div style="font-size:0.9rem; color:var(--text-muted); font-weight:700; margin-bottom:10px;">
        左の「図」と右の「名称」をペアにしてどんどん消そう！（全 ${karutaState.pairs.length} ペア）
      </div>
      ${
        best > 0
          ? `<div class="pill pill-orange" style="margin-bottom:8px;">👑 60秒ベスト記録：${best} ペア</div>`
          : ""
      }
      <div class="karuta-mode-grid">
        <button type="button" class="karuta-mode-card ${karutaState.timedMode ? "active" : ""}" data-kmode="timed">
          <div style="font-size:1.6rem; margin-bottom:4px;">⏱️</div>
          <div style="font-weight:900; font-size:0.98rem;">60秒アタック</div>
          <div style="font-size:0.78rem; color:var(--text-muted); margin-top:2px;">ハイスコアに挑戦！</div>
        </button>
        <button type="button" class="karuta-mode-card ${!karutaState.timedMode ? "active" : ""}" data-kmode="endless">
          <div style="font-size:1.6rem; margin-bottom:4px;">∞</div>
          <div style="font-weight:900; font-size:0.98rem;">時間無制限</div>
          <div style="font-size:0.78rem; color:var(--text-muted); margin-top:2px;">時間無制限で特訓</div>
        </button>
      </div>
      <button type="button" class="btn btn-karuta btn-lg btn-block" id="btn-karuta-go" ${loading ? "disabled" : ""}>
        ${loading ? "⏳ 画像を準備中..." : "🚀 カルタをスタート！"}
      </button>
    </div>
  `;

  $("karuta-stage").querySelectorAll("[data-kmode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      sound.tap();
      karutaState.timedMode = btn.dataset.kmode === "timed";
      updateKarutaHud();
      renderKarutaLobby({ loading });
    });
  });

  const goBtn = $("btn-karuta-go");
  if (goBtn && !loading) {
    goBtn.addEventListener("click", () => {
      sound.tap();
      startKarutaRun();
    });
  }
}

function drawNextKarutaPairs(count) {
  if (count <= 0 || karutaState.deckQueue.length === 0) return [];
  return karutaState.deckQueue.splice(0, Math.min(count, karutaState.deckQueue.length));
}

function startKarutaRun() {
  clearKarutaTimers();
  karutaState.phase = "playing";
  karutaState.remainingSec = karutaState.durationSec;
  karutaState.matches = 0;
  karutaState.mistakes = 0;
  karutaState.combo = 0;
  karutaState.maxCombo = 0;
  karutaState.missedMap = new Map();
  karutaState.selectedLeft = null;
  karutaState.selectedRight = null;
  karutaState.pendingLeft = [];
  karutaState.pendingRight = [];
  // Finite deck: every unique pair in the unit appears exactly once; clearing all pairs = ALL CLEAR!
  karutaState.deckQueue = shuffleArray([...karutaState.pairs]);
  karutaState.rows = Math.min(5, karutaState.pairs.length);

  const initialPairs = drawNextKarutaPairs(karutaState.rows);
  const rightOrder = shuffleArray([...initialPairs]);
  if (rightOrder.length >= 2 && rightOrder.every((p, i) => p.id === initialPairs[i].id)) {
    [rightOrder[0], rightOrder[1]] = [rightOrder[1], rightOrder[0]];
  }
  karutaState.leftSlots = initialPairs.map((pair) => ({ pair, status: "active", popIn: true }));
  karutaState.rightSlots = rightOrder.map((pair) => ({ pair, status: "active", popIn: true }));

  updateKarutaHud();
  renderKarutaBoard();

  if (karutaState.timedMode) {
    karutaState.timerId = setInterval(() => {
      if (karutaState.phase !== "playing") return;
      karutaState.remainingSec = Math.max(0, karutaState.remainingSec - 1);
      updateKarutaHud();
      if (karutaState.remainingSec <= 0) {
        finishKarutaRun("timeout");
      }
    }, 1000);
  }
}

function renderKarutaBoard() {
  const renderSlotBtn = (slot, idx, side) => {
    const isSel =
      (side === "left" && karutaState.selectedLeft === idx) ||
      (side === "right" && karutaState.selectedRight === idx);
    if (!slot || slot.status === "empty") {
      return `<button type="button" class="karuta-card empty-slot" data-kside="${side}" data-kidx="${idx}" disabled>✨</button>`;
    }
    const cls = [
      "karuta-card",
      isSel ? "selected" : "",
      slot.status === "matched" ? "matched" : "",
      slot.status === "appearing" ? "appearing" : "",
      slot.popIn ? "pop-in" : ""
    ]
      .filter(Boolean)
      .join(" ");
    const appearStyle =
      slot.status === "appearing" && slot.appearAt
        ? ` style="animation-delay:${Math.max(-(KARUTA_REVEAL_MS - 16), slot.appearAt - Date.now())}ms"`
        : "";
    if (side === "left") {
      const src = karutaState.imageMap.get(slot.pair.image);
      return `
        <button type="button" class="${cls}" data-kside="left" data-kidx="${idx}"${appearStyle} ${slot.status !== "active" ? "disabled" : ""}>
          ${src ? `<img src="${src}" alt="記号">` : `<span>図</span>`}
        </button>
      `;
    }
    return `
      <button type="button" class="${cls}" data-kside="right" data-kidx="${idx}"${appearStyle} ${slot.status !== "active" ? "disabled" : ""}>
        <span>${renderRubyText(slot.pair.label, state.settings.showRuby)}</span>
      </button>
    `;
  };

  $("karuta-stage").innerHTML = `
    <div class="karuta-board" id="karuta-board">
      <div class="karuta-col">
        <div class="karuta-col-head">🗺️ 図・記号</div>
        ${karutaState.leftSlots.map((s, i) => renderSlotBtn(s, i, "left")).join("")}
      </div>
      <div class="karuta-col">
        <div class="karuta-col-head">🏷️ 名称・意味</div>
        ${karutaState.rightSlots.map((s, i) => renderSlotBtn(s, i, "right")).join("")}
      </div>
    </div>
  `;

  karutaState.leftSlots.forEach((s) => { if (s) s.popIn = false; });
  karutaState.rightSlots.forEach((s) => { if (s) s.popIn = false; });

  $("karuta-board").querySelectorAll(".karuta-card").forEach((btn) => {
    btn.addEventListener("click", () => {
      handleKarutaTap(btn.dataset.kside, Number(btn.dataset.kidx));
    });
  });
}

function refillPendingKarutaSlots() {
  if (karutaState.refillTimerId) {
    clearTimeout(karutaState.refillTimerId);
    karutaState.refillTimerId = null;
  }
  if (karutaState.phase !== "playing") return;

  // If another matched pair is mid-flash, wait for it to finish clearing so it joins the same random batch
  const hasFlashing = karutaState.leftSlots.some((s) => s && s.status === "matched");
  if (hasFlashing) return;

  const count = Math.min(
    karutaState.pendingLeft.length,
    karutaState.pendingRight.length,
    karutaState.deckQueue.length
  );
  if (count <= 0) return;

  // Reveal slots in the exact order they were cleared (FIFO), while randomly shuffling
  // which newly drawn cards go into each cleared left/right slot.
  const lIndices = karutaState.pendingLeft.splice(0, count);
  const rIndices = karutaState.pendingRight.splice(0, count);

  const newPairs = drawNextKarutaPairs(count);
  const leftOrder = shuffleArray([...newPairs]);
  const rightOrder = shuffleArray([...newPairs]);
  const baseTime = Date.now();

  for (let i = 0; i < count; i += 1) {
    const staggerMs = i * KARUTA_STAGGER_MS;
    const appearAt = baseTime + staggerMs;
    const lIdx = lIndices[i];
    const rIdx = rIndices[i];
    const lObj = { pair: leftOrder[i], status: "appearing", popIn: false, appearAt };
    const rObj = { pair: rightOrder[i], status: "appearing", popIn: false, appearAt };
    karutaState.leftSlots[lIdx] = lObj;
    karutaState.rightSlots[rIdx] = rObj;

    const tid = setTimeout(() => {
      karutaState.revealTimers = karutaState.revealTimers.filter((id) => id !== tid);
      if (karutaState.phase !== "playing") return;
      const board = $("karuta-board");
      if (karutaState.leftSlots[lIdx] === lObj && lObj.status === "appearing") {
        lObj.status = "active";
        const lBtn = board?.querySelector(`.karuta-card[data-kside="left"][data-kidx="${lIdx}"]`);
        if (lBtn) {
          lBtn.classList.remove("appearing");
          lBtn.style.animationDelay = "";
          lBtn.disabled = false;
        }
      }
      if (karutaState.rightSlots[rIdx] === rObj && rObj.status === "appearing") {
        rObj.status = "active";
        const rBtn = board?.querySelector(`.karuta-card[data-kside="right"][data-kidx="${rIdx}"]`);
        if (rBtn) {
          rBtn.classList.remove("appearing");
          rBtn.style.animationDelay = "";
          rBtn.disabled = false;
        }
      }
    }, staggerMs + KARUTA_REVEAL_MS);
    karutaState.revealTimers.push(tid);
  }
  renderKarutaBoard();
}

function scheduleKarutaRefill() {
  if (karutaState.refillTimerId) {
    clearTimeout(karutaState.refillTimerId);
    karutaState.refillTimerId = null;
  }
  if (karutaState.phase !== "playing" || karutaState.deckQueue.length === 0) return;

  const emptyCount = Math.min(karutaState.pendingLeft.length, karutaState.pendingRight.length);
  if (emptyCount <= 0) return;

  // If another match is currently flashing green, let its completion trigger the combined batch refill
  const hasFlashing = karutaState.leftSlots.some((s) => s && s.status === "matched");
  if (hasFlashing) return;

  const activeCount = karutaState.leftSlots.filter(
    (s) => s && (s.status === "active" || s.status === "appearing")
  ).length;
  if (activeCount === 0) {
    // Board is completely clear with remaining cards in deck -> refill immediately in random positions
    refillPendingKarutaSlots();
    return;
  }

  // Delay refill so a single cleared pair doesn't telegraph the next answer;
  // if more pairs are matched during the wait, ALL empty slots refill together in random positions.
  const delayMs = emptyCount >= 3 ? 180 : emptyCount === 2 ? 450 : 2000;
  karutaState.refillTimerId = setTimeout(refillPendingKarutaSlots, delayMs);
}

function handleKarutaTap(side, idx) {
  if (karutaState.phase !== "playing") return;
  const slot = side === "left" ? karutaState.leftSlots[idx] : karutaState.rightSlots[idx];
  if (!slot || slot.status !== "active") return;

  sound.tap();
  if (side === "left") {
    karutaState.selectedLeft = karutaState.selectedLeft === idx ? null : idx;
  } else {
    karutaState.selectedRight = karutaState.selectedRight === idx ? null : idx;
  }

  const board = $("karuta-board");
  if (board) {
    board.querySelectorAll('.karuta-card[data-kside="left"]').forEach((el) => {
      el.classList.toggle("selected", Number(el.dataset.kidx) === karutaState.selectedLeft);
    });
    board.querySelectorAll('.karuta-card[data-kside="right"]').forEach((el) => {
      el.classList.toggle("selected", Number(el.dataset.kidx) === karutaState.selectedRight);
    });
  }

  if (karutaState.selectedLeft === null || karutaState.selectedRight === null) return;

  const lIdx = karutaState.selectedLeft;
  const rIdx = karutaState.selectedRight;
  const lSlot = karutaState.leftSlots[lIdx];
  const rSlot = karutaState.rightSlots[rIdx];
  karutaState.selectedLeft = null;
  karutaState.selectedRight = null;

  if (!lSlot || !rSlot || lSlot.status !== "active" || rSlot.status !== "active") return;

  if (lSlot.pair.id === rSlot.pair.id) {
    lSlot.status = "matched";
    rSlot.status = "matched";
    karutaState.matches += 1;
    karutaState.combo += 1;
    karutaState.maxCombo = Math.max(karutaState.maxCombo, karutaState.combo);
    sound.correct(karutaState.combo);
    updateKarutaHud();

    const lBtn = board?.querySelector(`.karuta-card[data-kside="left"][data-kidx="${lIdx}"]`);
    const rBtn = board?.querySelector(`.karuta-card[data-kside="right"][data-kidx="${rIdx}"]`);
    [lBtn, rBtn].forEach((b) => {
      if (!b) return;
      b.classList.remove("selected");
      b.classList.add("matched");
      b.disabled = true;
    });

    if (karutaState.refillTimerId) {
      clearTimeout(karutaState.refillTimerId);
      karutaState.refillTimerId = null;
    }

    const isAllCleared = karutaState.matches >= karutaState.pairs.length;
    setTimeout(() => {
      if (karutaState.phase !== "playing") return;
      if (isAllCleared) {
        finishKarutaRun("all_clear");
        return;
      }
      karutaState.leftSlots[lIdx] = { pair: null, status: "empty", popIn: false };
      karutaState.rightSlots[rIdx] = { pair: null, status: "empty", popIn: false };
      karutaState.pendingLeft.push(lIdx);
      karutaState.pendingRight.push(rIdx);
      renderKarutaBoard();
      scheduleKarutaRefill();
    }, 240);
  } else {
    karutaState.mistakes += 1;
    karutaState.combo = 0;
    karutaState.missedMap.set(lSlot.pair.id, lSlot.pair);
    karutaState.missedMap.set(rSlot.pair.id, rSlot.pair);
    sound.wrong();
    updateKarutaHud();

    const lBtn = board?.querySelector(`.karuta-card[data-kside="left"][data-kidx="${lIdx}"]`);
    const rBtn = board?.querySelector(`.karuta-card[data-kside="right"][data-kidx="${rIdx}"]`);
    [lBtn, rBtn].forEach((b) => {
      if (!b) return;
      b.classList.remove("selected");
      b.classList.add("wrong");
      setTimeout(() => b.classList.remove("wrong"), 340);
    });
  }
}

async function finishKarutaRun(reason = "manual") {
  if (karutaState.phase === "result") return;
  clearKarutaTimers();
  karutaState.phase = "result";
  updateKarutaHud();

  const isAllClear = reason === "all_clear" || karutaState.matches >= karutaState.pairs.length;
  const unit = karutaState.unit;
  const res = applyKarutaCompletion(state.progress, {
    unitId: unit?.id || null,
    matches: karutaState.matches,
    mistakes: karutaState.mistakes,
    maxCombo: karutaState.maxCombo,
    timedMode: karutaState.timedMode
  });
  state.progress = res.progress;
  saveLocalProgress();
  if (state.store && !IS_TESTPLAY && res.xpGained > 0) {
    state.store.syncProgress(state.progress).catch(() => {});
  }

  const totalTries = karutaState.matches + karutaState.mistakes;
  const accuracy = totalTries > 0 ? Math.round((karutaState.matches / totalTries) * 100) : 0;
  if (isAllClear || karutaState.matches >= 8 || res.isNewBest) {
    sound.fanfare();
    launchConfetti();
  }

  const missedList = Array.from(karutaState.missedMap.values());
  const partnerLine =
    isAllClear || res.isNewBest
      ? pickPartnerLine("perfect", ["全ペア制覇だー！！すごすぎる！！👑"])
      : pickPartnerLine("clear", ["ナイススピード！よくがんばったね！✨"]);
  const mascotHtml = state.character
    ? `<img class="result-mascot" src="${getPartnerImage(isAllClear || res.isNewBest ? "clear" : "happy")}" alt="">`
    : `<div style="font-size:3.2rem; margin-bottom:8px;">${isAllClear || res.isNewBest ? "👑" : "🃏"}</div>`;

  const totalPairs = karutaState.pairs.length;
  const titleText = isAllClear
    ? `🎉 全${totalPairs}ペア 制覇クリア！${karutaState.timedMode && karutaState.remainingSec > 0 ? `（残り ${karutaState.remainingSec}秒）` : ""}`
    : reason === "timeout"
      ? `⏱️ タイムアップ！ ${karutaState.matches} / ${totalPairs}ペア`
      : `🃏 お疲れさま！ ${karutaState.matches} / ${totalPairs}ペア`;

  $("karuta-stage").innerHTML = `
    <div class="result-screen">
      ${mascotHtml}
      ${isAllClear ? `<div class="pill pill-green" style="margin-bottom:8px;">🏆 ALL CLEAR! 全ペア完璧！</div>` : ""}
      ${res.isNewBest ? `<div class="pill pill-orange" style="margin-bottom:8px;">👑 NEW RECORD! ベスト記録更新！</div>` : ""}
      <h2 class="result-title">${escapeHtml(titleText)}</h2>
      <div class="result-partner-speech">💬 ${escapeHtml(partnerLine)}</div>

      <div class="result-cards" style="margin-top:16px;">
        <div class="result-stat-card">
          <div class="result-stat-val" style="color:#d97706;">${karutaState.matches}</div>
          <div class="result-stat-lbl">クリアペア</div>
        </div>
        <div class="result-stat-card">
          <div class="result-stat-val" style="color:var(--orange-dark);">${karutaState.maxCombo}</div>
          <div class="result-stat-lbl">最大連続</div>
        </div>
        <div class="result-stat-card">
          <div class="result-stat-val" style="color:var(--blue-text);">${accuracy}%</div>
          <div class="result-stat-lbl">正解率</div>
        </div>
        <div class="result-stat-card">
          <div class="result-stat-val" style="color:var(--green-dark);">+${res.xpGained}</div>
          <div class="result-stat-lbl">獲得 XP</div>
        </div>
      </div>

      ${
        missedList.length > 0
          ? `
        <div class="card" style="text-align:left; margin:16px 0;">
          <div style="font-weight:900; font-size:0.94rem; color:var(--red-text); margin-bottom:4px;">
            💡 間違えたペアを確認しよう（${missedList.length}個）
          </div>
          <div class="karuta-review-grid">
            ${missedList
              .map((p) => {
                const src = karutaState.imageMap.get(p.image);
                return `
                  <div class="karuta-review-chip">
                    ${src ? `<img src="${src}" alt="${escapeHtml(p.label)}">` : ""}
                    <span>${renderRubyText(p.label, state.settings.showRuby)}</span>
                  </div>
                `;
              })
              .join("")}
          </div>
        </div>
      `
          : ""
      }

      <div style="display:flex; gap:12px; justify-content:center; flex-wrap:wrap; margin-top:18px;">
        <button type="button" class="btn btn-karuta btn-lg" id="btn-karuta-again">🔁 もう1回チャレンジ！</button>
        <button type="button" class="btn btn-primary btn-lg" id="btn-karuta-done">マップに戻る</button>
      </div>
    </div>
  `;

  $("btn-karuta-again").addEventListener("click", () => {
    sound.tap();
    startKarutaRun();
  });
  $("btn-karuta-done").addEventListener("click", () => {
    sound.tap();
    exitKaruta();
  });
}

// ==========================================
// Sequence Trainer (技の順番マスター)
// ==========================================

const seqState = {
  unit: null,
  selectedSeqIdx: 0,
  phase: "lobby", // "lobby" | "answering" | "feedback" | "result"
  mode: "random", // "random" | "full" | "weak"
  showCheatsheet: false,
  tasks: [],
  taskIdx: 0,
  chosenTiles: [], // for kind === "order": [{ id, label }]
  hintedSlots: new Set(), // relative slot indices filled via hint (counted as wrong for weak tracking)
  selectedChoiceIdx: null, // for kind === "next_choice"
  sessionOutcomes: [] // [{ stepIndex, isCorrect }]
};

function getCurrentSequence() {
  const list = Array.isArray(seqState.unit?.sequences) ? seqState.unit.sequences : [];
  return list[seqState.selectedSeqIdx] || list[0] || null;
}

function openSequenceTrainer(unit) {
  if (!unit || !Array.isArray(unit.sequences) || unit.sequences.length === 0) {
    showToast("この単元には順番リストが登録されていません。", "info");
    return;
  }
  closeUnitModal();
  seqState.unit = unit;
  seqState.selectedSeqIdx = 0;
  seqState.phase = "lobby";
  seqState.showCheatsheet = false;
  seqState.tasks = [];
  seqState.taskIdx = 0;
  seqState.sessionOutcomes = [];

  document.body.classList.add("in-session");
  $("sequence-overlay").classList.remove("hidden");
  renderSequenceLobby();
}

function exitSequenceTrainer() {
  document.body.classList.remove("in-session");
  $("sequence-overlay").classList.add("hidden");
  seqState.unit = null;
  seqState.phase = "lobby";
  renderAll();
}

function renderSequenceLobby() {
  const unit = seqState.unit;
  const seq = getCurrentSequence();
  if (!unit || !seq) return;
  seqState.phase = "lobby";

  $("seq-hud-title").textContent = `${unit.icon || "🤸"} ${getUnitDisplayTitle(unit)}`;
  $("seq-hud-progress").classList.add("hidden");
  $("seq-back-lobby").classList.add("hidden");
  $("seq-footer").classList.add("hidden");

  const summary = getSequenceStepSummary(unit.id, seq, state.progress);
  const weakLabels = summary.weakIndices.map((i) => `${i + 1}番`).join("・");
  const hasWeak = summary.weakIndices.length > 0;

  const tabsHtml =
    unit.sequences.length > 1
      ? `
        <div class="seq-routine-tabs">
          ${unit.sequences
            .map(
              (s, idx) => `
              <button type="button" class="seq-routine-tab ${idx === seqState.selectedSeqIdx ? "active" : ""}" data-seq-tab="${idx}">
                ${escapeHtml(s.icon || "🤸")} ${escapeHtml(s.title)}（${s.steps.length}技）
              </button>
            `
            )
            .join("")}
        </div>
      `
      : "";

  const heatmapHtml = summary.statuses
    .map(
      (st) => `
        <span class="seq-step-dot ${st.status}" title="${st.index + 1}番目: 正解${st.correct} / 間違い${st.wrong}">
          ${st.index + 1}${st.status === "ok" ? "✓" : st.status === "weak" ? "!" : ""}
        </span>
      `
    )
    .join("");

  const cheatsheetHtml = seqState.showCheatsheet
    ? `
      <div class="seq-cheatsheet">
        ${seq.steps
          .map((st, idx) => {
            const stStatus = summary.statuses[idx]?.status || "unseen";
            return `
              <div class="seq-cheatsheet-row">
                <span class="seq-step-dot ${stStatus}">${idx + 1}</span>
                <span>${renderRubyText(st, state.settings.showRuby)}</span>
              </div>
            `;
          })
          .join("")}
      </div>
    `
    : "";

  $("seq-stage").innerHTML = `
    <div class="card seq-lobby">
      ${tabsHtml}
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:8px;">
        <h2 style="margin:0; font-size:1.25rem;">${escapeHtml(seq.icon || "🤸")} ${escapeHtml(seq.title)}（全${seq.steps.length}技）</h2>
        ${summary.fullClears > 0 ? `<span class="pill pill-green">👑 通しクリア ${summary.fullClears}回</span>` : ""}
      </div>
      ${seq.note ? `<div class="seq-note-bar">📌 ${escapeHtml(seq.note)}</div>` : ""}

      <div style="font-size:0.84rem; font-weight:800; color:var(--text-muted);">
        現在のステップ別定着状況（緑＝OK ／ 赤＝苦手）：
      </div>
      <div class="seq-heatmap">${heatmapHtml}</div>

      <button type="button" class="btn btn-sm" id="btn-seq-toggle-cheat">
        ${seqState.showCheatsheet ? "🙈 正解の順番を隠す" : "👀 正解の順番を確認する（一覧）"}
      </button>
      ${cheatsheetHtml}

      <div class="seq-mode-list">
        <button type="button" class="seq-mode-btn" data-seq-mode="random">
          <span class="seq-mode-icon">🎲</span>
          <div>
            <div style="font-weight:900; font-size:1.02rem; color:var(--text);">ランダム出題（部分並べ替え＆次の技）</div>
            <div style="font-size:0.82rem; color:var(--text-muted); margin-top:2px;">
              3〜4技ずつの部分並べ替えと「次の技は？」4択をランダムに5問出題！無理なく覚えられます
            </div>
          </div>
        </button>

        <button type="button" class="seq-mode-btn" data-seq-mode="full">
          <span class="seq-mode-icon">📋</span>
          <div>
            <div style="font-weight:900; font-size:1.02rem; color:var(--text);">全部並べ替え（1番〜${seq.steps.length}番 通し）</div>
            <div style="font-size:0.82rem; color:var(--text-muted); margin-top:2px;">
              最初から最後まで全${seq.steps.length}技を一気に順番どおりに並べる本番テスト！
            </div>
          </div>
        </button>

        <button type="button" class="seq-mode-btn" data-seq-mode="weak" ${hasWeak ? "" : "disabled"}>
          <span class="seq-mode-icon">🎯</span>
          <div>
            <div style="font-weight:900; font-size:1.02rem; color:${hasWeak ? "var(--red-text)" : "var(--text-muted)"};">
              苦手部分練習${hasWeak ? `（苦手：${escapeHtml(weakLabels)}）` : ""}
            </div>
            <div style="font-size:0.82rem; color:var(--text-muted); margin-top:2px;">
              ${
                hasWeak
                  ? "過去に間違えた技と、その前後のつながりだけをピンポイントで集中特訓します"
                  : "まだ苦手データがありません。まずは「ランダム出題」や「全部並べ替え」に挑戦しよう！"
              }
            </div>
          </div>
        </button>
      </div>
    </div>
  `;

  $("seq-stage").querySelectorAll("[data-seq-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      sound.tap();
      seqState.selectedSeqIdx = Number(btn.dataset.seqTab);
      seqState.showCheatsheet = false;
      renderSequenceLobby();
    });
  });

  $("btn-seq-toggle-cheat").addEventListener("click", () => {
    sound.tap();
    seqState.showCheatsheet = !seqState.showCheatsheet;
    renderSequenceLobby();
  });

  $("seq-stage").querySelectorAll("[data-seq-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.disabled) return;
      sound.tap();
      startSequenceMode(btn.dataset.seqMode);
    });
  });
}

function startSequenceMode(mode) {
  const unit = seqState.unit;
  const seq = getCurrentSequence();
  if (!unit || !seq) return;
  const tasks = buildSequenceDrill(seq, mode, state.progress, unit.id);
  if (tasks.length === 0) {
    showToast("出題できる問題がありませんでした。", "info");
    return;
  }

  seqState.mode = mode;
  seqState.tasks = tasks;
  seqState.taskIdx = 0;
  seqState.sessionOutcomes = [];
  renderSequenceTask();
}

function renderSequenceTask() {
  const seq = getCurrentSequence();
  const task = seqState.tasks[seqState.taskIdx];
  if (!seq || !task) return;

  seqState.phase = "answering";
  seqState.chosenTiles = [];
  seqState.hintedSlots = new Set();
  seqState.selectedChoiceIdx = null;

  const modeLabel =
    seqState.mode === "full"
      ? "📋 全部並べ替え"
      : seqState.mode === "weak"
        ? "🎯 苦手部分練習"
        : "🎲 ランダム出題";
  $("seq-hud-title").textContent = `${seq.icon || "🤸"} ${seq.title}｜${modeLabel}`;
  const progPill = $("seq-hud-progress");
  progPill.classList.remove("hidden");
  progPill.textContent = `${seqState.taskIdx + 1} / ${seqState.tasks.length}`;
  $("seq-back-lobby").classList.remove("hidden");

  const footer = $("seq-footer");
  footer.classList.remove("hidden");
  footer.className = "session-footer";
  $("seq-feedback").innerHTML = "";
  const actionBtn = $("seq-action-btn");
  actionBtn.textContent = "答え合わせ";
  actionBtn.className = "btn btn-primary btn-lg";
  actionBtn.disabled = true;

  const hintBtn = $("seq-hint-btn");
  hintBtn.classList.toggle("hidden", task.kind !== "order");
  hintBtn.disabled = false;

  if (task.kind === "order") {
    renderSequenceOrderTask(seq, task);
  } else {
    renderSequenceNextChoiceTask(seq, task);
  }
}

function renderSequenceOrderTask(seq, task, evalFlags = null) {
  const isFeedback = Array.isArray(evalFlags);
  const chosenSet = new Set(seqState.chosenTiles.map((t) => t.id));
  const focusSet = new Set(task.focusIndices || []);
  const anchorHtml = task.anchorBefore
    ? `<div class="seq-anchor-box">🔗 直前の技：<strong>${task.anchorBefore.stepNum}番「${renderRubyText(task.anchorBefore.label, state.settings.showRuby)}」</strong> → この続き（${task.startIdx + 1}番〜${task.endIdx + 1}番）を並べよう！</div>`
    : `<div class="seq-anchor-box">🚀 スタート（1番目）から ${task.endIdx + 1}番目まで順番どおりに並べよう！${seq.note ? `<br><span style="font-size:0.82rem; color:#92400e;">📌 ${escapeHtml(seq.note)}</span>` : ""}</div>`;

  const slotsHtml = task.expectedSteps
    .map((expLabel, relIdx) => {
      const absIdx = task.startIdx + relIdx;
      const stepNum = absIdx + 1;
      const chosen = seqState.chosenTiles[relIdx] || null;
      const isWeakFocus = focusSet.has(absIdx);
      if (isFeedback) {
        const ok = evalFlags[relIdx];
        return `
          <div class="seq-slot-item ${ok ? "eval-ok" : "eval-ng"}">
            <span class="seq-slot-num">${stepNum}</span>
            <div style="flex:1;">
              <div>${ok ? "✅" : "❌"} ${chosen ? renderRubyText(chosen.label, state.settings.showRuby) : "（未選択）"}</div>
              ${!ok ? `<div style="font-size:0.82rem; margin-top:2px;"><strong>正解：</strong>${renderRubyText(expLabel, state.settings.showRuby)}</div>` : ""}
            </div>
          </div>
        `;
      }
      if (!chosen) {
        return `
          <div class="seq-slot-item empty ${isWeakFocus ? "focus-weak" : ""}">
            <span class="seq-slot-num">${stepNum}</span>
            <span>${isWeakFocus ? "🎯 苦手ポイント（タップで配置）" : `${stepNum}番目の技`}</span>
          </div>
        `;
      }
      return `
        <button type="button" class="seq-slot-item filled ${isWeakFocus ? "focus-weak" : ""}" data-seq-remove="${relIdx}">
          <span class="seq-slot-num">${stepNum}</span>
          <span style="flex:1;">${renderRubyText(chosen.label, state.settings.showRuby)}</span>
          <span style="font-size:0.76rem; opacity:0.75;">タップで戻す</span>
        </button>
      `;
    })
    .join("");

  const bankHtml = isFeedback
    ? ""
    : `
      <div style="font-size:0.84rem; font-weight:800; color:var(--text-muted); margin:12px 0 6px;">
        下のカードをタップして順番に並べてください：
      </div>
      <div class="tile-bank">
        ${task.tiles
          .map(
            (t) => `
            <button type="button" class="word-tile ${chosenSet.has(t.id) ? "used" : ""}" data-seq-add="${escapeHtml(t.id)}">
              ${renderRubyText(t.label, state.settings.showRuby)}
            </button>
          `
          )
          .join("")}
      </div>
    `;

  $("seq-stage").innerHTML = `
    <div style="max-width:740px; margin:0 auto;">
      ${anchorHtml}
      <div style="display:flex; flex-direction:column; gap:7px;">${slotsHtml}</div>
      ${bankHtml}
    </div>
  `;

  if (!isFeedback) {
    $("seq-stage").querySelectorAll("[data-seq-remove]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (seqState.phase !== "answering") return;
        sound.tap();
        const rIdx = Number(btn.dataset.seqRemove);
        seqState.chosenTiles.splice(rIdx, 1);
        renderSequenceOrderTask(seq, task);
      });
    });
    $("seq-stage").querySelectorAll("[data-seq-add]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (seqState.phase !== "answering") return;
        if (seqState.chosenTiles.length >= task.expectedSteps.length) return;
        const tile = task.tiles.find((t) => t.id === btn.dataset.seqAdd);
        if (!tile) return;
        sound.tap();
        seqState.chosenTiles.push(tile);
        renderSequenceOrderTask(seq, task);
      });
    });
    $("seq-action-btn").disabled = seqState.chosenTiles.length !== task.expectedSteps.length;
    $("seq-hint-btn").disabled = seqState.chosenTiles.length >= task.expectedSteps.length;
  }
}

function useSequenceHint() {
  const seq = getCurrentSequence();
  const task = seqState.tasks[seqState.taskIdx];
  if (!seq || !task || task.kind !== "order" || seqState.phase !== "answering") return;
  const nextRel = seqState.chosenTiles.length;
  if (nextRel >= task.expectedSteps.length) return;

  const targetNorm = normalizeSequenceLabel(task.expectedSteps[nextRel]);
  const usedIds = new Set(seqState.chosenTiles.map((t) => t.id));
  const matchingTile = task.tiles.find(
    (t) => !usedIds.has(t.id) && normalizeSequenceLabel(t.label) === targetNorm
  );
  if (!matchingTile) {
    showToast("先に置いたカードに間違いがあるため、一度戻してからヒントを押してください。", "info");
    return;
  }
  sound.tap();
  seqState.hintedSlots.add(nextRel);
  seqState.chosenTiles.push(matchingTile);
  renderSequenceOrderTask(seq, task);
}

function renderSequenceNextChoiceTask(seq, task) {
  const letters = ["A", "B", "C", "D"];
  const promptHtml = task.prevStep
    ? `<div class="seq-anchor-box">🔗 ${task.prevStep.stepNum}番目：<strong>「${renderRubyText(task.prevStep.label, state.settings.showRuby)}」</strong></div>
       <div class="question-prompt">この次（<strong>${task.targetIdx + 1}番目</strong>）の技はどれ？</div>`
    : `<div class="seq-anchor-box">🚀 ${escapeHtml(seq.title)} のスタート！${seq.note ? `（${escapeHtml(seq.note)}）` : ""}</div>
       <div class="question-prompt">最初（<strong>1番目</strong>）の技はどれ？</div>`;

  $("seq-stage").innerHTML = `
    <div style="max-width:680px; margin:0 auto;">
      ${promptHtml}
      <div class="choices-grid" id="seq-choices-grid">
        ${task.choices
          .map(
            (ch, idx) => `
            <button type="button" class="choice-btn" data-seq-choice="${idx}">
              <span class="choice-letter">${letters[idx] || idx + 1}</span>
              <span>${renderRubyText(ch.label, state.settings.showRuby)}</span>
            </button>
          `
          )
          .join("")}
      </div>
    </div>
  `;

  $("seq-stage").querySelectorAll("[data-seq-choice]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (seqState.phase !== "answering") return;
      sound.tap();
      seqState.selectedChoiceIdx = Number(btn.dataset.seqChoice);
      $("seq-stage").querySelectorAll("[data-seq-choice]").forEach((b) => b.classList.remove("selected"));
      btn.classList.add("selected");
      $("seq-action-btn").disabled = false;
    });
  });
}

function handleSequenceAction() {
  const seq = getCurrentSequence();
  const task = seqState.tasks[seqState.taskIdx];
  if (!seq || !task) return;

  if (seqState.phase === "answering") {
    seqState.phase = "feedback";
    $("seq-hint-btn").classList.add("hidden");
    const footer = $("seq-footer");
    const actionBtn = $("seq-action-btn");

    if (task.kind === "order") {
      const evalFlags = task.expectedSteps.map((exp, relIdx) => {
        const got = seqState.chosenTiles[relIdx]?.label || "";
        return normalizeSequenceLabel(got) === normalizeSequenceLabel(exp);
      });
      const allRight = evalFlags.every(Boolean);
      const rightCount = evalFlags.filter(Boolean).length;
      evalFlags.forEach((ok, relIdx) => {
        seqState.sessionOutcomes.push({
          stepIndex: task.startIdx + relIdx,
          isCorrect: ok && !seqState.hintedSlots.has(relIdx)
        });
      });

      renderSequenceOrderTask(seq, task, evalFlags);
      if (allRight) {
        sound.correct(2);
        footer.className = "session-footer correct";
        actionBtn.className = "btn btn-primary btn-lg";
        $("seq-feedback").innerHTML = `<div class="feedback-heading">🎉 パーフェクト！${task.expectedSteps.length}技すべて順番どおり！</div>`;
      } else {
        sound.wrong();
        footer.className = "session-footer wrong";
        actionBtn.className = "btn btn-danger btn-lg";
        $("seq-feedback").innerHTML = `<div class="feedback-heading">惜しい！（${rightCount} / ${task.expectedSteps.length}技 正解）間違えた場所は「苦手部分練習」に記録しました</div>`;
      }
    } else {
      const chosen = task.choices[seqState.selectedChoiceIdx];
      const ok = Boolean(chosen?.isCorrect);
      seqState.sessionOutcomes.push({ stepIndex: task.targetIdx, isCorrect: ok });

      $("seq-stage").querySelectorAll("[data-seq-choice]").forEach((btn) => {
        btn.disabled = true;
        const idx = Number(btn.dataset.seqChoice);
        if (task.choices[idx]?.isCorrect) btn.classList.add("correct");
        else if (idx === seqState.selectedChoiceIdx && !ok) btn.classList.add("wrong");
      });

      if (ok) {
        sound.correct(1);
        footer.className = "session-footer correct";
        actionBtn.className = "btn btn-primary btn-lg";
        $("seq-feedback").innerHTML = `<div class="feedback-heading">🎉 正解！ ${task.targetIdx + 1}番目は「${renderRubyText(task.correctLabel, state.settings.showRuby)}」です</div>`;
      } else {
        sound.wrong();
        footer.className = "session-footer wrong";
        actionBtn.className = "btn btn-danger btn-lg";
        $("seq-feedback").innerHTML = `<div class="feedback-heading">惜しい！正解は ${task.targetIdx + 1}番目「${renderRubyText(task.correctLabel, state.settings.showRuby)}」</div>`;
      }
    }

    actionBtn.textContent = seqState.taskIdx >= seqState.tasks.length - 1 ? "結果を見る" : "次へ →";
    actionBtn.disabled = false;
    return;
  }

  if (seqState.phase === "feedback") {
    sound.tap();
    if (seqState.taskIdx >= seqState.tasks.length - 1) {
      finishSequenceSession();
    } else {
      seqState.taskIdx += 1;
      renderSequenceTask();
    }
  }
}

function finishSequenceSession() {
  const unit = seqState.unit;
  const seq = getCurrentSequence();
  if (!unit || !seq) return;
  seqState.phase = "result";

  const isFullClear =
    seqState.mode === "full" &&
    seqState.sessionOutcomes.length >= seq.steps.length &&
    seqState.sessionOutcomes.every((o) => o.isCorrect);

  const res = applySequenceStepOutcomes(state.progress, {
    unitId: unit.id,
    seqId: seq.id,
    outcomes: seqState.sessionOutcomes,
    isFullClear
  });
  state.progress = res.progress;
  saveLocalProgress();
  if (state.store && !IS_TESTPLAY && res.xpGained > 0) {
    state.store.syncProgress(state.progress).catch(() => {});
  }

  $("seq-footer").classList.add("hidden");
  $("seq-hud-progress").classList.add("hidden");
  if (res.isPerfect || isFullClear) {
    sound.fanfare();
    launchConfetti();
  }

  const summary = getSequenceStepSummary(unit.id, seq, state.progress);
  const totalSteps = res.correctSteps + res.wrongSteps;
  const acc = totalSteps > 0 ? Math.round((res.correctSteps / totalSteps) * 100) : 0;
  const weakLabels = summary.weakIndices.map((i) => `${i + 1}番`).join("・");

  const heatmapHtml = summary.statuses
    .map(
      (st) => `
        <span class="seq-step-dot ${st.status}">
          ${st.index + 1}${st.status === "ok" ? "✓" : st.status === "weak" ? "!" : ""}
        </span>
      `
    )
    .join("");

  $("seq-stage").innerHTML = `
    <div class="result-screen">
      <div style="font-size:3rem; margin-bottom:6px;">${isFullClear ? "👑" : res.isPerfect ? "🎉" : "🤸"}</div>
      <h2 class="result-title">${isFullClear ? `全${seq.steps.length}技 通しパーフェクト！` : res.isPerfect ? "パーフェクトクリア！" : "練習おつかれさま！"}</h2>
      <p class="result-subtitle">${escapeHtml(seq.title)}（${res.correctSteps} / ${totalSteps} ステップ正解）</p>

      <div class="result-stats-grid">
        <div class="result-stat-card gold">
          <div class="result-stat-value">+${res.xpGained}</div>
          <div class="result-stat-label">獲得 XP</div>
        </div>
        <div class="result-stat-card green">
          <div class="result-stat-value">${acc}%</div>
          <div class="result-stat-label">ステップ正解率</div>
        </div>
        <div class="result-stat-card orange">
          <div class="result-stat-value">${summary.weakIndices.length}箇所</div>
          <div class="result-stat-label">残り苦手ポイント</div>
        </div>
      </div>

      <div class="card" style="text-align:left; margin:16px 0;">
        <div style="font-weight:900; font-size:0.9rem; margin-bottom:6px;">
          📊 現在のステップ別状況${weakLabels ? `（苦手：${escapeHtml(weakLabels)}）` : "（苦手なし！完璧！）"}
        </div>
        <div class="seq-heatmap">${heatmapHtml}</div>
      </div>

      <div style="display:flex; flex-direction:column; gap:10px; margin-top:16px;">
        ${
          summary.weakIndices.length > 0
            ? `<button type="button" class="btn btn-danger btn-lg btn-block" id="btn-seq-go-weak">🎯 苦手部分（${escapeHtml(weakLabels)}）を集中練習する！</button>`
            : ""
        }
        <button type="button" class="btn btn-sequence btn-lg btn-block" id="btn-seq-replay">🔁 もう1回同じモードで練習</button>
        <button type="button" class="btn btn-lg btn-block" id="btn-seq-lobby">📋 種目・モード選択へ戻る</button>
      </div>
    </div>
  `;

  const weakBtn = $("btn-seq-go-weak");
  if (weakBtn) {
    weakBtn.addEventListener("click", () => {
      sound.tap();
      startSequenceMode("weak");
    });
  }
  $("btn-seq-replay").addEventListener("click", () => {
    sound.tap();
    startSequenceMode(seqState.mode);
  });
  $("btn-seq-lobby").addEventListener("click", () => {
    sound.tap();
    renderSequenceLobby();
  });
}

// ==========================================
// Event Wiring & Boot
// ==========================================

function bindEvents() {
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      sound.tap();
      switchView(btn.dataset.view);
    });
  });

  $("btn-start-review").addEventListener("click", () => {
    sound.tap();
    startSession({
      mode: "review",
      sectionFilter: state.section,
      groupFilter: state.hierarchyFilter
    });
  });

  // Priority Focus Curriculum navigation & review
  const openFocusPage = () => {
    if (getActiveFocusUnits().length === 0) return;
    sound.tap();
    switchView("focus");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  $("focus-home-banner").addEventListener("click", openFocusPage);
  $("focus-home-banner").addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openFocusPage();
    }
  });
  $("btn-focus-back-home").addEventListener("click", () => {
    sound.tap();
    switchView("home");
  });
  $("btn-start-focus-review").addEventListener("click", () => {
    sound.tap();
    startSession({
      mode: "review",
      unitIdsFilter: getActiveFocusUnits().map((u) => u.id)
    });
  });

  $("btn-stats-weak-start").addEventListener("click", () => {
    sound.tap();
    startSession({ mode: "weak" });
  });

  $("cal-prev-month").addEventListener("click", () => {
    sound.tap();
    state.calMonth -= 1;
    if (state.calMonth < 0) {
      state.calMonth = 11;
      state.calYear -= 1;
    }
    renderMonthlyCalendar();
  });

  $("cal-next-month").addEventListener("click", () => {
    sound.tap();
    const now = new Date();
    if (state.calYear > now.getFullYear() || (state.calYear === now.getFullYear() && state.calMonth >= now.getMonth())) {
      return;
    }
    state.calMonth += 1;
    if (state.calMonth > 11) {
      state.calMonth = 0;
      state.calYear += 1;
    }
    renderMonthlyCalendar();
  });

  $("um-close").addEventListener("click", closeUnitModal);
  $("unit-modal").addEventListener("click", (e) => {
    if (e.target === $("unit-modal")) closeUnitModal();
  });

  $("um-start-btn").addEventListener("click", () => {
    sound.tap();
    startSession({ mode: "unit", unit: state.selectedUnitForModal });
  });

  $("um-karuta-btn").addEventListener("click", () => {
    sound.tap();
    openKarutaLobby(state.selectedUnitForModal);
  });

  $("karuta-close").addEventListener("click", () => {
    if (karutaState.phase !== "playing" || karutaState.matches === 0) {
      exitKaruta();
      return;
    }
    if (confirm("無限カルタをとちゅうでやめますか？（いままでのクリア分は保存されません）")) {
      exitKaruta();
    }
  });

  $("karuta-finish-btn").addEventListener("click", () => {
    sound.tap();
    finishKarutaRun();
  });

  $("um-sequence-btn").addEventListener("click", () => {
    sound.tap();
    openSequenceTrainer(state.selectedUnitForModal);
  });

  $("seq-close").addEventListener("click", () => {
    if (seqState.phase === "lobby" || seqState.phase === "result" || confirm("順番練習をとちゅうでやめますか？")) {
      exitSequenceTrainer();
    }
  });

  $("seq-back-lobby").addEventListener("click", () => {
    sound.tap();
    renderSequenceLobby();
  });

  $("seq-hint-btn").addEventListener("click", useSequenceHint);
  $("seq-action-btn").addEventListener("click", handleSequenceAction);

  $("um-arranged-btn").addEventListener("click", () => {
    sound.tap();
    startSession({ mode: "unit", unit: state.selectedUnitForModal, originFilter: "arranged" });
  });

  $("um-weak-btn").addEventListener("click", () => {
    sound.tap();
    startSession({ mode: "weak", unit: state.selectedUnitForModal });
  });

  $("session-close").addEventListener("click", () => {
    if (state.sessionPhase === "result" || confirm("学習をとちゅうでやめますか？（この回の記録は保存されません）")) {
      exitSession();
    }
  });

  $("session-action-btn").addEventListener("click", handleSessionAction);

  // In-session question issue reporting
  const closeReportModal = () => $("report-modal").classList.add("hidden");
  $("session-report-btn").addEventListener("click", () => {
    const entry = state.session?.queue?.[state.session.currentIndex];
    if (!entry) return;
    sound.tap();
    const cleanPrompt = stripRubyMarkup(entry.question.prompt || "");
    $("rep-question-preview").textContent = cleanPrompt.length > 100 ? `${cleanPrompt.slice(0, 100)}…` : cleanPrompt;
    $("rep-note").value = "";
    state.selectedReportReason = "選択肢・答えがおかしい";
    $("rep-reasons-grid").querySelectorAll(".rep-reason-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.reportReason === state.selectedReportReason);
    });
    $("report-modal").classList.remove("hidden");
  });

  $("rep-reasons-grid").addEventListener("click", (e) => {
    const btn = e.target.closest(".rep-reason-btn");
    if (!btn) return;
    sound.tap();
    state.selectedReportReason = btn.dataset.reportReason || "その他";
    $("rep-reasons-grid").querySelectorAll(".rep-reason-btn").forEach((b) => {
      b.classList.toggle("active", b === btn);
    });
  });

  $("rep-close").addEventListener("click", closeReportModal);
  $("rep-cancel-btn").addEventListener("click", closeReportModal);
  $("report-modal").addEventListener("click", (e) => {
    if (e.target === $("report-modal")) closeReportModal();
  });

  $("rep-submit-btn").addEventListener("click", async () => {
    const entry = state.session?.queue?.[state.session.currentIndex];
    if (!entry) return;
    if (IS_TESTPLAY) {
      closeReportModal();
      showToast("🧪 テストプレイ中のため通報は送信せずスキップしました", "info");
      const step = skipCurrentSessionQuestion(state.session);
      if (step.finished) {
        if (step.hasAnsweredAny) finishSession();
        else exitSession();
      } else {
        renderCurrentQuestion();
      }
      return;
    }
    if (!state.store) {
      showToast("非公開GitHubへ接続すると問題を報告できます。", "error");
      closeReportModal();
      return;
    }
    const unitObj = state.units.find((u) => u.id === entry.unitId);
    const btn = $("rep-submit-btn");
    btn.disabled = true;
    btn.textContent = "⏳ 送信中...";
    try {
      const savedRep = await state.store.addQuestionReport({
        unitId: entry.unitId,
        unitTitle: unitObj?.title || state.session.unitTitle || entry.unitId,
        questionId: entry.question.id,
        questionPrompt: stripRubyMarkup(entry.question.prompt || ""),
        reason: state.selectedReportReason,
        note: $("rep-note").value.trim()
      });
      if (savedRep) {
        state.openReports = [savedRep, ...state.openReports];
        saveCachedOpenReports();
      }
      closeReportModal();
      showToast("🚩 問題を報告してスキップしました（修正されるまで出題されません）", "success");

      // Immediately skip the reported question cleanly without penalizing score/combo
      const step = skipCurrentSessionQuestion(state.session);
      if (step.finished) {
        if (step.hasAnsweredAny) {
          finishSession();
        } else {
          exitSession();
        }
      } else {
        renderCurrentQuestion();
      }
    } catch (err) {
      console.error(err);
      showToast(`報告の送信に失敗しました: ${err.message}`, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "🚩 この内容で報告する";
    }
  });

  $("lightbox-close").addEventListener("click", () => $("lightbox").classList.add("hidden"));
  $("lightbox").addEventListener("click", (e) => {
    if (e.target === $("lightbox")) $("lightbox").classList.add("hidden");
  });

  // Settings segmented controls
  $("seg-session-count").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (!btn) return;
    sound.tap();
    state.settings.sessionCount = Number(btn.dataset.val);
    saveLocalSettings();
    renderSettings();
  });

  $("seg-daily-goal").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (!btn) return;
    sound.tap();
    state.progress.profile.dailyGoalXp = Number(btn.dataset.val);
    saveLocalProgress();
    renderSettings();
    renderHeader();
  });

  $("seg-ruby").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (!btn) return;
    sound.tap();
    state.settings.showRuby = btn.dataset.val === "true";
    saveLocalSettings();
    renderSettings();
  });

  $("seg-sound").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (!btn) return;
    state.settings.soundEnabled = btn.dataset.val === "true";
    saveLocalSettings();
    sound.tap();
    renderSettings();
  });

  // Parent panel
  $("btn-toggle-parent").addEventListener("click", () => {
    const panel = $("parent-panel");
    const willOpen = panel.classList.contains("hidden");
    panel.classList.toggle("hidden", !willOpen);
    $("btn-toggle-parent").textContent = willOpen ? "閉じる" : "開く";
  });

  $("btn-gh-save").addEventListener("click", async () => {
    const repo = $("gh-repo").value.trim();
    const token = $("gh-token").value.trim();
    if (!repo || !token) {
      showToast("リポジトリ名とトークンを入力してください。", "error");
      return;
    }
    saveGitHubConfig(repo, token);
    await initGitHubAndLoadData({ silent: false });
  });

  $("btn-gh-sync").addEventListener("click", async () => {
    await initGitHubAndLoadData({ silent: false });
  });

  $("btn-gh-clear").addEventListener("click", () => {
    saveGitHubConfig("", "");
    localStorage.removeItem(STORAGE_KEYS.localUnits);
    $("gh-repo").value = "";
    $("gh-token").value = "";
    $("gh-status-msg").textContent = "接続を解除しました。";
    initGitHubAndLoadData({ silent: true });
    showToast("GitHub接続を解除しました。", "info");
  });

  $("btn-reset-progress").addEventListener("click", async () => {
    const msg = state.store
      ? "この端末とサーバー（非公開GitHub）の学習履歴（XP・ストリーク・苦手記録）をすべて初期化しますか？"
      : "この端末の学習履歴（XP・ストリーク・苦手記録）を本当に初期化しますか？";
    if (!confirm(msg)) return;

    const btn = $("btn-reset-progress");
    btn.disabled = true;
    btn.textContent = "⏳ 初期化中...";
    try {
      const fresh = { ...newProgressData(), resetAt: new Date().toISOString() };
      if (state.store) {
        await state.store.overwriteProgress(fresh);
      }
      state.progress = fresh;
      saveLocalProgress();
      renderAll();
      showToast(
        state.store ? "端末とサーバーの学習履歴を初期化しました。" : "学習履歴を初期化しました。",
        "success"
      );
    } catch (err) {
      console.error(err);
      showToast(`サーバー側の初期化に失敗しました: ${err.message}`, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "学習履歴を初期化";
    }
  });
}

async function boot() {
  loadLocalSettings();
  loadLocalProgress();
  state.openReports = loadCachedOpenReports();
  state.focusPlan = loadCachedFocusPlan();
  if (IS_TESTPLAY) {
    $("testplay-banner")?.classList.remove("hidden");
    $("parent-menu-card")?.classList.add("hidden");
  }
  bindEvents();
  if (!IS_TESTPLAY && "serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
  await initGitHubAndLoadData({ silent: true });

  if (IS_TESTPLAY && TESTPLAY_UNIT_ID) {
    const target = state.units.find((u) => u.id === TESTPLAY_UNIT_ID);
    if (target) {
      state.section = getUnitSection(target);
      state.hierarchyFilter = "all";
      renderAll();
      openUnitModal(target.id);
    }
  }
}

boot();
