/**
 * Shared Multiplayer Protocol, Settings Validation, Scoring & Party Awards
 * Pure ES Module — shared by Cloudflare Durable Object & Node unit tests.
 */

export const MAX_PLAYERS = 12;
export const MAX_CUSTOM_AVATAR_LEN = 32000;
export const CUSTOM_AVATAR_RE = /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/;
export const FIRST_CORRECT_BONUS = 40;
export const STREAK_STEP_BONUS = 5;
export const STREAK_MAX_BONUS = 25;
export const CLIMAX_MULTIPLIER = 1.5;
export const DEFAULT_FINAL_ROUND_MULTIPLIER = 2;
export const MIN_FINAL_ROUND_MULTIPLIER = 1;
export const MAX_FINAL_ROUND_MULTIPLIER = 20;
export const PREPARE_TIMEOUT_MS = 12000;
export const ROUND_START_LEAD_MS = 1500;
export const BUZZ_LOCK_MS = 5000;
export const HOST_DISCONNECT_GRACE_MS = 15000;
export const ROOM_IDLE_TTL_MS = 30 * 60 * 1000;
export const EMPTY_ROOM_TTL_MS = 10 * 60 * 1000;

export const ROOM_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const VALID_MODES = ["audio", "video", "vocaloid", "vgm", "mix", "yt_playlist"];
export const SUB_MODES = ["audio", "video", "vocaloid", "vgm"];
export const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export const MAX_CUSTOM_PLAYLIST_TRACKS = 2000;
export const VALID_RULES = ["speed", "buzzer"];
export const VALID_HINTS = ["auto", "penalty", "none"];
export const CHOICES_BY_DIFF = { easy: 3, normal: 4, hard: 6 };
export const VALID_ROUNDS = [5, 10, 15, 20, 30, 50];
export const VALID_ANSWER_SECS = [15, 20, 30, 45];
export const VALID_REVEAL_SECS = [0, 5, 8, 12];
export const VALID_AVATARS = new Set([
  // 16 Anime / 二次元 Character Avatars
  "anime_singer", "anime_guitar", "anime_idol", "anime_dj",
  "anime_elf", "anime_hero", "anime_witch", "anime_samurai",
  "anime_neko", "anime_kitsune", "anime_bunny", "anime_glasses",
  "anime_cyber", "anime_goth", "anime_slime", "anime_shiba",
  // 12 Classic Party Icons
  "fox", "cat", "headphones", "mic", "clapper", "sakura",
  "bolt", "dango", "star", "ramen", "ghost", "crown",
]);
export const VALID_REACTIONS = new Set([
  "heard", "fire", "skull", "party", "think", "clap",
  "cry", "flash", "vibe", "clown", "eyes", "hundred",
]);
export const VALID_ANIME_POOLS = [
  "random",
  "year_popular",
  "popular_top100",
  "popular_top300",
  "popular_top500",
  "top_rated",
  "seasonal",
];
export const VALID_RANKING_SOURCES = ["bangumi", "annict"];
export const VALID_VOCA_POOLS = ["hot", "recent_hot", "classic_hot", "wide", "deep"];
export const VALID_VGM_POOLS = ["popular", "jrpg_acg", "all"];

export function getNowYear() {
  return new Date().getFullYear();
}

export function createDefaultSettings() {
  const nowY = getNowYear();
  return {
    mode: "audio",
    mixModes: ["audio", "video", "vocaloid"],
    rulePreset: "speed",
    rounds: 10,
    finalRoundMultiplier: DEFAULT_FINAL_ROUND_MULTIPLIER,
    answerSeconds: 20,
    revealSeconds: 8,
    hintsMode: "auto",
    from: Math.min(2010, nowY),
    to: nowY,
    difficulty: "normal",
    animePool: "random",
    rankingSource: "bangumi",
    opOnly: false,
    audioStartPoint: "start",
    videoPlayMode: "random_seek",
    videoAudioMode: "unmuted",
    ncOnly: false,
    vocaPool: "hot",
    vocaStartPoint: "start",
    vgmPool: "popular",
    ytStartPoint: "start",
  };
}

export function generateRoomCode(randBytesFn = null) {
  const bytes = new Uint8Array(6);
  if (typeof randBytesFn === "function") {
    randBytesFn(bytes);
  } else if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
  }
  return code;
}

export function sanitizeRoomCode(raw) {
  const clean = String(raw || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  return /^[A-Z0-9]{4,10}$/.test(clean) ? clean : "";
}

export function sanitizeNickname(raw) {
  const clean = String(raw || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 16);
  return clean || "玩家";
}

export function sanitizeAvatar(raw) {
  const s = String(raw || "").trim();
  return VALID_AVATARS.has(s) ? s : "fox";
}

export function sanitizeCustomAvatar(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > MAX_CUSTOM_AVATAR_LEN) return null;
  return CUSTOM_AVATAR_RE.test(s) ? s : null;
}

export function sanitizeChatText(raw) {
  return String(raw || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 160);
}

export function sanitizeSettings(patch, current = createDefaultSettings()) {
  const nowY = getNowYear();
  const base = { ...createDefaultSettings(), ...(current || {}) };
  const p = patch && typeof patch === "object" ? patch : {};

  if (VALID_MODES.includes(p.mode)) base.mode = p.mode;
  if (Array.isArray(p.mixModes)) {
    const uniq = [...new Set(p.mixModes.filter(m => SUB_MODES.includes(m)))];
    if (uniq.length >= 2) base.mixModes = uniq;
  }
  if (!Array.isArray(base.mixModes) || base.mixModes.length < 2) {
    base.mixModes = ["audio", "video", "vocaloid"];
  }

  if (VALID_RULES.includes(p.rulePreset)) base.rulePreset = p.rulePreset;

  const r = Number(p.rounds);
  if (VALID_ROUNDS.includes(r)) base.rounds = r;

  if (p.finalRoundMultiplier !== undefined) {
    base.finalRoundMultiplier = sanitizeFinalRoundMultiplier(p.finalRoundMultiplier, base.finalRoundMultiplier);
  } else {
    base.finalRoundMultiplier = sanitizeFinalRoundMultiplier(base.finalRoundMultiplier, DEFAULT_FINAL_ROUND_MULTIPLIER);
  }

  const a = Number(p.answerSeconds);
  if (VALID_ANSWER_SECS.includes(a)) base.answerSeconds = a;

  const rev = Number(p.revealSeconds);
  if (VALID_REVEAL_SECS.includes(rev)) base.revealSeconds = rev;

  if (VALID_HINTS.includes(p.hintsMode)) base.hintsMode = p.hintsMode;

  let from = p.from !== undefined ? parseInt(p.from, 10) : base.from;
  let to = p.to !== undefined ? parseInt(p.to, 10) : base.to;
  if (!Number.isFinite(from)) from = base.from;
  if (!Number.isFinite(to)) to = base.to;
  from = Math.min(nowY, Math.max(1963, from));
  to = Math.min(nowY, Math.max(1963, to));
  if (from > to) [from, to] = [to, from];
  base.from = from;
  base.to = to;

  if (Object.prototype.hasOwnProperty.call(CHOICES_BY_DIFF, p.difficulty)) {
    base.difficulty = p.difficulty;
  }
  if (VALID_ANIME_POOLS.includes(p.animePool)) {
    base.animePool = p.animePool;
  }
  if (VALID_RANKING_SOURCES.includes(p.rankingSource)) {
    base.rankingSource = p.rankingSource;
  }
  if (p.opOnly !== undefined) base.opOnly = Boolean(p.opOnly);
  if (p.audioStartPoint === "start" || p.audioStartPoint === "chorus") {
    base.audioStartPoint = p.audioStartPoint;
  }
  if (p.videoPlayMode === "random_seek" || p.videoPlayMode === "clip10") {
    base.videoPlayMode = p.videoPlayMode;
  }
  if (p.videoAudioMode === "unmuted" || p.videoAudioMode === "muted") {
    base.videoAudioMode = p.videoAudioMode;
  }
  if (p.ncOnly !== undefined) base.ncOnly = Boolean(p.ncOnly);
  if (VALID_VOCA_POOLS.includes(p.vocaPool)) {
    base.vocaPool = p.vocaPool;
  }
  if (p.vocaStartPoint === "start" || p.vocaStartPoint === "chorus") {
    base.vocaStartPoint = p.vocaStartPoint;
  }
  if (VALID_VGM_POOLS.includes(p.vgmPool)) {
    base.vgmPool = p.vgmPool;
  }
  if (p.ytStartPoint === "start" || p.ytStartPoint === "chorus" || p.ytStartPoint === "random") {
    base.ytStartPoint = p.ytStartPoint;
  }

  return base;
}

export function sanitizeCustomPlaylist(raw) {
  if (!raw || typeof raw !== "object") return null;
  const nowY = getNowYear();
  const title = String(raw.title || "自訂 YouTube 歌單")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 60) || "自訂 YouTube 歌單";

  const list = Array.isArray(raw.tracks) ? raw.tracks : [];
  const seen = new Set();
  const tracks = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const ytId = String(item.ytId || "").trim();
    if (!YT_ID_RE.test(ytId) || seen.has(ytId)) continue;
    const tName = String(item.title || "")
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, 120);
    if (!tName) continue;
    seen.add(ytId);
    const channel = String(item.channel || "")
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, 60) || "（無頻道資料）";
    const yr = parseInt(item.year, 10);
    const year = Number.isFinite(yr) && yr >= 1950 && yr <= nowY + 1 ? yr : null;
    const source = typeof item.source === "string"
      ? item.source.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 40)
      : "";
    const cleanTrack = { ytId, title: tName, channel, year };
    if (source) cleanTrack.source = source;
    tracks.push(cleanTrack);
    if (tracks.length >= MAX_CUSTOM_PLAYLIST_TRACKS) break;
  }
  if (!tracks.length) return null;
  return { title, tracks };
}

export function sanitizeFinalRoundMultiplier(raw, fallback = DEFAULT_FINAL_ROUND_MULTIPLIER) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(MAX_FINAL_ROUND_MULTIPLIER, Math.max(MIN_FINAL_ROUND_MULTIPLIER, n));
  return Math.round(clamped * 10) / 10;
}

export function getFinalRoundMultiplier(roundIndex, totalRounds, finalRoundMultiplier = DEFAULT_FINAL_ROUND_MULTIPLIER) {
  const total = Number(totalRounds) || 0;
  if (total >= 2 && roundIndex === total - 1) {
    return sanitizeFinalRoundMultiplier(finalRoundMultiplier, DEFAULT_FINAL_ROUND_MULTIPLIER);
  }
  return 1;
}

export function getClimaxRoundCount(totalRounds) {
  const t = Number(totalRounds) || 0;
  if (t >= 20) return 3;
  if (t >= 8) return 2;
  if (t >= 4) return 1;
  return 0;
}

export function isClimaxRound(roundIndex, totalRounds) {
  const n = getClimaxRoundCount(totalRounds);
  return n > 0 && roundIndex >= totalRounds - n;
}

export function calcStreakBonus(streakAfter = 0) {
  return streakAfter >= 2 ? Math.min(STREAK_MAX_BONUS, (streakAfter - 1) * STREAK_STEP_BONUS) : 0;
}

export function calcCatchUpBonus({ leaderScore = 0, playerScore = 0, roundIndex = 0 } = {}) {
  if (roundIndex < 1) return 0;
  const gap = (Number(leaderScore) || 0) - (Number(playerScore) || 0);
  if (gap < 150) return 0;
  if (gap < 250) return 20;
  if (gap < 400) return 35;
  if (gap < 600) return 55;
  return 75;
}

export function calcSpeedScoreBreakdown({
  correct,
  remainingMs,
  totalMs,
  streakAfter = 0,
  hintsUsedCount = 0,
  isFirstCorrect = false,
  leaderScore = 0,
  playerScore = 0,
  roundIndex = 0,
  isClimax = false,
  roundMultiplier = null,
}) {
  const mult = roundMultiplier != null
    ? sanitizeFinalRoundMultiplier(roundMultiplier, 1)
    : (isClimax ? CLIMAX_MULTIPLIER : 1);
  if (!correct) {
    return {
      total: 0,
      base: 0,
      speedBonus: 0,
      firstBonus: 0,
      streakBonus: 0,
      catchUpBonus: 0,
      climaxMult: mult,
    };
  }
  const ratio = Math.min(1, Math.max(0, remainingMs / Math.max(1000, totalMs || 20000)));
  const hintFactor = Math.max(0.4, 1 - 0.2 * Math.max(0, hintsUsedCount));
  const base = Math.round(100 * hintFactor);
  const speedBonus = Math.round(100 * ratio * hintFactor);
  const firstBonus = isFirstCorrect ? FIRST_CORRECT_BONUS : 0;
  const streakBonus = calcStreakBonus(streakAfter);
  const catchUpBonus = calcCatchUpBonus({ leaderScore, playerScore, roundIndex });
  const subtotal = base + speedBonus + firstBonus + streakBonus + catchUpBonus;
  const total = mult > 1 ? Math.round(subtotal * mult) : subtotal;
  return { total, base, speedBonus, firstBonus, streakBonus, catchUpBonus, climaxMult: mult };
}

export function calcSpeedScore(params) {
  return calcSpeedScoreBreakdown(params).total;
}

export function calcBuzzerScoreBreakdown({
  correct,
  streakAfter = 0,
  hintsUsedCount = 0,
  leaderScore = 0,
  playerScore = 0,
  roundIndex = 0,
  isClimax = false,
  roundMultiplier = null,
}) {
  const mult = roundMultiplier != null
    ? sanitizeFinalRoundMultiplier(roundMultiplier, 1)
    : (isClimax ? CLIMAX_MULTIPLIER : 1);
  if (!correct) {
    return {
      total: -50,
      base: -50,
      speedBonus: 0,
      firstBonus: 0,
      streakBonus: 0,
      catchUpBonus: 0,
      climaxMult: 1,
    };
  }
  const hintFactor = Math.max(0.5, 1 - 0.2 * Math.max(0, hintsUsedCount));
  const base = Math.round(200 * hintFactor);
  const streakBonus = calcStreakBonus(streakAfter);
  const catchUpBonus = calcCatchUpBonus({ leaderScore, playerScore, roundIndex });
  const subtotal = base + streakBonus + catchUpBonus;
  const total = mult > 1 ? Math.round(subtotal * mult) : subtotal;
  return { total, base, speedBonus: 0, firstBonus: 0, streakBonus, catchUpBonus, climaxMult: mult };
}

export function calcBuzzerScore(params) {
  return calcBuzzerScoreBreakdown(params).total;
}

export function sortStandings(players) {
  return [...(players || [])]
    .filter(p => !p.spectator || p.score > 0 || p.correctCount > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if ((b.correctCount || 0) !== (a.correctCount || 0)) return (b.correctCount || 0) - (a.correctCount || 0);
      const avgA = a.correctCount > 0 ? (a.totalAnswerMs / a.correctCount) : Infinity;
      const avgB = b.correctCount > 0 ? (b.totalAnswerMs / b.correctCount) : Infinity;
      return avgA - avgB;
    });
}

export function computeAwards(players, roundRecaps = []) {
  const active = (players || []).filter(p => !p.spectator || p.correctCount > 0);
  if (!active.length) return [];
  const awards = [];

  // 1. First-Blood Sniper (or Fastest Sniper)
  const firstCandidates = [...active]
    .filter(p => (p.firstCorrectCount || 0) >= 2)
    .sort((a, b) => b.firstCorrectCount - a.firstCorrectCount || b.score - a.score);
  if (firstCandidates.length) {
    const top = firstCandidates[0];
    awards.push({
      id: "first_blood",
      icon: "🚀",
      title: "首殺神槍手",
      playerId: top.id,
      nickname: top.nickname,
      avatarId: top.avatarId,
      customAvatar: top.customAvatar || null,
      detail: `搶下 ${top.firstCorrectCount} 次全場第一個答對`,
    });
  }

  // 2. Fastest Average Sniper
  const speedCandidates = active
    .filter(p => (p.correctCount || 0) >= 2 && (p.totalAnswerMs || 0) > 0)
    .map(p => ({ p, avgMs: Math.round(p.totalAnswerMs / p.correctCount) }))
    .sort((a, b) => a.avgMs - b.avgMs);
  if (speedCandidates.length) {
    const top = speedCandidates[0];
    awards.push({
      id: "speed",
      icon: "⚡",
      title: "音速搶答王",
      playerId: top.p.id,
      nickname: top.p.nickname,
      avatarId: top.p.avatarId,
      customAvatar: top.p.customAvatar || null,
      detail: `平均 ${(top.avgMs / 1000).toFixed(2)} 秒答對`,
    });
  }

  // 3. Unstoppable Streak
  const streakCandidates = [...active]
    .filter(p => (p.maxStreak || 0) >= 2)
    .sort((a, b) => b.maxStreak - a.maxStreak || b.score - a.score);
  if (streakCandidates.length) {
    const top = streakCandidates[0];
    awards.push({
      id: "streak",
      icon: "🔥",
      title: "無雙連擊手",
      playerId: top.id,
      nickname: top.nickname,
      avatarId: top.avatarId,
      customAvatar: top.customAvatar || null,
      detail: `最高連續答對 ${top.maxStreak} 題`,
    });
  }

  // 4. Lone Wolf (only player correct in a round)
  const loneCandidates = [...active]
    .filter(p => (p.soloCorrectCount || 0) >= 1)
    .sort((a, b) => b.soloCorrectCount - a.soloCorrectCount || b.score - a.score);
  if (loneCandidates.length) {
    const top = loneCandidates[0];
    awards.push({
      id: "lone",
      icon: "🎭",
      title: "全場孤勇者",
      playerId: top.id,
      nickname: top.nickname,
      avatarId: top.avatarId,
      customAvatar: top.customAvatar || null,
      detail: `${top.soloCorrectCount} 題全場唯獨答對`,
    });
  }

  // 5. Highest Accuracy / Encyclopedia
  const totalRounds = Math.max(1, roundRecaps.length);
  const accCandidates = [...active]
    .filter(p => (p.correctCount || 0) >= 1)
    .sort((a, b) => b.correctCount - a.correctCount || b.score - a.score);
  if (accCandidates.length) {
    const top = accCandidates[0];
    const pct = Math.round((top.correctCount / totalRounds) * 100);
    awards.push({
      id: "accuracy",
      icon: "🎵",
      title: "曲庫活字典",
      playerId: top.id,
      nickname: top.nickname,
      avatarId: top.avatarId,
      customAvatar: top.customAvatar || null,
      detail: `答對 ${top.correctCount}/${totalRounds} 題（${pct}%）`,
    });
  }

  return awards;
}

export function planMixModeSequence(rounds, mixModes, randFn = Math.random) {
  const modes = (Array.isArray(mixModes) && mixModes.length >= 2)
    ? mixModes.filter(m => SUB_MODES.includes(m))
    : [...SUB_MODES];
  const seq = [];
  for (let i = 0; i < rounds; i++) {
    seq.push(modes[i % modes.length]);
  }
  // Fisher-Yates shuffle
  for (let i = seq.length - 1; i > 0; i--) {
    const j = Math.floor(randFn() * (i + 1));
    [seq[i], seq[j]] = [seq[j], seq[i]];
  }
  // Smooth out 3-in-a-row runs where possible
  for (let i = 2; i < seq.length; i++) {
    if (seq[i] === seq[i - 1] && seq[i] === seq[i - 2]) {
      const swap = seq.findIndex((m, k) => k > i && m !== seq[i]);
      if (swap !== -1) [seq[i], seq[swap]] = [seq[swap], seq[i]];
    }
  }
  return seq;
}

export function secureRandomFloat() {
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    return arr[0] / 4294967296;
  }
  return Math.random();
}

export function secureRandomToken(length = 16) {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(length);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = "";
  for (let i = 0; i < length; i++) out += chars[bytes[i] % chars.length];
  return out;
}

export function timingSafeStringEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}
