/**
 * East-Asian & Japanese Anime Ranking Provider (Bangumi + Annict)
 *
 * Replaces Western-skewed AniList rankings with:
 * 1. Bangumi (api.bgm.tv) — Asia / Taiwan-Japan core otaku heat & score rankings,
 *    mapped to MAL IDs via cached bangumi-data (100% hit on classic/top works)
 *    with Japanese title fallback for brand-new seasonal entries.
 * 2. Annict (api.annict.com) — Native Japanese anime tracker watchers_count
 *    rankings (requires Worker secret env.ANNICT_TOKEN), returning mal_anime_id
 *    directly for 1-hop AnimeThemes lookup.
 */

const BANGUMI_SEARCH_API = "https://api.bgm.tv/v0/search/subjects";
const BANGUMI_DATA_CDN = "https://cdn.jsdelivr.net/npm/bangumi-data@0.3/dist/data.json";
const ANNICT_WORKS_API = "https://api.annict.com/v1/works";
const UPSTREAM_UA = "tanime-anime-quiz/2.0 (https://github.com/woodycheng987/anime-song-quiz)";

const BGM_MAP_TTL_MS = 12 * 60 * 60 * 1000;
const RANKING_CACHE_TTL_MS = 25 * 60 * 1000;

let bgmToMalCache = null; // { map: Map<string, number>, expiresAt: number }
const rankingCache = new Map(); // cacheKey -> { items: [], expiresAt: number }

function parseYear(dateStr) {
  const m = String(dateStr || "").match(/^(\d{4})/);
  if (!m) return null;
  const y = parseInt(m[1], 10);
  return y >= 1950 && y <= 2040 ? y : null;
}

function getRecentAnnictSeasons(date = new Date()) {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + 1;
  const order = ["winter", "spring", "summer", "autumn"];
  const idx = m <= 3 ? 0 : (m <= 6 ? 1 : (m <= 9 ? 2 : 3));
  const mk = (offset) => {
    let si = idx - offset;
    let yr = y;
    while (si < 0) {
      si += 4;
      yr -= 1;
    }
    return `${yr}-${order[si]}`;
  };
  return [mk(0), mk(1), mk(2)];
}

function getSeasonalStartDate(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 7, 1));
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}-01`;
}

export async function getBangumiToMalMap(fetchImpl = fetch) {
  const now = Date.now();
  if (bgmToMalCache && bgmToMalCache.expiresAt > now) {
    return bgmToMalCache.map;
  }

  const map = new Map();
  try {
    const res = await fetchImpl(BANGUMI_DATA_CDN, {
      headers: { "User-Agent": UPSTREAM_UA, Accept: "application/json" },
    });
    if (res.ok) {
      const json = await res.json();
      for (const item of (Array.isArray(json && json.items) ? json.items : [])) {
        const sites = Array.isArray(item && item.sites) ? item.sites : [];
        const bgm = sites.find(s => s && s.site === "bangumi" && s.id);
        const mal = sites.find(s => s && s.site === "mal" && s.id && /^\d+$/.test(String(s.id)));
        if (bgm && mal) {
          map.set(String(bgm.id), Number(mal.id));
        }
      }
    }
  } catch (_) {
    if (bgmToMalCache && bgmToMalCache.map) return bgmToMalCache.map;
  }

  if (map.size > 0) {
    bgmToMalCache = { map, expiresAt: now + BGM_MAP_TTL_MS };
  }
  return map;
}

async function fetchBangumiPage({ sort, filter, offset = 0, limit = 20 }, fetchImpl = fetch) {
  const url = `${BANGUMI_SEARCH_API}?limit=${limit}&offset=${offset}`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": UPSTREAM_UA,
    },
    body: JSON.stringify({ sort, filter }),
  });
  if (!res.ok) throw new Error(`Bangumi HTTP ${res.status}`);
  const json = await res.json();
  return Array.isArray(json && json.data) ? json.data : [];
}

function normalizeBangumiItem(it, bgmToMal) {
  if (!it || it.id == null) return null;
  const titleJa = String(it.name || "").trim();
  const titleCn = String(it.name_cn || "").trim();
  const title = titleJa || titleCn;
  if (!title) return null;
  const malId = bgmToMal.get(String(it.id)) || null;
  return {
    key: `bgm_${it.id}`,
    bgmId: Number(it.id),
    malId,
    title,
    titleJa: titleJa || title,
    year: parseYear(it.date),
  };
}

export async function fetchBangumiRankings({
  pool = "popular_top300",
  from = 2010,
  to = new Date().getUTCFullYear(),
  maxItems = 120,
  fetchImpl = fetch,
} = {}) {
  const bgmToMal = await getBangumiToMalMap(fetchImpl);
  let sort = "heat";
  const filter = { type: [2], tag: ["日本"] };
  let totalWindow = 100;

  if (pool === "popular_top100") {
    totalWindow = 100;
  } else if (pool === "popular_top300") {
    totalWindow = 300;
  } else if (pool === "popular_top500") {
    totalWindow = 500;
  } else if (pool === "top_rated") {
    sort = "rank";
    filter.rank = [">0"];
    totalWindow = 240;
  } else if (pool === "year_popular") {
    filter.air_date = [`>=${from}-01-01`, `<=${to}-12-31`];
    totalWindow = 260;
  } else if (pool === "seasonal") {
    filter.air_date = [`>=${getSeasonalStartDate()}`];
    totalWindow = 120;
  }

  // Bangumi caps search limit at 20 per page. Fetch up to 15 balanced pages (~300 works)
  const pageCount = Math.max(1, Math.ceil(totalWindow / 20));
  const desiredPages = Math.min(pageCount, Math.max(3, Math.min(15, Math.ceil(maxItems / 20))));
  const offsets = [];
  if (desiredPages >= pageCount) {
    for (let p = 0; p < pageCount; p++) offsets.push(p * 20);
  } else {
    // Always include top page + evenly stratified pages across the target window
    const step = (pageCount - 1) / Math.max(1, desiredPages - 1);
    const seenOff = new Set();
    for (let i = 0; i < desiredPages; i++) {
      const off = Math.round(i * step) * 20;
      if (!seenOff.has(off)) {
        seenOff.add(off);
        offsets.push(off);
      }
    }
  }

  const seen = new Set();
  const items = [];
  // Run in waves of 5 to stay polite to api.bgm.tv while staying fast
  for (let i = 0; i < offsets.length; i += 5) {
    const wave = offsets.slice(i, i + 5);
    const results = await Promise.all(
      wave.map(offset => fetchBangumiPage({ sort, filter, offset, limit: 20 }, fetchImpl).catch(() => []))
    );
    for (const list of results) {
      for (const raw of list) {
        const norm = normalizeBangumiItem(raw, bgmToMal);
        if (!norm || seen.has(norm.key)) continue;
        seen.add(norm.key);
        items.push(norm);
      }
    }
  }
  return items;
}

async function fetchAnnictWorksPage(params, token, fetchImpl = fetch) {
  const qs = new URLSearchParams({
    fields: "id,title,season_name,mal_anime_id,watchers_count,reviews_count",
    per_page: "50",
    ...params,
  });
  const res = await fetchImpl(`${ANNICT_WORKS_API}?${qs.toString()}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "User-Agent": UPSTREAM_UA,
    },
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error("Annict API Token 無效或已過期，請重新檢查 ANNICT_TOKEN 設定");
  }
  if (!res.ok) throw new Error(`Annict HTTP ${res.status}`);
  const json = await res.json();
  return Array.isArray(json && json.works) ? json.works : [];
}

function normalizeAnnictWork(w) {
  if (!w || w.id == null) return null;
  const title = String(w.title || "").trim();
  if (!title) return null;
  const malRaw = String(w.mal_anime_id || "").trim();
  const malId = /^\d+$/.test(malRaw) ? Number(malRaw) : null;
  return {
    key: `annict_${w.id}`,
    annictId: Number(w.id),
    malId,
    title,
    titleJa: title,
    year: parseYear(w.season_name),
    watchersCount: Number(w.watchers_count) || 0,
    reviewsCount: Number(w.reviews_count) || 0,
  };
}

export async function fetchAnnictRankings({
  pool = "popular_top300",
  from = 2010,
  to = new Date().getUTCFullYear(),
  maxItems = 150,
  token = "",
  fetchImpl = fetch,
} = {}) {
  const cleanToken = String(token || "").trim();
  if (!cleanToken) {
    const err = new Error("Annict 日本榜尚未設定伺服器金鑰（ANNICT_TOKEN），請先改用 Bangumi 榜或完成 Annict Token 設定。");
    err.code = "ANNICT_NOT_CONFIGURED";
    throw err;
  }

  const seen = new Set();
  const rawItems = [];
  const pushAll = list => {
    for (const w of (list || [])) {
      const norm = normalizeAnnictWork(w);
      if (!norm || seen.has(norm.key)) continue;
      seen.add(norm.key);
      rawItems.push(norm);
    }
  };

  if (pool === "seasonal") {
    const seasons = getRecentAnnictSeasons();
    const results = await Promise.all(
      seasons.map(sn =>
        fetchAnnictWorksPage({ filter_season: sn, sort_watchers_count: "desc", page: "1" }, cleanToken, fetchImpl)
          .catch(() => [])
      )
    );
    for (const l of results) pushAll(l);
  } else if (pool === "year_popular") {
    const lo = Math.max(1963, Math.min(from, to));
    const hi = Math.min(new Date().getUTCFullYear() + 1, Math.max(from, to));
    const allYears = [];
    for (let y = hi; y >= lo; y--) allYears.push(y);
    // Sample up to 6 evenly spread years from the range so we cover the full span cleanly
    const chosenYears = [];
    if (allYears.length <= 6) {
      chosenYears.push(...allYears);
    } else {
      const step = (allYears.length - 1) / 5;
      for (let i = 0; i < 6; i++) {
        const yr = allYears[Math.round(i * step)];
        if (!chosenYears.includes(yr)) chosenYears.push(yr);
      }
    }
    const results = await Promise.all(
      chosenYears.map(yr =>
        fetchAnnictWorksPage({ filter_season: `${yr}-all`, sort_watchers_count: "desc", page: "1" }, cleanToken, fetchImpl)
          .catch(() => [])
      )
    );
    for (const l of results) pushAll(l);
    rawItems.sort((a, b) => b.watchersCount - a.watchersCount);
  } else {
    let pageCount = 6;
    if (pool === "popular_top100") pageCount = 2;
    else if (pool === "popular_top300") pageCount = 6;
    else if (pool === "popular_top500") pageCount = 10;
    else if (pool === "top_rated") pageCount = 6;

    const desiredPages = Math.min(pageCount, Math.max(2, Math.min(8, Math.ceil(maxItems / 50))));
    const pages = [];
    if (desiredPages >= pageCount) {
      for (let p = 1; p <= pageCount; p++) pages.push(p);
    } else {
      const step = (pageCount - 1) / Math.max(1, desiredPages - 1);
      for (let i = 0; i < desiredPages; i++) {
        const p = 1 + Math.round(i * step);
        if (!pages.includes(p)) pages.push(p);
      }
    }

    const results = await Promise.all(
      pages.map(p =>
        fetchAnnictWorksPage({ sort_watchers_count: "desc", page: String(p) }, cleanToken, fetchImpl)
          .catch(() => [])
      )
    );
    for (const l of results) pushAll(l);

    if (pool === "top_rated") {
      // Surface critically beloved Japanese fan favorites by review-to-watcher engagement among popular works
      rawItems.sort((a, b) => {
        const scoreA = (a.reviewsCount + 5) / Math.sqrt(Math.max(100, a.watchersCount));
        const scoreB = (b.reviewsCount + 5) / Math.sqrt(Math.max(100, b.watchersCount));
        return scoreB - scoreA;
      });
    }
  }

  return rawItems.map(({ watchersCount, reviewsCount, ...rest }) => rest);
}

export async function fetchRankingPool({
  source = "bangumi",
  pool = "popular_top300",
  from = 2010,
  to = new Date().getUTCFullYear(),
  maxItems = 150,
  env = {},
  fetchImpl = fetch,
} = {}) {
  const cleanSource = source === "annict" ? "annict" : "bangumi";
  const cacheKey = `${cleanSource}:${pool}:${pool === "year_popular" ? `${from}-${to}` : "global"}:${maxItems}`;
  const hit = rankingCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.items;
  }

  const items = cleanSource === "annict"
    ? await fetchAnnictRankings({ pool, from, to, maxItems, token: env && env.ANNICT_TOKEN, fetchImpl })
    : await fetchBangumiRankings({ pool, from, to, maxItems, fetchImpl });

  if (items.length > 0) {
    if (rankingCache.size > 60) rankingCache.clear();
    rankingCache.set(cacheKey, { items, expiresAt: Date.now() + RANKING_CACHE_TTL_MS });
  }
  return items;
}

export async function fetchRankingDistractors({
  source = "bangumi",
  env = {},
  fetchImpl = fetch,
} = {}) {
  const cleanSource = source === "annict" ? "annict" : "bangumi";
  try {
    return await fetchRankingPool({
      source: cleanSource,
      pool: "popular_top500",
      maxItems: 300,
      env,
      fetchImpl,
    });
  } catch (_) {
    return [];
  }
}
