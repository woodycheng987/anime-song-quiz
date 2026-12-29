/* =========================================================================
 * Solo State, Preferences & Cross-Session Persistent Memory
 * Preserves existing localStorage keys for seamless upgrade.
 * ========================================================================= */

export const NOW_YEAR = new Date().getFullYear();
export const CHOICES_BY_DIFF = { easy: 3, normal: 4, hard: 6 };

const BEST_KEY = "tanime_quiz_best_v1";
const RECENT_KEY = "tanime_quiz_recent_v1";
const VOL_KEY = "tanime_quiz_volume";
const THEME_KEY = "tanime_theme_v2";
const RECENT_MAX = 600;

export function loadBest() {
  try {
    const raw = JSON.parse(localStorage.getItem(BEST_KEY) || "{}");
    return {
      bestScore: Number.isFinite(raw.bestScore) ? raw.bestScore : 0,
      bestStreak: Number.isFinite(raw.bestStreak) ? raw.bestStreak : 0,
    };
  } catch (_) {
    return { bestScore: 0, bestStreak: 0 };
  }
}

export function saveBest(bestScore, bestStreak) {
  try {
    localStorage.setItem(BEST_KEY, JSON.stringify({ bestScore, bestStreak }));
  } catch (_) {}
}

export function loadVolume() {
  try {
    const v = parseFloat(localStorage.getItem(VOL_KEY));
    if (Number.isFinite(v) && v >= 0 && v <= 1) return v;
  } catch (_) {}
  return 0.8;
}

export function saveVolume(v) {
  try {
    localStorage.setItem(VOL_KEY, String(v));
  } catch (_) {}
}

export function loadTheme() {
  try {
    const t = localStorage.getItem(THEME_KEY);
    if (t === "auto" || t === "light" || t === "dark") return t;
  } catch (_) {}
  return "auto";
}

export function saveTheme(theme) {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch (_) {}
}

function loadRecentIds() {
  try {
    const arr = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
    if (Array.isArray(arr)) return arr.filter(x => typeof x === "string").slice(-RECENT_MAX);
  } catch (_) {}
  return [];
}

const recentIdsList = loadRecentIds();
export const recentIdsSet = new Set(recentIdsList);

export function getQuestionWorkKey(q) {
  if (!q) return "";
  if (q.mode === "vgm") return String(q.animeId || "");
  if (q.mode === "vocaloid" || q.mode === "yt_playlist") return String(q.id || q.animeId || "");
  if (q.animeId != null && q.animeId !== "") return `anime:${q.animeId}`;
  return String(q.id || "");
}

export function isRecentQuestion(q) {
  if (!q) return false;
  if (q.id && recentIdsSet.has(String(q.id))) return true;
  const wk = getQuestionWorkKey(q);
  if (wk && recentIdsSet.has(wk)) return true;
  if (q.malId != null && recentIdsSet.has(`mal:${q.malId}`)) return true;
  return false;
}

export function rememberRecentId(themeId) {
  if (!themeId) return;
  const key = String(themeId);
  const idx = recentIdsList.indexOf(key);
  if (idx !== -1) recentIdsList.splice(idx, 1);
  recentIdsList.push(key);
  while (recentIdsList.length > RECENT_MAX) recentIdsList.shift();
  recentIdsSet.add(key);
  if (recentIdsSet.size > RECENT_MAX + 30) {
    recentIdsSet.clear();
    for (const id of recentIdsList) recentIdsSet.add(id);
  }
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(recentIdsList));
  } catch (_) {}
}

export function rememberPlayedQuestion(q) {
  if (!q) return;
  if (q.id) rememberRecentId(String(q.id));
  const wk = getQuestionWorkKey(q);
  if (wk && wk !== String(q.id || "")) rememberRecentId(wk);
  if (q.malId != null) rememberRecentId(`mal:${q.malId}`);
}

const initialBest = loadBest();

export const SoloState = {
  uiMode: "audio",
  pool: [],
  queued: new Set(),
  seen: new Set(),
  seenWorks: new Set(),
  queuedWorks: new Set(),
  nameMap: new Map(),
  usedChoiceIds: new Set(),
  usedChoiceLabels: new Set(),
  usedChoiceOrder: [],
  history: [],
  cur: null,
  score: 0,
  streak: 0,
  total: 0,
  bestScore: initialBest.bestScore,
  bestStreak: initialBest.bestStreak,
  answered: false,
  coverRevealed: false,
  reqGen: 0,
  clipRange: null,
  cfg: {
    mode: "audio",
    videoSource: "animethemes",
    from: Math.min(2010, NOW_YEAR),
    to: NOW_YEAR,
    difficulty: "normal",
    animePool: "random",
    rankingSource: "bangumi",
    opOnly: false,
    videoPlayMode: "random_seek",
    videoAudioMode: "unmuted",
    videoPreloadCount: 6,
    ncOnly: false,
    vocaPool: "hot",
    vgmPool: "popular",
  },
};
