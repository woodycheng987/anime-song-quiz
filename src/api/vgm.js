/* =========================================================================
 * Video Game Music (VGM) Solo Client — OSTDB + iTunes 30s Ad-Free Previews
 * Runs live directly in the browser against OSTDB (3,600+ games) + Apple
 * iTunes Lookup (CORS-enabled, zero API key, zero ads), with automatic
 * fallback to our bundled assets/data/vgm-catalog.json snapshot!
 * ========================================================================= */

import { recentIdsSet } from "../state/solo-store.js";
import { shuffle } from "./animethemes.js";

const OSTDB_URL = "https://cdn.jsdelivr.net/gh/OSTDB/soundtracks@main/all-games.json";
const ITUNES_LOOKUP = "https://itunes.apple.com/lookup";
const LOCAL_SNAPSHOT_URL = "assets/data/vgm-catalog.json";
const APPLE_ALBUM_ID_RE = /music\.apple\.com\/(?:[a-z]{2}\/)?album\/(?:[^/]+\/)?(\d+)/i;
const SKIP_TRACK_RE = /\b(sfx|sound effect|voice clip|jingle|fanfare|stinger|teaser|trailer|dialogue|narration)\b/i;

const JRPG_ACG_RE = /\b(final fantasy|persona|shin megami tensei|megami tensei|nier|monster hunter|resident evil|devil may cry|street fighter|tekken|yakuza|like a dragon|tales of|atelier|trails|kiseki|ys|octopath|kingdom hearts|dragon quest|guilty gear|blazblue|sonic|mega man|rockman|castlevania|metal gear|silent hill|ace combat|dark souls|bloodborne|sekiro|elden ring|armored core|genshin|honkai|zenless|arknights|blue archive|nikke|punishing: gray raven|wuthering waves|undertale|deltarune|hollow knight|celeste|ori and|omori|hades|stardew valley|touhou|bayonetta|astral chain|granblue|fate\/|danganronpa|zero escape|ai: the somnium|steins;gate|umineko|higurashi|chrono|bravely default|saga|mana|seiken|star ocean|valkyrie profile|suikoden|xenogears|xenosaga|disgaea|phantom brave|fire emblem|katamari|klonoa|okami|phoenix wright|ace attorney|ghost trick|professor layton|etrian odyssey|catherine|metaphor: refantazio|soulcalibur|king of fighters|fatal fury|samurai shodown|virtua fighter|shenmue|jet set radio|phantasy star|valkyria chronicles|sakura wars|puyo puyo|bomberman|contra|gradius|pac-man|taiko|muse dash|cytus|deemo|arcaea|project diva|vocaloid|hatsune miku|hololive|needy streamer|va-11 hall-a|signalis|cuphead|cave story|shovel knight|dead cells|risk of rain)\b/i;

const POPULAR_EXTRA_RE = /\b(minecraft|the witcher|cyberpunk|elder scrolls|skyrim|oblivion|morrowind|fallout|doom|halo|mass effect|dragon age|god of war|assassin'?s creed|grand theft auto|red dead|baldur'?s gate|diablo|warcraft|starcraft|overwatch|hearthstone|league of legends|valorant|apex legends|fortnite|destiny|borderlands|bioshock|dishonored|hitman|tomb raider|uncharted|the last of us|horizon zero|horizon forbidden|ghost of tsushima|death stranding|spider-man|batman|arkham|portal|half-life|left 4 dead|team fortress|counter-strike|dota|terraria|subnautica|outer wilds|disco elysium|slay the spire|vampire survivors|balatro|among us|fall guys|rocket league|alan wake|control|max payne|mafia|call of duty|battlefield|medal of honor|need for speed|forza|gran turismo|burnout|tony hawk|the sims|simcity|civilization|age of empires|command & conquer|total war|warhammer|star wars|far cry|watch dogs|splinter cell|rainbow six|rayman|prince of persia|beyond good|crash bandicoot|spyro|ratchet|jak and daxter|sly cooper|littlebigplanet|journey|gris|firewatch|life is strange|detroit: become human|heavy rain|until dawn|little nightmares|limbo|inside|furi|hotline miami|katana zero|hyper light|transistor|bastion|pyre|crypt of the necrodancer|a hat in time|psychonauts|blasphemous|lies of p|palworld|helldivers|deep rock galactic|lethal company|phasmophobia|it takes two|a way out|clair obscur|expedition 33)\b/i;

let liveCatalogPromise = null;
let localSnapshotPromise = null;

function upgradeCover(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const u = new URL(raw);
    u.protocol = "https:";
    u.pathname = u.pathname.replace(/\/100x100bb\.(jpg|png|webp)$/i, "/500x500bb.$1");
    return u.href;
  } catch (_) {
    return null;
  }
}

async function loadLiveOstdb() {
  if (!liveCatalogPromise) {
    liveCatalogPromise = fetch(OSTDB_URL, { headers: { Accept: "application/json" } })
      .then(res => {
        if (!res.ok) throw new Error(`OSTDB HTTP ${res.status}`);
        return res.json();
      })
      .then(data => {
        const all = [];
        const popular = [];
        const jrpg_acg = [];
        const seen = new Set();
        for (const g of (data && Array.isArray(data.games) ? data.games : [])) {
          if (!g || g.igdb_id == null || !g.game_name) continue;
          const gid = String(g.igdb_id);
          if (seen.has(gid)) continue;
          const albums = [];
          for (const a of (Array.isArray(g.albums) ? g.albums : [])) {
            const m = a && typeof a.apple_music_url === "string" && a.apple_music_url.match(APPLE_ALBUM_ID_RE);
            if (!m) continue;
            albums.push({
              albumId: m[1],
              albumName: String(a.album_name || "").trim(),
              appleMusicUrl: a.apple_music_url.trim(),
            });
          }
          if (!albums.length) continue;
          seen.add(gid);
          const name = String(g.game_name).trim();
          const entry = { igdbId: gid, name, gameUrl: String(g.game_url || "").trim(), albums };
          all.push(entry);
          const isJrpg = JRPG_ACG_RE.test(name);
          if (isJrpg || POPULAR_EXTRA_RE.test(name)) popular.push(entry);
          if (isJrpg) jrpg_acg.push(entry);
        }
        return { all, popular, jrpg_acg };
      })
      .catch(err => {
        liveCatalogPromise = null;
        throw err;
      });
  }
  return liveCatalogPromise;
}

async function loadLocalSnapshot() {
  if (!localSnapshotPromise) {
    localSnapshotPromise = fetch(LOCAL_SNAPSHOT_URL, { headers: { Accept: "application/json" } })
      .then(res => {
        if (!res.ok) throw new Error(`Snapshot HTTP ${res.status}`);
        return res.json();
      })
      .then(data => {
        const audioPrefix = data.audioPrefix || "https://audio-ssl.itunes.apple.com/itunes-assets/";
        const coverPrefix = data.coverPrefix || "https://is1-ssl.mzstatic.com/image/thumb/";
        const all = [];
        const popular = [];
        const jrpg_acg = [];
        for (const row of (Array.isArray(data.games) ? data.games : [])) {
          if (!Array.isArray(row) || row.length < 9) continue;
          const [igdbId, name, poolMask, year, albumShort, coverPath, slug, albumId, rawTracks] = row;
          const tracks = (rawTracks || []).map(([trackId, trackName, artistName, previewPath]) => ({
            trackId: String(trackId),
            trackName,
            artistName,
            audioUrl: previewPath.startsWith("https://") ? previewPath : `${audioPrefix}${previewPath}`,
          }));
          if (!tracks.length) continue;
          const entry = {
            igdbId: String(igdbId),
            name,
            poolMask: Number(poolMask) || 0,
            year: year || null,
            albumName: albumShort || null,
            cover: coverPath ? (coverPath.startsWith("https://") ? coverPath : `${coverPrefix}${coverPath}`) : null,
            ostdbUrl: slug ? `https://ostdb.net/games/${encodeURIComponent(slug)}` : null,
            appleMusicUrl: albumId ? `https://music.apple.com/us/album/${encodeURIComponent(String(albumId))}` : null,
            tracks,
          };
          all.push(entry);
          if ((entry.poolMask & 1) !== 0) popular.push(entry);
          if ((entry.poolMask & 2) !== 0) jrpg_acg.push(entry);
        }
        return { all, popular, jrpg_acg };
      })
      .catch(err => {
        localSnapshotPromise = null;
        throw err;
      });
  }
  return localSnapshotPromise;
}

function lookupItunesJsonp(ids) {
  return new Promise((resolve, reject) => {
    const cbName = `__tanimeItunes_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const script = document.createElement("script");
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("iTunes JSONP 逾時"));
    }, 9000);
    const cleanup = () => {
      clearTimeout(timer);
      try { delete window[cbName]; } catch (_) { window[cbName] = undefined; }
      script.remove();
    };
    window[cbName] = data => {
      cleanup();
      resolve(data);
    };
    script.onerror = () => {
      cleanup();
      reject(new Error("iTunes JSONP 載入失敗"));
    };
    script.src = `${ITUNES_LOOKUP}?id=${ids.join(",")}&entity=song&country=US&callback=${encodeURIComponent(cbName)}`;
    document.head.appendChild(script);
  });
}

async function lookupItunesDirect(ids, signal) {
  const url = `${ITUNES_LOOKUP}?id=${ids.join(",")}&entity=song&country=US`;
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" }, signal });
    if (res.ok) return await res.json();
  } catch (err) {
    if (signal && signal.aborted) throw err;
  }
  return lookupItunesJsonp(ids);
}

function selectPool(cat, pool) {
  if (pool === "jrpg_acg" && cat.jrpg_acg.length >= 20) return cat.jrpg_acg;
  if (pool === "popular" && cat.popular.length >= 40) return cat.popular;
  return cat.all;
}

async function fillFromSnapshot(S, pool) {
  const snap = await loadLocalSnapshot();
  const entries = selectPool(snap, pool);
  for (const g of entries) S.nameMap.set(`vgm_g_${g.igdbId}`, g.name);

  const isWorkUsed = aid => S.queued.has(aid) || (S.queuedWorks && S.queuedWorks.has(aid)) || (S.seenWorks && S.seenWorks.has(aid));
  const fresh = shuffle(entries.filter(g => {
    const aid = `vgm_g_${g.igdbId}`;
    return !isWorkUsed(aid) && !recentIdsSet.has(aid);
  }));
  const list = fresh.length >= 8
    ? fresh
    : [...fresh, ...shuffle(entries.filter(g => {
        const aid = `vgm_g_${g.igdbId}`;
        return !isWorkUsed(aid) && recentIdsSet.has(aid);
      }))];
  let added = 0;
  for (const g of list.slice(0, 14)) {
    const aid = `vgm_g_${g.igdbId}`;
    const tr = g.tracks[Math.floor(Math.random() * g.tracks.length)] || g.tracks[0];
    S.queued.add(aid);
    if (S.queuedWorks) S.queuedWorks.add(aid);
    S.pool.push({
      id: `vgm_${g.igdbId}_${tr.trackId}`,
      mode: "vgm",
      animeId: aid,
      animeDisplay: g.name,
      animeRomaji: g.albumName,
      year: g.year,
      type: "🎮 遊戲 OST",
      songTitle: tr.trackName,
      artists: tr.artistName,
      cover: g.cover,
      audio: tr.audioUrl,
      ostdbUrl: g.ostdbUrl,
      appleMusicUrl: g.appleMusicUrl,
    });
    added++;
  }
  return added;
}

export async function fillPoolVgm(S, _pinnedIds = [], signal = null) {
  const pool = S.cfg.vgmPool || "popular";
  try {
    const cat = await loadLiveOstdb();
    const entries = selectPool(cat, pool);
    for (const g of entries) S.nameMap.set(`vgm_g_${g.igdbId}`, g.name);

    const isWorkUsed = aid => S.queued.has(aid) || (S.queuedWorks && S.queuedWorks.has(aid)) || (S.seenWorks && S.seenWorks.has(aid));
    const fresh = shuffle(entries.filter(g => {
      const aid = `vgm_g_${g.igdbId}`;
      return !isWorkUsed(aid) && !recentIdsSet.has(aid);
    }));
    const candidates = fresh.length >= 12
      ? fresh
      : [...fresh, ...shuffle(entries.filter(g => {
          const aid = `vgm_g_${g.igdbId}`;
          return !isWorkUsed(aid) && recentIdsSet.has(aid);
        }))];
    const batch = candidates.slice(0, 14).map(g => {
      const album = g.albums[Math.floor(Math.random() * g.albums.length)];
      return { game: g, album, albumId: album.albumId };
    });
    if (!batch.length) return 0;

    const itJson = await lookupItunesDirect(batch.map(b => b.albumId), signal);
    const byCol = new Map();
    for (const r of (Array.isArray(itJson && itJson.results) ? itJson.results : [])) {
      if (!r || r.wrapperType !== "track" || !r.previewUrl) continue;
      const cid = String(r.collectionId || "");
      if (!byCol.has(cid)) byCol.set(cid, []);
      byCol.get(cid).push(r);
    }

    let added = 0;
    for (const b of batch) {
      const tracks = byCol.get(b.albumId) || [];
      if (!tracks.length) continue;
      const rich = tracks.filter(t => (Number(t.trackTimeMillis) || 0) >= 40000 && !SKIP_TRACK_RE.test(String(t.trackName || "")));
      const poolTr = rich.length ? rich : tracks;
      const slice = poolTr.length > 25 && Math.random() < 0.72 ? poolTr.slice(0, 25) : poolTr;
      const picked = slice[Math.floor(Math.random() * slice.length)] || poolTr[0];

      const aid = `vgm_g_${b.game.igdbId}`;
      if (isWorkUsed(aid)) continue;
      S.queued.add(aid);
      if (S.queuedWorks) S.queuedWorks.add(aid);

      const yrMatch = String(picked.releaseDate || "").match(/^(\d{4})-/);
      const yr = yrMatch ? parseInt(yrMatch[1], 10) : null;
      const year = yr && yr >= 1975 && yr <= 2035 ? yr : null;
      const albumLabel = b.album.albumName || String(picked.collectionName || "").trim();
      const showSub = albumLabel && albumLabel.toLowerCase() !== b.game.name.toLowerCase() ? albumLabel : null;

      S.pool.push({
        id: `vgm_${b.game.igdbId}_${picked.trackId || b.albumId}`,
        mode: "vgm",
        animeId: aid,
        animeDisplay: b.game.name,
        animeRomaji: showSub,
        year,
        type: "🎮 遊戲 OST",
        songTitle: String(picked.trackName || "（無曲名資料）").trim(),
        artists: String(picked.artistName || "（無作曲者資料）").trim(),
        cover: upgradeCover(picked.artworkUrl100 || picked.artworkUrl60),
        audio: picked.previewUrl,
        ostdbUrl: b.game.gameUrl || null,
        appleMusicUrl: b.album.appleMusicUrl || null,
      });
      added++;
    }
    if (added > 0) return added;
  } catch (err) {
    if (signal && signal.aborted) throw err;
  }

  // Fallback to bundled verified snapshot if live iTunes is unavailable
  return fillFromSnapshot(S, pool);
}

export async function fetchVgmDistractors(S) {
  const pool = S.cfg.vgmPool || "popular";
  try {
    const cat = await loadLiveOstdb();
    const entries = selectPool(cat, pool);
    let added = 0;
    for (const g of entries) {
      const aid = `vgm_g_${g.igdbId}`;
      if (!S.nameMap.has(aid)) {
        S.nameMap.set(aid, g.name);
        added++;
      }
    }
    return added;
  } catch (_) {
    try {
      const snap = await loadLocalSnapshot();
      const entries = selectPool(snap, pool);
      let added = 0;
      for (const g of entries) {
        const aid = `vgm_g_${g.igdbId}`;
        if (!S.nameMap.has(aid)) {
          S.nameMap.set(aid, g.name);
          added++;
        }
      }
      return added;
    } catch (__) {
      return 0;
    }
  }
}
