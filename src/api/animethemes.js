/* =========================================================================
 * AnimeThemes GraphQL Client & Normalization Engine
 * ========================================================================= */

import { GQL_ENDPOINT } from "../config.js";
import { safeHttpUrl } from "../ui/dom.js";
import { getQuestionWorkKey, isRecentQuestion } from "../state/solo-store.js";

const GQL_SHUFFLE_QUERY = `
query ($gte: Int!, $lte: Int!, $first: Int!, $types: [ThemeType!]) {
  animethemeShuffle(year_gte: $gte, year_lte: $lte, type: $types, first: $first) {
    id
    type
    sequence
    anime {
      id
      year
      title { romaji native english }
      synonyms { text language }
      images { nodes { facet link } }
    }
    song {
      title { romaji native }
      performances {
        alias
        as
        artist { name { main native } }
      }
    }
    animethemeentries {
      nsfw
      spoiler
      videos {
        nodes {
          link
          nc
          lyrics
          subbed
          resolution
          audio { link }
        }
      }
    }
  }
}
`;

const GQL_PAGINATION_QUERY = `
query ($year: Int!, $page: Int!, $first: Int!) {
  animePagination(year: $year, first: $first, page: $page) {
    paginatorInfo { lastPage total }
    data {
      id
      year
      title { romaji native english }
      synonyms { text language }
      images { nodes { facet link } }
      animethemes {
        id
        type
        sequence
        song {
          title { romaji native }
          performances {
            alias
            as
            artist { name { main native } }
          }
        }
        animethemeentries {
          nsfw
          spoiler
          videos {
            nodes {
              link
              nc
              lyrics
              subbed
              resolution
              audio { link }
            }
          }
        }
      }
    }
  }
}
`;

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uff66-\uff9d]/;
const SHUFFLE_BATCH = 50;
const FETCH_SIZE = 15;
const PER_FILL = 14;

const GQL_DISTRACTOR_QUERY = `
query ($gte: Int!, $lte: Int!, $first: Int!) {
  animethemeShuffle(year_gte: $gte, year_lte: $lte, first: $first) {
    anime {
      id
      title { romaji native english }
      synonyms { text language }
    }
  }
}
`;

const pageCache = new Map();
const yearLastPage = new Map();
const visitedYearPages = new Set();
let recentYears = [];

export function resetPaginationCaches() {
  visitedYearPages.clear();
  recentYears = [];
}

export function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function shufflePreservingPinned(pool, pinnedIds) {
  if (!Array.isArray(pool) || pool.length <= 1) return pool;
  const pinOrder = Array.isArray(pinnedIds) ? pinnedIds.filter(Boolean) : (pinnedIds ? [pinnedIds] : []);
  const pinSet = new Set(pinOrder);
  const pinnedItems = [];
  const rest = [];
  for (const item of pool) {
    if (item && pinSet.has(item.id)) pinnedItems.push(item);
    else rest.push(item);
  }
  shuffle(rest);
  for (let i = 1; i < rest.length; i++) {
    if (rest[i].animeId != null && rest[i].animeId === rest[i - 1].animeId) {
      const swapIdx = rest.findIndex((x, k) => k > i && x.animeId !== rest[i - 1].animeId);
      if (swapIdx !== -1) [rest[i], rest[swapIdx]] = [rest[swapIdx], rest[i]];
    }
  }
  pool.length = 0;
  pool.push(...rest, ...pinnedItems);
  return pool;
}

export function pickAnimeJa(anime) {
  if (!anime) return null;
  if (anime.title && typeof anime.title === "object") {
    if (anime.title.native && CJK.test(anime.title.native)) return anime.title.native;
  }
  const syns = anime.synonyms || anime.animesynonyms || [];
  let s = syns.find(x => x && (x.type || x.language || "").toLowerCase() === "native" && x.text && CJK.test(x.text));
  if (s) return s.text;
  s = syns.find(x => x && x.text && CJK.test(x.text));
  if (s) return s.text;
  const baseName = (anime.title && anime.title.romaji) || anime.name || "";
  if (CJK.test(baseName)) return baseName;
  return null;
}

export function getAnimeRomaji(anime) {
  if (!anime) return "（無標題）";
  if (anime.title && typeof anime.title === "object") {
    return anime.title.romaji || anime.title.english || anime.title.native || "（無標題）";
  }
  return anime.name || "（無標題）";
}

export function rankVideos(entries, ncOnly = false) {
  const seen = new Set();
  const candidates = [];
  for (const en of (entries || [])) {
    if (!en) continue;
    const vids = (en.videos && en.videos.nodes) || en.videos || [];
    for (const vid of vids) {
      if (!vid) continue;
      const safeLink = safeHttpUrl(vid.link);
      if (!safeLink || seen.has(safeLink)) continue;
      if (ncOnly && !vid.nc) continue;
      seen.add(safeLink);

      let score = 0;
      if (vid.nc) score += 100;
      if (!vid.subbed && !vid.lyrics) score += 40;
      if (!en.nsfw) score += 30;
      if (!en.spoiler) score += 15;
      if (vid.resolution === 720) score += 12;
      else if (vid.resolution === 480) score += 8;
      else if (vid.resolution === 1080) score += 6;
      else score += 2;

      candidates.push({
        url: safeLink,
        nc: Boolean(vid.nc),
        resolution: vid.resolution || null,
        score,
      });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

export function extractSingleTheme(th, anime, cfg, fallbackDisplayJa = null) {
  if (!th || !anime) return null;
  if (cfg.opOnly && th.type !== "OP") return null;

  const isVideoMode = cfg.mode === "video";
  let audioUrl = null;
  for (const en of (th.animethemeentries || [])) {
    const vids = (en && en.videos && en.videos.nodes) || (en && en.videos) || [];
    for (const vid of vids) {
      const safeLink = safeHttpUrl(vid && vid.audio && vid.audio.link);
      if (safeLink) {
        audioUrl = safeLink;
        break;
      }
    }
    if (audioUrl) break;
  }

  const rankedVideos = rankVideos(th.animethemeentries, isVideoMode && cfg.ncOnly);
  const bestVid = rankedVideos.length ? rankedVideos[0] : null;
  if (isVideoMode) {
    if (!bestVid) return null;
  } else if (!audioUrl) {
    return null;
  }

  const imgNodes = (anime.images && anime.images.nodes) || anime.images || [];
  const coverObj = imgNodes.find(im => im && /large_cover|cover/i.test(im.facet || "")) || imgNodes[0];
  const coverUrl = coverObj ? safeHttpUrl(coverObj.link) : null;

  const animeJa = pickAnimeJa(anime);
  const animeRomaji = getAnimeRomaji(anime);
  const animeDisplay = animeJa || fallbackDisplayJa || animeRomaji;

  const song = th.song || {};
  let songTitle = "（無資料）";
  if (song.title && typeof song.title === "object") {
    songTitle = song.title.native || song.title.romaji || "（無資料）";
  } else if (typeof song.title_native === "string" || typeof song.title === "string") {
    songTitle = song.title_native || song.title || "（無資料）";
  }

  let artistList = [];
  if (Array.isArray(song.performances)) {
    artistList = song.performances.map(p => {
      if (!p) return null;
      const aName = p.artist && p.artist.name;
      if (aName && typeof aName === "object") {
        return aName.native || p.alias || aName.main || null;
      }
      return p.alias || (p.artist && p.artist.name) || null;
    }).filter(Boolean);
  } else if (Array.isArray(song.artists)) {
    artistList = song.artists.map(a => a && a.name).filter(Boolean);
  }

  return {
    id: "th" + th.id,
    source: "animethemes",
    mode: isVideoMode ? "video" : "audio",
    animeId: anime.id,
    animeDisplay,
    animeRomaji,
    year: anime.year,
    type: th.type + (th.sequence ? (" " + th.sequence) : ""),
    songTitle,
    artists: artistList.length ? artistList.join(" × ") : "（無資料）",
    cover: coverUrl,
    audio: audioUrl,
    video: bestVid ? bestVid.url : null,
    videoUrls: rankedVideos.map(v => v.url),
    videoNc: bestVid ? bestVid.nc : false,
  };
}

export function extractThemes(anime, cfg, fallbackDisplayJa = null) {
  const out = [];
  if (!anime) return out;
  for (const th of (anime.animethemes || [])) {
    const item = extractSingleTheme(th, anime, cfg, fallbackDisplayJa);
    if (item) out.push(item);
  }
  return out;
}

export async function postGraphQL(query, variables, signal) {
  const payload = JSON.stringify({ query, variables });
  const headers = { "Content-Type": "application/json", "Accept": "application/json" };
  let res;
  try {
    res = await fetch(GQL_ENDPOINT, { method: "POST", headers, body: payload, signal });
  } catch (err) {
    if (signal && signal.aborted) throw err;
    if (location.protocol !== "file:" && GQL_ENDPOINT !== "/graphql") {
      res = await fetch("/graphql", { method: "POST", headers, body: payload, signal });
    } else {
      throw err;
    }
  }
  if (!res.ok) throw new Error("HTTP " + res.status);
  const json = await res.json();
  if (json.errors && json.errors.length) {
    throw new Error(json.errors[0].message || "GraphQL 查詢錯誤");
  }
  return json.data || {};
}

export function enqueueCandidates(state, candidates, pinnedIds, allowRecentFallback = false, perFill = PER_FILL) {
  const tier1FreshWork = [];   // Unseen track + unseen work this session + NOT in cross-session recent history
  const tier2RecentWork = [];  // Unseen track + unseen work this session (was played in an older session)
  const tier3SameWork = [];    // Unseen track (different OP/ED of a work already heard this session — last resort)

  const usedWorksInBatch = new Set();
  const usedNormsInBatch = new Set();
  const seenWorks = state.seenWorks || new Set();
  const queuedWorks = state.queuedWorks || new Set();

  shuffle(candidates);
  for (const th of candidates) {
    if (!th || state.seen.has(th.id) || state.queued.has(th.id)) continue;
    const wk = getQuestionWorkKey(th);
    const norm = String(th.animeDisplay || "").trim().toLowerCase();
    if (wk && usedWorksInBatch.has(wk)) continue;
    if (norm && usedNormsInBatch.has(norm)) continue;

    const alreadyThisSession = Boolean(wk && (seenWorks.has(wk) || queuedWorks.has(wk)));
    if (alreadyThisSession) {
      tier3SameWork.push(th);
      continue;
    }

    if (wk) usedWorksInBatch.add(wk);
    if (norm) usedNormsInBatch.add(norm);

    if (isRecentQuestion(th)) tier2RecentWork.push(th);
    else tier1FreshWork.push(th);
  }

  const chosen = tier1FreshWork.slice(0, perFill);
  if (allowRecentFallback && chosen.length < 3 && tier2RecentWork.length > 0) {
    chosen.push(...tier2RecentWork.slice(0, perFill - chosen.length));
  }
  if (allowRecentFallback && chosen.length === 0 && tier3SameWork.length > 0) {
    // Ultra-narrow filter fallback: allow another OP/ED from an anime already played, max 1 per anime per batch
    const seenT3Works = new Set();
    for (const th of tier3SameWork) {
      if (chosen.length >= Math.min(perFill, 4)) break;
      const wk = getQuestionWorkKey(th);
      if (wk && seenT3Works.has(wk)) continue;
      if (wk) seenT3Works.add(wk);
      chosen.push(th);
    }
  }

  for (const th of chosen) {
    state.queued.add(th.id);
    const wk = getQuestionWorkKey(th);
    if (wk && state.queuedWorks) state.queuedWorks.add(wk);
    state.pool.push(th);
  }
  shufflePreservingPinned(state.pool, pinnedIds);
  return chosen.length;
}

export async function fillPoolShuffle(state, pinnedIds, signal, allowRecentFallback = false) {
  const vars = {
    gte: state.cfg.from,
    lte: state.cfg.to,
    first: SHUFFLE_BATCH,
    types: state.cfg.opOnly ? ["OP"] : null,
  };
  const data = await postGraphQL(GQL_SHUFFLE_QUERY, vars, signal);
  const list = data.animethemeShuffle || [];
  const candidates = [];
  for (const th of list) {
    const a = th && th.anime;
    if (!a) continue;
    if (a.id != null) {
      state.nameMap.set(a.id, pickAnimeJa(a) || getAnimeRomaji(a));
    }
    const item = extractSingleTheme(th, a, state.cfg);
    if (item) candidates.push(item);
  }
  return enqueueCandidates(state, candidates, pinnedIds, allowRecentFallback);
}

export async function fetchAnimeDistractors(state, signal) {
  const data = await postGraphQL(GQL_DISTRACTOR_QUERY, {
    gte: state.cfg.from,
    lte: state.cfg.to,
    first: 80,
  }, signal);
  let added = 0;
  for (const th of (data.animethemeShuffle || [])) {
    const a = th && th.anime;
    if (!a || a.id == null) continue;
    if (!state.nameMap.has(a.id)) {
      state.nameMap.set(a.id, pickAnimeJa(a) || getAnimeRomaji(a));
      added++;
    }
  }
  return added;
}

function pickYear(cfg) {
  const { from, to } = cfg;
  const span = to - from + 1;
  const avoid = Math.min(recentYears.length, Math.max(0, span - 1));
  for (let i = 0; i < 10; i++) {
    const y = from + Math.floor(Math.random() * span);
    if (!recentYears.slice(-avoid).includes(y)) {
      recentYears.push(y);
      if (recentYears.length > 4) recentYears.shift();
      return y;
    }
  }
  return from + Math.floor(Math.random() * span);
}

async function fetchYearGraphQL(year, page, signal) {
  const key = `${year}:${page}`;
  if (pageCache.has(key)) return pageCache.get(key);
  const data = await postGraphQL(GQL_PAGINATION_QUERY, { year, page, first: FETCH_SIZE }, signal);
  const pageData = data.animePagination || {};
  const lastPage = Math.max(1, (pageData.paginatorInfo && pageData.paginatorInfo.lastPage) || 1);
  const list = pageData.data || [];
  yearLastPage.set(year, lastPage);
  const result = { lastPage, list };
  if (pageCache.size > 60) pageCache.clear();
  pageCache.set(key, result);
  return result;
}

export async function fillPoolPagination(state, pinnedIds, signal, allowRecentFallback = false) {
  const year = pickYear(state.cfg);
  let knownLast = yearLastPage.get(year);

  if (!knownLast) {
    const firstRes = await fetchYearGraphQL(year, 1, signal);
    knownLast = firstRes.lastPage;
    if (knownLast === 1) {
      visitedYearPages.add(`${year}:1`);
      const bucket = [];
      for (const a of firstRes.list) {
        if (!a) continue;
        if (a.id != null) state.nameMap.set(a.id, pickAnimeJa(a) || getAnimeRomaji(a));
        bucket.push(...extractThemes(a, state.cfg));
      }
      return enqueueCandidates(state, bucket, pinnedIds, allowRecentFallback);
    }
  }

  const unvisited = [];
  for (let p = 1; p <= knownLast; p++) {
    if (!visitedYearPages.has(`${year}:${p}`)) unvisited.push(p);
  }
  const page = unvisited.length
    ? unvisited[Math.floor(Math.random() * unvisited.length)]
    : (1 + Math.floor(Math.random() * knownLast));
  visitedYearPages.add(`${year}:${page}`);

  const { list } = await fetchYearGraphQL(year, page, signal);
  const bucket = [];
  for (const a of list) {
    if (!a) continue;
    if (a.id != null) state.nameMap.set(a.id, pickAnimeJa(a) || getAnimeRomaji(a));
    bucket.push(...extractThemes(a, state.cfg));
  }
  return enqueueCandidates(state, bucket, pinnedIds, allowRecentFallback);
}
