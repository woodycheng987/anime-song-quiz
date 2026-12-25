/* =========================================================================
 * YouTube Data API v3 Custom Playlist Importer (BYOK — Client-Side Only)
 * User's API key is stored strictly in browser localStorage and ONLY sent
 * directly to googleapis.com. Never transmitted to our Worker server.
 * ========================================================================= */

export const YT_API_KEY_STORAGE = "tanime_yt_api_key_v1";
export const YT_PLAYLISTS_STORAGE = "tanime_yt_playlists_v1";
export const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export const MAX_SAVED_PLAYLISTS = 15;
export const MAX_PLAYLIST_TRACKS = 2000;

let lastStorageNotice = "";

export function consumeLastStorageNotice() {
  const msg = lastStorageNotice;
  lastStorageNotice = "";
  return msg;
}

export function loadYtApiKey() {
  try {
    return String(localStorage.getItem(YT_API_KEY_STORAGE) || "").trim();
  } catch (_) {
    return "";
  }
}

export function saveYtApiKey(key) {
  const clean = String(key || "").trim();
  try {
    if (clean) localStorage.setItem(YT_API_KEY_STORAGE, clean);
    else localStorage.removeItem(YT_API_KEY_STORAGE);
  } catch (_) {}
  return clean;
}

export function clearYtApiKey() {
  try {
    localStorage.removeItem(YT_API_KEY_STORAGE);
  } catch (_) {}
}

export function loadSavedPlaylists() {
  try {
    const raw = JSON.parse(localStorage.getItem(YT_PLAYLISTS_STORAGE) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter(p => p && typeof p.id === "string" && Array.isArray(p.tracks) && p.tracks.length > 0);
  } catch (_) {
    return [];
  }
}

export function savePlaylists(list) {
  const trimmed = (Array.isArray(list) ? list : []).slice(0, MAX_SAVED_PLAYLISTS);
  lastStorageNotice = "";
  try {
    localStorage.setItem(YT_PLAYLISTS_STORAGE, JSON.stringify(trimmed));
    return trimmed;
  } catch (_) {
    // Gracefully evict oldest saved playlists when localStorage approaches its ~5 MB quota
    const candidate = [...trimmed];
    let evicted = 0;
    while (candidate.length > 1) {
      candidate.pop();
      evicted++;
      try {
        localStorage.setItem(YT_PLAYLISTS_STORAGE, JSON.stringify(candidate));
        lastStorageNotice = `本機儲存空間接近上限，已自動清理 ${evicted} 份較舊的本機歌單以保留最新匯入的歌單。`;
        return candidate;
      } catch (_) {}
    }
    lastStorageNotice = "瀏覽器本機儲存空間不足，本次匯入的歌單僅於目前分頁有效（重新整理後需重新匯入）。";
    return trimmed;
  }
}

export function upsertSavedPlaylist(playlist) {
  if (!playlist || !playlist.id || !Array.isArray(playlist.tracks) || !playlist.tracks.length) {
    return loadSavedPlaylists();
  }
  const existing = loadSavedPlaylists().filter(p => p.id !== playlist.id);
  return savePlaylists([playlist, ...existing]);
}

export function deleteSavedPlaylist(playlistId) {
  const next = loadSavedPlaylists().filter(p => p.id !== playlistId);
  return savePlaylists(next);
}

export function updateSavedPlaylistTracks(playlistId, tracks) {
  const list = loadSavedPlaylists();
  const next = list
    .map(p => (p.id === playlistId ? { ...p, tracks } : p))
    .filter(p => Array.isArray(p.tracks) && p.tracks.length > 0);
  return savePlaylists(next);
}

export function removeTrackFromPlaylists(playlistIds, ytId) {
  const idSet = new Set(Array.isArray(playlistIds) ? playlistIds : [playlistIds]);
  const list = loadSavedPlaylists();
  const next = list
    .map(p => (idSet.has(p.id) ? { ...p, tracks: p.tracks.filter(x => x.ytId !== ytId) } : p))
    .filter(p => Array.isArray(p.tracks) && p.tracks.length > 0);
  return savePlaylists(next);
}

/**
 * Merges 1 or more saved YouTube playlists into a single deduplicated playlist.
 * When mixing 2+ playlists, tracks are interleaved round-robin across playlists
 * so every selected playlist is fairly represented even when hitting the 2,000 cap,
 * and each track carries its originating playlist name in `source`.
 */
export function mergeYoutubePlaylists(selectedList, { maxTracks = MAX_PLAYLIST_TRACKS } = {}) {
  const valid = (Array.isArray(selectedList) ? selectedList : [])
    .filter(p => p && Array.isArray(p.tracks) && p.tracks.length > 0);
  if (!valid.length) return null;

  const limit = Math.min(MAX_PLAYLIST_TRACKS, Math.max(10, Number(maxTracks) || MAX_PLAYLIST_TRACKS));

  if (valid.length === 1) {
    const only = valid[0];
    const seen = new Set();
    const tracks = [];
    let duplicateCount = 0;
    for (const tr of only.tracks) {
      if (!tr || !YT_ID_RE.test(tr.ytId) || !tr.title) continue;
      if (seen.has(tr.ytId)) {
        duplicateCount++;
        continue;
      }
      seen.add(tr.ytId);
      tracks.push({ ytId: tr.ytId, title: tr.title, channel: tr.channel, year: tr.year ?? null });
    }
    const truncated = tracks.length > limit;
    return {
      id: only.id,
      title: only.title,
      tracks: truncated ? tracks.slice(0, limit) : tracks,
      sourceCount: 1,
      sourceTitles: [only.title],
      duplicateCount,
      truncated,
    };
  }

  // Multi-playlist mix: deduplicate across all playlists while keeping per-playlist buckets
  const seen = new Set();
  const buckets = [];
  let duplicateCount = 0;
  let totalUnique = 0;

  for (const pl of valid) {
    const srcLabel = String(pl.title || "歌單").trim().slice(0, 40) || "歌單";
    const bucket = [];
    for (const tr of pl.tracks) {
      if (!tr || !YT_ID_RE.test(tr.ytId) || !tr.title) continue;
      if (seen.has(tr.ytId)) {
        duplicateCount++;
        continue;
      }
      seen.add(tr.ytId);
      totalUnique++;
      bucket.push({
        ytId: tr.ytId,
        title: tr.title,
        channel: tr.channel,
        year: tr.year ?? null,
        source: srcLabel,
      });
    }
    if (bucket.length) buckets.push(bucket);
  }

  if (!buckets.length) return null;

  // Round-robin interleave so preview shows all playlists & 2,000 cap never starves any playlist
  const merged = [];
  const cursors = buckets.map(() => 0);
  while (merged.length < limit) {
    let progressed = false;
    for (let i = 0; i < buckets.length && merged.length < limit; i++) {
      if (cursors[i] < buckets[i].length) {
        merged.push(buckets[i][cursors[i]++]);
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  const names = valid.map(p => String(p.title || "歌單").trim()).filter(Boolean);
  let title;
  if (names.length === 2) {
    title = `${names[0]} ＋ ${names[1]}`;
  } else {
    title = `${names[0]} ＋ ${names[1]} 等 ${names.length} 份歌單`;
  }
  title = title.slice(0, 60);

  return {
    id: `mix_${valid.map(p => p.id).join("_")}`,
    title,
    tracks: merged,
    sourceCount: valid.length,
    sourceTitles: names,
    duplicateCount,
    truncated: totalUnique > limit,
  };
}

/**
 * Extracts a YouTube playlist ID from a full URL (youtube.com, music.youtube.com,
 * youtu.be) or a raw playlist ID string (PL..., OLAK5uy_..., UU..., etc.).
 */
export function parseYoutubePlaylistId(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";

  try {
    const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    if (/[./?]/.test(raw)) {
      const u = new URL(withProto);
      const listParam = (u.searchParams.get("list") || "").trim();
      if (/^[A-Za-z0-9_-]{10,128}$/.test(listParam)) return listParam;
    }
  } catch (_) {}

  const listMatch = raw.match(/[?&]list=([A-Za-z0-9_-]{10,128})/);
  if (listMatch) return listMatch[1];

  if (/^[A-Za-z0-9_-]{10,128}$/.test(raw) && !YT_ID_RE.test(raw)) {
    return raw;
  }
  return "";
}

/**
 * Optionally strips common YouTube noise suffixes like [Official MV], (Lyrics),
 * 【公式MV】, (4K), (Audio), etc., while never emptying the title.
 */
export function cleanYoutubeTrackTitle(raw) {
  const orig = String(raw || "").replace(/\s+/g, " ").trim();
  if (!orig) return "";

  let s = orig;
  const tagPatterns = [
    /\s*[\(\[\{【「『]\s*(?:official\s*)?(?:music\s*video|m\/?v|video|audio|lyric(?:s)?(?:\s*video)?|visualizer|pv|full(?:\s*ver\.?)?|short(?:\s*ver\.?)?|tv\s*size|hd|4k|8k|remastered?|live|ver\.?\s*\d*|公式(?:mv|pv|映像)?|官方(?:mv|高畫質)?|中文字幕|中日歌詞|歌詞(?:付き)?|高音質|無損)\s*[\)\]\}】」』]/gi,
    /\s*(?:[-|\/]\s*)?(?:official\s*(?:music\s*video|video|audio|mv)|m\/v)\s*$/gi,
  ];

  for (let pass = 0; pass < 3; pass++) {
    const prev = s;
    for (const re of tagPatterns) s = s.replace(re, "");
    s = s.replace(/\s+/g, " ").replace(/^[\s\-|/·•]+|[\s\-|/·•]+$/g, "").trim();
    if (s === prev) break;
  }

  return (s.length >= 2 ? s : orig).slice(0, 120);
}

export function buildTitleFirstCharHint(title) {
  const clean = String(title || "").trim();
  if (!clean) return "（無資料）";
  const chars = [...clean];
  return `「${chars[0]}…」・共 ${chars.length} 字`;
}

function formatYtApiError(status, body) {
  const errObj = body && body.error ? body.error : null;
  const reason = errObj && Array.isArray(errObj.errors) && errObj.errors[0]
    ? String(errObj.errors[0].reason || "")
    : "";
  const msg = errObj && errObj.message ? String(errObj.message) : "";

  if (reason === "keyInvalid" || /API key not valid/i.test(msg)) {
    return "YouTube API 金鑰無效！請確認複製完整，並確認沒有多餘空白或限制錯誤。";
  }
  if (reason === "accessNotConfigured" || /has not been used|is disabled/i.test(msg)) {
    return "此金鑰所屬的 Google Cloud 專案尚未啟用「YouTube Data API v3」，請啟用後稍等約 1 分鐘再試。";
  }
  if (reason === "quotaExceeded" || reason === "dailyLimitExceeded") {
    return "此 API 金鑰今日免費配額（10,000 點）已用完，請明天再試或更換金鑰。";
  }
  if (reason === "ipRefererBlocked" || reason === "API_KEY_HTTP_REFERRER_BLOCKED") {
    return "此金鑰設定了 HTTP 參照網址限制且未包含目前網域，請到 Google Cloud 憑證設定放行目前網址或設為無限制。";
  }
  if (status === 404 || reason === "playlistNotFound") {
    return "找不到這個歌單！請確認連結正確，且歌單權限已設為「公開」或「不公開（知道連結即可）」（私人歌單無法透過 API 讀取）。";
  }
  if (status === 403) {
    return `YouTube API 拒絕存取（403）：${msg || "請確認金鑰權限與歌單是否為公開／不公開"}`;
  }
  return `YouTube API 請求失敗（HTTP ${status}）：${msg || "請稍後再試"}`;
}

/**
 * Fetches playlist metadata and up to `maxTracks` playable tracks directly from
 * YouTube Data API v3 in the user's browser.
 */
export async function fetchYoutubePlaylist({
  apiKey,
  playlistId,
  cleanTitles = true,
  maxTracks = MAX_PLAYLIST_TRACKS,
  onProgress = () => {},
  signal = null,
}) {
  const key = String(apiKey || "").trim();
  const pid = parseYoutubePlaylistId(playlistId);
  if (!key) throw new Error("請先輸入並儲存你的 YouTube Data API v3 金鑰");
  if (!pid) throw new Error("歌單網址或 ID 格式不正確，請貼上包含 list= 的 YouTube 歌單連結");

  onProgress({ stage: "meta", loaded: 0, skipped: 0, page: 0 });

  // 1. Fetch playlist title & verify accessibility
  const metaUrl = `https://www.googleapis.com/youtube/v3/playlists?part=snippet&id=${encodeURIComponent(pid)}&key=${encodeURIComponent(key)}`;
  const metaRes = await fetch(metaUrl, { signal });
  const metaJson = await metaRes.json().catch(() => ({}));
  if (!metaRes.ok) {
    throw new Error(formatYtApiError(metaRes.status, metaJson));
  }
  const metaItem = Array.isArray(metaJson.items) && metaJson.items[0];
  if (!metaItem) {
    throw new Error("找不到這個歌單，或歌單為「私人」狀態！請將 YouTube 歌單改為「不公開」或「公開」後再匯入。");
  }
  const playlistTitle = String(metaItem.snippet?.title || "我的 YouTube 歌單").trim().slice(0, 60) || "我的 YouTube 歌單";

  // 2. Paginate playlistItems (50 per page, 1 quota unit per page!)
  const limit = Math.min(MAX_PLAYLIST_TRACKS, Math.max(10, Number(maxTracks) || MAX_PLAYLIST_TRACKS));
  const maxPages = Math.ceil(limit / 50);
  const seenIds = new Set();
  const tracks = [];
  let skippedCount = 0;
  let pageToken = "";
  let totalInPlaylist = 0;
  let truncated = false;

  for (let page = 1; page <= maxPages && tracks.length < limit; page++) {
    const qs = new URLSearchParams({
      part: "snippet,contentDetails",
      maxResults: "50",
      playlistId: pid,
      key,
    });
    if (pageToken) qs.set("pageToken", pageToken);

    const res = await fetch(`https://www.googleapis.com/youtube/v3/playlistItems?${qs.toString()}`, { signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(formatYtApiError(res.status, data));
    }

    if (!totalInPlaylist && data.pageInfo && Number(data.pageInfo.totalResults) > 0) {
      totalInPlaylist = Number(data.pageInfo.totalResults);
    }

    const items = Array.isArray(data.items) ? data.items : [];
    for (const item of items) {
      if (tracks.length >= limit) break;
      const sn = item && item.snippet;
      const cd = item && item.contentDetails;
      const ytId = String((cd && cd.videoId) || (sn && sn.resourceId && sn.resourceId.videoId) || "").trim();
      const rawTitle = String((sn && sn.title) || "").trim();

      if (
        !YT_ID_RE.test(ytId)
        || seenIds.has(ytId)
        || !rawTitle
        || /^(Private video|Deleted video|Unavailable video)$/i.test(rawTitle)
      ) {
        skippedCount++;
        continue;
      }

      seenIds.add(ytId);
      const title = cleanTitles ? cleanYoutubeTrackTitle(rawTitle) : rawTitle.slice(0, 120);
      const rawChannel = String((sn && (sn.videoOwnerChannelTitle || sn.channelTitle)) || "YouTube 頻道");
      const channel = rawChannel.replace(/\s*-\s*Topic$/i, "").trim().slice(0, 60) || "YouTube 頻道";
      const pubDate = (cd && cd.videoPublishedAt) || (sn && sn.publishedAt) || "";
      const yMatch = String(pubDate).match(/^(\d{4})-/);
      const yr = yMatch ? parseInt(yMatch[1], 10) : null;
      const year = yr && yr >= 2005 && yr <= 2035 ? yr : null;

      tracks.push({ ytId, title, channel, year });
    }

    const totalHint = totalInPlaylist > 0 ? Math.min(limit, totalInPlaylist) : 0;
    onProgress({
      stage: "items",
      loaded: tracks.length,
      skipped: skippedCount,
      page,
      maxPages,
      totalHint,
      totalInPlaylist,
      title: playlistTitle,
    });

    pageToken = data.nextPageToken || "";
    if (!pageToken) break;
    if (tracks.length >= limit) {
      truncated = true;
      break;
    }
  }

  if (tracks.length < 3) {
    throw new Error(`此歌單只有 ${tracks.length} 首有效影片（略過 ${skippedCount} 首私人／已刪除影片），至少需要 3 首才能開猜！`);
  }

  return {
    id: `ytpl_${pid}`,
    playlistId: pid,
    title: playlistTitle,
    tracks,
    skippedCount,
    truncated,
    importedAt: Date.now(),
  };
}

/**
 * Converts a saved custom YouTube playlist into SoloEngine question objects.
 */
export function playlistToSoloQuestions(playlist) {
  const plTitle = (playlist && playlist.title) ? playlist.title : "YT 自訂歌單";
  const list = Array.isArray(playlist && playlist.tracks) ? playlist.tracks : [];
  return list
    .filter(tr => tr && YT_ID_RE.test(tr.ytId) && tr.title)
    .map(tr => ({
      id: `yt_${tr.ytId}`,
      mode: "yt_playlist",
      animeId: `yt_${tr.ytId}`,
      animeDisplay: tr.title,
      animeRomaji: "",
      year: tr.year || null,
      type: tr.source ? `YT 歌單 · ${tr.source}` : `YT 歌單 · ${plTitle}`,
      songTitle: tr.channel || "YouTube 頻道",
      artists: buildTitleFirstCharHint(tr.title),
      ytIds: [tr.ytId],
      cover: null,
    }));
}
