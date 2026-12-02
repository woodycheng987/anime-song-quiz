/**
 * Cloudflare Worker — AnimeThemes Media Caching Proxy
 *
 * 功能：
 * 1. 僅允許代理 v.animethemes.moe 與 a.animethemes.moe（嚴格防 SSRF / 濫用）
 * 2. 僅放行指定 Origin（預設 https://woodycheng987.github.io 與 localhost）
 * 3. 支援 Cloudflare Edge Cache + 回傳 CORS 標頭，讓前端能以「單次完整 GET」
 *    將影片載入瀏覽器 Blob，從 3~4 次 Range 請求降為最多 1 次（快取命中時 0 次）
 * 4. 上游遇到暫時性 503 時自動於邊緣延遲重試 1 次
 */

const ALLOWED_MEDIA_HOSTS = new Set([
  "v.animethemes.moe",
  "a.animethemes.moe",
]);

const DEFAULT_ALLOWED_ORIGINS = [
  "https://woodycheng987.github.io",
];

const UPSTREAM_UA = "tanime-cf-proxy/1.0 (+https://woodycheng987.github.io/anime-song-quiz/)";
const CACHE_TTL_SECONDS = 86400; // 24 小時邊緣快取

function parseAllowedOrigins(env) {
  const raw = env && typeof env.ALLOWED_ORIGINS === "string" ? env.ALLOWED_ORIGINS : "";
  const list = raw
    .split(",")
    .map(s => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return list.length ? list : DEFAULT_ALLOWED_ORIGINS;
}

function isOriginAllowed(origin, env) {
  if (!origin) return true; // 直接在網址列測試或無 Origin 的媒體請求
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
    // 移除 #t= 片段（不傳給上游）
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
  h.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  h.set("Access-Control-Allow-Headers", "Range, Accept, Content-Type");
  h.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, Content-Type, X-Proxy-Cache");
  return h;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchUpstreamWithRetry(targetUrl, rangeHeader) {
  const reqHeaders = new Headers({ "User-Agent": UPSTREAM_UA });
  if (rangeHeader) reqHeaders.set("Range", rangeHeader);

  const init = {
    method: "GET",
    headers: reqHeaders,
    redirect: "manual",
    cf: {
      cacheEverything: true,
      cacheTtl: CACHE_TTL_SECONDS,
    },
  };

  let res = await fetch(targetUrl, init);
  if (res.status === 503) {
    // 消耗並釋放 503 body，避開連線洩漏後延遲 1.2 秒重試一次
    try { await res.text(); } catch (_) {}
    await sleep(1200);
    res = await fetch(targetUrl, init);
  }
  return res;
}

export default {
  async fetch(request, env, ctx) {
    const reqUrl = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const cors = buildCorsHeaders(origin);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405, headers: cors });
    }

    // 健康檢查端點：直接在瀏覽器開啟 Worker 網址可確認是否部署成功
    const rawTarget = reqUrl.searchParams.get("u");
    if (!rawTarget) {
      cors.set("Content-Type", "application/json; charset=utf-8");
      return new Response(
        JSON.stringify({ ok: true, service: "anime-song-quiz-media-proxy" }),
        { status: 200, headers: cors }
      );
    }

    if (!isOriginAllowed(origin, env)) {
      return new Response("Origin not allowed", { status: 403, headers: cors });
    }

    const targetUrl = isMediaUrlAllowed(rawTarget);
    if (!targetUrl) {
      return new Response("Target URL not allowed", { status: 400, headers: cors });
    }

    const rangeHeader = request.headers.get("Range");
    const cache = typeof caches !== "undefined" ? caches.default : null;
    const cacheKey = new Request(`https://cache.anime-song-quiz.internal/${encodeURIComponent(targetUrl)}`, {
      method: "GET",
    });

    // 1. 若為完整 GET（無 Range），優先檢查 Cloudflare 邊緣快取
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

    // 2. 向 AnimeThemes 抓取（最多只發 1 次完整 GET，失敗 503 自動重試 1 次）
    let upstream;
    try {
      upstream = await fetchUpstreamWithRetry(targetUrl, rangeHeader);
    } catch (err) {
      return new Response("Upstream fetch failed: " + String(err && err.message || err), {
        status: 502,
        headers: cors,
      });
    }

    // 防止上游惡意重導向至非白名單網域
    if (upstream.status >= 300 && upstream.status < 400) {
      const loc = upstream.headers.get("Location");
      const safeLoc = isMediaUrlAllowed(loc);
      if (!safeLoc) {
        return new Response("Redirect host not allowed", { status: 403, headers: cors });
      }
      upstream = await fetchUpstreamWithRetry(safeLoc, rangeHeader);
    }

    const outHeaders = new Headers(cors);
    const passHeaders = ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified"];
    for (const name of passHeaders) {
      const val = upstream.headers.get(name);
      if (val) outHeaders.set(name, val);
    }
    outHeaders.set("X-Content-Type-Options", "nosniff");
    outHeaders.set("X-Proxy-Cache", "MISS");

    if (upstream.status === 200) {
      outHeaders.set("Cache-Control", `public, max-age=${CACHE_TTL_SECONDS}, immutable`);
    } else {
      outHeaders.set("Cache-Control", "no-store");
    }

    const clientRes = new Response(request.method === "HEAD" ? null : upstream.body, {
      status: upstream.status,
      headers: outHeaders,
    });

    // 3. 完整 200 回應非同步寫入 Cloudflare 邊緣快取（不阻塞串流回傳）
    if (!rangeHeader && upstream.status === 200 && cache && request.method === "GET") {
      try {
        const toCache = clientRes.clone();
        ctx.waitUntil(cache.put(cacheKey, toCache));
      } catch (_) {}
    }

    return clientRes;
  },
};
