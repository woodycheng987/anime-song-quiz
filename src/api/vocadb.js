/* =========================================================================
 * VocaDB API Client for VOCALOID Quiz Mode
 * ========================================================================= */

import { enqueueCandidates } from "./animethemes.js";

const VOCADB_SONGS_API = "https://vocadb.net/api/songs";
export const VOCA_MIN_YEAR = 2004;
export const VOCA_POOL_WINDOW = { hot: 500, recent_hot: 400, classic_hot: 350, wide: 3000, deep: 15000 };
export const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const VOCA_BATCH = 80;
const VOCA_PER_FILL = 20;
const VOCA_NON_VOCAL_RE = /instrumental|off\s*-?\s*vocal|karaoke|カラオケ|オフボーカル|インスト/i;
const vocaTotalCache = new Map();
const visitedVocaOffsets = new Map(); // key -> Set<number>
const visitedVocaDistOffsets = new Map(); // key -> Set<number>

export function resetVocaCaches() {
  visitedVocaOffsets.clear();
  visitedVocaDistOffsets.clear();
}

function pickUnvisitedOffset(cacheMap, key, windowSize, batchSize) {
  const maxStart = Math.max(0, windowSize - batchSize);
  const bucketCount = Math.max(1, Math.ceil(windowSize / batchSize));
  if (!cacheMap.has(key)) cacheMap.set(key, new Set());
  const visited = cacheMap.get(key);
  const unvisited = [];
  for (let b = 0; b < bucketCount; b++) {
    if (!visited.has(b)) unvisited.push(b);
  }
  if (unvisited.length === 0) {
    visited.clear();
    for (let b = 0; b < bucketCount; b++) unvisited.push(b);
  }
  const chosenBucket = unvisited[Math.floor(Math.random() * unvisited.length)];
  visited.add(chosenBucket);
  const jitter = bucketCount > 1 ? Math.floor(Math.random() * Math.min(20, Math.floor(batchSize / 4))) : 0;
  return Math.min(maxStart, chosenBucket * batchSize + jitter);
}

export function vocaYearRange(cfg) {
  if (cfg.vocaPool === "recent_hot") {
    const now = new Date();
    const past = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);
    return {
      from: past.getFullYear(),
      to: now.getFullYear(),
      afterDate: past.toISOString().slice(0, 10),
      beforeDate: new Date(now.getTime() + 86400000).toISOString().slice(0, 10),
      valid: true,
    };
  }
  const from = Math.max(VOCA_MIN_YEAR, cfg.from);
  const to = cfg.to;
  return {
    from,
    to,
    afterDate: `${from}-01-01`,
    beforeDate: `${to + 1}-01-01`,
    valid: to >= from,
  };
}

function buildVocaParams(cfg, extra) {
  const { afterDate, beforeDate } = vocaYearRange(cfg);
  const sort = cfg.vocaPool === "classic_hot" ? "FavoritedTimes" : "RatingScore";
  const p = new URLSearchParams({
    songTypes: "Original",
    onlyWithPvs: "true",
    pvServices: "Youtube",
    sort,
    lang: "Japanese",
    afterDate,
    beforeDate,
  });
  for (const [k, v] of Object.entries(extra || {})) p.set(k, String(v));
  return p;
}

async function fetchVocaJson(params, signal) {
  const res = await fetch(`${VOCADB_SONGS_API}?${params.toString()}`, {
    signal,
    headers: { Accept: "application/json" },
  });
  if (!res.ok) throw new Error("VocaDB HTTP " + res.status);
  return res.json();
}

export function pickVocaYoutubeIds(song) {
  const rank = { Original: 0, Reprint: 1, Other: 2 };
  const ids = (Array.isArray(song && song.pvs) ? song.pvs : [])
    .filter(pv => pv && pv.service === "Youtube" && !pv.disabled && typeof pv.pvId === "string" && YT_ID_RE.test(pv.pvId)
      && !VOCA_NON_VOCAL_RE.test(String(pv.name || "")))
    .sort((a, b) => (rank[a.pvType] ?? 3) - (rank[b.pvType] ?? 3))
    .map(pv => pv.pvId);
  return ids.filter((id, i) => ids.indexOf(id) === i).slice(0, 3);
}

function vocaArtistNames(song, category) {
  const names = [];
  for (const a of (Array.isArray(song && song.artists) ? song.artists : [])) {
    if (!a || !String(a.categories || "").split(/,\s*/).includes(category)) continue;
    const n = String(a.name || (a.artist && a.artist.name) || "").trim();
    if (n && !names.includes(n)) names.push(n);
  }
  return names;
}

export function extractVocaSong(song) {
  if (!song || song.id == null || typeof song.name !== "string" || !song.name.trim()) return null;
  const ytIds = pickVocaYoutubeIds(song);
  if (!ytIds.length) return null;
  const name = song.name.trim();
  const defName = typeof song.defaultName === "string" ? song.defaultName.trim() : "";
  const [pPart, vPart] = String(song.artistString || "").split(/\s+feat\.\s+/i);
  const producers = vocaArtistNames(song, "Producer");
  const vocalists = vocaArtistNames(song, "Vocalist");
  const year = parseInt(String(song.publishDate || "").slice(0, 4), 10);
  return {
    id: "vdb" + song.id,
    source: "vocadb",
    mode: "vocaloid",
    animeId: "vdb" + song.id,
    animeDisplay: name,
    animeRomaji: defName && defName !== name ? defName : null,
    year: Number.isFinite(year) ? year : null,
    type: "VOCALOID",
    songTitle: producers.slice(0, 3).join(" × ") || (pPart || "").trim() || "（無資料）",
    artists: vocalists.slice(0, 3).join(" × ") || (vPart || "").trim() || "（無資料）",
    ytIds,
    vocadbUrl: `https://vocadb.net/S/${encodeURIComponent(song.id)}`,
  };
}

export async function fillPoolVocaloid(state, pinnedIds, signal, allowRecentFallback = false) {
  const range = vocaYearRange(state.cfg);
  if (!range.valid) return 0;
  const key = `${state.cfg.vocaPool}:${range.afterDate}-${range.beforeDate}`;
  let total = vocaTotalCache.get(key);
  if (total == null) {
    const head = await fetchVocaJson(buildVocaParams(state.cfg, { maxResults: 1, getTotalCount: "true" }), signal);
    total = Math.max(0, Number(head && head.totalCount) || 0);
    vocaTotalCache.set(key, total);
  }
  if (total === 0) return 0;

  const windowSize = Math.min(total, VOCA_POOL_WINDOW[state.cfg.vocaPool] || VOCA_POOL_WINDOW.hot);
  const start = pickUnvisitedOffset(visitedVocaOffsets, key, windowSize, VOCA_BATCH);
  const data = await fetchVocaJson(buildVocaParams(state.cfg, { start, maxResults: VOCA_BATCH, fields: "PVs,Artists" }), signal);

  const candidates = [];
  for (const song of (Array.isArray(data && data.items) ? data.items : [])) {
    const item = extractVocaSong(song);
    if (!item) continue;
    state.nameMap.set(item.animeId, item.animeDisplay);
    candidates.push(item);
  }
  return enqueueCandidates(state, candidates, pinnedIds, allowRecentFallback, VOCA_PER_FILL);
}

export async function fetchVocaDistractors(state, signal) {
  const range = vocaYearRange(state.cfg);
  if (!range.valid) return 0;
  const key = `${state.cfg.vocaPool}:${range.afterDate}-${range.beforeDate}`;
  let total = vocaTotalCache.get(key);
  if (total == null) {
    const head = await fetchVocaJson(buildVocaParams(state.cfg, { maxResults: 1, getTotalCount: "true" }), signal);
    total = Math.max(0, Number(head && head.totalCount) || 0);
    vocaTotalCache.set(key, total);
  }
  if (total === 0) return 0;
  const windowSize = Math.min(total, Math.max(VOCA_POOL_WINDOW[state.cfg.vocaPool] || VOCA_POOL_WINDOW.hot, 1000));
  const start = pickUnvisitedOffset(visitedVocaDistOffsets, key, windowSize, 80);
  const data = await fetchVocaJson(buildVocaParams(state.cfg, { start, maxResults: 80 }), signal);
  let added = 0;
  for (const song of (Array.isArray(data && data.items) ? data.items : [])) {
    if (!song || song.id == null || typeof song.name !== "string" || !song.name.trim()) continue;
    const id = "vdb" + song.id;
    if (!state.nameMap.has(id)) {
      state.nameMap.set(id, song.name.trim());
      added++;
    }
  }
  return added;
}
