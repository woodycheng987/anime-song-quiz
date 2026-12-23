/* =========================================================================
 * AniList GraphQL + AnimeThemes External Lookup Engine (Solo Mode)
 * Powers All-Time Popular, Top Rated, Seasonal Popular, and Year-Range Popular.
 * ========================================================================= */

import {
  shuffle,
  pickAnimeJa,
  getAnimeRomaji,
  extractThemes,
  postGraphQL,
  enqueueCandidates,
} from "./animethemes.js";

const ANILIST_ENDPOINT = "https://graphql.anilist.co";
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uff66-\uff9d]/;

const ANILIST_PAGE_QUERY = `
query ($page: Int!, $perPage: Int!, $sort: [MediaSort], $season: MediaSeason, $seasonYear: Int, $startGte: FuzzyDateInt, $startLte: FuzzyDateInt, $popGte: Int) {
  Page(page: $page, perPage: $perPage) {
    media(
      type: ANIME
      sort: $sort
      season: $season
      seasonYear: $seasonYear
      startDate_greater: $startGte
      startDate_lesser: $startLte
      popularity_greater: $popGte
      isAdult: false
    ) {
      id
      title { native romaji english }
    }
  }
}
`;

const GQL_BY_ANILIST_QUERY = `
query ($ids: [Int!]) {
  findAnimeByExternalSite(site: ANILIST, id: $ids) {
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
`;

const poolCache = new Map(); // poolKey -> { ids: number[], cursor: number, items: [] }

export function resetPopularPoolCache() {
  poolCache.clear();
}

function getRecentSeasons(date = new Date()) {
  const y = date.getFullYear();
  const m = date.getMonth() + 1;
  const order = ["WINTER", "SPRING", "SUMMER", "FALL"];
  const idx = m <= 3 ? 0 : (m <= 6 ? 1 : (m <= 9 ? 2 : 3));
  const cur = { year: y, season: order[idx] };
  const prev = { year: idx === 0 ? y - 1 : y, season: order[(idx + 3) % 4] };
  const prev2 = { year: idx <= 1 ? y - 1 : y, season: order[(idx + 2) % 4] };
  return [cur, prev, prev2];
}

function pickDisplay(m) {
  if (!m || !m.title) return null;
  if (m.title.native && CJK.test(m.title.native)) return m.title.native;
  return m.title.romaji || m.title.english || m.title.native || null;
}

async function fetchAniListPage(variables, signal) {
  const res = await fetch(ANILIST_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ query: ANILIST_PAGE_QUERY, variables }),
    signal,
  });
  if (!res.ok) throw new Error("AniList HTTP " + res.status);
  const json = await res.json();
  if (json.errors && json.errors.length) throw new Error(json.errors[0].message || "AniList 錯誤");
  return (json.data && json.data.Page && json.data.Page.media) || [];
}

async function ensurePoolIds(cfg, signal) {
  const key = `${cfg.animePool}:${cfg.animePool === "year_popular" ? `${cfg.from}-${cfg.to}` : "global"}`;
  if (poolCache.has(key)) return poolCache.get(key);

  const items = [];
  const seen = new Set();
  const addAll = list => {
    for (const m of list) {
      if (!m || !m.id || seen.has(m.id)) continue;
      seen.add(m.id);
      items.push(m);
    }
  };

  if (cfg.animePool === "seasonal") {
    const [cur, prev, prev2] = getRecentSeasons();
    const [r1, r2, r3] = await Promise.all([
      fetchAniListPage({ page: 1, perPage: 50, sort: ["POPULARITY_DESC"], season: cur.season, seasonYear: cur.year }, signal).catch(() => []),
      fetchAniListPage({ page: 1, perPage: 50, sort: ["POPULARITY_DESC"], season: prev.season, seasonYear: prev.year }, signal).catch(() => []),
      fetchAniListPage({ page: 1, perPage: 50, sort: ["POPULARITY_DESC"], season: prev2.season, seasonYear: prev2.year }, signal).catch(() => []),
    ]);
    addAll(r1);
    addAll(r2);
    addAll(r3);
  } else {
    let pages = 2;
    const baseVars = { perPage: 50, sort: ["POPULARITY_DESC"] };
    if (cfg.animePool === "popular_top100") pages = 2;
    else if (cfg.animePool === "popular_top300") pages = 6;
    else if (cfg.animePool === "popular_top500") pages = 10;
    else if (cfg.animePool === "top_rated") {
      pages = 5;
      baseVars.sort = ["SCORE_DESC"];
      baseVars.popGte = 15000;
    } else if (cfg.animePool === "year_popular") {
      pages = 6;
      baseVars.startGte = (cfg.from - 1) * 10000 + 1231;
      baseVars.startLte = (cfg.to + 1) * 10000 + 101;
    }
    const pageNums = shuffle(Array.from({ length: pages }, (_, i) => i + 1)).slice(0, Math.min(pages, 4));
    const lists = await Promise.all(
      pageNums.map(page => fetchAniListPage({ ...baseVars, page }, signal).catch(() => []))
    );
    for (const l of lists) addAll(l);
  }

  const ids = shuffle(items.map(m => m.id));
  const entry = { ids, cursor: 0, items };
  poolCache.set(key, entry);
  return entry;
}

export async function fillPoolPopularAnime(state, pinnedIds, signal, allowRecentFallback = false) {
  const entry = await ensurePoolIds(state.cfg, signal);
  if (!entry.ids.length) return 0;

  for (const m of entry.items) {
    const disp = pickDisplay(m);
    if (disp && !state.nameMap.has(`al_${m.id}`)) {
      state.nameMap.set(`al_${m.id}`, disp);
    }
  }

  if (entry.cursor >= entry.ids.length) {
    shuffle(entry.ids);
    entry.cursor = 0;
  }

  const batch = entry.ids.slice(entry.cursor, entry.cursor + 35);
  entry.cursor += batch.length;
  if (!batch.length) return 0;

  const data = await postGraphQL(GQL_BY_ANILIST_QUERY, { ids: batch }, signal);
  const animes = data.findAnimeByExternalSite || [];
  const candidates = [];
  for (const a of animes) {
    if (!a) continue;
    if (a.id != null) state.nameMap.set(a.id, pickAnimeJa(a) || getAnimeRomaji(a));
    const themes = extractThemes(a, state.cfg);
    if (themes.length) {
      shuffle(themes);
      candidates.push(themes[0]);
    }
  }

  return enqueueCandidates(state, candidates, pinnedIds, allowRecentFallback, 10);
}

export async function fetchPopularAnimeDistractors(state, signal) {
  const page = 2 + Math.floor(Math.random() * 8);
  const list = await fetchAniListPage({ page, perPage: 50, sort: ["POPULARITY_DESC"] }, signal);
  let added = 0;
  for (const m of list) {
    const disp = pickDisplay(m);
    if (!disp) continue;
    const key = `al_${m.id}`;
    if (!state.nameMap.has(key)) {
      state.nameMap.set(key, disp);
      added++;
    }
  }
  return added;
}
