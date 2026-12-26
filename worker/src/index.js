/**
 * Cloudflare Worker — tanime Unified Edge Proxy & Multiplayer Room Router
 *
 * 1. Media Caching Proxy (/?u=...) — 保留既有單人防 503 邊緣快取代理（v.animethemes.moe / a.animethemes.moe）
 * 2. Tokenized Multiplayer Media Proxy (/m/:roomCode/:token) — 隱藏原始檔名防劇透＋上游請求合併＋24h Edge Cache
 * 3. Multiplayer Room API & WebSocket (/api/rooms, /api/rooms/:code, /ws/room/:code) — 轉發至 SQLite QuizRoomDO
 */

import { QuizRoomDO } from "./room-do.js";
import {
  generateRoomCode,
  sanitizeRoomCode,
  VALID_ANIME_POOLS,
  VALID_RANKING_SOURCES,
  VALID_VGM_POOLS,
} from "./protocol.js";
import { fetchRankingPool } from "./rankings.js";
import { fetchVgmQuestions } from "./vgm.js";

export { QuizRoomDO };

const ALLOWED_MEDIA_HOSTS = new Set([
  "v.animethemes.moe",
  "a.animethemes.moe",
  "audio-ssl.itunes.apple.com",
]);

const DEFAULT_ALLOWED_ORIGINS = [
  "https://woodycheng987.github.io",
];

const UPSTREAM_UA = "tanime-cf-proxy/2.0 (+https://woodycheng987.github.io/anime-song-quiz/)";
const CACHE_TTL_SECONDS = 86400;
const FALLBACK_RETRY_SECONDS = 15;
const cooldownByHost = new Map();
const inFlightUpstreamByUrl = new Map(); // Coalesce concurrent requests for the same uncached media URL

function parseAllowedOrigins(env) {
  const raw = env && typeof env.ALLOWED_ORIGINS === "string" ? env.ALLOWED_ORIGINS : "";
  const list = raw
    .split(",")
    .map(s => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return list.length ? list : DEFAULT_ALLOWED_ORIGINS;
}

function isOriginAllowed(origin, env) {
  if (!origin) return true;
  const clean = origin.replace(/\/+$/, "");
  try {
    const u = new URL(clean);
    if (u.hostname === "localhost" || u.hostname === "127.0.0.1") {
      return u.protocol === "http:" || u.protocol === "https:";
    }
  } catch (_) {
    return false;
  }
  return parseAllowedOrigins(env).includes(clean);
}

function isMediaUrlAllowed(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return null;
    if (!ALLOWED_MEDIA_HOSTS.has(u.hostname.toLowerCase())) return null;
    u.hash = "";
    return u.href;
  } catch (_) {
    return null;
  }
}

function buildCorsHeaders(origin) {
  const h = new Headers();
  if (origin) {
    h.set("Access-Control-Allow-Origin", origin);
    h.set("Vary", "Origin");
  } else {
    h.set("Access-Control-Allow-Origin", "*");
  }
  h.set("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS");
  h.set("Access-Control-Allow-Headers", "Range, Accept, Content-Type");
  h.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, Content-Type, Retry-After, X-Proxy-Cache");
  return h;
}

function jsonResponse(data, status, cors) {
  const h = new Headers(cors);
  h.set("Content-Type", "application/json; charset=utf-8");
  h.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers: h });
}

function retryDeadline(value, now) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (/^\d+$/.test(raw)) return now + Number(raw) * 1000;
  if (raw && /[a-z]/i.test(raw)) return Date.parse(raw);
  return NaN;
}

async function fetchUpstream(targetUrl, rangeHeader, method) {
  const host = new URL(targetUrl).hostname;
  const cooldown = cooldownByHost.get(host);
  const remaining = cooldown && cooldown.until - Date.now();
  if (remaining > 0) {
    return new Response(null, {
      status: cooldown.status,
      headers: { "Retry-After": String(Math.ceil(remaining / 1000)) },
    });
  }

  const reqHeaders = new Headers({ "User-Agent": UPSTREAM_UA });
  if (rangeHeader) reqHeaders.set("Range", rangeHeader);

  const init = {
    method,
    headers: reqHeaders,
    redirect: "manual",
    cf: {
      cacheEverything: true,
      cacheTtlByStatus: { "200-299": CACHE_TTL_SECONDS, "400-599": -1 },
    },
  };

  let res = await fetch(targetUrl, init);
  if (res.status >= 300 && res.status < 400) {
    const safeLoc = isMediaUrlAllowed(res.headers.get("Location"));
    if (!safeLoc) {
      return new Response("Redirect host not allowed", { status: 403 });
    }
    res = await fetch(safeLoc, init);
  }

  if (res.status !== 429 && res.status !== 503) return res;

  const now = Date.now();
  const headers = new Headers(res.headers);
  let until = retryDeadline(headers.get("Retry-After"), now);
  if (!Number.isSafeInteger(until)) {
    until = now + FALLBACK_RETRY_SECONDS * 1000;
    headers.set("Retry-After", String(FALLBACK_RETRY_SECONDS));
  }
  const active = cooldownByHost.get(host);
  if (active && active.until > now && active.until > until) {
    headers.set("Retry-After", String(Math.ceil((active.until - now) / 1000)));
  } else {
    cooldownByHost.set(host, { until, status: res.status });
  }
  return new Response(res.body, { status: res.status, headers });
}

async function proxyMediaUrl(targetUrl, request, ctx, cors, coalesce = false) {
  const rangeHeader = request.headers.get("Range");
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(`https://cache.anime-song-quiz.internal/${encodeURIComponent(targetUrl)}`, {
    method: "GET",
  });

  // 1. Edge Cache lookup for full GET
  if (!rangeHeader && cache && request.method === "GET") {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const hitHeaders = new Headers(cached.headers);
        for (const [k, v] of cors.entries()) hitHeaders.set(k, v);
        hitHeaders.set("X-Proxy-Cache", "HIT");
        return new Response(cached.body, { status: cached.status, headers: hitHeaders });
      }
    } catch (_) {}
  }

  // 2. Coalesced single upstream fetch for multiplayer room fan-out
  if (coalesce && !rangeHeader && request.method === "GET") {
    let shared = inFlightUpstreamByUrl.get(targetUrl);
    if (!shared) {
      shared = (async () => {
        const up = await fetchUpstream(targetUrl, null, "GET");
        const buf = up.status === 200 ? await up.arrayBuffer() : null;
        const headers = new Headers();
        const passHeaders = ["Content-Type", "Content-Length", "Accept-Ranges", "ETag", "Last-Modified", "Retry-After"];
        for (const name of passHeaders) {
          const val = up.headers.get(name);
          if (val) headers.set(name, val);
        }
        headers.set("X-Content-Type-Options", "nosniff");
        const cfHit = up.status === 200 && /^(HIT|STALE|REVALIDATED)$/i.test(up.headers.get("CF-Cache-Status") || "");
        headers.set("X-Proxy-Cache", cfHit ? "HIT" : "MISS");
        if (up.status === 200) {
          headers.set("Cache-Control", `public, max-age=${CACHE_TTL_SECONDS}, immutable`);
          if (cache && buf) {
            ctx.waitUntil(cache.put(cacheKey, new Response(buf.slice(0), { status: 200, headers: new Headers(headers) })).catch(() => {}));
          }
        } else {
          headers.set("Cache-Control", "no-store");
        }
        return { status: up.status, buf, headers };
      })().finally(() => {
        inFlightUpstreamByUrl.delete(targetUrl);
      });
      inFlightUpstreamByUrl.set(targetUrl, shared);
    }

    try {
      const result = await shared;
      const outHeaders = new Headers(result.headers);
      for (const [k, v] of cors.entries()) outHeaders.set(k, v);
      return new Response(result.buf ? result.buf.slice(0) : null, {
        status: result.status,
        headers: outHeaders,
      });
    } catch (err) {
      return new Response("Upstream fetch failed: " + String(err && err.message || err), {
        status: 502,
        headers: cors,
      });
    }
  }

  // 3. Direct streaming proxy for Solo mode
  let upstream;
  try {
    upstream = await fetchUpstream(targetUrl, rangeHeader, request.method);
  } catch (err) {
    return new Response("Upstream fetch failed: " + String(err && err.message || err), {
      status: 502,
      headers: cors,
    });
  }

  const outHeaders = new Headers(cors);
  const passHeaders = ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified", "Retry-After"];
  for (const name of passHeaders) {
    const val = upstream.headers.get(name);
    if (val) outHeaders.set(name, val);
  }
  outHeaders.set("X-Content-Type-Options", "nosniff");
  const cfCacheHit = upstream.status === 200 && /^(HIT|STALE|REVALIDATED)$/i.test(upstream.headers.get("CF-Cache-Status") || "");
  outHeaders.set("X-Proxy-Cache", cfCacheHit ? "HIT" : "MISS");

  if (upstream.status === 200) {
    outHeaders.set("Cache-Control", `public, max-age=${CACHE_TTL_SECONDS}, immutable`);
  } else {
    outHeaders.set("Cache-Control", "no-store");
  }

  const clientRes = new Response(request.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers: outHeaders,
  });

  if (!rangeHeader && upstream.status === 200 && cache && request.method === "GET") {
    try {
      const toCache = clientRes.clone();
      ctx.waitUntil(cache.put(cacheKey, toCache));
    } catch (_) {}
  }

  return clientRes;
}

function getRoomStub(env, code) {
  if (typeof env.QUIZ_ROOMS.getByName === "function") {
    return env.QUIZ_ROOMS.getByName(code);
  }
  return env.QUIZ_ROOMS.get(env.QUIZ_ROOMS.idFromName(code));
}

export default {
  async fetch(request, env, ctx) {
    const reqUrl = new URL(request.url);
    const pathname = reqUrl.pathname;
    const origin = request.headers.get("Origin") || "";
    const cors = buildCorsHeaders(origin);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    if (!isOriginAllowed(origin, env)) {
      return new Response("Origin not allowed", { status: 403, headers: cors });
    }

    // ---- East-Asian / Japanese Anime Rankings Proxy (Bangumi & Annict): GET /api/rankings ----
    if (pathname === "/api/rankings" && request.method === "GET") {
      const source = VALID_RANKING_SOURCES.includes(reqUrl.searchParams.get("source"))
        ? reqUrl.searchParams.get("source")
        : "bangumi";
      const pool = VALID_ANIME_POOLS.includes(reqUrl.searchParams.get("pool"))
        ? reqUrl.searchParams.get("pool")
        : "popular_top300";
      const nowY = new Date().getUTCFullYear();
      let from = parseInt(reqUrl.searchParams.get("from") || "2010", 10);
      let to = parseInt(reqUrl.searchParams.get("to") || String(nowY), 10);
      if (!Number.isFinite(from)) from = 2010;
      if (!Number.isFinite(to)) to = nowY;
      from = Math.min(nowY, Math.max(1963, from));
      to = Math.min(nowY, Math.max(1963, to));
      if (from > to) [from, to] = [to, from];
      const maxItems = Math.min(200, Math.max(40, parseInt(reqUrl.searchParams.get("limit") || "140", 10) || 140));

      const cache = typeof caches !== "undefined" ? caches.default : null;
      const cacheKey = new Request(
        `https://cache.anime-song-quiz.internal/rankings/v1/${source}/${pool}/${pool === "year_popular" ? `${from}-${to}` : "global"}/${maxItems}`,
        { method: "GET" }
      );
      if (cache) {
        try {
          const hit = await cache.match(cacheKey);
          if (hit) {
            const h = new Headers(hit.headers);
            for (const [k, v] of cors.entries()) h.set(k, v);
            h.set("X-Proxy-Cache", "HIT");
            return new Response(hit.body, { status: hit.status, headers: h });
          }
        } catch (_) {}
      }

      try {
        const items = await fetchRankingPool({ source, pool, from, to, maxItems, env });
        const ttl = pool === "seasonal" ? 3600 : 14400;
        const body = JSON.stringify({
          ok: true,
          source,
          pool,
          annictConfigured: Boolean(env && env.ANNICT_TOKEN),
          items,
        });
        const h = new Headers(cors);
        h.set("Content-Type", "application/json; charset=utf-8");
        h.set("Cache-Control", `public, max-age=${ttl}`);
        h.set("X-Proxy-Cache", "MISS");
        const res = new Response(body, { status: 200, headers: h });
        if (cache && items.length > 0) {
          ctx.waitUntil(cache.put(cacheKey, res.clone()).catch(() => {}));
        }
        return res;
      } catch (err) {
        const status = err && err.code === "ANNICT_NOT_CONFIGURED" ? 503 : 502;
        return jsonResponse({
          ok: false,
          source,
          annictConfigured: Boolean(env && env.ANNICT_TOKEN),
          error: err && err.message ? err.message : "無法取得榜單資料",
        }, status, cors);
      }
    }

    // ---- Video Game Music (OSTDB + iTunes 30s Preview): GET /api/vgm ----
    if (pathname === "/api/vgm" && request.method === "GET") {
      const pool = VALID_VGM_POOLS.includes(reqUrl.searchParams.get("pool"))
        ? reqUrl.searchParams.get("pool")
        : "popular";
      const count = Math.min(30, Math.max(4, parseInt(reqUrl.searchParams.get("count") || "12", 10) || 12));
      const rawEx = reqUrl.searchParams.get("exclude") || "";
      const excludeGameIds = new Set(
        rawEx.split(",").map(s => s.trim()).filter(s => /^vgm_g_\d+$/.test(s)).slice(0, 250)
      );
      try {
        const result = await fetchVgmQuestions({ pool, count, excludeGameIds });
        return jsonResponse({
          ok: true,
          pool,
          poolTotal: result.poolTotal,
          items: result.items,
          distractors: result.distractors,
        }, 200, cors);
      } catch (err) {
        return jsonResponse({
          ok: false,
          pool,
          error: err && err.message ? err.message : "無法取得遊戲音樂題庫",
        }, 502, cors);
      }
    }

    // ---- Multiplayer Room REST: POST /api/rooms ----
    if (pathname === "/api/rooms" && request.method === "POST") {
      if (!env || !env.QUIZ_ROOMS) {
        return jsonResponse({ error: "Durable Objects 尚未綁定（QUIZ_ROOMS）" }, 501, cors);
      }
      let body = {};
      try { body = await request.json(); } catch (_) {}

      // Try up to 5 times to find an unused 6-char room code
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = generateRoomCode();
        const stub = getRoomStub(env, code);
        const summary = await stub.getSummary();
        if (!summary || !summary.exists) {
          await stub.initRoom(code, body && body.settings ? body.settings : {});
          return jsonResponse({ ok: true, roomCode: code }, 201, cors);
        }
      }
      return jsonResponse({ error: "建立房間繁忙，請稍後再試" }, 503, cors);
    }

    // ---- Multiplayer Room REST: GET /api/rooms/:code ----
    const roomInspectMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)$/);
    if (roomInspectMatch && request.method === "GET") {
      if (!env || !env.QUIZ_ROOMS) {
        return jsonResponse({ error: "Durable Objects 尚未綁定（QUIZ_ROOMS）" }, 501, cors);
      }
      const code = sanitizeRoomCode(roomInspectMatch[1]);
      if (!code) return jsonResponse({ exists: false, error: "無效的房間代碼" }, 400, cors);
      const stub = getRoomStub(env, code);
      const summary = await stub.getSummary();
      return jsonResponse(summary, summary.exists ? 200 : 404, cors);
    }

    // ---- Multiplayer WebSocket: GET /ws/room/:code ----
    const wsMatch = pathname.match(/^\/ws\/room\/([A-Za-z0-9]+)$/);
    if (wsMatch) {
      if (!env || !env.QUIZ_ROOMS) {
        return jsonResponse({ error: "Durable Objects 尚未綁定（QUIZ_ROOMS）" }, 501, cors);
      }
      const code = sanitizeRoomCode(wsMatch[1]);
      if (!code) return jsonResponse({ error: "無效的房間代碼" }, 400, cors);
      const stub = getRoomStub(env, code);
      return stub.fetch(request);
    }

    // ---- Tokenized Multiplayer Media Proxy: GET /m/:roomCode/:token ----
    const tokenMediaMatch = pathname.match(/^\/m\/([A-Za-z0-9]+)\/([A-Za-z0-9]+)$/);
    if (tokenMediaMatch && (request.method === "GET" || request.method === "HEAD")) {
      if (!env || !env.QUIZ_ROOMS) {
        return new Response("Not Configured", { status: 501, headers: cors });
      }
      const code = sanitizeRoomCode(tokenMediaMatch[1]);
      const token = tokenMediaMatch[2];
      if (!code || !token) return new Response("Bad Request", { status: 400, headers: cors });
      const stub = getRoomStub(env, code);
      const resolvedUrl = await stub.resolveMediaToken(token);
      const targetUrl = isMediaUrlAllowed(resolvedUrl);
      if (!targetUrl) {
        return new Response("Media token expired or not found", { status: 404, headers: cors });
      }
      return proxyMediaUrl(targetUrl, request, ctx, cors, true);
    }

    // ---- Legacy Solo Media Proxy & Health Check: GET /?u=... ----
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405, headers: cors });
    }

    const rawTarget = reqUrl.searchParams.get("u");
    if (!rawTarget) {
      const hasAnnict = Boolean(env && env.ANNICT_TOKEN);
      const features = ["media-proxy", "rankings-bangumi", "vgm-ostdb"];
      if (hasAnnict) features.push("rankings-annict");
      if (env && env.QUIZ_ROOMS) features.push("multiplayer-do");
      return jsonResponse({
        ok: true,
        service: "anime-song-quiz-worker",
        annictConfigured: hasAnnict,
        features,
      }, 200, cors);
    }

    const targetUrl = isMediaUrlAllowed(rawTarget);
    if (!targetUrl) {
      return new Response("Target URL not allowed", { status: 400, headers: cors });
    }

    return proxyMediaUrl(targetUrl, request, ctx, cors, false);
  },
};
