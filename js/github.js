// Private GitHub Repository Store for Study Quest
// Stores curriculum units, cropped diagram images, and learning progress privately.

import {
  mergeProgressData,
  newProgressData,
  normalizeFocusPlan,
  validateProgressData,
  validateUnitData
} from "./core.js?v=40";

const CATALOG_PATH = "catalog.json";
const PROGRESS_PATH = "progress.json";
const BUILD_STATUS_PATH = "build_status.json";
const CHARACTER_PATH = "character.json";
const REPORTS_PATH = "reports.json";
const FOCUS_PATH = "focus.json";

function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToUtf8(b64) {
  const clean = b64.replace(/\s/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function base64ToUint8Array(b64) {
  const clean = b64.replace(/\s/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function guessMimeType(path) {
  const lower = String(path || "").toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}

export class GitHubStudyStore {
  constructor(repository, token, fetcher = null) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repository || "").trim())) {
      throw new Error("リポジトリは owner/repository の形式で入力してください。");
    }
    if (!String(token || "").trim()) {
      throw new Error("GitHub Personal Access Token を入力してください。");
    }
    this.repository = repository.trim();
    this.token = token.trim();
    this.repoUrl = `https://api.github.com/repos/${this.repository}`;
    this.headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${this.token}`,
      "X-GitHub-Api-Version": "2022-11-28"
    };
    this.fetcher =
      typeof fetcher === "function" && fetcher !== globalThis.fetch
        ? fetcher
        : (...args) => globalThis.fetch(...args);
    this.assetUrlCache = new Map();
  }

  fileUrl(path) {
    const clean = String(path).replace(/^\/+/, "");
    return `${this.repoUrl}/contents/${clean.split("/").map(encodeURIComponent).join("/")}`;
  }

  async request(url, options = {}) {
    const { headers = {}, ...rest } = options;
    const fetchFn = this.fetcher;
    const response = await fetchFn(url, {
      ...rest,
      headers: { ...this.headers, ...headers },
      cache: "no-store"
    });
    if (!response.ok) {
      const err = new Error(`GitHub通信エラー（HTTP ${response.status}）。リポジトリ名・トークン権限を確認してください。`);
      err.status = response.status;
      throw err;
    }
    if (response.status === 204) return null;
    return response.json();
  }

  async verifyPrivate() {
    const repo = await this.request(this.repoUrl);
    if (repo.private !== true) {
      throw new Error("教材と学習履歴の保護のため、必ず「非公開（Private）」リポジトリを指定してください。");
    }
    return { fullName: repo.full_name, defaultBranch: repo.default_branch };
  }

  async readJsonFile(path) {
    try {
      const file = await this.request(this.fileUrl(path));
      if (file.encoding === "base64" && typeof file.content === "string") {
        const text = base64ToUtf8(file.content);
        return { data: JSON.parse(text), sha: file.sha };
      }
      // Fallback for large files via git blob API
      if (file.sha) {
        const blob = await this.request(`${this.repoUrl}/git/blobs/${file.sha}`);
        const text = base64ToUtf8(blob.content);
        return { data: JSON.parse(text), sha: file.sha };
      }
      throw new Error(`${path} の内容を読み込めません。`);
    } catch (err) {
      if (err.status === 404) return { data: null, sha: null };
      throw err;
    }
  }

  async writeJsonFile(path, data, message, sha = null) {
    let targetSha = sha;
    if (!targetSha) {
      const existing = await this.readJsonFile(path);
      targetSha = existing.sha;
    }
    const content = utf8ToBase64(JSON.stringify(data, null, 2) + "\n");
    const res = await this.request(this.fileUrl(path), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message,
        content,
        ...(targetSha ? { sha: targetSha } : {})
      })
    });
    return { sha: res?.content?.sha ?? targetSha };
  }

  async deleteFile(path, message) {
    try {
      const file = await this.request(this.fileUrl(path));
      await this.request(this.fileUrl(path), {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, sha: file.sha })
      });
      return true;
    } catch (err) {
      if (err.status === 404) return false;
      throw err;
    }
  }

  async writeBinaryBase64File(path, base64Data, message) {
    // Strip data URL prefix if present
    const cleanBase64 = String(base64Data).replace(/^data:[^;]+;base64,/, "").replace(/\s/g, "");
    let existingSha = null;
    try {
      const existing = await this.request(this.fileUrl(path));
      existingSha = existing.sha;
    } catch (err) {
      if (err.status !== 404) throw err;
    }
    const res = await this.request(this.fileUrl(path), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message,
        content: cleanBase64,
        ...(existingSha ? { sha: existingSha } : {})
      })
    });
    this.assetUrlCache.delete(path);
    return { sha: res?.content?.sha ?? existingSha };
  }

  /**
   * Loads a private image asset as a Data URL (works reliably across iPad Safari & Node tests).
   */
  async readAssetDataUrl(path) {
    if (!path) return null;
    if (path.startsWith("data:") || path.startsWith("blob:") || path.startsWith("http://") || path.startsWith("https://")) {
      return path;
    }
    if (this.assetUrlCache.has(path)) {
      return this.assetUrlCache.get(path);
    }
    const file = await this.request(this.fileUrl(path));
    let b64 = file.content;
    if (!b64 && file.sha) {
      const blob = await this.request(`${this.repoUrl}/git/blobs/${file.sha}`);
      b64 = blob.content;
    }
    if (!b64) throw new Error(`画像 ${path} を読み込めません。`);
    const mime = guessMimeType(path);
    const dataUrl = `data:${mime};base64,${b64.replace(/\s/g, "")}`;
    this.assetUrlCache.set(path, dataUrl);
    return dataUrl;
  }

  async readCatalog() {
    const { data, sha } = await this.readJsonFile(CATALOG_PATH);
    if (!data || !Array.isArray(data.units)) {
      return { catalog: { version: 1, updatedAt: new Date().toISOString(), units: [] }, sha };
    }
    return { catalog: data, sha };
  }

  async loadAllUnits() {
    const { catalog } = await this.readCatalog();
    const units = [];
    for (const meta of catalog.units) {
      const filePath = meta.file || `units/${meta.id}.json`;
      const { data } = await this.readJsonFile(filePath);
      if (data) {
        try {
          units.push(validateUnitData(data));
        } catch (err) {
          console.warn(`単元 ${meta.id} の検証をスキップしました:`, err);
        }
      }
    }
    units.sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
    return units;
  }

  async saveUnit(unitData, assets = []) {
    const validated = validateUnitData(unitData);

    // 1. Upload cropped diagram assets first
    for (const asset of assets) {
      if (!asset.path || !asset.dataUrl) continue;
      await this.writeBinaryBase64File(
        asset.path,
        asset.dataUrl,
        `Upload asset ${asset.path} for ${validated.id}`
      );
    }

    // 2. Write unit JSON
    const unitPath = `units/${validated.id}.json`;
    await this.writeJsonFile(unitPath, validated, `Update unit ${validated.id}: ${validated.title}`);

    // 3. Update catalog.json
    const { catalog, sha } = await this.readCatalog();
    const entry = {
      id: validated.id,
      subject: validated.subject,
      grade: validated.grade || "",
      category: validated.category || "",
      folderPath: validated.folderPath || [],
      title: validated.title,
      subtitle: validated.subtitle,
      icon: validated.icon,
      order: validated.order,
      questionCount: validated.questions.length,
      file: unitPath,
      updatedAt: validated.updatedAt,
      ...(validated.source ? { source: validated.source } : {})
    };
    const nextUnits = catalog.units.filter(u => u.id !== validated.id);
    nextUnits.push(entry);
    nextUnits.sort((a, b) => {
      const gCmp = String(a.grade || "").localeCompare(String(b.grade || ""), "ja");
      if (gCmp !== 0) return gCmp;
      const cCmp = String(a.category || "").localeCompare(String(b.category || ""), "ja");
      if (cCmp !== 0) return cCmp;
      return (a.order ?? 999) - (b.order ?? 999);
    });
    const nextCatalog = { version: 2, updatedAt: new Date().toISOString(), units: nextUnits };
    await this.writeJsonFile(CATALOG_PATH, nextCatalog, `Update catalog for ${validated.id}`, sha);

    return validated;
  }

  async deleteUnit(unitId) {
    const { catalog, sha } = await this.readCatalog();
    const target = catalog.units.find(u => u.id === unitId);
    const unitPath = target?.file || `units/${unitId}.json`;
    await this.deleteFile(unitPath, `Delete unit ${unitId}`);
    const nextCatalog = {
      version: 1,
      updatedAt: new Date().toISOString(),
      units: catalog.units.filter(u => u.id !== unitId)
    };
    await this.writeJsonFile(CATALOG_PATH, nextCatalog, `Remove ${unitId} from catalog`, sha);
  }

  async readCharacterConfig() {
    const { data } = await this.readJsonFile(CHARACTER_PATH);
    return data && typeof data === "object" ? data : null;
  }

  async saveCharacterConfig(config, imageUploads = []) {
    for (const img of imageUploads) {
      if (!img?.path || !img?.dataUrl) continue;
      await this.writeBinaryBase64File(
        img.path,
        img.dataUrl,
        `Update character image ${img.path}`
      );
    }
    const payload = {
      ...config,
      updatedAt: new Date().toISOString()
    };
    await this.writeJsonFile(CHARACTER_PATH, payload, "Update character partner settings");
    return payload;
  }

  async readBuildStatus() {
    const { data } = await this.readJsonFile(BUILD_STATUS_PATH);
    return data || null;
  }

  async readSeed(unitId) {
    const path = `seeds/${unitId}.json`;
    const { data, sha } = await this.readJsonFile(path);
    return { data: data && typeof data === "object" ? data : null, sha };
  }

  async saveSeed(unitId, seedData, imageUploads = []) {
    for (const img of imageUploads) {
      if (!img?.path || !img?.dataUrl) continue;
      await this.writeBinaryBase64File(
        img.path,
        img.dataUrl,
        `Save seed visual crop ${img.path}`
      );
    }
    const payload = {
      ...seedData,
      version: 1,
      unitId,
      updatedAt: new Date().toISOString()
    };
    await this.writeJsonFile(`seeds/${unitId}.json`, payload, `Update seed for ${unitId}`);
    return payload;
  }

  /**
   * Lists recent Git commit history for a specific file in the private data repo.
   */
  async listFileHistory(path, perPage = 12) {
    const cleanPath = String(path || "").replace(/^\/+/, "");
    const url = `${this.repoUrl}/commits?path=${encodeURIComponent(cleanPath)}&per_page=${perPage}`;
    const commits = await this.request(url);
    if (!Array.isArray(commits)) return [];
    return commits.map((c) => ({
      sha: c.sha,
      shortSha: String(c.sha || "").slice(0, 7),
      message: String(c.commit?.message || "").split("\n")[0],
      date: c.commit?.committer?.date || c.commit?.author?.date || "",
      author: c.commit?.author?.name || ""
    }));
  }

  /**
   * Reads a JSON file from a specific Git commit SHA (for one-click history restore).
   */
  async readJsonFileAtRef(path, ref) {
    const cleanPath = String(path || "").replace(/^\/+/, "");
    const url = `${this.repoUrl}/contents/${encodePath(cleanPath)}?ref=${encodeURIComponent(ref)}`;
    const file = await this.request(url);
    const text = decodeBase64Utf8(file.content || "");
    return JSON.parse(text);
  }

  /**
   * Triggers a GitHub Actions workflow_dispatch on the private repository.
   * Requires a GitHub PAT with Actions: Read & Write (or classic repo + workflow scope).
   */
  async triggerBuildWorkflow({
    workflowFile = "build-from-drive.yml",
    ref = null,
    inputs = {}
  } = {}) {
    let branch = ref;
    if (!branch) {
      const info = await this.verifyPrivate();
      branch = info.defaultBranch || "main";
    }
    const cleanInputs = {};
    for (const [k, v] of Object.entries(inputs || {})) {
      if (v !== undefined && v !== null) cleanInputs[k] = String(v);
    }
    const url = `${this.repoUrl}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`;
    await this.request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ref: branch, inputs: cleanInputs })
    });
    return { workflowFile, ref: branch };
  }

  /**
   * Lists recent GitHub Actions workflow runs for status polling in admin.html.
   */
  async listWorkflowRuns(workflowFile = "build-from-drive.yml", perPage = 5) {
    const url = `${this.repoUrl}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?per_page=${perPage}`;
    const data = await this.request(url);
    return Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
  }

  async readProgress() {
    const { data, sha } = await this.readJsonFile(PROGRESS_PATH);
    return { data: data ? validateProgressData(data) : newProgressData(), sha };
  }

  async syncProgress(localProgress) {
    const validatedLocal = validateProgressData(localProgress);
    for (let attempt = 0; attempt < 3; attempt++) {
      const remote = await this.readProgress();
      const merged = remote.sha ? mergeProgressData(validatedLocal, remote.data) : validatedLocal;
      try {
        const res = await this.writeJsonFile(PROGRESS_PATH, merged, "Sync study progress", remote.sha);
        return { data: merged, sha: res.sha };
      } catch (err) {
        if (![409, 422].includes(err.status) || attempt === 2) throw err;
      }
    }
    throw new Error("学習データの同期が競合しました。");
  }

  /**
   * Explicitly overwrites progress.json on GitHub without merging old remote values
   * (used when resetting study progress so cleared history does not come back on reload).
   */
  async overwriteProgress(progressData) {
    const validated = validateProgressData(progressData);
    for (let attempt = 0; attempt < 3; attempt++) {
      const remote = await this.readProgress();
      try {
        const res = await this.writeJsonFile(
          PROGRESS_PATH,
          validated,
          "Reset study progress",
          remote.sha
        );
        return { data: validated, sha: res.sha };
      } catch (err) {
        if (![409, 422].includes(err.status) || attempt === 2) throw err;
      }
    }
    throw new Error("学習履歴の初期化保存が競合しました。");
  }

  async readReports() {
    const { data, sha } = await this.readJsonFile(REPORTS_PATH);
    if (!data || !Array.isArray(data.reports)) {
      return { data: { version: 1, updatedAt: new Date().toISOString(), reports: [] }, sha };
    }
    return { data, sha };
  }

  async addQuestionReport(report) {
    const entry = {
      id: `rep_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      unitId: String(report.unitId || "").trim(),
      unitTitle: String(report.unitTitle || "").trim(),
      questionId: String(report.questionId || "").trim(),
      questionPrompt: String(report.questionPrompt || "").trim().slice(0, 140),
      reason: String(report.reason || "その他").trim(),
      note: String(report.note || "").trim().slice(0, 300),
      status: "open",
      createdAt: new Date().toISOString()
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data, sha } = await this.readReports();
      const next = {
        version: 1,
        updatedAt: new Date().toISOString(),
        reports: [entry, ...data.reports].slice(0, 200)
      };
      try {
        await this.writeJsonFile(REPORTS_PATH, next, `Report question issue: ${entry.unitId}/${entry.questionId}`, sha);
        return entry;
      } catch (err) {
        if (![409, 422].includes(err.status) || attempt === 2) throw err;
      }
    }
    throw new Error("問題通報の保存が競合しました。もう一度お試しください。");
  }

  async resolveQuestionReport(reportId) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data, sha } = await this.readReports();
      const nextReports = data.reports.map((r) =>
        r.id === reportId ? { ...r, status: "resolved", resolvedAt: new Date().toISOString() } : r
      );
      const next = { version: 1, updatedAt: new Date().toISOString(), reports: nextReports };
      try {
        await this.writeJsonFile(REPORTS_PATH, next, `Resolve question report ${reportId}`, sha);
        return next;
      } catch (err) {
        if (![409, 422].includes(err.status) || attempt === 2) throw err;
      }
    }
    throw new Error("通報ステータスの更新が競合しました。");
  }

  async resolveReportsForQuestion(unitId, questionId) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data, sha } = await this.readReports();
      const hasOpen = data.reports.some(
        (r) => r.status === "open" && r.unitId === unitId && r.questionId === questionId
      );
      if (!hasOpen) return data;
      const nextReports = data.reports.map((r) =>
        r.status === "open" && r.unitId === unitId && r.questionId === questionId
          ? { ...r, status: "resolved", resolvedAt: new Date().toISOString() }
          : r
      );
      const next = { version: 1, updatedAt: new Date().toISOString(), reports: nextReports };
      try {
        await this.writeJsonFile(
          REPORTS_PATH,
          next,
          `Resolve question reports for ${unitId}/${questionId}`,
          sha
        );
        return next;
      } catch (err) {
        if (![409, 422].includes(err.status) || attempt === 2) throw err;
      }
    }
    throw new Error("通報ステータスの更新が競合しました。");
  }

  async readFocusPlan() {
    const { data, sha } = await this.readJsonFile(FOCUS_PATH);
    return { data: normalizeFocusPlan(data), sha };
  }

  async saveFocusPlan(planData) {
    const normalized = {
      ...normalizeFocusPlan(planData),
      updatedAt: new Date().toISOString()
    };
    const { sha } = await this.readJsonFile(FOCUS_PATH);
    await this.writeJsonFile(FOCUS_PATH, normalized, `Update focus curriculum: ${normalized.title || "off"}`, sha);
    return normalized;
  }
}

export const STORAGE_KEYS = {
  config: "sanaru_trainer_github_config_v1",
  progress: "sanaru_trainer_progress_v1",
  settings: "sanaru_trainer_settings_v1",
  localUnits: "sanaru_trainer_local_units_v1",
  openReports: "sanaru_trainer_open_reports_v1",
  focusPlan: "sanaru_trainer_focus_plan_v1",
  geminiKey: "sanaru_trainer_gemini_key_v1",
  driveSettings: "sanaru_trainer_drive_settings_v1"
};

export function loadGitHubConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.config);
    if (!raw) return { repository: "", token: "" };
    const parsed = JSON.parse(raw);
    return { repository: String(parsed.repository || ""), token: String(parsed.token || "") };
  } catch {
    return { repository: "", token: "" };
  }
}

export function saveGitHubConfig(repository, token) {
  localStorage.setItem(
    STORAGE_KEYS.config,
    JSON.stringify({ repository: String(repository || "").trim(), token: String(token || "").trim() })
  );
}

export { base64ToUint8Array };
