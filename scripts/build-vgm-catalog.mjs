#!/usr/bin/env node
/**
 * Builds the pre-indexed, ad-free VGM track snapshot (assets/data/vgm-catalog.json)
 * from OSTDB (ostdb.net) + Apple iTunes Lookup API.
 *
 * Used by Cloudflare Worker (because Apple's WAF blocks datacenter IPs on
 * itunes.apple.com/lookup while audio-ssl.itunes.apple.com serves 200 OK!)
 * and as a fast fallback for Solo mode.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractAppleAlbumId, classifyVgmGame } from "../worker/src/vgm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_PATH = path.resolve(__dirname, "../assets/data/vgm-catalog.json");

const OSTDB_URL = "https://cdn.jsdelivr.net/gh/OSTDB/soundtracks@main/all-games.json";
const AUDIO_PREFIX = "https://audio-ssl.itunes.apple.com/itunes-assets/";
const COVER_PREFIX = "https://is1-ssl.mzstatic.com/image/thumb/";
const SKIP_TRACK_RE = /\b(sfx|sound effect|voice clip|jingle|fanfare|stinger|teaser|trailer|dialogue|narration)\b/i;

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function deterministicShuffle(arr) {
  const out = [...arr];
  let seed = 20261226;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function pickRepresentativeTracks(tracks, maxCount = 4) {
  if (!tracks.length) return [];
  const rich = tracks.filter(t => t.trackTimeMillis >= 40000 && !SKIP_TRACK_RE.test(t.trackName));
  const pool = rich.length >= 2 ? rich : tracks;
  if (pool.length <= maxCount) return pool;

  // Spread across opening main theme + early/mid soundtrack highlights
  const picks = [];
  const used = new Set();
  const window = pool.slice(0, Math.min(pool.length, 28));
  const step = Math.max(1, Math.floor(window.length / maxCount));
  for (let i = 0; i < window.length && picks.length < maxCount; i += step) {
    const tr = window[i];
    if (!used.has(tr.trackId)) {
      used.add(tr.trackId);
      picks.push(tr);
    }
  }
  for (const tr of window) {
    if (picks.length >= maxCount) break;
    if (!used.has(tr.trackId)) {
      used.add(tr.trackId);
      picks.push(tr);
    }
  }
  return picks;
}

async function lookupBatch(albumIds, attempt = 0) {
  const url = `https://itunes.apple.com/lookup?id=${albumIds.join(",")}&entity=song&country=US`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (res.status === 403 || res.status === 429) {
    if (attempt >= 4) throw new Error(`iTunes rate limited (${res.status}) after retries`);
    const wait = (attempt + 1) * 4000;
    console.warn(`  Rate limit (${res.status}), waiting ${wait}ms...`);
    await sleep(wait);
    return lookupBatch(albumIds, attempt + 1);
  }
  if (!res.ok) throw new Error(`iTunes HTTP ${res.status}`);
  return res.json();
}

async function main() {
  console.log("Fetching OSTDB all-games.json...");
  const ostRes = await fetch(OSTDB_URL);
  if (!ostRes.ok) throw new Error(`OSTDB HTTP ${ostRes.status}`);
  const ostData = await ostRes.json();

  const jrpgGames = [];
  const popularOther = [];
  const generalOther = [];
  const seen = new Set();

  for (const g of (ostData.games || [])) {
    if (!g || g.igdb_id == null || !g.game_name) continue;
    const gid = String(g.igdb_id);
    if (seen.has(gid)) continue;

    const album = (g.albums || []).find(a => a && extractAppleAlbumId(a.apple_music_url));
    if (!album) continue;
    const albumId = extractAppleAlbumId(album.apple_music_url);
    seen.add(gid);

    const { isJrpg, isPopular } = classifyVgmGame(g.game_name);
    const slug = String(g.game_url || "").replace(/^https?:\/\/ostdb\.net\/games\//i, "").replace(/\/+$/, "");
    const item = {
      igdbId: Number(g.igdb_id),
      name: String(g.game_name).trim(),
      slug,
      albumId,
      albumName: String(album.album_name || "").trim(),
      poolMask: (isPopular ? 1 : 0) | (isJrpg ? 2 : 0),
    };
    if (isJrpg) jrpgGames.push(item);
    else if (isPopular) popularOther.push(item);
    else generalOther.push(item);
  }

  // Include ALL JRPG/ACG + ALL Global Popular + 320 diverse extra OSTDB titles (~950 games total)
  const targetList = [
    ...jrpgGames,
    ...popularOther,
    ...deterministicShuffle(generalOther).slice(0, 320),
  ];
  console.log(`Targets: JRPG/ACG=${jrpgGames.length}, PopularOther=${popularOther.length}, Extra=${Math.min(320, generalOther.length)} => Total=${targetList.length}`);

  const BATCH_SIZE = 25;
  const resolved = [];
  let totalTracks = 0;

  for (let offset = 0; offset < targetList.length; offset += BATCH_SIZE) {
    const slice = targetList.slice(offset, offset + BATCH_SIZE);
    const ids = slice.map(x => x.albumId);
    const json = await lookupBatch(ids);

    const byCol = new Map();
    for (const r of (json.results || [])) {
      if (!r || r.wrapperType !== "track" || !r.previewUrl) continue;
      if (!String(r.previewUrl).startsWith(AUDIO_PREFIX)) continue;
      const cid = String(r.collectionId || "");
      if (!byCol.has(cid)) byCol.set(cid, []);
      byCol.get(cid).push({
        trackId: String(r.trackId || ""),
        trackName: String(r.trackName || "").trim(),
        artistName: String(r.artistName || "").trim(),
        releaseDate: String(r.releaseDate || ""),
        trackTimeMillis: Number(r.trackTimeMillis) || 0,
        previewPath: String(r.previewUrl).slice(AUDIO_PREFIX.length),
        coverRaw: String(r.artworkUrl100 || r.artworkUrl60 || ""),
      });
    }

    for (const g of slice) {
      const tracks = pickRepresentativeTracks(byCol.get(g.albumId) || [], 4);
      if (!tracks.length) continue;

      const yrMatch = (tracks[0].releaseDate || "").match(/^(\d{4})-/);
      const yr = yrMatch ? parseInt(yrMatch[1], 10) : null;
      const year = yr && yr >= 1975 && yr <= 2035 ? yr : null;

      let coverPath = "";
      if (tracks[0].coverRaw.startsWith(COVER_PREFIX)) {
        coverPath = tracks[0].coverRaw
          .slice(COVER_PREFIX.length)
          .replace(/\/100x100bb\.(jpg|png|webp)$/i, "/500x500bb.$1");
      }

      const albumShort = g.albumName && g.albumName.toLowerCase() !== g.name.toLowerCase()
        ? g.albumName.slice(0, 100)
        : "";

      // Compact tuple: [igdbId, name, poolMask, year, albumShort, coverPath, slug, albumId, tracks]
      // Track tuple:   [trackId, trackName, artistName, previewPath]
      resolved.push([
        g.igdbId,
        g.name,
        g.poolMask,
        year,
        albumShort,
        coverPath,
        g.slug,
        g.albumId,
        tracks.map(t => [t.trackId, t.trackName.slice(0, 100), t.artistName.slice(0, 70), t.previewPath]),
      ]);
      totalTracks += tracks.length;
    }

    const done = Math.min(offset + BATCH_SIZE, targetList.length);
    if (done % 150 === 0 || done === targetList.length) {
      console.log(`Progress: ${done}/${targetList.length} checked, ${resolved.length} games (${totalTracks} tracks) resolved.`);
    }
    if (done < targetList.length) await sleep(650);
  }

  const payload = {
    version: 1,
    generatedAt: new Date().toISOString(),
    source: "OSTDB (ostdb.net) + Apple iTunes Preview",
    audioPrefix: AUDIO_PREFIX,
    coverPrefix: COVER_PREFIX,
    counts: {
      games: resolved.length,
      tracks: totalTracks,
      popular: resolved.filter(g => (g[2] & 1) !== 0).length,
      jrpg_acg: resolved.filter(g => (g[2] & 2) !== 0).length,
    },
    games: resolved,
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  const raw = JSON.stringify(payload);
  fs.writeFileSync(OUT_PATH, raw, "utf8");
  console.log(`Saved ${OUT_PATH} (${(raw.length / 1024).toFixed(1)} KB):`, payload.counts);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
