import test from "node:test";
import assert from "node:assert/strict";

import {
  advanceSession,
  applySessionResult,
  calculateUnitMastery,
  createSessionState,
  evaluateAnswer,
  extractJsonFromText,
  extractUnitFilterGroups,
  getLevelInfo,
  getUnitHierarchyLabel,
  mergeProgressData,
  newProgressData,
  renderRubyText,
  selectSessionQuestions,
  submitSessionAnswer,
  updateQuestionSrs,
  validateUnitData
} from "../js/core.js";
import { GitHubStudyStore } from "../js/github.js";

const FIXTURE_UNIT = validateUnitData({
  id: "social_test_01",
  subject: "social",
  grade: "5年",
  category: "文系_上",
  folderPath: ["5年", "文系_上", "社会"],
  title: "テスト単元",
  subtitle: "テスト用",
  icon: "🗺️",
  order: 1,
  questions: [
    { id: "q1", type: "choice", prompt: "問題1", choices: ["A", "B", "C", "D"], answerIndex: 0, explanation: "解説1", tag: "テスト" },
    { id: "q2", type: "choice", prompt: "問題2", choices: ["A", "B", "C", "D"], answerIndex: 1, explanation: "解説2", tag: "テスト" },
    { id: "q3", type: "choice", prompt: "問題3", choices: ["A", "B", "C", "D"], answerIndex: 2, explanation: "解説3", tag: "テスト" },
    { id: "q4", type: "choice", prompt: "問題4", choices: ["A", "B", "C", "D"], answerIndex: 3, explanation: "解説4", tag: "テスト" }
  ]
});

test("renderRubyText formats ruby safely and escapes HTML", () => {
  assert.equal(
    renderRubyText("[黒潮|くろしお]と<script>", true),
    "<ruby>黒潮<rt>くろしお</rt></ruby>と&lt;script&gt;"
  );
  assert.equal(renderRubyText("[黒潮|くろしお]", false), "黒潮");
});

test("evaluateAnswer handles choice, fill_tiles, and order", () => {
  assert.equal(evaluateAnswer({ type: "choice", choices: ["A", "B"], answerIndex: 1 }, 1), true);
  assert.equal(evaluateAnswer({ type: "choice", choices: ["A", "B"], answerIndex: 1 }, 0), false);
  assert.equal(evaluateAnswer({ type: "fill_tiles", blanks: ["親潮", "潮目"] }, ["親潮", "潮目"]), true);
  assert.equal(evaluateAnswer({ type: "fill_tiles", blanks: ["親潮", "潮目"] }, ["潮目", "親潮"]), false);
  assert.equal(evaluateAnswer({ type: "order", items: ["縄文", "弥生", "古墳"] }, ["縄文", "弥生", "古墳"]), true);
  assert.equal(evaluateAnswer({ type: "order", items: ["縄文", "弥生", "古墳"] }, ["弥生", "縄文", "古墳"]), false);
});

test("session queues missed questions for immediate retry and records first-try SRS result", () => {
  const unit = FIXTURE_UNIT;
  const items = unit.questions.slice(0, 2).map((q) => ({ unitId: unit.id, question: q }));
  const session = createSessionState(items, { mode: "unit", unitId: unit.id, unitTitle: unit.title, rng: () => 0.1 });

  const r1 = submitSessionAnswer(session, 999);
  assert.equal(r1.isCorrect, false);
  assert.equal(session.queue.length, 3);
  assert.equal(session.queue[2].isRetry, true);

  let step = advanceSession(session);
  assert.equal(step.finished, false);
  assert.equal(step.enteredRetry, false);

  const r2 = submitSessionAnswer(session, items[1].question.answerIndex);
  assert.equal(r2.isCorrect, true);

  step = advanceSession(session);
  assert.equal(step.finished, false);
  assert.equal(step.enteredRetry, true);

  const r3 = submitSessionAnswer(session, items[0].question.answerIndex);
  assert.equal(r3.isCorrect, true);

  step = advanceSession(session);
  assert.equal(step.finished, true);

  const { progress, summary } = applySessionResult(newProgressData(), session, [unit], "2026-12-11");
  assert.equal(summary.accuracy, 50);
  assert.equal(summary.isPerfect, false);
  assert.equal(progress.profile.streak, 1);
  assert.ok(progress.badges.includes("first_clear"));
  assert.equal(progress.questions[`${unit.id}::${items[0].question.id}`].lastResult, "wrong");
  assert.equal(progress.questions[`${unit.id}::${items[1].question.id}`].lastResult, "correct");
});

test("SRS prioritizes weak and due questions over mastered questions", () => {
  const unit = FIXTURE_UNIT;
  const progress = newProgressData();
  progress.questions[`${unit.id}::q1`] = { box: 4, nextReviewDate: "2027-01-10", correct: 5, wrong: 0, streak: 5, lastSeen: "2026-12-10", lastResult: "correct" };
  progress.questions[`${unit.id}::q2`] = updateQuestionSrs(null, false, "2026-12-10");
  progress.questions[`${unit.id}::q3`] = { box: 2, nextReviewDate: "2026-12-11", correct: 2, wrong: 0, streak: 2, lastSeen: "2026-12-08", lastResult: "correct" };

  const candidates = unit.questions.slice(0, 4).map((q) => ({ unitId: unit.id, question: q }));
  const picked = selectSessionQuestions(candidates, progress, { count: 3, mode: "unit", todayKey: "2026-12-11", rng: () => 0.5 });
  assert.deepEqual(picked.map((p) => p.question.id), ["q2", "q3", "q4"]);

  const mastery = calculateUnitMastery(unit, progress, "2026-12-11");
  assert.equal(mastery.weak, 1);
  assert.equal(mastery.mastered, 1);
});

test("extractJsonFromText parses fenced LLM JSON output", () => {
  const sample = 'はい、作成しました！\n```json\n{"id":"s1","subject":"science","title":"電気","questions":[{"id":"q1","type":"choice","prompt":"電池2個を直列につなぐと？","choices":["明るくなる","暗くなる"],"answerIndex":0}]}\n```';
  const obj = extractJsonFromText(sample);
  const validated = validateUnitData(obj);
  assert.equal(validated.title, "電気");
  assert.equal(validated.questions.length, 1);
});

test("mergeProgressData preserves best progress from both devices", () => {
  const a = newProgressData();
  a.profile.xp = 120;
  a.profile.streak = 2;
  a.profile.lastStudyDate = "2026-12-10";
  a.badges = ["first_clear"];

  const b = newProgressData();
  b.profile.xp = 240;
  b.profile.streak = 3;
  b.profile.lastStudyDate = "2026-12-11";
  b.badges = ["first_clear", "streak_3"];

  const merged = mergeProgressData(a, b);
  assert.equal(merged.profile.xp, 240);
  assert.equal(merged.profile.streak, 3);
  assert.equal(merged.badges.length, 2);
  assert.ok(getLevelInfo(merged.profile.xp).level >= 2);

  // Newer resetAt discards stale pre-reset progress on another device
  const resetRemote = { ...newProgressData(), resetAt: "2026-12-14T04:00:00.000Z" };
  const afterReset = mergeProgressData(b, resetRemote);
  assert.equal(afterReset.profile.xp, 0);
  assert.equal(afterReset.resetAt, "2026-12-14T04:00:00.000Z");
});

test("GitHubStudyStore enforces private repo and saves/loads units, assets, and progress", async () => {
  const files = new Map();
  let repoPrivate = false;

  const mockFetch = async (url, options = {}) => {
    const method = options.method || "GET";
    if (url === "https://api.github.com/repos/family/study-data") {
      return { ok: true, status: 200, json: async () => ({ private: repoPrivate, full_name: "family/study-data", default_branch: "main" }) };
    }
    const prefix = "https://api.github.com/repos/family/study-data/contents/";
    if (url.startsWith(prefix)) {
      const path = decodeURIComponent(url.slice(prefix.length));
      if (method === "GET") {
        if (!files.has(path)) return { ok: false, status: 404, json: async () => ({}) };
        const rec = files.get(path);
        return { ok: true, status: 200, json: async () => ({ type: "file", encoding: "base64", content: rec.content, sha: rec.sha }) };
      }
      if (method === "PUT") {
        const body = JSON.parse(options.body);
        const sha = `sha_${Date.now()}_${Math.random()}`;
        files.set(path, { content: body.content, sha });
        return { ok: true, status: 200, json: async () => ({ content: { sha } }) };
      }
      if (method === "DELETE") {
        files.delete(path);
        return { ok: true, status: 200, json: async () => ({}) };
      }
    }
    return { ok: false, status: 500, json: async () => ({}) };
  };

  const store = new GitHubStudyStore("family/study-data", "ghp_testtoken", mockFetch);

  await assert.rejects(() => store.verifyPrivate(), /非公開/);

  repoPrivate = true;
  const info = await store.verifyPrivate();
  assert.equal(info.fullName, "family/study-data");

  const sampleUnit = {
    ...FIXTURE_UNIT,
    id: "test_map_unit",
    questions: [{ ...FIXTURE_UNIT.questions[0], image: "assets/test_map_unit/fig1.png" }]
  };
  await store.saveUnit(sampleUnit, [
    { path: "assets/test_map_unit/fig1.png", dataUrl: "data:image/png;base64,iVBORw0KGgo=" }
  ]);

  const loadedUnits = await store.loadAllUnits();
  assert.equal(loadedUnits.length, 1);
  assert.equal(loadedUnits[0].id, "test_map_unit");

  const imgDataUrl = await store.readAssetDataUrl("assets/test_map_unit/fig1.png");
  assert.equal(imgDataUrl, "data:image/png;base64,iVBORw0KGgo=");

  const p = newProgressData();
  p.profile.xp = 150;
  const synced = await store.syncProgress(p);
  assert.equal(synced.data.profile.xp, 150);
});

test("hierarchy metadata and filter group helpers work cleanly", () => {
  const u1 = validateUnitData({
    ...FIXTURE_UNIT,
    id: "social_g5_01",
    grade: "5年",
    category: "文系_上",
    folderPath: ["5年", "文系_上", "社会"]
  });
  const u2 = validateUnitData({
    ...FIXTURE_UNIT,
    id: "social_g5_05",
    grade: "5年",
    category: ""
  });
  assert.equal(getUnitHierarchyLabel(u1), "5年・文系_上");
  assert.equal(getUnitHierarchyLabel(u2), "5年");
  const groups = extractUnitFilterGroups([u1, u2], "social");
  assert.deepEqual(groups, ["5年", "5年・文系_上"]);
});

test("validateUnitData preserves textbook vs arranged question origin", () => {
  const u = validateUnitData({
    ...FIXTURE_UNIT,
    questions: [
      { ...FIXTURE_UNIT.questions[0] },
      { ...FIXTURE_UNIT.questions[1], origin: "arranged", needsReview: true, reviewNote: "選択肢4を修正済み" },
      { ...FIXTURE_UNIT.questions[2], origin: "unknown_value" }
    ]
  });
  assert.equal(u.questions[0].origin, "textbook");
  assert.equal(u.questions[1].origin, "arranged");
  assert.equal(u.questions[1].needsReview, true);
  assert.equal(u.questions[1].reviewNote, "選択肢4を修正済み");
  assert.equal(u.questions[2].origin, "textbook");
});
