/**
 * Worker-Side Authoritative Quiz Fetcher
 * Fetches and normalizes match decks from AnimeThemes GraphQL, Bangumi & Annict
 * East-Asian / Japanese anime rankings (mapped directly via MAL ID + JA search),
 * and VocaDB (Hot / Recent / Classic / Wide / Deep) up to 50 rounds.
 *
 * Zero-Repeat Choice Guarantee:
 * - No round's correct answer appears as a distractor in any other round.
 * - Distractor options are never reused across rounds (unless an ultra-narrow
 *   filter literally exhausts all available works in the upstream DB).
 */

import {
  CHOICES_BY_DIFF,
  planMixModeSequence,
  secureRandomFloat,
  secureRandomToken,
} from "./protocol.js";
import { fetchRankingPool, fetchRankingDistractors } from "./rankings.js";
import { fetchVgmQuestions } from "./vgm.js";

const GQL_ENDPOINT = "https://graphql.animethemes.moe/";
const VOCADB_SONGS_API = "https://vocadb.net/api/songs";
const UPSTREAM_UA = "tanime-mp-worker/2.0 (+https://woodycheng987.github.io/anime-song-quiz/)";

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uff66-\uff9d]/;
const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const VOCA_NON_VOCAL_RE = /instrumental|off\s*-?\s*vocal|karaoke|カラオケ|オフボーカル|インスト/i;
const VOCA_MIN_YEAR = 2004;
const VOCA_POOL_WINDOW = { hot: 500, recent_hot: 400, classic_hot: 350, wide: 3000, deep: 15000 };

const ANIME_FIELDS_FRAGMENT = `
  id
  year
  title { romaji native english }
  synonyms { text language }
  imagesV2 { facet link }
`;

const THEME_FIELDS_FRAGMENT = `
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
`;

const GQL_SHUFFLE_QUERY = `
query ($first: Int!, $input: ThemeShuffleInput) {
  themeShuffle(first: $first, input: $input) {
    ${THEME_FIELDS_FRAGMENT}
    anime { ${ANIME_FIELDS_FRAGMENT} }
  }
}
`;

const GQL_BY_MAL_QUERY = `
query ($ids: [Int!]) {
  filterAnimeByExternalSite(site: MAL, id: $ids) {
    ${ANIME_FIELDS_FRAGMENT}
    resourcesV2 { site externalId }
    themes { ${THEME_FIELDS_FRAGMENT} }
  }
}
`;

const GQL_DISTRACTOR_QUERY = `
query ($first: Int!, $input: ThemeShuffleInput) {
  themeShuffle(first: $first, input: $input) {
    anime {
      id
      title { romaji native english }
      synonyms { text language }
    }
  }
}
`;

const GQL_CONNECTION_QUERY = `
query ($year: Int!, $first: Int!) {
  animeConnection(filter: { year: $year }, pagination: { first: $first }, sort: [RANDOM]) {
    nodes {
      ${ANIME_FIELDS_FRAGMENT}
      themes { ${THEME_FIELDS_FRAGMENT} }
    }
  }
}
`;

function safeHttps(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const u = new URL(raw);
    return (u.protocol === "https:" || u.protocol === "http:") ? u.href : null;
  } catch (_) {
    return null;
  }
}

function normLabel(raw) {
  return String(raw || "").trim().toLowerCase();
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(secureRandomFloat() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function getRecentSeasons(date = new Date()) {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + 1;
  const order = ["WINTER", "SPRING", "SUMMER", "FALL"];
  const idx = m <= 3 ? 0 : (m <= 6 ? 1 : (m <= 9 ? 2 : 3));
  const cur = { year: y, season: order[idx] };
  const prevIdx = (idx + 3) % 4;
  const prev = { year: idx === 0 ? y - 1 : y, season: order[prevIdx] };
  const prev2Idx = (idx + 2) % 4;
  const prev2 = { year: idx <= 1 ? y - 1 : y, season: order[prev2Idx] };
  return [cur, prev, prev2];
}

function pickAnimeJa(anime) {
  if (!anime) return null;
  if (anime.title && anime.title.native && CJK.test(anime.title.native)) return anime.title.native;
  const syns = anime.synonyms || [];
  let s = syns.find(x => x && (x.language || "").toLowerCase() === "native" && x.text && CJK.test(x.text));
  if (s) return s.text;
  s = syns.find(x => x && x.text && CJK.test(x.text));
  if (s) return s.text;
  const baseName = (anime.title && anime.title.romaji) || "";
  if (CJK.test(baseName)) return baseName;
  return null;
}

function getAnimeRomaji(anime) {
  if (!anime || !anime.title) return "（無標題）";
  return anime.title.romaji || anime.title.english || anime.title.native || "（無標題）";
}

function resolveMalIdFromAnime(anime) {
  const nodes = (anime && Array.isArray(anime.resourcesV2) && anime.resourcesV2)
    || (anime && anime.resources && anime.resources.nodes)
    || [];
  const malNode = nodes.find(r => r && r.site === "MAL" && r.externalId != null);
  return malNode ? Number(malNode.externalId) : null;
}

function rankVideos(entries, ncOnly = false) {
  const seen = new Set();
  const candidates = [];
  for (const en of (entries || [])) {
    if (!en) continue;
    const vids = (en.videos && en.videos.nodes) || [];
    for (const vid of vids) {
      if (!vid) continue;
      const link = safeHttps(vid.link);
      if (!link || seen.has(link)) continue;
      if (ncOnly && !vid.nc) continue;
      seen.add(link);

      let score = 0;
      if (vid.nc) score += 100;
      if (!vid.subbed && !vid.lyrics) score += 40;
      if (!en.nsfw) score += 30;
      if (!en.spoiler) score += 15;
      if (vid.resolution === 720) score += 12;
      else if (vid.resolution === 480) score += 8;
      else if (vid.resolution === 1080) score += 6;
      else score += 2;

      candidates.push({ url: link, nc: Boolean(vid.nc), score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

function extractAnimeTheme(th, anime, mode, settings, fallbackDisplayJa = null) {
  if (!th || !anime) return null;
  if (settings.opOnly && th.type !== "OP") return null;

  const entries = th.entries || th.animethemeentries || [];
  let audioUrl = null;
  for (const en of entries) {
    const vids = (en && en.videos && en.videos.nodes) || [];
    for (const vid of vids) {
      const link = safeHttps(vid && vid.audio && vid.audio.link);
      if (link) {
        audioUrl = link;
        break;
      }
    }
    if (audioUrl) break;
  }

  const rankedVideos = rankVideos(entries, mode === "video" && settings.ncOnly);
  const bestVid = rankedVideos.length ? rankedVideos[0] : null;
  if (mode === "video" && !bestVid) return null;
  if (mode === "audio" && !audioUrl) return null;

  const imgNodes = (Array.isArray(anime.imagesV2) && anime.imagesV2)
    || (anime.images && anime.images.nodes)
    || [];
  const coverObj = imgNodes.find(im => im && /large_cover|cover/i.test(im.facet || "")) || imgNodes[0];
  const cover = coverObj ? safeHttps(coverObj.link) : null;

  const animeDisplay = pickAnimeJa(anime) || fallbackDisplayJa || getAnimeRomaji(anime);
  const animeRomaji = getAnimeRomaji(anime);
  const song = th.song || {};
  const songTitle = (song.title && (song.title.native || song.title.romaji)) || "（無資料）";

  const rawStaff = Array.isArray(song.staff) ? song.staff : (song.performances || []);
  const perfOnly = rawStaff.filter(p => p && String(p.role || "").toLowerCase() === "performance");
  const sortedStaff = (perfOnly.length ? perfOnly : rawStaff)
    .slice()
    .sort((a, b) => (Number(a && a.relevance) || 99) - (Number(b && b.relevance) || 99));
  const artistList = [];
  for (const p of sortedStaff) {
    if (!p) continue;
    const aName = p.artist && p.artist.name;
    const resolved = (aName && typeof aName === "object")
      ? (aName.native || p.alias || aName.main || null)
      : (p.alias || null);
    if (resolved && !artistList.includes(resolved)) artistList.push(resolved);
  }

  return {
    id: `th${th.id}`,
    mode,
    correctId: String(anime.id),
    animeDisplay,
    animeRomaji,
    year: anime.year || null,
    type: th.type + (th.sequence ? ` ${th.sequence}` : ""),
    songTitle,
    artists: artistList.length ? artistList.join(" × ") : "（無資料）",
    cover,
    mediaUrl: mode === "video" ? bestVid.url : audioUrl,
    mediaToken: secureRandomToken(16),
    videoNc: bestVid ? bestVid.nc : false,
    startRatio: Math.round(secureRandomFloat() * 1000) / 1000,
  };
}

async function postGraphQL(endpoint, query, variables, fetchImpl = fetch) {
  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "User-Agent": UPSTREAM_UA,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors && json.errors.length) {
    throw new Error(json.errors[0].message || "GraphQL 錯誤");
  }
  return json.data || {};
}

async function searchAnimeThemesByTitles(entries, fetchImpl = fetch) {
  const slice = (entries || []).filter(e => e && e.titleJa).slice(0, 12);
  if (!slice.length) return [];
  const fields = slice.map((e, i) =>
    `q${i}: search(search: ${JSON.stringify(e.titleJa)}, first: 2, page: 1) { anime { data { ${ANIME_FIELDS_FRAGMENT} themes { ${THEME_FIELDS_FRAGMENT} } } } }`
  ).join("\n");
  const data = await postGraphQL(GQL_ENDPOINT, `query {\n${fields}\n}`, {}, fetchImpl).catch(() => ({}));
  const out = [];
  for (let i = 0; i < slice.length; i++) {
    const hits = (data[`q${i}`] && data[`q${i}`].anime && data[`q${i}`].anime.data) || [];
    if (!hits.length) continue;
    const exact = hits.find(a => a && a.title && a.title.native === slice[i].titleJa) || hits[0];
    if (exact) out.push({ anime: exact, fallbackTitle: slice[i].titleJa });
  }
  return out;
}

/**
 * Assigns non-repeating choices across an entire list of rounds.
 */
export function assignUniqueChoices(items, nameMap, choiceCount) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const needPerRound = Math.max(1, (choiceCount || 4) - 1);

  const answerIds = new Set(items.map(q => String(q.correctId)));
  const answerLabels = new Set(items.map(q => normLabel(q.animeDisplay)).filter(Boolean));

  const seenDistLabels = new Set(answerLabels);
  const pureDistractors = [];
  for (const [id, label] of nameMap.entries()) {
    const sid = String(id);
    const norm = normLabel(label);
    if (!norm || answerIds.has(sid) || seenDistLabels.has(norm)) continue;
    seenDistLabels.add(norm);
    pureDistractors.push({ id: sid, label: String(label), norm });
  }
  shuffle(pureDistractors);

  let cursor = 0;
  const fallbackUseCounts = new Map();

  return items.map(item => {
    const roundUsedIds = new Set([String(item.correctId)]);
    const roundUsedLabels = new Set([normLabel(item.animeDisplay)]);
    const picks = [];

    while (picks.length < needPerRound && cursor < pureDistractors.length) {
      const cand = pureDistractors[cursor++];
      if (roundUsedIds.has(cand.id) || roundUsedLabels.has(cand.norm)) continue;
      roundUsedIds.add(cand.id);
      roundUsedLabels.add(cand.norm);
      picks.push({ id: cand.id, label: cand.label });
    }

    if (picks.length < needPerRound && pureDistractors.length > 0) {
      const sorted = [...pureDistractors].sort(
        (a, b) => (fallbackUseCounts.get(a.id) || 0) - (fallbackUseCounts.get(b.id) || 0)
      );
      for (const cand of sorted) {
        if (picks.length >= needPerRound) break;
        if (roundUsedIds.has(cand.id) || roundUsedLabels.has(cand.norm)) continue;
        roundUsedIds.add(cand.id);
        roundUsedLabels.add(cand.norm);
        fallbackUseCounts.set(cand.id, (fallbackUseCounts.get(cand.id) || 0) + 1);
        picks.push({ id: cand.id, label: cand.label });
      }
    }

    if (picks.length < needPerRound) {
      const allOthers = shuffle([...nameMap.entries()]);
      for (const [id, label] of allOthers) {
        if (picks.length >= needPerRound) break;
        const sid = String(id);
        const norm = normLabel(label);
        if (!norm || roundUsedIds.has(sid) || roundUsedLabels.has(norm)) continue;
        roundUsedIds.add(sid);
        roundUsedLabels.add(norm);
        picks.push({ id: sid, label: String(label) });
      }
    }

    return {
      ...item,
      choices: shuffle([{ id: String(item.correctId), label: item.animeDisplay }, ...picks]),
    };
  });
}

function countPureDistractors(items, nameMap) {
  const answerIds = new Set(items.map(q => String(q.correctId)));
  const seenLabels = new Set(items.map(q => normLabel(q.animeDisplay)).filter(Boolean));
  let count = 0;
  for (const [id, label] of nameMap.entries()) {
    const norm = normLabel(label);
    if (!norm || answerIds.has(String(id)) || seenLabels.has(norm)) continue;
    seenLabels.add(norm);
    count++;
  }
  return count;
}

async function harvestAnimeDistractors(items, nameMap, choiceCount, settings, fetchImpl = fetch, env = {}) {
  const target = items.length * Math.max(1, choiceCount - 1);
  let avail = countPureDistractors(items, nameMap);
  if (avail >= target) return;

  // If using a Bangumi or Annict ranking pool, pull distractors from the SAME Asian/JP ranking source!
  if (settings.animePool && settings.animePool !== "random") {
    const extra = await fetchRankingDistractors({
      source: settings.rankingSource || "bangumi",
      env,
      fetchImpl,
    });
    for (const m of extra) {
      if (m && m.titleJa && !nameMap.has(m.key)) {
        nameMap.set(m.key, m.titleJa);
      }
    }
    avail = countPureDistractors(items, nameMap);
    if (avail >= target) return;
  }

  const maxWaves = Math.min(4, Math.ceil((target - avail) / 110) + 1);
  for (let w = 0; w < maxWaves && avail < target; w++) {
    const reqs = avail + 75 < target ? 2 : 1;
    const results = await Promise.all(
      Array.from({ length: reqs }, () =>
        postGraphQL(GQL_ENDPOINT, GQL_DISTRACTOR_QUERY, {
          first: 100,
          input: { yearGte: settings.from, yearLte: settings.to },
        }, fetchImpl).catch(() => ({}))
      )
    );
    let added = 0;
    for (const data of results) {
      for (const th of (data.themeShuffle || data.animethemeShuffle || [])) {
        const a = th && th.anime;
        if (!a || a.id == null) continue;
        const sid = String(a.id);
        if (!nameMap.has(sid)) {
          nameMap.set(sid, pickAnimeJa(a) || getAnimeRomaji(a));
          added++;
        }
      }
    }
    avail = countPureDistractors(items, nameMap);
    if (added < 5) break;
  }
}

async function collectPopularAnimeItems(mode, neededCount, settings, seenIds, sharedUsedAnimeIds, nameMap, fetchImpl = fetch, env = {}) {
  const ranked = await fetchRankingPool({
    source: settings.rankingSource || "bangumi",
    pool: settings.animePool,
    from: settings.from,
    to: settings.to,
    maxItems: Math.max(120, neededCount * 4),
    env,
    fetchImpl,
  });
  if (!ranked.length) return [];

  const titleByMalId = new Map();
  const withMal = [];
  const withoutMal = [];
  for (const r of ranked) {
    if (r.titleJa) nameMap.set(r.key, r.titleJa);
    if (r.malId) {
      titleByMalId.set(r.malId, r.titleJa || r.title);
      withMal.push(r.malId);
    } else if (r.titleJa) {
      withoutMal.push(r);
    }
  }

  const malIds = shuffle([...new Set(withMal)]);
  const collected = [];

  const absorbAnime = (a, fallbackJa = null) => {
    if (!a || a.id == null) return;
    const disp = pickAnimeJa(a) || fallbackJa || getAnimeRomaji(a);
    nameMap.set(String(a.id), disp);
    if (collected.length >= neededCount) return;
    if (sharedUsedAnimeIds.has(String(a.id))) return;

    const themes = shuffle([...(a.themes || a.animethemes || [])]);
    for (const th of themes) {
      const item = extractAnimeTheme(th, a, mode, settings, fallbackJa);
      if (!item || seenIds.has(item.id)) continue;
      sharedUsedAnimeIds.add(item.correctId);
      seenIds.add(item.id);
      collected.push(item);
      break; // max 1 theme per anime across the match!
    }
  };

  for (let offset = 0; offset < malIds.length && collected.length < neededCount; offset += 50) {
    const batch = malIds.slice(offset, offset + 50);
    const data = await postGraphQL(GQL_ENDPOINT, GQL_BY_MAL_QUERY, { ids: batch }, fetchImpl).catch(() => ({}));
    const animes = shuffle([...(data.filterAnimeByExternalSite || data.findAnimeByExternalSite || [])]);
    for (const a of animes) {
      const malId = resolveMalIdFromAnime(a);
      absorbAnime(a, malId ? titleByMalId.get(malId) : null);
    }
  }

  // Fallback for brand-new seasonal Bangumi works not yet indexed in bangumi-data
  if (collected.length < neededCount && withoutMal.length > 0) {
    shuffle(withoutMal);
    const extraHits = await searchAnimeThemesByTitles(withoutMal.slice(0, 12), fetchImpl);
    for (const hit of extraHits) {
      absorbAnime(hit.anime, hit.fallbackTitle);
    }
  }

  return collected;
}

async function collectAnimeItems(mode, neededCount, settings, seenIds, sharedUsedAnimeIds, nameMap, fetchImpl = fetch, env = {}) {
  const collected = [];

  // Use Bangumi / Annict -> MAL -> AnimeThemes pipeline whenever a popularity/seasonal pool is selected
  if (settings.animePool && settings.animePool !== "random") {
    try {
      const popItems = await collectPopularAnimeItems(mode, neededCount, settings, seenIds, sharedUsedAnimeIds, nameMap, fetchImpl, env);
      collected.push(...popItems);
      if (collected.length >= neededCount) return collected;
    } catch (err) {
      if (err && err.code === "ANNICT_NOT_CONFIGURED") throw err;
      // Gracefully fall back to AnimeThemes shuffle if upstream ranking API is temporarily unavailable
    }
  }

  // Fill remaining slots (or full deck when animePool === "random") via AnimeThemes shuffle
  const batchSize = Math.min(100, Math.max(40, (neededCount - collected.length) * 2));
  const maxBatches = Math.min(
    10,
    Math.max(4, Math.ceil((neededCount - collected.length) / 22) + (mode === "video" && settings.ncOnly ? 4 : 2))
  );

  for (let b = 0; b < maxBatches && collected.length < neededCount; b++) {
    let list = [];
    try {
      const input = { yearGte: settings.from, yearLte: settings.to };
      if (settings.opOnly) input.type = ["OP"];
      const data = await postGraphQL(GQL_ENDPOINT, GQL_SHUFFLE_QUERY, {
        first: batchSize,
        input,
      }, fetchImpl);
      list = data.themeShuffle || data.animethemeShuffle || [];
    } catch (_) {
      const span = Math.max(1, settings.to - settings.from + 1);
      const yr = settings.from + Math.floor(secureRandomFloat() * span);
      const data = await postGraphQL(GQL_ENDPOINT, GQL_CONNECTION_QUERY, { year: yr, first: 25 }, fetchImpl);
      const animes = (data.animeConnection && data.animeConnection.nodes) || [];
      for (const a of animes) {
        if (!a) continue;
        nameMap.set(String(a.id), pickAnimeJa(a) || getAnimeRomaji(a));
        for (const th of (a.themes || a.animethemes || [])) {
          list.push({ ...th, anime: a });
        }
      }
    }

    shuffle(list);
    let addedThisBatch = 0;
    for (const th of list) {
      const a = th && th.anime;
      if (!a) continue;
      const disp = pickAnimeJa(a) || getAnimeRomaji(a);
      if (a.id != null) nameMap.set(String(a.id), disp);
      if (collected.length >= neededCount) continue;

      const item = extractAnimeTheme(th, a, mode, settings);
      if (!item) continue;
      if (seenIds.has(item.id)) continue;
      if (sharedUsedAnimeIds.has(item.correctId)) continue;
      sharedUsedAnimeIds.add(item.correctId);
      seenIds.add(item.id);
      collected.push(item);
      addedThisBatch++;
    }
    if (addedThisBatch === 0 && b >= 2) break;
  }

  return collected;
}

async function fetchAnimeQuestions(mode, neededCount, settings, seenIds, fetchImpl = fetch, env = {}) {
  const choiceCount = CHOICES_BY_DIFF[settings.difficulty] || 4;
  const nameMap = new Map();
  const usedAnimeIds = new Set();
  const collected = await collectAnimeItems(mode, neededCount, settings, seenIds, usedAnimeIds, nameMap, fetchImpl, env);
  await harvestAnimeDistractors(collected, nameMap, choiceCount, settings, fetchImpl, env);
  return assignUniqueChoices(collected, nameMap, choiceCount);
}

function pickVocaYoutubeIds(song) {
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

function extractVocaSong(song) {
  if (!song || song.id == null || typeof song.name !== "string" || !song.name.trim()) return null;
  const ytIds = pickVocaYoutubeIds(song);
  if (!ytIds.length) return null;
  const name = song.name.trim();
  const defName = typeof song.defaultName === "string" ? song.defaultName.trim() : "";
  const [pPart, vPart] = String(song.artistString || "").split(/\s+feat\.\s+/i);
  const producers = vocaArtistNames(song, "Producer");
  const vocalists = vocaArtistNames(song, "Vocalist");
  const year = parseInt(String(song.publishDate || "").slice(0, 4), 10);
  const id = `vdb${song.id}`;
  return {
    id,
    mode: "vocaloid",
    correctId: id,
    animeDisplay: name,
    animeRomaji: defName && defName !== name ? defName : null,
    year: Number.isFinite(year) ? year : null,
    type: "VOCALOID",
    songTitle: producers.slice(0, 3).join(" × ") || (pPart || "").trim() || "（無資料）",
    artists: vocalists.slice(0, 3).join(" × ") || (vPart || "").trim() || "（無資料）",
    cover: null,
    ytIds,
    ytIdx: 0,
    vocadbUrl: `https://vocadb.net/S/${encodeURIComponent(song.id)}`,
    mediaUrl: null,
    mediaToken: null,
    videoNc: false,
    startRatio: 0,
  };
}

function buildVocaBaseParams(settings) {
  const pool = settings.vocaPool || "hot";
  let afterDate;
  let beforeDate;
  let sort = "RatingScore";

  if (pool === "recent_hot") {
    const now = new Date();
    const past = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);
    afterDate = past.toISOString().slice(0, 10);
    beforeDate = new Date(now.getTime() + 86400000).toISOString().slice(0, 10);
  } else {
    const from = Math.max(VOCA_MIN_YEAR, settings.from);
    const to = settings.to;
    if (to < from) return null;
    afterDate = `${from}-01-01`;
    beforeDate = `${to + 1}-01-01`;
    if (pool === "classic_hot") sort = "FavoritedTimes";
  }

  return {
    songTypes: "Original",
    onlyWithPvs: "true",
    pvServices: "Youtube",
    sort,
    lang: "Japanese",
    afterDate,
    beforeDate,
  };
}

async function fetchVocaloidQuestions(neededCount, settings, seenIds, fetchImpl = fetch) {
  const baseParams = buildVocaBaseParams(settings);
  if (!baseParams) return [];

  const choiceCount = CHOICES_BY_DIFF[settings.difficulty] || 4;
  const fetchVoca = async extra => {
    const p = new URLSearchParams(baseParams);
    for (const [k, v] of Object.entries(extra)) p.set(k, String(v));
    const res = await fetchImpl(`${VOCADB_SONGS_API}?${p.toString()}`, {
      headers: { "User-Agent": UPSTREAM_UA, Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`VocaDB HTTP ${res.status}`);
    return res.json();
  };

  const head = await fetchVoca({ maxResults: 1, getTotalCount: "true" });
  const total = Math.max(0, Number(head && head.totalCount) || 0);
  if (total === 0) return [];

  const windowSize = Math.min(total, VOCA_POOL_WINDOW[settings.vocaPool] || VOCA_POOL_WINDOW.hot);
  const nameMap = new Map();
  const collected = [];
  const usedOffsets = new Set();

  const pickOffset = (win, pageSize) => {
    const maxStart = Math.max(0, win - pageSize);
    if (maxStart === 0) return 0;
    for (let i = 0; i < 8; i++) {
      const start = Math.floor(secureRandomFloat() * (maxStart + 1));
      const bucket = Math.floor(start / Math.max(25, Math.floor(pageSize / 2)));
      if (!usedOffsets.has(bucket)) {
        usedOffsets.add(bucket);
        return start;
      }
    }
    return Math.floor(secureRandomFloat() * (maxStart + 1));
  };

  const maxFullBatches = Math.min(6, Math.max(3, Math.ceil(neededCount / 35) + 1));
  for (let b = 0; b < maxFullBatches && collected.length < neededCount; b++) {
    const start = pickOffset(windowSize, 100);
    const data = await fetchVoca({ start, maxResults: 100, fields: "PVs,Artists" });
    const items = shuffle([...(Array.isArray(data && data.items) ? data.items : [])]);
    for (const song of items) {
      const item = extractVocaSong(song);
      if (!item) continue;
      nameMap.set(item.correctId, item.animeDisplay);
      if (collected.length >= neededCount) continue;
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      collected.push(item);
    }
  }

  const targetDistractors = collected.length * Math.max(1, choiceCount - 1);
  let avail = countPureDistractors(collected, nameMap);
  if (avail < targetDistractors) {
    const distWindow = Math.min(total, Math.max(windowSize, targetDistractors + collected.length + 200));
    const pages = [];
    for (let s = 0; s < distWindow; s += 100) pages.push(s);
    shuffle(pages);
    const pagesNeeded = Math.min(pages.length, Math.min(6, Math.ceil((targetDistractors - avail) / 85) + 1));
    const batchPages = pages.slice(0, pagesNeeded);

    for (let i = 0; i < batchPages.length && avail < targetDistractors; i += 3) {
      const wave = batchPages.slice(i, i + 3);
      const results = await Promise.all(
        wave.map(start => fetchVoca({ start, maxResults: 100 }).catch(() => ({})))
      );
      for (const data of results) {
        for (const song of (Array.isArray(data && data.items) ? data.items : [])) {
          if (!song || song.id == null || typeof song.name !== "string" || !song.name.trim()) continue;
          const sid = `vdb${song.id}`;
          if (!nameMap.has(sid)) nameMap.set(sid, song.name.trim());
        }
      }
      avail = countPureDistractors(collected, nameMap);
    }
  }

  return assignUniqueChoices(collected, nameMap, choiceCount);
}

async function fetchVgmDeckQuestions(neededCount, settings, seenIds, fetchImpl = fetch) {
  const choiceCount = CHOICES_BY_DIFF[settings.difficulty] || 4;
  const { items, distractors } = await fetchVgmQuestions({
    pool: settings.vgmPool || "popular",
    count: neededCount,
    excludeGameIds: seenIds,
    fetchImpl,
  });

  const nameMap = new Map();
  for (const d of distractors) {
    if (d && d.id && d.label) nameMap.set(d.id, d.label);
  }
  const normalized = items.map(it => {
    seenIds.add(it.correctId);
    nameMap.set(it.correctId, it.animeDisplay);
    return {
      ...it,
      mediaToken: secureRandomToken(16),
      videoNc: false,
      startRatio: 0,
    };
  });
  return assignUniqueChoices(normalized, nameMap, choiceCount);
}

/**
 * Fetches full match deck (+ optional spare VOCALOID cards for embed fallback).
 */
export async function fetchMatchDeck(settings, fetchImpl = fetch, env = {}) {
  const seenIds = new Set();
  const rounds = settings.rounds || 10;

  if (settings.mode === "audio" || settings.mode === "video") {
    const deck = await fetchAnimeQuestions(settings.mode, rounds, settings, seenIds, fetchImpl, env);
    return { deck, vocaSpares: [] };
  }

  if (settings.mode === "vocaloid") {
    const all = await fetchVocaloidQuestions(rounds + 4, settings, seenIds, fetchImpl);
    return {
      deck: all.slice(0, rounds),
      vocaSpares: all.slice(rounds),
    };
  }

  if (settings.mode === "vgm") {
    const deck = await fetchVgmDeckQuestions(rounds, settings, seenIds, fetchImpl);
    return { deck, vocaSpares: [] };
  }

  const choiceCount = CHOICES_BY_DIFF[settings.difficulty] || 4;
  const seq = planMixModeSequence(rounds, settings.mixModes, secureRandomFloat);
  const counts = { audio: 0, video: 0, vocaloid: 0, vgm: 0 };
  for (const m of seq) counts[m] = (counts[m] || 0) + 1;

  const sharedAnimeNameMap = new Map();
  const sharedAnimeUsedIds = new Set();

  const animePromise = (async () => {
    const audioRaw = counts.audio > 0
      ? await collectAnimeItems("audio", counts.audio + 2, settings, seenIds, sharedAnimeUsedIds, sharedAnimeNameMap, fetchImpl, env).catch(err => {
        if (err && err.code === "ANNICT_NOT_CONFIGURED") throw err;
        return [];
      })
      : [];
    const videoRaw = counts.video > 0
      ? await collectAnimeItems("video", counts.video + 2, settings, seenIds, sharedAnimeUsedIds, sharedAnimeNameMap, fetchImpl, env).catch(err => {
        if (err && err.code === "ANNICT_NOT_CONFIGURED") throw err;
        return [];
      })
      : [];
    const combinedRaw = [...audioRaw, ...videoRaw];
    if (combinedRaw.length > 0) {
      await harvestAnimeDistractors(combinedRaw, sharedAnimeNameMap, choiceCount, settings, fetchImpl, env);
    }
    const combinedWithChoices = assignUniqueChoices(combinedRaw, sharedAnimeNameMap, choiceCount);
    return {
      audio: combinedWithChoices.filter(x => x.mode === "audio"),
      video: combinedWithChoices.filter(x => x.mode === "video"),
    };
  })();

  const vocaPromise = counts.vocaloid > 0
    ? fetchVocaloidQuestions(counts.vocaloid + 3, settings, seenIds, fetchImpl).catch(() => [])
    : Promise.resolve([]);

  const vgmPromise = counts.vgm > 0
    ? fetchVgmDeckQuestions(counts.vgm + 2, settings, seenIds, fetchImpl).catch(() => [])
    : Promise.resolve([]);

  const [animeBuckets, vocaAll, vgmAll] = await Promise.all([animePromise, vocaPromise, vgmPromise]);

  const buckets = {
    audio: [...animeBuckets.audio],
    video: [...animeBuckets.video],
    vocaloid: vocaAll.slice(0, counts.vocaloid),
    vgm: [...vgmAll],
  };
  const vocaSpares = vocaAll.slice(counts.vocaloid);

  const deck = [];
  for (const mode of seq) {
    let pick = buckets[mode] && buckets[mode].shift();
    if (!pick) {
      for (const alt of ["audio", "video", "vocaloid", "vgm"]) {
        if (buckets[alt] && buckets[alt].length) {
          pick = buckets[alt].shift();
          break;
        }
      }
    }
    if (pick) deck.push(pick);
  }

  return { deck, vocaSpares };
}

function buildTitleLengthHint(title) {
  const clean = String(title || "").trim();
  if (!clean) return "（無資料）";
  const chars = [...clean];
  return `共 ${chars.length} 字`;
}

/**
 * Builds a server-authoritative match deck from a host-uploaded YouTube playlist.
 * Uses the same zero-repeat choice assignment across all rounds and places
 * remaining tracks into spares for automatic embed-error replacement.
 */
export function buildCustomYtDeck(playlist, settings) {
  if (!playlist || !Array.isArray(playlist.tracks) || !playlist.tracks.length) {
    return { deck: [], vocaSpares: [] };
  }
  const choiceCount = CHOICES_BY_DIFF[settings.difficulty] || 4;
  const requestedRounds = settings.rounds || 10;
  const nameMap = new Map();
  const normalized = [];

  for (const tr of playlist.tracks) {
    if (!tr || !YT_ID_RE.test(tr.ytId) || !tr.title) continue;
    const id = `yt_${tr.ytId}`;
    nameMap.set(id, tr.title);
    const randomStartSec = 25 + Math.floor(secureRandomFloat() * 50); // 25s..74s
    normalized.push({
      id,
      mode: "yt_playlist",
      correctId: id,
      animeDisplay: tr.title,
      animeRomaji: null,
      year: tr.year || null,
      type: tr.source ? `YT 歌單 · ${tr.source}` : `YT 歌單 · ${playlist.title}`,
      songTitle: tr.channel || "（無頻道資料）",
      artists: buildTitleLengthHint(tr.title),
      cover: null,
      ytIds: [tr.ytId],
      ytIdx: 0,
      ytRandomStartSec: randomStartSec,
      vocadbUrl: null,
      mediaUrl: null,
      mediaToken: null,
      videoNc: false,
      startRatio: 0,
    });
  }

  shuffle(normalized);
  const actualRounds = Math.min(requestedRounds, normalized.length);
  const mainItems = normalized.slice(0, actualRounds);
  const spareItems = normalized.slice(actualRounds, actualRounds + 6);
  return {
    deck: assignUniqueChoices(mainItems, nameMap, choiceCount),
    vocaSpares: spareItems.length ? assignUniqueChoices(spareItems, nameMap, choiceCount) : [],
  };
}
