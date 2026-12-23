// Study Quest Core Logic (Pure JS, testable in Node & Browser)

export const SUBJECTS = {
  social: { id: "social", name: "社会", icon: "🌍", color: "#58cc02", darkColor: "#46a302" },
  science: { id: "science", name: "理科", icon: "🔬", color: "#1cb0f6", darkColor: "#1899d6" },
  japanese: { id: "japanese", name: "国語", icon: "📖", color: "#f43f5e", darkColor: "#be123c" },
  bonus: { id: "bonus", name: "おまけ", icon: "🎁", color: "#a855f7", darkColor: "#7e22ce" }
};

export const QUESTION_TYPES = ["choice", "fill_tiles", "order"];

// SRS intervals in days by mastery box (0..5)
export const SRS_INTERVAL_DAYS = [0, 1, 3, 7, 14, 30];

export const BADGE_DEFINITIONS = [
  { id: "first_clear", title: "最初の一歩", desc: "初めてレッスンをクリアした", icon: "🌱" },
  { id: "perfect_session", title: "パーフェクト！", desc: "1回も間違えずにクリアした", icon: "👑" },
  { id: "streak_3", title: "3日連続", desc: "3日続けて学習した", icon: "🔥" },
  { id: "streak_7", title: "1週間達成", desc: "7日続けて学習した", icon: "⚡" },
  { id: "streak_14", title: "2週間達成", desc: "14日続けて学習した", icon: "🌟" },
  { id: "xp_500", title: "XP 500突破", desc: "合計500 XPを集めた", icon: "💎" },
  { id: "xp_2000", title: "XP 2000突破", desc: "合計2000 XPを集めた", icon: "🏆" },
  { id: "review_master", title: "苦手克服", desc: "復習モードを5回クリアした", icon: "🛡️" },
  { id: "unit_master", title: "単元マスター", desc: "1つの単元をマスター度100%にした", icon: "🎓" }
];

export function formatDateKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function addDaysToDateKey(dateKey, days) {
  const [y, m, d] = dateKey.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + days);
  return formatDateKey(dt);
}

export function diffDays(dateKeyA, dateKeyB) {
  const [y1, m1, d1] = dateKeyA.split("-").map(Number);
  const [y2, m2, d2] = dateKeyB.split("-").map(Number);
  const t1 = Date.UTC(y1, m1 - 1, d1);
  const t2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((t2 - t1) / 86400000);
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Converts `[漢字|かんじ]` syntax into `<ruby>` HTML (safely escaping everything else).
 * If showRuby is false, returns plain escaped text without readings.
 */
export function renderRubyText(text, showRuby = true) {
  const raw = String(text ?? "");
  const pattern = /\[([^\]|]+)\|([^\]]+)\]/g;
  let result = "";
  let lastIndex = 0;
  let match;
  while ((match = pattern.exec(raw)) !== null) {
    result += escapeHtml(raw.slice(lastIndex, match.index));
    const base = escapeHtml(match[1]);
    const reading = escapeHtml(match[2]);
    if (showRuby) {
      result += `<ruby>${base}<rt>${reading}</rt></ruby>`;
    } else {
      result += base;
    }
    lastIndex = pattern.lastIndex;
  }
  result += escapeHtml(raw.slice(lastIndex));
  return result.replace(/\n/g, "<br>");
}

export function stripRubyMarkup(text) {
  return String(text ?? "").replace(/\[([^\]|]+)\|([^\]]+)\]/g, "$1");
}

export function newProgressData() {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    resetAt: null,
    profile: {
      xp: 0,
      streak: 0,
      longestStreak: 0,
      lastStudyDate: null,
      dailyGoalXp: 60,
      reviewClears: 0,
      sessionsCompleted: 0
    },
    dailyLog: {}, // { "YYYY-MM-DD": { xp: number, questions: number, sessions: number } }
    questions: {}, // { "<unitId>::<questionId>": { box, nextReviewDate, correct, wrong, streak, lastSeen, lastResult } }
    unitStats: {}, // { "<unitId>": { clears: number, bestAccuracy: number, lastPlayedAt: string } }
    sequenceStats: {}, // { "<unitId>::<seqId>": { fullClears, stepStats: { "0": { correct, wrong, lastWrong } }, lastPlayedAt } }
    badges: [] // string[]
  };
}

export function validateProgressData(raw) {
  const base = newProgressData();
  if (!raw || typeof raw !== "object") return base;
  const profile = { ...base.profile, ...(raw.profile && typeof raw.profile === "object" ? raw.profile : {}) };
  profile.xp = Math.max(0, Number(profile.xp) || 0);
  profile.streak = Math.max(0, Number(profile.streak) || 0);
  profile.longestStreak = Math.max(profile.streak, Number(profile.longestStreak) || 0);
  profile.dailyGoalXp = Math.max(10, Number(profile.dailyGoalXp) || 60);
  profile.reviewClears = Math.max(0, Number(profile.reviewClears) || 0);
  profile.sessionsCompleted = Math.max(0, Number(profile.sessionsCompleted) || 0);

  return {
    version: 1,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : base.updatedAt,
    resetAt: typeof raw.resetAt === "string" && raw.resetAt ? raw.resetAt : null,
    profile,
    dailyLog: raw.dailyLog && typeof raw.dailyLog === "object" ? { ...raw.dailyLog } : {},
    questions: raw.questions && typeof raw.questions === "object" ? { ...raw.questions } : {},
    unitStats: raw.unitStats && typeof raw.unitStats === "object" ? { ...raw.unitStats } : {},
    sequenceStats: raw.sequenceStats && typeof raw.sequenceStats === "object" ? { ...raw.sequenceStats } : {},
    badges: Array.isArray(raw.badges) ? [...new Set(raw.badges.filter(b => typeof b === "string"))] : []
  };
}

export function getLevelInfo(xp) {
  const safeXp = Math.max(0, Number(xp) || 0);
  // Progressive thresholds: level 1 starts at 0, needs 100, then +140, +180...
  let level = 1;
  let requiredForNext = 100;
  let remaining = safeXp;
  while (remaining >= requiredForNext) {
    remaining -= requiredForNext;
    level += 1;
    requiredForNext = 100 + (level - 1) * 40;
  }
  const titles = [
    "見習いチャレンジャー",
    "記憶ランナー",
    "知識ハンター",
    "単元マスター候補",
    "物知り博士",
    "クイズ賢者",
    "レジェンド学者"
  ];
  const title = titles[Math.min(titles.length - 1, Math.floor((level - 1) / 2))];
  return {
    level,
    title,
    currentXpInLevel: remaining,
    requiredForNext,
    progressRatio: Math.min(1, remaining / requiredForNext)
  };
}

export function getQuestionKey(unitId, questionId) {
  return `${unitId}::${questionId}`;
}

export function getEffectiveStreak(profile, todayKey = formatDateKey()) {
  if (!profile?.lastStudyDate || !profile.streak) return 0;
  const gap = diffDays(profile.lastStudyDate, todayKey);
  if (gap === 0 || gap === 1) return profile.streak;
  return 0;
}

export function isQuestionDue(record, todayKey = formatDateKey()) {
  if (!record) return false;
  if (record.box === 0) return true;
  if (!record.nextReviewDate) return true;
  return record.nextReviewDate <= todayKey;
}

export function isQuestionWeak(record) {
  if (!record) return false;
  if (record.lastResult === "wrong") return true;
  if (record.box <= 1 && record.wrong > 0) return true;
  return record.wrong >= 2 && record.wrong >= record.correct;
}

/**
 * Updates a single question's SRS record based on whether the user got it right on the FIRST try in this session.
 */
export function updateQuestionSrs(existing, firstTryCorrect, todayKey = formatDateKey()) {
  const rec = existing
    ? { ...existing }
    : { box: 0, nextReviewDate: todayKey, correct: 0, wrong: 0, streak: 0, lastSeen: null, lastResult: null };

  if (firstTryCorrect) {
    rec.correct += 1;
    rec.streak += 1;
    rec.box = Math.min(SRS_INTERVAL_DAYS.length - 1, rec.box + 1);
    rec.lastResult = "correct";
  } else {
    rec.wrong += 1;
    rec.streak = 0;
    rec.box = Math.max(0, Math.min(1, rec.box - 1));
    if (rec.wrong > rec.correct) rec.box = 0;
    rec.lastResult = "wrong";
  }

  const intervalDays = SRS_INTERVAL_DAYS[rec.box] ?? 1;
  rec.nextReviewDate = addDaysToDateKey(todayKey, firstTryCorrect ? Math.max(1, intervalDays) : 0);
  rec.lastSeen = todayKey;
  return rec;
}

export function calculateUnitMastery(unit, progress, todayKey = formatDateKey()) {
  const questions = unit?.questions || [];
  if (!questions.length) {
    return { total: 0, seen: 0, unseen: 0, mastered: 0, unmastered: 0, weak: 0, due: 0, percent: 0, stars: 0 };
  }
  let seen = 0;
  let mastered = 0;
  let weak = 0;
  let due = 0;
  let scoreSum = 0;

  for (const q of questions) {
    const rec = progress?.questions?.[getQuestionKey(unit.id, q.id)];
    if (rec) {
      seen += 1;
      const boxScore = Math.min(3, rec.box) / 3; // box 3+ counts as full mastery for unit progress
      scoreSum += boxScore;
      if (rec.box >= 3) mastered += 1;
      if (isQuestionWeak(rec)) weak += 1;
      if (isQuestionDue(rec, todayKey)) due += 1;
    }
  }

  const unseen = questions.length - seen;
  const unmastered = questions.length - mastered;
  const percent = Math.round((scoreSum / questions.length) * 100);
  let stars = 0;
  // Require all questions seen at least once before granting ★3
  if (percent >= 95 && unseen === 0) stars = 3;
  else if (percent >= 60) stars = 2;
  else if (percent >= 25 || (progress?.unitStats?.[unit.id]?.clears || 0) >= 1) stars = 1;

  return { total: questions.length, seen, unseen, mastered, unmastered, weak, due, percent, stars };
}

export function shuffleArray(list, rng = Math.random) {
  const arr = [...list];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function isVariedFormQuestion(question) {
  if (!question) return false;
  return (
    question.origin === "arranged" ||
    question.type === "fill_tiles" ||
    question.type === "order" ||
    question.choiceMode === "image"
  );
}

/**
 * Selects questions for a session with staged ★1 → ★2 → ★3 mastery progression:
 * - ★0 -> ★1: Prioritize unseen basic/textbook questions first so the learner gets a solid first pass.
 * - ★1 -> ★2: Prioritize unseen varied-form questions (arranged / fill_tiles / order / image 4-choice),
 *   then any remaining unseen questions, so every question in the unit is guaranteed to be seen.
 * - ★2 -> ★3: Prioritize weak -> unseen -> lowest mastery box (box 0 -> 1 -> 2) before mastered (box 3+),
 *   avoiding redundant repeats of already-mastered questions until the whole unit reaches ★3.
 */
export function selectSessionQuestions(
  candidates,
  progress,
  { count = 7, mode = "unit", unitStars = null, todayKey = formatDateKey(), rng = Math.random } = {}
) {
  const weakBucket = [];
  const unseenBasic = [];
  const unseenVaried = [];
  const dueLow = [];
  const box0 = [];
  const box1Varied = [];
  const box1Basic = [];
  const box2Varied = [];
  const box2Basic = [];
  const dueMastered = [];
  const masteredBucket = [];

  let scoreSum = 0;
  let seenCount = 0;

  for (const item of candidates) {
    const key = getQuestionKey(item.unitId, item.question.id);
    const rec = progress?.questions?.[key];
    const varied = isVariedFormQuestion(item.question);

    if (!rec) {
      if (varied) unseenVaried.push(item);
      else unseenBasic.push(item);
      continue;
    }

    seenCount += 1;
    const box = Math.max(0, Number(rec.box) || 0);
    scoreSum += Math.min(3, box) / 3;

    if (isQuestionWeak(rec)) {
      weakBucket.push(item);
    } else if (isQuestionDue(rec, todayKey)) {
      if (box < 3) dueLow.push(item);
      else dueMastered.push(item);
    } else if (box <= 0) {
      box0.push(item);
    } else if (box === 1) {
      if (varied) box1Varied.push(item);
      else box1Basic.push(item);
    } else if (box === 2) {
      if (varied) box2Varied.push(item);
      else box2Basic.push(item);
    } else {
      masteredBucket.push(item);
    }
  }

  let effectiveStars = unitStars;
  if (effectiveStars === null && candidates.length > 0) {
    const pct = Math.round((scoreSum / candidates.length) * 100);
    if (pct >= 95 && seenCount === candidates.length) effectiveStars = 3;
    else if (pct >= 60) effectiveStars = 2;
    else if (pct >= 25) effectiveStars = 1;
    else effectiveStars = 0;
  }

  let ordered;
  if (mode === "weak") {
    ordered = [...shuffleArray(weakBucket, rng), ...shuffleArray(dueLow, rng), ...shuffleArray(dueMastered, rng)];
  } else if (mode === "review") {
    ordered = [
      ...shuffleArray(weakBucket, rng),
      ...shuffleArray(dueLow, rng),
      ...shuffleArray(dueMastered, rng),
      ...shuffleArray(box0, rng),
      ...shuffleArray([...box1Varied, ...box1Basic], rng),
      ...shuffleArray([...box2Varied, ...box2Basic], rng),
      ...shuffleArray(masteredBucket, rng)
    ];
  } else if (effectiveStars === 0) {
    // ★0 -> ★1: Basic textbook first, then varied forms, then lowest box ascending
    ordered = [
      ...shuffleArray(weakBucket, rng),
      ...shuffleArray(unseenBasic, rng),
      ...shuffleArray(unseenVaried, rng),
      ...shuffleArray(dueLow, rng),
      ...shuffleArray(box0, rng),
      ...shuffleArray([...box1Basic, ...box1Varied], rng),
      ...shuffleArray([...box2Basic, ...box2Varied], rng),
      ...shuffleArray(dueMastered, rng),
      ...shuffleArray(masteredBucket, rng)
    ];
  } else if (effectiveStars === 1) {
    // ★1 -> ★2: Varied forms (arranged/fill/order/image-choice) first, then remaining unseen, then box 1 -> 2 (varied first)
    ordered = [
      ...shuffleArray(weakBucket, rng),
      ...shuffleArray(unseenVaried, rng),
      ...shuffleArray(unseenBasic, rng),
      ...shuffleArray(dueLow, rng),
      ...shuffleArray(box0, rng),
      ...shuffleArray(box1Varied, rng),
      ...shuffleArray(box1Basic, rng),
      ...shuffleArray(box2Varied, rng),
      ...shuffleArray(box2Basic, rng),
      ...shuffleArray(dueMastered, rng),
      ...shuffleArray(masteredBucket, rng)
    ];
  } else {
    // ★2 -> ★3 (and ★3 reinforcement): Always finish any unseen/low-box items before repeating box 3+ mastered items
    ordered = [
      ...shuffleArray(weakBucket, rng),
      ...shuffleArray([...unseenVaried, ...unseenBasic], rng),
      ...shuffleArray(dueLow, rng),
      ...shuffleArray(box0, rng),
      ...shuffleArray([...box1Varied, ...box1Basic], rng),
      ...shuffleArray([...box2Varied, ...box2Basic], rng),
      ...shuffleArray(dueMastered, rng),
      ...shuffleArray(masteredBucket, rng)
    ];
  }

  return shuffleArray(ordered.slice(0, Math.min(count, ordered.length)), rng);
}

/**
 * Determines whether a fill_tiles question accepts answers in any order ("順不同").
 * Respects explicit `question.unorderedBlanks` (true/false), and automatically detects
 * parallel enumerations (e.g. `[ 1 ]、[ 2 ]` or `[ 1 ] と [ 2 ]` without ordering clauses)
 * when the flag is not explicitly set on legacy questions.
 */
export function isFillQuestionUnordered(question) {
  if (!question || question.type !== "fill_tiles") return false;
  if (!Array.isArray(question.blanks) || question.blanks.length < 2) return false;
  if (typeof question.unorderedBlanks === "boolean") return question.unorderedBlanks;

  const clean = stripRubyMarkup(question.prompt || "");
  if (/順|それぞれ|先|後|前|次/.test(clean)) return false;

  const matches = [...clean.matchAll(/\[\s*\d+\s*\]/g)];
  if (matches.length !== question.blanks.length || matches.length < 2) return false;

  // Every adjacent pair of blanks must be joined purely by a parallel separator (、・とや及び or same unit like 県や)
  for (let i = 0; i < matches.length - 1; i += 1) {
    const between = clean.slice(matches[i].index + matches[i][0].length, matches[i + 1].index).trim();
    if (!/^(?:[都道府県市区町村]?(?:[、・,，]|と|や|および|及び|または))$/.test(between)) {
      return false;
    }
  }
  return true;
}

/**
 * Checks user answer against a question object.
 */
export function evaluateAnswer(question, userAnswer) {
  if (!question) return false;
  if (question.type === "choice") {
    return Number(userAnswer) === Number(question.answerIndex);
  }
  if (question.type === "fill_tiles") {
    if (!Array.isArray(userAnswer) || !Array.isArray(question.blanks)) return false;
    if (userAnswer.length !== question.blanks.length) return false;
    if (isFillQuestionUnordered(question)) {
      const got = userAnswer.map((v) => String(v ?? "").trim()).sort();
      const exp = question.blanks.map((v) => String(v ?? "").trim()).sort();
      return exp.every((val, idx) => got[idx] === val);
    }
    return question.blanks.every((expected, idx) => String(userAnswer[idx] ?? "").trim() === String(expected).trim());
  }
  if (question.type === "order") {
    if (!Array.isArray(userAnswer) || !Array.isArray(question.items)) return false;
    if (userAnswer.length !== question.items.length) return false;
    return question.items.every((expected, idx) => String(userAnswer[idx] ?? "").trim() === String(expected).trim());
  }
  return false;
}

function buildQuestionDisplayOptions(q, { rng = Math.random, prevChoices = null, prevTiles = null } = {}) {
  let displayChoices = null;
  let displayTiles = null;

  if (q.type === "choice") {
    const imgs = Array.isArray(q.choiceImages) ? q.choiceImages : [];
    const base = q.choices.map((label, origIndex) => ({
      label,
      image: imgs[origIndex] || null,
      origIndex
    }));
    displayChoices = shuffleArray(base, rng);
    // On retry, avoid keeping the exact same choice order when >= 2 choices exist
    if (
      Array.isArray(prevChoices) &&
      displayChoices.length >= 2 &&
      displayChoices.every((c, i) => prevChoices[i] && c.origIndex === prevChoices[i].origIndex)
    ) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        displayChoices = shuffleArray(base, rng);
        if (!displayChoices.every((c, i) => prevChoices[i] && c.origIndex === prevChoices[i].origIndex)) {
          break;
        }
      }
      if (displayChoices.every((c, i) => prevChoices[i] && c.origIndex === prevChoices[i].origIndex)) {
        [displayChoices[0], displayChoices[1]] = [displayChoices[1], displayChoices[0]];
      }
    }
  } else if (q.type === "fill_tiles") {
    const pool = [...q.blanks, ...(q.distractors || [])];
    const base = pool.map((label, idx2) => ({ id: `t${idx2}`, label }));
    displayTiles = shuffleArray(base, rng);
    if (
      Array.isArray(prevTiles) &&
      displayTiles.length >= 2 &&
      displayTiles.every((t, i) => prevTiles[i] && t.label === prevTiles[i].label)
    ) {
      [displayTiles[0], displayTiles[1]] = [displayTiles[1], displayTiles[0]];
    }
  } else if (q.type === "order") {
    const base = q.items.map((label, idx2) => ({ id: `o${idx2}`, label }));
    displayTiles = shuffleArray(base, rng);
    // Avoid already-sorted order when items >= 2
    if (q.items.length >= 2 && displayTiles.every((t, i) => t.label === q.items[i])) {
      [displayTiles[0], displayTiles[1]] = [displayTiles[1], displayTiles[0]];
    }
  }

  return { displayChoices, displayTiles };
}

/**
 * Creates a Duolingo-style session engine with immediate end-of-session retry for missed questions.
 */
export function createSessionState(selectedItems, { mode = "unit", unitId = null, unitTitle = "復習", rng = Math.random } = {}) {
  const queue = selectedItems.map((item, idx) => {
    const q = item.question;
    const { displayChoices, displayTiles } = buildQuestionDisplayOptions(q, { rng });

    return {
      entryId: `${item.unitId}::${q.id}::${idx}`,
      unitId: item.unitId,
      question: q,
      isRetry: false,
      displayChoices,
      displayTiles,
      resolvedChoiceImages: null
    };
  });

  return {
    mode,
    unitId,
    unitTitle,
    startedAt: Date.now(),
    totalUnique: queue.length,
    completedUnique: 0,
    queue,
    currentIndex: 0,
    firstTryResults: {}, // { "<unitId>::<questionId>": boolean }
    combo: 0,
    maxCombo: 0,
    mistakesCount: 0,
    retryStarted: false,
    finished: queue.length === 0
  };
}

export function submitSessionAnswer(session, userAnswer, { rng = Math.random } = {}) {
  if (session.finished || session.currentIndex >= session.queue.length) {
    return { isCorrect: false, finished: true };
  }
  const current = session.queue[session.currentIndex];
  const key = getQuestionKey(current.unitId, current.question.id);
  const isCorrect = evaluateAnswer(current.question, userAnswer);

  if (!(key in session.firstTryResults)) {
    session.firstTryResults[key] = isCorrect;
  }

  if (isCorrect) {
    session.completedUnique += 1;
    session.combo += 1;
    if (session.combo > session.maxCombo) session.maxCombo = session.combo;
  } else {
    session.combo = 0;
    session.mistakesCount += 1;
    // Queue a retry at the end of the session with freshly reshuffled choices/tiles
    const { displayChoices, displayTiles } = buildQuestionDisplayOptions(current.question, {
      rng,
      prevChoices: current.displayChoices,
      prevTiles: current.displayTiles
    });
    session.queue.push({
      ...current,
      entryId: `${current.entryId}_retry_${session.queue.length}`,
      isRetry: true,
      displayChoices,
      displayTiles,
      resolvedChoiceImages: null
    });
  }

  return {
    isCorrect,
    combo: session.combo,
    explanation: current.question.explanation || "",
    question: current.question
  };
}

export function advanceSession(session) {
  if (session.finished) return { finished: true, enteredRetry: false };
  const prevWasRetry = Boolean(session.queue[session.currentIndex]?.isRetry);
  session.currentIndex += 1;
  if (session.currentIndex >= session.queue.length) {
    session.finished = true;
    return { finished: true, enteredRetry: false };
  }
  const nextIsRetry = Boolean(session.queue[session.currentIndex]?.isRetry);
  const enteredRetry = !prevWasRetry && nextIsRetry && !session.retryStarted;
  if (enteredRetry) session.retryStarted = true;
  return { finished: false, enteredRetry };
}

/**
 * Skips the current question in a session (e.g. after reporting a broken question)
 * without penalizing accuracy, combo, or queuing retries for it.
 */
export function skipCurrentSessionQuestion(session) {
  if (!session || session.finished) return { finished: true, hasAnsweredAny: false };
  const current = session.queue[session.currentIndex];
  if (!current) {
    session.finished = true;
    return { finished: true, hasAnsweredAny: Object.keys(session.firstTryResults || {}).length > 0 };
  }

  const key = getQuestionKey(current.unitId, current.question.id);
  const wasSubmitted = Object.prototype.hasOwnProperty.call(session.firstTryResults, key);
  const wasSubmittedWrong = wasSubmitted && session.firstTryResults[key] === false;

  // Undo mistake penalty if the user reported the question right after getting it wrong on feedback screen
  if (wasSubmittedWrong) {
    delete session.firstTryResults[key];
    session.mistakesCount = Math.max(0, (session.mistakesCount || 0) - 1);
  }

  // If this question was not already counted as completed, reduce totalUnique so progress stays accurate
  if (!wasSubmitted || wasSubmittedWrong) {
    session.totalUnique = Math.max(0, (session.totalUnique || 0) - 1);
  }

  // Remove any pending retry copies of the same reported question later in the queue
  for (let i = session.queue.length - 1; i > session.currentIndex; i -= 1) {
    const item = session.queue[i];
    if (item && getQuestionKey(item.unitId, item.question.id) === key) {
      session.queue.splice(i, 1);
    }
  }

  session.currentIndex += 1;
  if (session.currentIndex >= session.queue.length) {
    session.finished = true;
    return { finished: true, hasAnsweredAny: Object.keys(session.firstTryResults || {}).length > 0 };
  }
  return { finished: false, hasAnsweredAny: Object.keys(session.firstTryResults || {}).length > 0 };
}

function normalizePromptForReportMatch(text) {
  return stripRubyMarkup(text || "").replace(/\s+/g, "").trim();
}

/**
 * Checks whether a question currently has an unresolved ("open") report.
 * Verifies prompt text so rebuilt units whose q1/q2/... IDs shifted never falsely hide new questions.
 */
export function isQuestionReportedOpen(unit, question, openReports) {
  if (!unit || !question || !Array.isArray(openReports) || openReports.length === 0) return false;
  const qp = normalizePromptForReportMatch(question.prompt);
  const unitTime = Date.parse(unit.updatedAt || "");

  for (const r of openReports) {
    if (!r || r.status !== "open" || r.unitId !== unit.id) continue;
    const rp = normalizePromptForReportMatch(r.questionPrompt);
    const sameId = r.questionId === question.id;

    if (rp && qp) {
      const headLen = Math.min(24, qp.length, rp.length);
      const promptMatches =
        qp === rp ||
        qp.startsWith(rp) ||
        rp.startsWith(qp) ||
        (headLen >= 10 && qp.slice(0, headLen) === rp.slice(0, headLen));
      if (promptMatches) return true;
      // Prompt explicitly differs (e.g. unit rebuilt with different q4) -> do NOT match
      continue;
    }

    // Fallback when report had no prompt snippet: match by ID only if unit wasn't rebuilt after report
    const repTime = Date.parse(r.createdAt || "");
    if (sameId && !(unitTime > repTime)) return true;
  }
  return false;
}

/**
 * Applies a finished session to the user's progress data, returning updated progress + reward summary.
 */
export function applySessionResult(progressInput, session, allUnits = [], todayKey = formatDateKey()) {
  const progress = validateProgressData(progressInput);
  const results = Object.entries(session.firstTryResults);
  const totalUnique = results.length;
  const firstTryCorrectCount = results.filter(([, ok]) => ok).length;
  const accuracy = totalUnique > 0 ? Math.round((firstTryCorrectCount / totalUnique) * 100) : 100;
  const isPerfect = totalUnique > 0 && session.mistakesCount === 0;

  // Update per-question SRS
  for (const [key, ok] of results) {
    progress.questions[key] = updateQuestionSrs(progress.questions[key], ok, todayKey);
  }

  // XP calculation
  const baseXp = totalUnique * 10;
  const comboBonus = Math.min(25, session.maxCombo * 3);
  const perfectBonus = isPerfect ? 20 : 0;
  const earnedXp = baseXp + comboBonus + perfectBonus;

  const prevLevel = getLevelInfo(progress.profile.xp).level;
  progress.profile.xp += earnedXp;
  const nextLevelInfo = getLevelInfo(progress.profile.xp);
  const leveledUp = nextLevelInfo.level > prevLevel;

  // Streak update
  const lastDate = progress.profile.lastStudyDate;
  if (!lastDate) {
    progress.profile.streak = 1;
  } else {
    const gap = diffDays(lastDate, todayKey);
    if (gap === 1) {
      progress.profile.streak += 1;
    } else if (gap > 1) {
      progress.profile.streak = 1;
    }
    // gap <= 0 keeps current streak (or sets to 1 if 0)
    if (progress.profile.streak === 0) progress.profile.streak = 1;
  }
  progress.profile.lastStudyDate = todayKey;
  if (progress.profile.streak > progress.profile.longestStreak) {
    progress.profile.longestStreak = progress.profile.streak;
  }
  progress.profile.sessionsCompleted += 1;
  if (session.mode === "review" || session.mode === "weak") {
    progress.profile.reviewClears += 1;
  }

  // Daily log
  const dayEntry = progress.dailyLog[todayKey] || { xp: 0, questions: 0, sessions: 0 };
  dayEntry.xp += earnedXp;
  dayEntry.questions += totalUnique;
  dayEntry.sessions += 1;
  progress.dailyLog[todayKey] = dayEntry;

  // Unit stats
  if (session.unitId) {
    const uStat = progress.unitStats[session.unitId] || { clears: 0, bestAccuracy: 0, lastPlayedAt: null };
    uStat.clears += 1;
    uStat.bestAccuracy = Math.max(uStat.bestAccuracy, accuracy);
    uStat.lastPlayedAt = new Date().toISOString();
    progress.unitStats[session.unitId] = uStat;
  }

  // Badges
  const newlyEarnedBadges = [];
  const grant = (id) => {
    if (!progress.badges.includes(id)) {
      progress.badges.push(id);
      const def = BADGE_DEFINITIONS.find(b => b.id === id);
      if (def) newlyEarnedBadges.push(def);
    }
  };

  if (progress.profile.sessionsCompleted >= 1) grant("first_clear");
  if (isPerfect) grant("perfect_session");
  if (progress.profile.streak >= 3) grant("streak_3");
  if (progress.profile.streak >= 7) grant("streak_7");
  if (progress.profile.streak >= 14) grant("streak_14");
  if (progress.profile.xp >= 500) grant("xp_500");
  if (progress.profile.xp >= 2000) grant("xp_2000");
  if (progress.profile.reviewClears >= 5) grant("review_master");
  if (allUnits.some(u => calculateUnitMastery(u, progress, todayKey).percent >= 100)) {
    grant("unit_master");
  }

  progress.updatedAt = new Date().toISOString();

  return {
    progress,
    summary: {
      earnedXp,
      baseXp,
      comboBonus,
      perfectBonus,
      accuracy,
      isPerfect,
      totalUnique,
      firstTryCorrectCount,
      maxCombo: session.maxCombo,
      leveledUp,
      newLevel: nextLevelInfo.level,
      newTitle: nextLevelInfo.title,
      streak: progress.profile.streak,
      dailyXp: dayEntry.xp,
      dailyGoalXp: progress.profile.dailyGoalXp,
      newlyEarnedBadges
    }
  };
}

/**
 * Merges two progress snapshots cleanly (used when syncing with GitHub to avoid losing progress).
 */
export function mergeProgressData(localRaw, remoteRaw) {
  const local = validateProgressData(localRaw);
  const remote = validateProgressData(remoteRaw);

  // If one side was reset more recently than the other, honor the newer reset
  // so stale pre-reset progress on another device never resurrects cleared history.
  const localReset = local.resetAt || "";
  const remoteReset = remote.resetAt || "";
  if (localReset !== remoteReset) {
    if (remoteReset > localReset) {
      return { ...remote, updatedAt: new Date().toISOString() };
    }
    return { ...local, updatedAt: new Date().toISOString() };
  }

  const merged = newProgressData();
  merged.updatedAt = new Date().toISOString();
  merged.resetAt = localReset || null;

  // Merge daily logs by taking max per day
  const allDays = new Set([...Object.keys(local.dailyLog), ...Object.keys(remote.dailyLog)]);
  for (const day of allDays) {
    const a = local.dailyLog[day] || { xp: 0, questions: 0, sessions: 0 };
    const b = remote.dailyLog[day] || { xp: 0, questions: 0, sessions: 0 };
    merged.dailyLog[day] = {
      xp: Math.max(a.xp || 0, b.xp || 0),
      questions: Math.max(a.questions || 0, b.questions || 0),
      sessions: Math.max(a.sessions || 0, b.sessions || 0)
    };
  }

  // Merge questions by latest lastSeen or higher attempts
  const allQKeys = new Set([...Object.keys(local.questions), ...Object.keys(remote.questions)]);
  for (const key of allQKeys) {
    const a = local.questions[key];
    const b = remote.questions[key];
    if (!a) merged.questions[key] = { ...b };
    else if (!b) merged.questions[key] = { ...a };
    else {
      const aTotal = (a.correct || 0) + (a.wrong || 0);
      const bTotal = (b.correct || 0) + (b.wrong || 0);
      if ((a.lastSeen || "") > (b.lastSeen || "")) merged.questions[key] = { ...a };
      else if ((b.lastSeen || "") > (a.lastSeen || "")) merged.questions[key] = { ...b };
      else merged.questions[key] = aTotal >= bTotal ? { ...a } : { ...b };
    }
  }

  // Merge unitStats
  const allUnits = new Set([...Object.keys(local.unitStats), ...Object.keys(remote.unitStats)]);
  for (const uId of allUnits) {
    const a = local.unitStats[uId];
    const b = remote.unitStats[uId];
    if (!a) merged.unitStats[uId] = { ...b };
    else if (!b) merged.unitStats[uId] = { ...a };
    else {
      merged.unitStats[uId] = {
        clears: Math.max(a.clears || 0, b.clears || 0),
        bestAccuracy: Math.max(a.bestAccuracy || 0, b.bestAccuracy || 0),
        lastPlayedAt: (a.lastPlayedAt || "") >= (b.lastPlayedAt || "") ? a.lastPlayedAt : b.lastPlayedAt,
        ...(Math.max(a.karutaBest || 0, b.karutaBest || 0) > 0
          ? { karutaBest: Math.max(a.karutaBest || 0, b.karutaBest || 0) }
          : {})
      };
    }
  }

  // Merge sequenceStats
  const allSeqKeys = new Set([
    ...Object.keys(local.sequenceStats || {}),
    ...Object.keys(remote.sequenceStats || {})
  ]);
  for (const sKey of allSeqKeys) {
    const a = local.sequenceStats?.[sKey];
    const b = remote.sequenceStats?.[sKey];
    if (!a) merged.sequenceStats[sKey] = structuredClone(b);
    else if (!b) merged.sequenceStats[sKey] = structuredClone(a);
    else {
      const aTime = a.lastPlayedAt || "";
      const bTime = b.lastPlayedAt || "";
      const newer = aTime >= bTime ? a : b;
      const stepStats = {};
      const stepKeys = new Set([
        ...Object.keys(a.stepStats || {}),
        ...Object.keys(b.stepStats || {})
      ]);
      for (const sk of stepKeys) {
        const sa = a.stepStats?.[sk];
        const sb = b.stepStats?.[sk];
        if (!sa) stepStats[sk] = { ...sb };
        else if (!sb) stepStats[sk] = { ...sa };
        else {
          const newerStep = aTime >= bTime ? sa : sb;
          stepStats[sk] = {
            correct: Math.max(sa.correct || 0, sb.correct || 0),
            wrong: Math.max(sa.wrong || 0, sb.wrong || 0),
            lastWrong: Boolean(newerStep.lastWrong)
          };
        }
      }
      merged.sequenceStats[sKey] = {
        fullClears: Math.max(a.fullClears || 0, b.fullClears || 0),
        stepStats,
        lastPlayedAt: newer.lastPlayedAt || null
      };
    }
  }

  // Profile merge
  merged.profile.xp = Math.max(local.profile.xp, remote.profile.xp);
  merged.profile.longestStreak = Math.max(local.profile.longestStreak, remote.profile.longestStreak);
  merged.profile.dailyGoalXp = local.profile.dailyGoalXp || remote.profile.dailyGoalXp;
  merged.profile.reviewClears = Math.max(local.profile.reviewClears, remote.profile.reviewClears);
  merged.profile.sessionsCompleted = Math.max(local.profile.sessionsCompleted, remote.profile.sessionsCompleted);
  if ((local.profile.lastStudyDate || "") >= (remote.profile.lastStudyDate || "")) {
    merged.profile.lastStudyDate = local.profile.lastStudyDate;
    merged.profile.streak = local.profile.streak;
  } else {
    merged.profile.lastStudyDate = remote.profile.lastStudyDate;
    merged.profile.streak = remote.profile.streak;
  }

  merged.badges = [...new Set([...local.badges, ...remote.badges])];
  return merged;
}

/**
 * Validates and normalizes a unit JSON object (used by Admin import & app loader).
 */
export function validateUnitData(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("単元データがオブジェクトではありません。");
  }
  const id = String(raw.id || "").trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  if (!id) throw new Error("単元ID（id）が必要です。");
  const subject = SUBJECTS[raw.subject] ? raw.subject : "social";
  const title = String(raw.title || "").trim();
  if (!title) throw new Error("単元タイトル（title）が必要です。");

  const normalizedSequences = Array.isArray(raw.sequences)
    ? raw.sequences
        .map((s, idx) => {
          if (!s || typeof s !== "object") return null;
          const steps = Array.isArray(s.steps)
            ? s.steps.map((st) => String(st || "").trim()).filter(Boolean)
            : [];
          if (steps.length < 2) return null;
          return {
            id: String(s.id || `seq_${idx + 1}`).trim(),
            title: String(s.title || `種目${idx + 1}`).trim(),
            icon: String(s.icon || "🤸").trim().slice(0, 4),
            note: String(s.note || "").trim(),
            steps
          };
        })
        .filter(Boolean)
    : [];

  let sourceQuestions = Array.isArray(raw.questions) ? raw.questions : [];
  if (sourceQuestions.length === 0 && normalizedSequences.length > 0) {
    sourceQuestions = generateQuestionsFromSequences(normalizedSequences);
  }
  if (sourceQuestions.length === 0) {
    throw new Error("問題（questions）が1問以上必要です。");
  }

  const normalizedQuestions = sourceQuestions.map((q, index) => {
    const qId = String(q.id || `q${index + 1}`).trim();
    const type = QUESTION_TYPES.includes(q.type) ? q.type : "choice";
    const prompt = String(q.prompt || "").trim();
    if (!prompt) throw new Error(`${index + 1}問目の問題文（prompt）が空です。`);

    const origin = q.origin === "arranged" ? "arranged" : "textbook";
    const sourceType = q.sourceType ? String(q.sourceType).trim() : "";
    const locked = Boolean(q.locked);
    const needsReview = Boolean(q.needsReview);
    const reviewNote = String(q.reviewNote || "").trim();
    const removedImage = q.removedImage ? String(q.removedImage).trim() : "";
    const removedImageCaption = q.removedImageCaption ? String(q.removedImageCaption).trim() : "";
    const passage = q.passage ? String(q.passage).trim() : "";
    const passageTitle = q.passageTitle ? String(q.passageTitle).trim() : "";
    const base = {
      id: qId,
      type,
      origin,
      ...(sourceType ? { sourceType } : {}),
      ...(locked ? { locked: true } : {}),
      prompt,
      ...(passage ? { passage } : {}),
      ...(passageTitle ? { passageTitle } : {}),
      image: q.image ? String(q.image).trim() : null,
      imageCaption: q.imageCaption ? String(q.imageCaption).trim() : "",
      ...(removedImage ? { removedImage } : {}),
      ...(removedImageCaption ? { removedImageCaption } : {}),
      explanation: String(q.explanation || "").trim(),
      tag: String(q.tag || "").trim(),
      ...(needsReview ? { needsReview: true } : {}),
      ...(reviewNote ? { reviewNote } : {})
    };

    if (type === "choice") {
      if (!Array.isArray(q.choices) || q.choices.length < 2) {
        throw new Error(`${index + 1}問目（4択）は選択肢（choices）が2つ以上必要です。`);
      }
      const choices = q.choices.map(c => String(c).trim()).filter(Boolean);
      const answerIndex = Number(q.answerIndex);
      if (!Number.isInteger(answerIndex) || answerIndex < 0 || answerIndex >= choices.length) {
        throw new Error(`${index + 1}問目（4択）の正解番号（answerIndex）が範囲外です。`);
      }
      const choiceImages =
        Array.isArray(q.choiceImages) && q.choiceImages.length === choices.length
          ? q.choiceImages.map((im) => (im ? String(im).trim() : null))
          : null;
      const choiceMode = q.choiceMode === "image" && choiceImages ? "image" : "";
      return {
        ...base,
        choices,
        answerIndex,
        ...(choiceImages ? { choiceImages } : {}),
        ...(choiceMode ? { choiceMode } : {})
      };
    }

    if (type === "fill_tiles") {
      if (!Array.isArray(q.blanks) || q.blanks.length === 0) {
        throw new Error(`${index + 1}問目（語群穴埋め）は正解語句（blanks）が1つ以上必要です。`);
      }
      const blanks = q.blanks.map(b => String(b).trim()).filter(Boolean);
      const distractors = Array.isArray(q.distractors)
        ? q.distractors.map(d => String(d).trim()).filter(Boolean)
        : [];
      const unorderedBlanks =
        typeof q.unorderedBlanks === "boolean" ? { unorderedBlanks: q.unorderedBlanks } : {};
      return { ...base, blanks, distractors, ...unorderedBlanks };
    }

    // order
    if (!Array.isArray(q.items) || q.items.length < 2) {
      throw new Error(`${index + 1}問目（並べ替え）は項目（items）が2つ以上必要です。`);
    }
    const items = q.items.map(it => String(it).trim()).filter(Boolean);
    return { ...base, items };
  });

  const grade = String(raw.grade || "").trim();
  const category = String(raw.category || "").trim();
  const folderPath = Array.isArray(raw.folderPath)
    ? raw.folderPath.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  const source = raw.source && typeof raw.source === "object" ? { ...raw.source } : null;

  const unitKind = raw.unitKind === "sequence" || normalizedSequences.length > 0 ? "sequence" : "standard";
  const sequencesLocked = Boolean(raw.sequencesLocked);

  return {
    id,
    subject,
    grade,
    category,
    folderPath,
    title,
    subtitle: String(raw.subtitle || "").trim(),
    icon: String(raw.icon || SUBJECTS[subject]?.icon || "🗺️").trim(),
    order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : 1,
    ...(unitKind === "sequence" ? { unitKind: "sequence" } : {}),
    ...(normalizedSequences.length > 0 ? { sequences: normalizedSequences } : {}),
    ...(sequencesLocked ? { sequencesLocked: true } : {}),
    updatedAt: raw.updatedAt || new Date().toISOString(),
    ...(source ? { source } : {}),
    questions: normalizedQuestions
  };
}

export function getUnitHierarchyLabel(unit) {
  if (!unit) return "";
  const parts = [unit.grade, unit.category].map((s) => String(s || "").trim()).filter(Boolean);
  return parts.join("・");
}

const GRADE_SECTION_RE = /^[小中高]?\d+年(?:生)?$/;
const BONUS_SECTION_RE = /おまけ|番外|bonus|extra/i;

export function formatFolderSegment(seg) {
  const s = String(seg || "").trim();
  if (!s) return "";
  const m = s.match(/^(.+?)[_＿]([上中下前後]|[ABab]|[1-9])$/);
  if (m) return `${m[1]}（${m[2]}）`;
  return s;
}

/**
 * Returns the top-level curriculum Section (Duolingo "Section") for a unit:
 * typically the grade folder (e.g. "5年", "6年") or "おまけ".
 */
export function getUnitSection(unit) {
  if (!unit) return "その他";
  const grade = String(unit.grade || "").trim();
  if (grade) return grade;
  const fp =
    Array.isArray(unit.folderPath) && unit.folderPath.length > 0
      ? unit.folderPath
      : Array.isArray(unit.source?.folderPath)
        ? unit.source.folderPath
        : [];
  const first = String(fp[0] || "").trim();
  if (first) {
    if (GRADE_SECTION_RE.test(first)) return first;
    if (BONUS_SECTION_RE.test(first)) return "おまけ";
    if (unit.subject === "bonus") return "おまけ";
    return first;
  }
  if (unit.subject === "bonus") return "おまけ";
  return "その他";
}

/**
 * Returns the subfolder group label inside the unit's Section:
 * e.g. ["5年", "社会"] -> "社会"
 *      ["5年", "文系_下", "国語"] -> "文系（下）- 国語"
 *      ["おまけ", "体操クラブ"] -> "体操クラブ"
 */
export function getUnitSubfolderGroup(unit) {
  if (!unit) return "その他";
  const section = getUnitSection(unit);
  const fp =
    Array.isArray(unit.folderPath) && unit.folderPath.length > 0
      ? unit.folderPath
      : Array.isArray(unit.source?.folderPath)
        ? unit.source.folderPath
        : [];
  let sub = fp.map((s) => String(s || "").trim()).filter(Boolean);
  if (sub.length > 0) {
    if (sub[0] === section || (section === "おまけ" && BONUS_SECTION_RE.test(sub[0]))) {
      sub = sub.slice(1);
    }
  }
  if (sub.length > 0) {
    return sub.map(formatFolderSegment).join(" - ");
  }
  const cat = String(unit.category || "").trim();
  if (cat) {
    return cat
      .split("/")
      .map((s) => formatFolderSegment(s.trim()))
      .filter(Boolean)
      .join(" - ");
  }
  return SUBJECTS[unit.subject]?.name || "基本";
}

/**
 * Returns the display title preserving any leading number prefix from the PDF filename
 * (e.g. "05_災害に備えよう", "08_短歌・俳句_...").
 */
export function getUnitDisplayTitle(unit) {
  if (!unit) return "";
  const rawTitle = String(unit.title || "").trim();
  if (!rawTitle) return String(unit.id || "");
  if (/^\d+[_＿\s\-・.]/.test(rawTitle)) return rawTitle;

  const probName = String(unit.source?.problemFileName || "").trim();
  const fm = probName.match(/^(\d+)[_＿\s\-・.]/);
  if (fm) {
    return `${fm[1]}_${rawTitle}`;
  }
  const ord = Number(unit.order);
  if (Number.isFinite(ord) && ord > 0 && ord < 99) {
    return `${String(ord).padStart(2, "0")}_${rawTitle}`;
  }
  return rawTitle;
}

/**
 * Extracts ordered curriculum sections across all units (grades first, then extras, then おまけ).
 */
export function extractCurriculumSections(units) {
  const map = new Map();
  for (const u of units || []) {
    const sec = getUnitSection(u);
    if (!map.has(sec)) {
      map.set(sec, { id: sec, label: sec, units: [] });
    }
    map.get(sec).units.push(u);
  }
  const rank = (secId) => {
    if (GRADE_SECTION_RE.test(secId)) {
      const n = Number(secId.replace(/\D+/g, "")) || 0;
      return [0, n, secId];
    }
    if (secId === "おまけ") return [2, 0, secId];
    if (secId === "その他") return [3, 0, secId];
    return [1, 0, secId];
  };
  return Array.from(map.values())
    .sort((a, b) => {
      const ra = rank(a.id);
      const rb = rank(b.id);
      if (ra[0] !== rb[0]) return ra[0] - rb[0];
      if (ra[1] !== rb[1]) return ra[1] - rb[1];
      return ra[2].localeCompare(rb[2], "ja", { numeric: true });
    })
    .map((sec) => ({
      id: sec.id,
      label: sec.label,
      icon: sec.id === "おまけ" ? "🎁" : GRADE_SECTION_RE.test(sec.id) ? "📘" : "📂",
      units: sec.units
    }));
}

/**
 * Groups units inside a single Section by their subfolder path label,
 * keeping units sorted by leading number/order inside each group.
 */
export function groupUnitsBySubfolder(sectionUnits) {
  const map = new Map();
  for (const u of sectionUnits || []) {
    const groupLabel = getUnitSubfolderGroup(u);
    if (!map.has(groupLabel)) {
      map.set(groupLabel, {
        label: groupLabel,
        subject: u.subject || "social",
        units: []
      });
    }
    map.get(groupLabel).units.push(u);
  }
  const groups = Array.from(map.values()).sort((a, b) =>
    a.label.localeCompare(b.label, "ja", { numeric: true })
  );
  for (const g of groups) {
    g.units.sort((a, b) => {
      const oa = Number.isFinite(Number(a.order)) ? Number(a.order) : 999;
      const ob = Number.isFinite(Number(b.order)) ? Number(b.order) : 999;
      if (oa !== ob) return oa - ob;
      return getUnitDisplayTitle(a).localeCompare(getUnitDisplayTitle(b), "ja", { numeric: true });
    });
  }
  return groups;
}

export function normalizeFocusPlan(raw) {
  if (!raw || typeof raw !== "object") {
    return {
      version: 1,
      enabled: false,
      title: "",
      note: "",
      unitIds: [],
      updatedAt: null
    };
  }
  const seen = new Set();
  const unitIds = [];
  for (const id of Array.isArray(raw.unitIds) ? raw.unitIds : []) {
    const clean = String(id || "").trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      unitIds.push(clean);
    }
  }
  return {
    version: 1,
    enabled: Boolean(raw.enabled),
    title: String(raw.title || "").trim(),
    note: String(raw.note || "").trim(),
    unitIds,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null
  };
}

export function extractUnitFilterGroups(units, subject) {
  const target = (units || []).filter((u) => !subject || u.subject === subject);
  const groupSet = new Set();
  for (const u of target) {
    const label = getUnitHierarchyLabel(u);
    if (label) groupSet.add(label);
  }
  return Array.from(groupSet).sort((a, b) => a.localeCompare(b, "ja"));
}

/**
 * Extracts JSON object from raw text (supports Markdown ```json ... ``` fenced output from LLMs).
 */
export function extractJsonFromText(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) throw new Error("テキストが空です。");
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace < firstBrace) {
    throw new Error("有効なJSONオブジェクトが見つかりません。");
  }
  return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
}

/**
 * Deterministically builds spoiler-free, zero-hallucination quiz questions from curated
 * visual pairs (e.g. map symbols, weather symbols, lab tools, prefecture silhouettes).
 * Produces:
 *   1. Image -> Name 4-choice (origin: textbook)
 *   2. Name -> Image 4-choice (origin: arranged, choiceMode: "image") when >= 4 items exist
 *   3. Hint -> Name 4-choice (origin: arranged) when a hint (>= 5 chars) is provided
 */
export function generateQuestionsFromVisualPairs(visualPairs) {
  const valid = (Array.isArray(visualPairs) ? visualPairs : [])
    .filter((vp) => vp && String(vp.label || "").trim() && String(vp.image || "").trim())
    .map((vp, idx) => ({
      id: String(vp.id || `vp_${idx + 1}`).trim(),
      group: String(vp.group || "図記号").trim(),
      label: String(vp.label || "").trim(),
      hint: String(vp.hint || "").trim(),
      image: String(vp.image || "").trim()
    }));

  if (valid.length < 2) return [];

  // Deterministic pseudo-random selector seeded by item index so distractors are varied but reproducible
  const pickDistractors = (target, pool, count = 3) => {
    const sameGroup = pool.filter(
      (p) => p.label !== target.label && p.group === target.group
    );
    const otherGroup = pool.filter(
      (p) => p.label !== target.label && p.group !== target.group
    );
    const ordered = [...sameGroup, ...otherGroup];
    // Deduplicate by label
    const seen = new Set([target.label]);
    const unique = [];
    for (const item of ordered) {
      if (!seen.has(item.label)) {
        seen.add(item.label);
        unique.push(item);
      }
    }
    if (unique.length === 0) return [];
    // Rotate deterministically by a hash of target.id + target.label so each question gets fresh distractors
    let hash = 0;
    const key = `${target.id}:${target.label}`;
    for (let i = 0; i < key.length; i += 1) {
      hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
    }
    const start = hash % unique.length;
    const picked = [];
    for (let i = 0; i < Math.min(count, unique.length); i += 1) {
      picked.push(unique[(start + i * 2) % unique.length]);
    }
    // Ensure uniqueness if step collided on even length
    const pickedLabels = new Set(picked.map((p) => p.label));
    if (pickedLabels.size < Math.min(count, unique.length)) {
      const clean = [];
      const seen2 = new Set();
      for (let i = 0; i < unique.length && clean.length < count; i += 1) {
        const cand = unique[(start + i) % unique.length];
        if (!seen2.has(cand.label)) {
          seen2.add(cand.label);
          clean.push(cand);
        }
      }
      return clean;
    }
    return picked;
  };

  const questions = [];
  for (const vp of valid) {
    const distractors = pickDistractors(vp, valid, 3);
    if (distractors.length === 0) continue;

    const allLabels = [vp.label, ...distractors.map((d) => d.label)];
    const allImages = [vp.image, ...distractors.map((d) => d.image)];
    const hintSentence = vp.hint ? `（${vp.hint}）` : "";

    // 1. Image -> Name (textbook)
    questions.push({
      id: `vp_${vp.id}_img2name`,
      type: "choice",
      origin: "textbook",
      sourceType: "visual_pair",
      prompt: `この図が表す「${vp.group}」はどれか。`,
      image: vp.image,
      imageCaption: `${vp.group}（タップで拡大）`,
      choices: allLabels,
      answerIndex: 0,
      explanation: `この${vp.group}は「${vp.label}」です。${hintSentence}`,
      tag: vp.group
    });

    // 2. Name -> Image 4-choice (arranged, choiceMode: "image") when 4 distinct images exist
    if (allImages.length >= 4) {
      questions.push({
        id: `vp_${vp.id}_name2img`,
        type: "choice",
        origin: "arranged",
        sourceType: "visual_pair",
        choiceMode: "image",
        prompt: `「${vp.label}」を表す${vp.group}はどれか。`,
        image: null,
        imageCaption: "",
        choices: allLabels,
        choiceImages: allImages,
        answerIndex: 0,
        explanation: `「${vp.label}」の${vp.group}は正解の図のとおりです。${hintSentence}`,
        tag: vp.group
      });
    }

    // 3. Hint -> Name (arranged, text-only) when meaningful hint exists
    if (vp.hint && vp.hint.length >= 5) {
      questions.push({
        id: `vp_${vp.id}_hint2name`,
        type: "choice",
        origin: "arranged",
        sourceType: "visual_pair",
        prompt: `次の特徴に当てはまる${vp.group}はどれか。\n「${vp.hint}」`,
        image: null,
        imageCaption: "",
        choices: allLabels,
        answerIndex: 0,
        explanation: `「${vp.hint}」は「${vp.label}」の${vp.group}の特徴です。`,
        tag: vp.group
      });
    }
  }

  return questions;
}

/**
 * Extracts unique (image <-> label) pairs from a unit's visual_pair questions
 * for Duolingo-style Match Madness ("無限カルタ") mode.
 */
export function extractVisualPairsFromUnit(unit) {
  if (!unit || !Array.isArray(unit.questions)) return [];
  const seenLabels = new Set();
  const pairs = [];
  for (const q of unit.questions) {
    if (!q || q.sourceType !== "visual_pair" || !q.image || !Array.isArray(q.choices)) continue;
    const label = String(q.choices[q.answerIndex] || "").trim();
    if (!label || seenLabels.has(label)) continue;
    seenLabels.add(label);
    pairs.push({
      id: q.id || `pair_${pairs.length + 1}`,
      image: q.image,
      label,
      group: String(q.tag || "図記号").trim(),
      explanation: String(q.explanation || "").trim()
    });
  }
  return pairs;
}

/**
 * Records a completed 無限カルタ (Match Madness) run into progress data (XP, streak, calendar, best score).
 */
export function applyKarutaCompletion(
  progress,
  { unitId, matches = 0, mistakes = 0, maxCombo = 0, timedMode = true, todayKey = formatDateKey() }
) {
  const next = validateProgressData(progress);
  const safeMatches = Math.max(0, Number(matches) || 0);
  const safeMistakes = Math.max(0, Number(mistakes) || 0);
  const xpGained =
    safeMatches === 0
      ? 0
      : Math.min(120, Math.max(5, safeMatches * 3 + (safeMistakes === 0 && safeMatches >= 10 ? 15 : 0)));

  if (xpGained > 0) {
    next.profile.xp += xpGained;
    next.profile.sessionsCompleted += 1;

    const prevDate = next.profile.lastStudyDate;
    if (!prevDate) {
      next.profile.streak = 1;
    } else if (prevDate === todayKey) {
      next.profile.streak = Math.max(1, next.profile.streak);
    } else if (diffDays(prevDate, todayKey) === 1) {
      next.profile.streak += 1;
    } else if (diffDays(prevDate, todayKey) > 1) {
      next.profile.streak = 1;
    }
    next.profile.lastStudyDate = todayKey;
    next.profile.longestStreak = Math.max(next.profile.longestStreak, next.profile.streak);

    const dayRec = next.dailyLog[todayKey] || { xp: 0, questions: 0, sessions: 0 };
    next.dailyLog[todayKey] = {
      xp: dayRec.xp + xpGained,
      questions: dayRec.questions + safeMatches,
      sessions: dayRec.sessions + 1
    };
  }

  let isNewBest = false;
  let prevBest = 0;
  let newBest = 0;
  if (unitId) {
    const prev = next.unitStats[unitId] || { clears: 0, bestAccuracy: 0, lastPlayedAt: null };
    prevBest = Number(prev.karutaBest || 0);
    newBest = timedMode ? Math.max(prevBest, safeMatches) : prevBest;
    isNewBest = timedMode && safeMatches > 0 && safeMatches > prevBest;
    next.unitStats[unitId] = {
      ...prev,
      lastPlayedAt: new Date().toISOString(),
      ...(newBest > 0 ? { karutaBest: newBest } : {})
    };
  }

  // Evaluate standard badges
  const unlockedNow = [];
  const grant = (id) => {
    if (!next.badges.includes(id)) {
      next.badges.push(id);
      unlockedNow.push(id);
    }
  };
  if (next.profile.sessionsCompleted >= 1) grant("first_clear");
  if (next.profile.streak >= 3) grant("streak_3");
  if (next.profile.streak >= 7) grant("streak_7");
  if (next.profile.streak >= 14) grant("streak_14");
  if (next.profile.xp >= 500) grant("xp_500");
  if (next.profile.xp >= 2000) grant("xp_2000");

  next.updatedAt = new Date().toISOString();
  return {
    progress: next,
    xpGained,
    isNewBest,
    prevBest,
    newBest,
    maxCombo,
    unlockedBadges: unlockedNow
  };
}


// ==========================================
// Sequence Trainer Engine (技の順番マスター)
// ==========================================

export function getSequenceKey(unitId, seqId) {
  return `${unitId}::${seqId}`;
}

export function normalizeSequenceLabel(label) {
  return stripRubyMarkup(String(label || "")).trim();
}

export function generateQuestionsFromSequences(sequences) {
  const questions = [];
  let qNum = 1;
  for (const seq of sequences || []) {
    const sTitle = String(seq?.title || "順番").trim();
    const steps = (seq?.steps || []).map((s) => String(s || "").trim()).filter(Boolean);
    if (steps.length < 2) continue;

    const chunkSize = steps.length >= 4 ? 4 : steps.length;
    let start = 0;
    while (start < steps.length) {
      let end = Math.min(steps.length, start + chunkSize);
      if (end - start < 2 && start > 0) {
        start = Math.max(0, steps.length - chunkSize);
        end = steps.length;
      }
      const sub = steps.slice(start, end);
      const prevHint = start > 0 ? `（直前は ${start}番目「${steps[start - 1]}」）` : "（スタートから）";
      questions.push({
        id: `seq_ord_${qNum++}`,
        type: "order",
        origin: "textbook",
        sourceType: "sequence",
        prompt: `【${sTitle}】${start + 1}番目〜${end}番目の技を順番どおりに並べよう！${prevHint}`,
        items: sub,
        explanation: sub.map((st, idx) => `(${start + idx + 1}) ${st}`).join(" → "),
        tag: sTitle
      });
      if (end >= steps.length) break;
      start = end;
    }

    const uniquePool = [];
    const seenNorm = new Set();
    for (const st of steps) {
      const n = normalizeSequenceLabel(st);
      if (n && !seenNorm.has(n)) {
        seenNorm.add(n);
        uniquePool.push(st);
      }
    }
    if (uniquePool.length >= 4) {
      for (let idx = 0; idx < steps.length - 1; idx += 1) {
        const curStep = steps[idx];
        const nxtStep = steps[idx + 1];
        const nxtNorm = normalizeSequenceLabel(nxtStep);
        const distractors = uniquePool.filter((x) => normalizeSequenceLabel(x) !== nxtNorm);
        if (distractors.length < 3) continue;
        const picked = [];
        for (let j = 0; j < 3; j += 1) {
          const cand = distractors[(idx + j * 2) % distractors.length];
          if (!picked.includes(cand)) picked.push(cand);
        }
        for (const cand of distractors) {
          if (picked.length >= 3) break;
          if (!picked.includes(cand)) picked.push(cand);
        }
        questions.push({
          id: `seq_next_${qNum++}`,
          type: "choice",
          origin: "arranged",
          sourceType: "sequence",
          prompt: `【${sTitle}】${idx + 1}番目「${curStep}」の次（${idx + 2}番目）の技はどれか。`,
          choices: [nxtStep, ...picked.slice(0, 3)],
          answerIndex: 0,
          explanation: `${sTitle}の${idx + 1}番目「${curStep}」の次は、${idx + 2}番目「${nxtStep}」です。`,
          tag: sTitle
        });
      }
    }
  }
  return questions;
}

/**
 * Computes per-step mastery status & ranked weak step indices for a sequence routine.
 */
export function getSequenceStepSummary(unitId, seq, progress) {
  const steps = Array.isArray(seq?.steps) ? seq.steps : [];
  const rec = progress?.sequenceStats?.[getSequenceKey(unitId, seq?.id)] || null;
  const stepStats = rec?.stepStats || {};

  const statuses = [];
  const weakScored = [];
  let seenCount = 0;
  let okCount = 0;

  for (let i = 0; i < steps.length; i += 1) {
    const st = stepStats[String(i)];
    if (!st || ((st.correct || 0) === 0 && (st.wrong || 0) === 0)) {
      statuses.push({ index: i, status: "unseen", correct: 0, wrong: 0, lastWrong: false });
      continue;
    }
    seenCount += 1;
    const correct = Number(st.correct) || 0;
    const wrong = Number(st.wrong) || 0;
    const lastWrong = Boolean(st.lastWrong);
    const isWeak = wrong > 0 && (lastWrong || wrong >= correct);
    if (isWeak) {
      const score = wrong * 3 - correct + (lastWrong ? 3 : 0);
      weakScored.push({ index: i, score });
      statuses.push({ index: i, status: "weak", correct, wrong, lastWrong });
    } else {
      okCount += 1;
      statuses.push({ index: i, status: "ok", correct, wrong, lastWrong });
    }
  }

  weakScored.sort((a, b) => b.score - a.score || a.index - b.index);
  return {
    total: steps.length,
    seenCount,
    okCount,
    weakIndices: weakScored.map((w) => w.index),
    statuses,
    fullClears: Number(rec?.fullClears || 0)
  };
}

function makeSequenceOrderTask(seq, startIdx, endIdx, { focusIndices = [], rng = Math.random } = {}) {
  const steps = seq.steps;
  const expectedSteps = steps.slice(startIdx, endIdx + 1);
  const tiles = shuffleArray(
    expectedSteps.map((label, i) => ({ id: `st_${startIdx}_${i}_${Math.floor(rng() * 10000)}`, label })),
    rng
  );
  // Avoid already-sorted initial order when >= 2 unique labels
  const uniqueCount = new Set(expectedSteps.map(normalizeSequenceLabel)).size;
  if (uniqueCount >= 2 && tiles.every((t, i) => normalizeSequenceLabel(t.label) === normalizeSequenceLabel(expectedSteps[i]))) {
    for (let j = 1; j < tiles.length; j += 1) {
      if (normalizeSequenceLabel(tiles[j].label) !== normalizeSequenceLabel(tiles[0].label)) {
        [tiles[0], tiles[j]] = [tiles[j], tiles[0]];
        break;
      }
    }
  }
  return {
    kind: "order",
    startIdx,
    endIdx,
    expectedSteps,
    tiles,
    anchorBefore: startIdx > 0 ? { stepNum: startIdx, label: steps[startIdx - 1] } : null,
    anchorAfter: endIdx < steps.length - 1 ? { stepNum: endIdx + 2, label: steps[endIdx + 1] } : null,
    focusIndices: focusIndices.filter((idx) => idx >= startIdx && idx <= endIdx)
  };
}

function makeSequenceNextChoiceTask(seq, targetIdx, { rng = Math.random } = {}) {
  const steps = seq.steps;
  const correctLabel = steps[targetIdx];
  const correctNorm = normalizeSequenceLabel(correctLabel);
  const uniqueOthers = [];
  const seen = new Set([correctNorm]);
  for (const st of steps) {
    const n = normalizeSequenceLabel(st);
    if (!seen.has(n)) {
      seen.add(n);
      uniqueOthers.push(st);
    }
  }
  if (uniqueOthers.length < 3) return null;
  const distractors = shuffleArray(uniqueOthers, rng).slice(0, 3);
  const choices = shuffleArray(
    [
      { label: correctLabel, isCorrect: true },
      ...distractors.map((label) => ({ label, isCorrect: false }))
    ],
    rng
  );
  return {
    kind: "next_choice",
    targetIdx,
    prevStep: targetIdx > 0 ? { stepNum: targetIdx, label: steps[targetIdx - 1] } : null,
    nextStep: targetIdx < steps.length - 1 ? { stepNum: targetIdx + 2, label: steps[targetIdx + 1] } : null,
    correctLabel,
    choices
  };
}

/**
 * Generates a drill queue for a sequence routine in one of 3 modes:
 * - "full": Single full-routine ordering task (①..N)
 * - "random": 5 bite-sized tasks mixing 3-4 trick partial orders and pinpoint next-trick 4-choices
 * - "weak": Targeted drill focusing strictly on previously missed steps & their surrounding windows
 */
export function buildSequenceDrill(seq, mode, progress, unitId, rng = Math.random) {
  const steps = Array.isArray(seq?.steps) ? seq.steps : [];
  if (steps.length < 2) return [];

  if (mode === "full") {
    return [makeSequenceOrderTask(seq, 0, steps.length - 1, { rng })];
  }

  if (mode === "weak") {
    const summary = getSequenceStepSummary(unitId, seq, progress);
    const weakIndices = summary.weakIndices;
    if (weakIndices.length === 0) return [];

    const tasks = [];
    const usedWindows = new Set();
    const winSize = Math.min(4, Math.max(3, Math.min(steps.length, 4)));

    // 1. Add focused partial-ordering windows covering weak steps
    for (const wIdx of weakIndices) {
      if (tasks.length >= 3) break;
      const start = Math.max(0, Math.min(steps.length - winSize, wIdx - 1));
      const end = Math.min(steps.length - 1, start + winSize - 1);
      const winKey = `${start}-${end}`;
      if (usedWindows.has(winKey)) continue;
      usedWindows.add(winKey);
      tasks.push(makeSequenceOrderTask(seq, start, end, { focusIndices: weakIndices, rng }));
    }

    // 2. Add pinpoint next-trick 4-choice drills on the weakest steps
    for (const wIdx of weakIndices) {
      if (tasks.length >= 5) break;
      const choiceTask = makeSequenceNextChoiceTask(seq, wIdx, { rng });
      if (choiceTask) tasks.push(choiceTask);
    }

    // 3. If still < 3 tasks (e.g. only 1 weak spot), add one more shifted window around the weakest step
    if (tasks.length < 3 && steps.length >= 4) {
      const w0 = weakIndices[0];
      const altStart = Math.max(0, Math.min(steps.length - winSize, w0 - 2));
      const altEnd = Math.min(steps.length - 1, altStart + winSize - 1);
      if (!usedWindows.has(`${altStart}-${altEnd}`)) {
        tasks.push(makeSequenceOrderTask(seq, altStart, altEnd, { focusIndices: weakIndices, rng }));
      }
    }

    return tasks;
  }

  // "random" mode: 3 partial-order windows + 2 pinpoint next-trick 4-choices
  const tasks = [];
  const winSize = Math.min(steps.length, steps.length >= 8 ? 4 : 3);
  const possibleStarts = [];
  for (let s = 0; s <= Math.max(0, steps.length - winSize); s += 1) {
    possibleStarts.push(s);
  }
  const pickedStarts = shuffleArray(possibleStarts, rng).slice(0, Math.min(3, possibleStarts.length));
  for (const s of pickedStarts) {
    tasks.push(makeSequenceOrderTask(seq, s, Math.min(steps.length - 1, s + winSize - 1), { rng }));
  }

  const allStepIndices = shuffleArray(
    steps.map((_, i) => i),
    rng
  );
  let choiceAdded = 0;
  for (const idx of allStepIndices) {
    if (choiceAdded >= 2) break;
    const ct = makeSequenceNextChoiceTask(seq, idx, { rng });
    if (ct) {
      tasks.push(ct);
      choiceAdded += 1;
    }
  }

  return shuffleArray(tasks, rng);
}

/**
 * Records per-step sequence outcomes into progress.sequenceStats and awards XP/streak/badges.
 */
export function applySequenceStepOutcomes(
  progress,
  { unitId, seqId, outcomes = [], isFullClear = false, todayKey = formatDateKey() }
) {
  const next = validateProgressData(progress);
  const key = getSequenceKey(unitId, seqId);
  const prev = next.sequenceStats[key] || { fullClears: 0, stepStats: {}, lastPlayedAt: null };
  const stepStats = { ...(prev.stepStats || {}) };

  let correctSteps = 0;
  let wrongSteps = 0;
  for (const o of outcomes) {
    const sk = String(o.stepIndex);
    const cur = stepStats[sk] ? { ...stepStats[sk] } : { correct: 0, wrong: 0, lastWrong: false };
    if (o.isCorrect) {
      cur.correct += 1;
      cur.lastWrong = false;
      correctSteps += 1;
    } else {
      cur.wrong += 1;
      cur.lastWrong = true;
      wrongSteps += 1;
    }
    stepStats[sk] = cur;
  }

  next.sequenceStats[key] = {
    fullClears: (prev.fullClears || 0) + (isFullClear ? 1 : 0),
    stepStats,
    lastPlayedAt: new Date().toISOString()
  };

  const xpGained =
    correctSteps === 0
      ? 0
      : Math.min(80, Math.max(5, correctSteps * 4 + (isFullClear ? 20 : 0) + (wrongSteps === 0 ? 10 : 0)));

  if (xpGained > 0) {
    next.profile.xp += xpGained;
    next.profile.sessionsCompleted += 1;

    const prevDate = next.profile.lastStudyDate;
    if (!prevDate) {
      next.profile.streak = 1;
    } else if (prevDate === todayKey) {
      next.profile.streak = Math.max(1, next.profile.streak);
    } else if (diffDays(prevDate, todayKey) === 1) {
      next.profile.streak += 1;
    } else if (diffDays(prevDate, todayKey) > 1) {
      next.profile.streak = 1;
    }
    next.profile.lastStudyDate = todayKey;
    next.profile.longestStreak = Math.max(next.profile.longestStreak, next.profile.streak);

    const dayRec = next.dailyLog[todayKey] || { xp: 0, questions: 0, sessions: 0 };
    next.dailyLog[todayKey] = {
      xp: dayRec.xp + xpGained,
      questions: dayRec.questions + correctSteps,
      sessions: dayRec.sessions + 1
    };
  }

  const unlockedNow = [];
  const grant = (id) => {
    if (!next.badges.includes(id)) {
      next.badges.push(id);
      unlockedNow.push(id);
    }
  };
  if (next.profile.sessionsCompleted >= 1) grant("first_clear");
  if (wrongSteps === 0 && correctSteps >= 3) grant("perfect_session");
  if (next.profile.streak >= 3) grant("streak_3");
  if (next.profile.streak >= 7) grant("streak_7");
  if (next.profile.streak >= 14) grant("streak_14");
  if (next.profile.xp >= 500) grant("xp_500");
  if (next.profile.xp >= 2000) grant("xp_2000");

  next.updatedAt = new Date().toISOString();
  return {
    progress: next,
    xpGained,
    correctSteps,
    wrongSteps,
    isPerfect: wrongSteps === 0 && correctSteps > 0,
    unlockedBadges: unlockedNow
  };
}
