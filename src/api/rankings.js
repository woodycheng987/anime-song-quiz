/* =========================================================================
 * East-Asian & Japanese Anime Rankings Client (Bangumi + Annict)
 * Fetches ranked lists via our Cloudflare Worker edge-cached /api/rankings
 * endpoint and maps directly to AnimeThemes via MAL IDs (zero AniList!).
 * ========================================================================= */

import { getMultiplayerHttpBase } from "../config.js";
import { recentIdsSet } from "../state/solo-store.js";
import {
  shuffle,
  pickAnimeJa,
  getAnimeRomaji,
  extractThemes,
  postGraphQL,
  enqueueCandidates,
} from "./animethemes.js";

const GQL_BY_MAL_QUERY = `
query ($ids: [Int!]) {
  filterAnimeByExternalSite(site: MAL, id: $ids) {
    id
    year
    title { romaji native english }
    synonyms { text language }
    imagesV2 { facet link }
    resourcesV2 { site externalId }
    themes {
      id
      type
      sequence
      song {
        title { romaji native }
        staff {
          alias
          as
          role
          relevance
          artist { name { main native } }
        }
      }
      entries {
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
`;

const poolCache = new Map(); // poolKey -> { malIds, titleByMalId, unmapped, cursor, unmappedCursor, items, distractorsFetched }
let globalDistractorsFetchedKey = "";

export function resetPopularPoolCache() {
  poolCache.clear();
  globalDistractorsFetchedKey = "";
}

function getTargetLimitForPool(pool) {
  if (pool === "popular_top500") return 400;
  if (pool === "popular_top300") return 300;
  if (pool === "top_rated" || pool === "year_popular") return 260;
  if (pool === "seasonal") return 140;
  return 120;
}

function resolveMalIdFromAnime(anime) {
  const nodes = (anime && Array.isArray(anime.resourcesV2) && anime.resourcesV2)
    || (anime && anime.resources && anime.resources.nodes)
    || [];
  const malNode = nodes.find(r => r && r.site === "MAL" && r.externalId != null);
  return malNode ? Number(malNode.externalId) : null;
}

async function fetchWorkerRankings({ source, pool, from, to, limit = 160 }, signal) {
  const base = getMultiplayerHttpBase();
  if (!base) {
    throw new Error("尚未設定榜單代理伺服器網址（請確認已設定 Worker 位址或改用「全曲庫真隨機」）");
  }
  const qs = new URLSearchParams({
    source: source === "annict" ? "annict" : "bangumi",
    pool: pool || "popular_top300",
    from: String(from || 2010),
    to: String(to || new Date().getFullYear()),
    limit: String(limit),
  });
  const res = await fetch(`${base}/api/rankings?${qs.toString()}`, {
    headers: { Accept: "application/json" },
    signal,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.ok) {
    const err = new Error(json.error || `榜單載入失敗 (HTTP ${res.status})`);
    if (res.status === 503 && source === "annict" && json.annictConfigured === false) {
      err.code = "ANNICT_NOT_CONFIGURED";
    }
    throw err;
  }
  return Array.isArray(json.items) ? json.items : [];
}

async function searchUnmappedByTitle(entries, signal) {
  const slice = (entries || []).filter(e => e && e.titleJa).slice(0, 10);
  if (!slice.length) return [];
  const fields = slice.map((e, i) => `q${i}: search(search: ${JSON.stringify(e.titleJa)}, first: 2, page: 1) {
    anime {
      data {
        id
        year
        title { romaji native english }
        synonyms { text language }
        imagesV2 { facet link }
        themes {
          id
          type
          sequence
          song {
            title { romaji native }
            staff { alias as role relevance artist { name { main native } } }
          }
          entries {
            nsfw
            spoiler
            videos { nodes { link nc lyrics subbed resolution audio { link } } }
          }
        }
      }
    }
  }`).join("\n");
  const data = await postGraphQL(`query {\n${fields}\n}`, {}, signal).catch(() => ({}));
  const out = [];
  for (let i = 0; i < slice.length; i++) {
    const hits = (data[`q${i}`] && data[`q${i}`].anime && data[`q${i}`].anime.data) || [];
    if (!hits.length) continue;
    const exact = hits.find(a => a && a.title && a.title.native === slice[i].titleJa) || hits[0];
    if (exact) out.push({ anime: exact, fallbackJa: slice[i].titleJa });
  }
  return out;
}

async function ensureRankingPool(cfg, signal) {
  const source = cfg.rankingSource === "annict" ? "annict" : "bangumi";
  const key = `${source}:${cfg.animePool}:${cfg.animePool === "year_popular" ? `${cfg.from}-${cfg.to}` : "global"}`;
  if (poolCache.has(key)) return poolCache.get(key);

  const items = await fetchWorkerRankings({
    source,
    pool: cfg.animePool,
    from: cfg.from,
    to: cfg.to,
    limit: getTargetLimitForPool(cfg.animePool),
  }, signal);

  const titleByMalId = new Map();
  const freshMalIds = [];
  const recentMalIds = [];
  const seenMal = new Set();
  const unmapped = [];
  for (const it of items) {
    if (it.malId) {
      titleByMalId.set(it.malId, it.titleJa || it.title);
      if (!seenMal.has(it.malId)) {
        seenMal.add(it.malId);
        if (recentIdsSet.has(`mal:${it.malId}`)) recentMalIds.push(it.malId);
        else freshMalIds.push(it.malId);
      }
    } else if (it.titleJa) {
      unmapped.push(it);
    }
  }

  // Always explore unplayed animes first, putting recently played works at the very tail!
  const malIds = [...shuffle(freshMalIds), ...shuffle(recentMalIds)];

  const entry = {
    items,
    malIds,
    titleByMalId,
    unmapped: shuffle(unmapped),
    cursor: 0,
    unmappedCursor: 0,
  };
  poolCache.set(key, entry);
  return entry;
}

export async function fillPoolPopularAnime(state, pinnedIds, signal, allowRecentFallback = false) {
  const entry = await ensureRankingPool(state.cfg, signal);
  if (!entry.items.length) return 0;

  for (const it of entry.items) {
    const disp = it.titleJa || it.title;
    if (disp && it.key && !state.nameMap.has(it.key)) {
      state.nameMap.set(it.key, disp);
    }
  }

  const candidates = [];

  if (entry.malIds.length > 0) {
    if (entry.cursor >= entry.malIds.length) {
      if (!allowRecentFallback) return 0;
      shuffle(entry.malIds);
      entry.cursor = 0;
    }
    const batch = entry.malIds.slice(entry.cursor, entry.cursor + 20);
    entry.cursor += batch.length;
    if (batch.length) {
      const data = await postGraphQL(GQL_BY_MAL_QUERY, { ids: batch }, signal);
      const animes = data.filterAnimeByExternalSite || data.findAnimeByExternalSite || [];
      for (const a of animes) {
        if (!a) continue;
        const malId = resolveMalIdFromAnime(a);
        const fallbackJa = malId ? entry.titleByMalId.get(malId) : null;
        if (a.id != null) state.nameMap.set(a.id, pickAnimeJa(a) || fallbackJa || getAnimeRomaji(a));
        const themes = extractThemes(a, state.cfg, fallbackJa);
        if (themes.length) {
          shuffle(themes);
          const picked = themes[0];
          if (malId) picked.malId = malId;
          candidates.push(picked);
        }
      }
    }
  }

  // Fallback for brand-new seasonal Bangumi works not yet indexed in bangumi-data
  if (candidates.length < 6 && entry.unmapped.length > 0 && entry.unmappedCursor < entry.unmapped.length) {
    const slice = entry.unmapped.slice(entry.unmappedCursor, entry.unmappedCursor + 10);
    entry.unmappedCursor += slice.length;
    const hits = await searchUnmappedByTitle(slice, signal);
    for (const h of hits) {
      const a = h.anime;
      if (a.id != null) state.nameMap.set(a.id, pickAnimeJa(a) || h.fallbackJa || getAnimeRomaji(a));
      const themes = extractThemes(a, state.cfg, h.fallbackJa);
      if (themes.length) {
        shuffle(themes);
        candidates.push(themes[0]);
      }
    }
  }

  // Enqueue every valid fresh anime from this batch (never throw away 70% of the fetched batch!)
  return enqueueCandidates(state, candidates, pinnedIds, allowRecentFallback, 24);
}

export async function fetchPopularAnimeDistractors(state, signal) {
  const source = state.cfg.rankingSource === "annict" ? "annict" : "bangumi";
  const fetchKey = `${source}:${state.cfg.from}-${state.cfg.to}`;
  if (globalDistractorsFetchedKey === fetchKey) return 0;
  globalDistractorsFetchedKey = fetchKey;

  const list = await fetchWorkerRankings({
    source,
    pool: "popular_top500",
    from: state.cfg.from,
    to: state.cfg.to,
    limit: 320,
  }, signal);
  let added = 0;
  for (const it of list) {
    const disp = it.titleJa || it.title;
    if (!disp || !it.key) continue;
    if (!state.nameMap.has(it.key)) {
      state.nameMap.set(it.key, disp);
      added++;
    }
  }
  return added;
}
