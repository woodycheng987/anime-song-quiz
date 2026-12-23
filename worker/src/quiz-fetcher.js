/**
 * Worker-Side Authoritative Quiz Fetcher
 * Fetches and normalizes match decks from AnimeThemes GraphQL and VocaDB
 * for all 4 modes: audio, video, vocaloid, and mix.
 */

import {
  CHOICES_BY_DIFF,
  planMixModeSequence,
  secureRandomFloat,
  secureRandomToken,
} from "./protocol.js";

const GQL_ENDPOINT = "https://graphql.animethemes.moe/";
const VOCADB_SONGS_API = "https://vocadb.net/api/songs";
const UPSTREAM_UA = "tanime-mp-worker/1.0 (+https://woodycheng987.github.io/anime-song-quiz/)";

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uff66-\uff9d]/;
const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const VOCA_NON_VOCAL_RE = /instrumental|off\s*-?\s*vocal|karaoke|カラオケ|オフボーカル|インスト/i;
const VOCA_MIN_YEAR = 2004;
const VOCA_POOL_WINDOW = { hot: 500, wide: 3000, deep: 15000 };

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

function safeHttps(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const u = new URL(raw);
    return (u.protocol === "https:" || u.protocol === "http:") ? u.href : null;
  } catch (_) {
    return null;
  }
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(secureRandomFloat() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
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

function extractAnimeTheme(th, anime, mode, settings) {
  if (!th || !anime) return null;
  if (settings.opOnly && th.type !== "OP") return null;

  let audioUrl = null;
  for (const en of (th.animethemeentries || [])) {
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

  const rankedVideos = rankVideos(th.animethemeentries, mode === "video" && settings.ncOnly);
  const bestVid = rankedVideos.length ? rankedVideos[0] : null;
  if (mode === "video" && !bestVid) return null;
  if (mode === "audio" && !audioUrl) return null;

  const imgNodes = (anime.images && anime.images.nodes) || [];
  const coverObj = imgNodes.find(im => im && /large_cover|cover/i.test(im.facet || "")) || imgNodes[0];
  const cover = coverObj ? safeHttps(coverObj.link) : null;

  const animeDisplay = pickAnimeJa(anime) || getAnimeRomaji(anime);
  const animeRomaji = getAnimeRomaji(anime);
  const song = th.song || {};
  const songTitle = (song.title && (song.title.native || song.title.romaji)) || "（無資料）";

  const artistList = (song.performances || []).map(p => {
    if (!p) return null;
    const aName = p.artist && p.artist.name;
    if (aName && typeof aName === "object") return aName.native || p.alias || aName.main || null;
    return p.alias || null;
  }).filter(Boolean);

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

async function postGraphQL(query, variables, fetchImpl = fetch) {
  const res = await fetchImpl(GQL_ENDPOINT, {
    method: "POST",
    headers: {
      "User-Agent": UPSTREAM_UA,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`AnimeThemes HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors && json.errors.length) {
    throw new Error(json.errors[0].message || "GraphQL 錯誤");
  }
  return json.data || {};
}

function buildChoicesForItem(item, nameMap, choiceCount) {
  const usedLabels = new Set([item.animeDisplay.trim().toLowerCase()]);
  const others = [...nameMap.entries()].filter(([id]) => String(id) !== String(item.correctId));
  shuffle(others);

  const picks = [];
  for (const [id, label] of others) {
    if (picks.length >= choiceCount - 1) break;
    const norm = String(label || "").trim().toLowerCase();
    if (!norm || usedLabels.has(norm)) continue;
    usedLabels.add(norm);
    picks.push({ id: String(id), label: String(label) });
  }

  return shuffle([{ id: String(item.correctId), label: item.animeDisplay }, ...picks]);
}

async function fetchAnimeQuestions(mode, neededCount, settings, seenIds, fetchImpl = fetch) {
  const choiceCount = CHOICES_BY_DIFF[settings.difficulty] || 4;
  const nameMap = new Map();
  const collected = [];
  const usedAnimeIds = new Set();

  const maxBatches = (mode === "video" && settings.ncOnly) ? 6 : 4;
  for (let b = 0; b < maxBatches && (collected.length < neededCount || nameMap.size < choiceCount + 4); b++) {
    let list = [];
    try {
      const data = await postGraphQL(GQL_SHUFFLE_QUERY, {
        gte: settings.from,
        lte: settings.to,
        first: 30,
        types: settings.opOnly ? ["OP"] : null,
      }, fetchImpl);
      list = data.animethemeShuffle || [];
    } catch (_) {
      // Fallback to pagination on random year in range
      const span = Math.max(1, settings.to - settings.from + 1);
      const yr = settings.from + Math.floor(secureRandomFloat() * span);
      const data = await postGraphQL(GQL_PAGINATION_QUERY, { year: yr, page: 1, first: 20 }, fetchImpl);
      const animes = (data.animePagination && data.animePagination.data) || [];
      for (const a of animes) {
        if (!a) continue;
        nameMap.set(String(a.id), pickAnimeJa(a) || getAnimeRomaji(a));
        for (const th of (a.animethemes || [])) {
          list.push({ ...th, anime: a });
        }
      }
    }

    shuffle(list);
    for (const th of list) {
      const a = th && th.anime;
      if (!a) continue;
      const disp = pickAnimeJa(a) || getAnimeRomaji(a);
      if (a.id != null) nameMap.set(String(a.id), disp);
      if (collected.length >= neededCount) continue;

      const item = extractAnimeTheme(th, a, mode, settings);
      if (!item) continue;
      if (seenIds.has(item.id)) continue;
      if (usedAnimeIds.has(item.correctId)) continue;
      usedAnimeIds.add(item.correctId);
      seenIds.add(item.id);
      collected.push(item);
    }
  }

  return collected.map(item => ({
    ...item,
    choices: buildChoicesForItem(item, nameMap, choiceCount),
  }));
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

async function fetchVocaloidQuestions(neededCount, settings, seenIds, fetchImpl = fetch) {
  const from = Math.max(VOCA_MIN_YEAR, settings.from);
  const to = settings.to;
  if (to < from) return [];

  const choiceCount = CHOICES_BY_DIFF[settings.difficulty] || 4;
  const baseParams = {
    songTypes: "Original",
    onlyWithPvs: "true",
    pvServices: "Youtube",
    sort: "RatingScore",
    lang: "Japanese",
    afterDate: `${from}-01-01`,
    beforeDate: `${to + 1}-01-01`,
  };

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

  for (let b = 0; b < 4 && collected.length < neededCount; b++) {
    const start = Math.floor(secureRandomFloat() * Math.max(1, windowSize - 50 + 1));
    const data = await fetchVoca({ start, maxResults: 50, fields: "PVs,Artists" });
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

  return collected.map(item => ({
    ...item,
    choices: buildChoicesForItem(item, nameMap, choiceCount),
  }));
}

/**
 * Fetches full match deck (+ optional spare VOCALOID cards for embed fallback).
 */
export async function fetchMatchDeck(settings, fetchImpl = fetch) {
  const seenIds = new Set();
  const rounds = settings.rounds || 10;

  if (settings.mode === "audio" || settings.mode === "video") {
    const deck = await fetchAnimeQuestions(settings.mode, rounds, settings, seenIds, fetchImpl);
    return { deck, vocaSpares: [] };
  }

  if (settings.mode === "vocaloid") {
    const all = await fetchVocaloidQuestions(rounds + 4, settings, seenIds, fetchImpl);
    return {
      deck: all.slice(0, rounds),
      vocaSpares: all.slice(rounds),
    };
  }

  // Mix mode: fetch needed counts per sub-mode in parallel and interleave!
  const seq = planMixModeSequence(rounds, settings.mixModes, secureRandomFloat);
  const counts = { audio: 0, video: 0, vocaloid: 0 };
  for (const m of seq) counts[m]++;

  const [audioList, videoList, vocaAll] = await Promise.all([
    counts.audio > 0 ? fetchAnimeQuestions("audio", counts.audio + 2, settings, seenIds, fetchImpl).catch(() => []) : Promise.resolve([]),
    counts.video > 0 ? fetchAnimeQuestions("video", counts.video + 2, settings, seenIds, fetchImpl).catch(() => []) : Promise.resolve([]),
    counts.vocaloid > 0 ? fetchVocaloidQuestions(counts.vocaloid + 3, settings, seenIds, fetchImpl).catch(() => []) : Promise.resolve([]),
  ]);

  const buckets = {
    audio: [...audioList],
    video: [...videoList],
    vocaloid: vocaAll.slice(0, counts.vocaloid),
  };
  const vocaSpares = vocaAll.slice(counts.vocaloid);

  const deck = [];
  for (const mode of seq) {
    let pick = buckets[mode].shift();
    if (!pick) {
      // Fallback to whichever bucket still has questions
      for (const alt of ["audio", "video", "vocaloid"]) {
        if (buckets[alt].length) {
          pick = buckets[alt].shift();
          break;
        }
      }
    }
    if (pick) deck.push(pick);
  }

  return { deck, vocaSpares };
}
