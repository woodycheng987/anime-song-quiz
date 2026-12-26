/**
 * Video Game Music (VGM) Catalog & Server-Authoritative Deck Fetcher
 *
 * Reads the pre-indexed OSTDB + Apple iTunes Preview snapshot
 * (assets/data/vgm-catalog.json) so Cloudflare Workers NEVER hit Apple's
 * datacenter WAF on itunes.apple.com/lookup, while still serving verified
 * 30s .m4a previews from audio-ssl.itunes.apple.com via opaque /m/:room/:token!
 */

import { secureRandomFloat } from "./protocol.js";

const SNAPSHOT_URLS = [
  "https://woodycheng987.github.io/anime-song-quiz/assets/data/vgm-catalog.json",
  "https://cdn.jsdelivr.net/gh/woodycheng987/anime-song-quiz@main/assets/data/vgm-catalog.json",
];
const UPSTREAM_UA = "tanime-vgm-worker/1.0 (+https://woodycheng987.github.io/anime-song-quiz/)";
const SNAPSHOT_TTL_MS = 6 * 60 * 60 * 1000;

const DEFAULT_AUDIO_PREFIX = "https://audio-ssl.itunes.apple.com/itunes-assets/";
const DEFAULT_COVER_PREFIX = "https://is1-ssl.mzstatic.com/image/thumb/";
const APPLE_ALBUM_ID_RE = /music\.apple\.com\/(?:[a-z]{2}\/)?album\/(?:[^/]+\/)?(\d+)/i;

// Iconic Japanese / ACG / Indie masterpieces (high recognition for TW/JP gamers)
const JRPG_ACG_RE = /\b(final fantasy|persona|shin megami tensei|megami tensei|nier|monster hunter|resident evil|devil may cry|street fighter|tekken|yakuza|like a dragon|tales of|atelier|trails|kiseki|ys|octopath|kingdom hearts|dragon quest|guilty gear|blazblue|sonic|mega man|rockman|castlevania|metal gear|silent hill|ace combat|dark souls|bloodborne|sekiro|elden ring|armored core|genshin|honkai|zenless|arknights|blue archive|nikke|punishing: gray raven|wuthering waves|undertale|deltarune|hollow knight|celeste|ori and|omori|hades|stardew valley|touhou|bayonetta|astral chain|granblue|fate\/|danganronpa|zero escape|ai: the somnium|steins;gate|umineko|higurashi|chrono|bravely default|saga|mana|seiken|star ocean|valkyrie profile|suikoden|xenogears|xenosaga|disgaea|phantom brave|fire emblem|katamari|klonoa|okami|phoenix wright|ace attorney|ghost trick|professor layton|etrian odyssey|catherine|metaphor: refantazio|soulcalibur|king of fighters|fatal fury|samurai shodown|virtua fighter|shenmue|jet set radio|phantasy star|valkyria chronicles|sakura wars|puyo puyo|bomberman|contra|gradius|pac-man|taiko|muse dash|cytus|deemo|arcaea|project diva|vocaloid|hatsune miku|hololive|needy streamer|va-11 hall-a|signalis|cuphead|cave story|shovel knight|dead cells|risk of rain)\b/i;

// Global AAA & beloved indie hits
const POPULAR_EXTRA_RE = /\b(minecraft|the witcher|cyberpunk|elder scrolls|skyrim|oblivion|morrowind|fallout|doom|halo|mass effect|dragon age|god of war|assassin'?s creed|grand theft auto|red dead|baldur'?s gate|diablo|warcraft|starcraft|overwatch|hearthstone|league of legends|valorant|apex legends|fortnite|destiny|borderlands|bioshock|dishonored|hitman|tomb raider|uncharted|the last of us|horizon zero|horizon forbidden|ghost of tsushima|death stranding|spider-man|batman|arkham|portal|half-life|left 4 dead|team fortress|counter-strike|dota|terraria|subnautica|outer wilds|disco elysium|slay the spire|vampire survivors|balatro|among us|fall guys|rocket league|alan wake|control|max payne|mafia|call of duty|battlefield|medal of honor|need for speed|forza|gran turismo|burnout|tony hawk|the sims|simcity|civilization|age of empires|command & conquer|total war|warhammer|star wars|far cry|watch dogs|splinter cell|rainbow six|rayman|prince of persia|beyond good|crash bandicoot|spyro|ratchet|jak and daxter|sly cooper|littlebigplanet|journey|gris|firewatch|life is strange|detroit: become human|heavy rain|until dawn|little nightmares|limbo|inside|furi|hotline miami|katana zero|hyper light|transistor|bastion|pyre|crypt of the necrodancer|a hat in time|psychonauts|blasphemous|lies of p|palworld|helldivers|deep rock galactic|lethal company|phasmophobia|it takes two|a way out|clair obscur|expedition 33)\b/i;

let snapshotCache = null; // { loadedAt, all, popular, jrpg_acg }

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(secureRandomFloat() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function extractAppleAlbumId(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  const m = rawUrl.match(APPLE_ALBUM_ID_RE);
  return m ? m[1] : "";
}

export function classifyVgmGame(gameName) {
  const name = String(gameName || "");
  const isJrpg = JRPG_ACG_RE.test(name);
  const isPopular = isJrpg || POPULAR_EXTRA_RE.test(name);
  return { isJrpg, isPopular };
}

export function resetVgmSnapshotCache() {
  snapshotCache = null;
}

export function parseVgmSnapshot(data) {
  if (!data || !Array.isArray(data.games)) return null;
  const audioPrefix = typeof data.audioPrefix === "string" ? data.audioPrefix : DEFAULT_AUDIO_PREFIX;
  const coverPrefix = typeof data.coverPrefix === "string" ? data.coverPrefix : DEFAULT_COVER_PREFIX;

  const all = [];
  const popular = [];
  const jrpg_acg = [];

  for (const row of data.games) {
    if (!Array.isArray(row) || row.length < 9) continue;
    const [igdbId, name, poolMask, year, albumShort, coverPath, slug, albumId, rawTracks] = row;
    if (igdbId == null || !name || !Array.isArray(rawTracks) || !rawTracks.length) continue;

    const tracks = [];
    for (const tr of rawTracks) {
      if (!Array.isArray(tr) || tr.length < 4) continue;
      const [trackId, trackName, artistName, previewPath] = tr;
      if (!previewPath) continue;
      const audioUrl = previewPath.startsWith("https://") ? previewPath : `${audioPrefix}${previewPath}`;
      tracks.push({
        trackId: String(trackId || ""),
        trackName: String(trackName || "（無曲名資料）"),
        artistName: String(artistName || "（無作曲者資料）"),
        audioUrl,
      });
    }
    if (!tracks.length) continue;

    const cover = coverPath
      ? (coverPath.startsWith("https://") ? coverPath : `${coverPrefix}${coverPath}`)
      : null;

    const entry = {
      igdbId: String(igdbId),
      name: String(name),
      poolMask: Number(poolMask) || 0,
      year: Number.isFinite(Number(year)) ? Number(year) : null,
      albumName: albumShort ? String(albumShort) : null,
      cover,
      ostdbUrl: slug ? `https://ostdb.net/games/${encodeURIComponent(slug)}` : null,
      appleMusicUrl: albumId ? `https://music.apple.com/us/album/${encodeURIComponent(String(albumId))}` : null,
      tracks,
    };

    all.push(entry);
    if ((entry.poolMask & 1) !== 0) popular.push(entry);
    if ((entry.poolMask & 2) !== 0) jrpg_acg.push(entry);
  }

  return { loadedAt: Date.now(), all, popular, jrpg_acg };
}

export async function loadVgmSnapshot(fetchImpl = fetch) {
  if (fetchImpl === fetch && snapshotCache && Date.now() - snapshotCache.loadedAt < SNAPSHOT_TTL_MS) {
    return snapshotCache;
  }

  let lastErr = null;
  for (const url of SNAPSHOT_URLS) {
    try {
      const res = await fetchImpl(url, {
        headers: { "User-Agent": UPSTREAM_UA, Accept: "application/json" },
      });
      if (!res.ok) throw new Error(`VGM Snapshot HTTP ${res.status}`);
      const parsed = parseVgmSnapshot(await res.json());
      if (parsed && parsed.all.length > 0) {
        if (fetchImpl === fetch) snapshotCache = parsed;
        return parsed;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("無法載入遊戲音樂曲庫快照");
}

function getPoolEntries(catalog, pool = "popular") {
  if (!catalog) return [];
  if (pool === "jrpg_acg" && catalog.jrpg_acg.length >= 10) return catalog.jrpg_acg;
  if (pool === "popular" && catalog.popular.length >= 10) return catalog.popular;
  return catalog.all;
}

/**
 * Picks `count` unique-game VGM questions + pool-matched distractors in < 20ms.
 */
export async function fetchVgmQuestions({
  pool = "popular",
  count = 12,
  excludeGameIds = new Set(),
  fetchImpl = fetch,
} = {}) {
  const catalog = await loadVgmSnapshot(fetchImpl);
  const poolEntries = getPoolEntries(catalog, pool);
  const excluded = excludeGameIds instanceof Set ? excludeGameIds : new Set(excludeGameIds || []);

  const fresh = shuffle(poolEntries.filter(g => !excluded.has(`vgm_g_${g.igdbId}`)));
  const candidates = fresh.length >= count
    ? fresh
    : [...fresh, ...shuffle(poolEntries.filter(g => excluded.has(`vgm_g_${g.igdbId}`)))];

  const chosen = candidates.slice(0, Math.min(count, candidates.length));
  const items = chosen.map(entry => {
    const tr = entry.tracks[Math.floor(secureRandomFloat() * entry.tracks.length)] || entry.tracks[0];
    return {
      id: `vgm_${entry.igdbId}_${tr.trackId}`,
      mode: "vgm",
      correctId: `vgm_g_${entry.igdbId}`,
      animeId: `vgm_g_${entry.igdbId}`,
      animeDisplay: entry.name,
      animeRomaji: entry.albumName,
      year: entry.year,
      type: "🎮 遊戲 OST",
      songTitle: tr.trackName,
      artists: tr.artistName,
      cover: entry.cover,
      audio: tr.audioUrl,
      mediaUrl: tr.audioUrl,
      ostdbUrl: entry.ostdbUrl,
      appleMusicUrl: entry.appleMusicUrl,
    };
  });

  const targetDist = Math.min(350, Math.max(80, count * 7));
  const distractors = [];
  const seenDist = new Set();
  for (const g of shuffle([...poolEntries])) {
    if (distractors.length >= targetDist) break;
    const gid = `vgm_g_${g.igdbId}`;
    if (seenDist.has(gid)) continue;
    seenDist.add(gid);
    distractors.push({ id: gid, label: g.name });
  }
  if (distractors.length < targetDist && pool === "jrpg_acg") {
    for (const g of shuffle([...catalog.popular])) {
      if (distractors.length >= targetDist) break;
      const gid = `vgm_g_${g.igdbId}`;
      if (seenDist.has(gid)) continue;
      seenDist.add(gid);
      distractors.push({ id: gid, label: g.name });
    }
  }

  return { items, distractors, poolTotal: poolEntries.length };
}
