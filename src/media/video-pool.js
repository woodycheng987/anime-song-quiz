/* =========================================================================
 * Single-Flight Wave Pre-Download Blob Pool & Video Window Math
 * Enforces concurrency=1 proxy downloads, 3-miss / 15s wave cooldown,
 * Retry-After backoff, and deterministic multiplayer clip windows.
 * ========================================================================= */

import { MEDIA_PROXY_PREFIX } from "../config.js";
import { safeHttpUrl } from "../ui/dom.js";

export const WAVE_ORIGIN_LIMIT = 3;
export const WAVE_COOLDOWN_MS = 15000;
export const VIDEO_REQUEST_GAP_MS = 1200;
export const PROXY_FETCH_TIMEOUT_MS = 35000;
export const BLOB_POOL_MAX_BYTES = (typeof navigator !== "undefined" && /Mobi|Android/i.test(navigator.userAgent || ""))
  ? 140 * 1024 * 1024
  : 320 * 1024 * 1024;

export function buildMediaSrcWithFragment(rawUrl, startSec = null, bypassProxy = false) {
  const safeOrig = safeHttpUrl(rawUrl);
  if (!safeOrig) return null;
  const base = (MEDIA_PROXY_PREFIX && !bypassProxy)
    ? (MEDIA_PROXY_PREFIX + encodeURIComponent(safeOrig))
    : safeOrig;
  if (Number.isFinite(startSec) && startSec > 0) {
    return `${base}#t=${Math.floor(startSec)}`;
  }
  return base;
}

export function estimateInitialStart(playMode, randFn = Math.random) {
  if (playMode === "clip10") {
    return Math.floor(18 + randFn() * 32);
  }
  return Math.floor(16 + randFn() * 38);
}

export function computeDeterministicWindow(duration, playMode, startRatio = 0.5) {
  if (!Number.isFinite(duration) || duration <= 0) {
    return { start: 0, end: null };
  }
  const r = Math.min(1, Math.max(0, Number.isFinite(startRatio) ? startRatio : 0.5));
  if (playMode === "clip10") {
    const clipLen = Math.min(10, Math.max(3, duration * 0.45));
    const headMargin = Math.min(duration * 0.12, 12);
    const tailMargin = Math.min(duration * 0.12, 10);
    const minStart = Math.max(0, Math.min(headMargin, Math.max(0, duration - clipLen)));
    const maxStart = Math.max(minStart, duration - clipLen - tailMargin);
    const start = Math.floor((minStart + r * (maxStart - minStart)) * 10) / 10;
    return {
      start,
      end: Math.min(duration, Math.round((start + clipLen) * 10) / 10),
    };
  }
  const minStart = Math.min(duration * 0.15, 15);
  const maxStart = Math.max(minStart, duration - Math.min(duration * 0.22, 20));
  const start = Math.floor((minStart + r * (maxStart - minStart)) * 10) / 10;
  return { start, end: null };
}

export function computeRandomWindow(duration, playMode, prevStart = null, randFn = Math.random) {
  if (!Number.isFinite(duration) || duration <= 0) {
    return { start: 0, end: null };
  }
  if (playMode === "clip10") {
    const clipLen = Math.min(10, Math.max(3, duration * 0.45));
    const headMargin = Math.min(duration * 0.12, 12);
    const tailMargin = Math.min(duration * 0.12, 10);
    const minStart = Math.max(0, Math.min(headMargin, Math.max(0, duration - clipLen)));
    const maxStart = Math.max(minStart, duration - clipLen - tailMargin);
    const span = maxStart - minStart;

    let start = minStart + randFn() * span;
    if (prevStart != null && span > 8) {
      const minGap = Math.min(12, span * 0.4);
      for (let i = 0; i < 8; i++) {
        const cand = minStart + randFn() * span;
        if (Math.abs(cand - prevStart) >= minGap) {
          start = cand;
          break;
        }
      }
    }
    const cleanStart = Math.floor(start * 10) / 10;
    return {
      start: cleanStart,
      end: Math.min(duration, Math.round((cleanStart + clipLen) * 10) / 10),
    };
  }

  const minStart = Math.min(duration * 0.15, 15);
  const maxStart = Math.max(minStart, duration - Math.min(duration * 0.22, 20));
  const span = maxStart - minStart;

  let start = minStart + randFn() * span;
  if (prevStart != null && span > 10) {
    const minGap = Math.min(14, span * 0.35);
    for (let i = 0; i < 8; i++) {
      const cand = minStart + randFn() * span;
      if (Math.abs(cand - prevStart) >= minGap) {
        start = cand;
        break;
      }
    }
  }
  return {
    start: Math.floor(start * 10) / 10,
    end: null,
  };
}

export function resolveInitialWindow(duration, playMode, estStart, randFn = Math.random) {
  if (!Number.isFinite(duration) || duration <= 0) {
    return { start: 0, end: null, needsSeek: false };
  }
  const safeMin = Math.min(duration * 0.12, 12);
  const clipLen = playMode === "clip10" ? Math.min(10, Math.max(3, duration * 0.45)) : 0;
  const safeMax = playMode === "clip10"
    ? Math.max(safeMin, duration - clipLen - Math.min(duration * 0.1, 8))
    : Math.max(safeMin, duration - Math.min(duration * 0.18, 16));

  if (Number.isFinite(estStart) && estStart >= safeMin && estStart <= safeMax) {
    return {
      start: estStart,
      end: playMode === "clip10" ? Math.min(duration, Math.round((estStart + clipLen) * 10) / 10) : null,
      needsSeek: false,
    };
  }
  const fallback = computeRandomWindow(duration, playMode, null, randFn);
  return { ...fallback, needsSeek: true };
}

class MediaBlobPoolManager {
  constructor() {
    this.nextVideoRequestAt = 0;
    this.videoRetryAt = 0;
    this.videoRetryStatus = 0;
    this.waveOriginCount = 0;
    this.waveFirstMissAt = 0;
    this.waveCooldownUntil = 0;
    this.preloadCooldownUntil = 0;
    this.inFlightMedia = null;
    this.pool = new Map();
    this.permanentFails = new Set();
    this.onChange = null;
  }

  _notify() {
    if (typeof this.onChange === "function") this.onChange();
  }

  syncWaveWindow(now = Date.now()) {
    if (this.waveCooldownUntil > 0 && now >= this.waveCooldownUntil) {
      this.waveCooldownUntil = 0;
      this.waveOriginCount = 0;
      this.waveFirstMissAt = 0;
    } else if (this.waveOriginCount > 0 && this.waveFirstMissAt > 0 && (now - this.waveFirstMissAt) >= WAVE_COOLDOWN_MS) {
      this.waveOriginCount = 0;
      this.waveFirstMissAt = 0;
    }
  }

  getWaveGateUntil(now = Date.now()) {
    this.syncWaveWindow(now);
    return Math.max(this.videoRetryAt, this.waveCooldownUntil, this.nextVideoRequestAt);
  }

  recordWaveOriginResult(cacheStatus, now = Date.now()) {
    this.syncWaveWindow(now);
    if (/^HIT$/i.test(String(cacheStatus || "").trim())) {
      this.nextVideoRequestAt = Math.max(this.nextVideoRequestAt, now + 200);
      return { hit: true, waveFull: false };
    }
    if (this.waveOriginCount === 0) this.waveFirstMissAt = now;
    this.waveOriginCount++;
    this.nextVideoRequestAt = Math.max(this.nextVideoRequestAt, now + VIDEO_REQUEST_GAP_MS);
    if (this.waveOriginCount >= WAVE_ORIGIN_LIMIT) {
      this.waveOriginCount = 0;
      this.waveFirstMissAt = 0;
      this.waveCooldownUntil = Math.max(this.waveCooldownUntil, now + WAVE_COOLDOWN_MS);
      return { hit: false, waveFull: true };
    }
    return { hit: false, waveFull: false };
  }

  recordVideoBackoff(response) {
    if (response.status !== 429 && response.status !== 503) return;
    const raw = (response.headers.get("Retry-After") || "").trim();
    const now = Date.now();
    const deadline = /^\d+$/.test(raw) ? now + Number(raw) * 1000 : (/[a-z]/i.test(raw) ? Date.parse(raw) : NaN);
    const until = Number.isSafeInteger(deadline) ? Math.max(now + VIDEO_REQUEST_GAP_MS, deadline) : now + WAVE_COOLDOWN_MS;
    if (until >= this.videoRetryAt) {
      this.videoRetryAt = until;
      this.videoRetryStatus = response.status;
    }
    this.waveOriginCount = 0;
    this.waveFirstMissAt = 0;
    this.waveCooldownUntil = Math.max(this.waveCooldownUntil, this.videoRetryAt);
    this.preloadCooldownUntil = Math.max(this.preloadCooldownUntil, this.videoRetryAt);
    this._notify();
  }

  getTotalBytes() {
    let total = 0;
    for (const item of this.pool.values()) {
      total += item && item.bytes ? item.bytes : 0;
    }
    return total;
  }

  put(qId, url, blob, cacheStatus = "") {
    if (!qId || !blob) return null;
    const prev = this.pool.get(qId);
    if (prev && prev.objUrl) URL.revokeObjectURL(prev.objUrl);
    const objUrl = URL.createObjectURL(blob);
    const entry = {
      qId,
      url,
      objUrl,
      bytes: blob.size || 0,
      cacheStatus,
      createdAt: Date.now(),
    };
    this.pool.set(qId, entry);
    this._notify();
    return entry;
  }

  has(qId) {
    return this.pool.has(qId);
  }

  take(qId) {
    const entry = this.pool.get(qId);
    if (!entry) return null;
    this.pool.delete(qId);
    this._notify();
    return entry;
  }

  prune(keepIds) {
    let removed = false;
    for (const [qId, entry] of this.pool.entries()) {
      if (!keepIds.has(qId)) {
        if (entry && entry.objUrl) URL.revokeObjectURL(entry.objUrl);
        this.pool.delete(qId);
        removed = true;
      }
    }
    if (removed) this._notify();
  }

  clear() {
    for (const entry of this.pool.values()) {
      if (entry && entry.objUrl) URL.revokeObjectURL(entry.objUrl);
    }
    this.pool.clear();
    this.permanentFails.clear();
    this._notify();
  }

  abortInFlight() {
    if (this.inFlightMedia && this.inFlightMedia.ctrl) {
      try { this.inFlightMedia.ctrl.abort(); } catch (_) {}
    }
  }

  runSingleFlightFetch({ kind, qId, fetchUrl, directMode = false, timeoutMs = PROXY_FETCH_TIMEOUT_MS }) {
    const safeUrl = safeHttpUrl(fetchUrl);
    if (!safeUrl) return Promise.resolve(null);
    if (!directMode && !MEDIA_PROXY_PREFIX) return Promise.resolve(null);

    if (this.inFlightMedia) {
      const busyErr = new Error("Single-flight lock busy");
      busyErr.code = "BUSY";
      return Promise.reject(busyErr);
    }

    const ctrl = new AbortController();
    const target = directMode ? safeUrl : (MEDIA_PROXY_PREFIX + encodeURIComponent(safeUrl));
    const job = {
      kind,
      qId: qId || null,
      url: safeUrl,
      ctrl,
      promise: null,
      poolReady: null,
      counted: false,
      startedAt: Date.now(),
    };

    let timeoutId = null;
    const run = (async () => {
      timeoutId = setTimeout(() => {
        try { ctrl.abort(); } catch (_) {}
      }, timeoutMs);
      this.nextVideoRequestAt = Math.max(this.nextVideoRequestAt, Date.now() + VIDEO_REQUEST_GAP_MS);
      try {
        const res = await fetch(target, { signal: ctrl.signal });
        if (!res.ok) {
          if (res.status === 429 || res.status === 503) {
            job.counted = true;
            this.recordVideoBackoff(res);
          } else {
            job.counted = true;
            this.recordWaveOriginResult("MISS", Date.now());
          }
          const err = new Error("proxy HTTP " + res.status);
          err.status = res.status;
          throw err;
        }
        const cacheHeader = (res.headers && res.headers.get("X-Proxy-Cache")) || "";
        const blob = await res.blob();
        if (ctrl.signal.aborted) {
          if (!job.counted) {
            job.counted = true;
            this.recordWaveOriginResult(cacheHeader || "MISS", Date.now());
          }
          const ab = new Error("Aborted");
          ab.name = "AbortError";
          throw ab;
        }
        job.counted = true;
        this.recordWaveOriginResult(cacheHeader, Date.now());
        return { blob, cacheStatus: cacheHeader, rawUrl: safeUrl };
      } catch (err) {
        if (!job.counted && err && err.name === "AbortError") {
          job.counted = true;
          this.recordWaveOriginResult("MISS", Date.now());
        }
        throw err;
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
        if (this.inFlightMedia === job) this.inFlightMedia = null;
        this._notify();
      }
    })();

    job.promise = run;
    this.inFlightMedia = job;
    this._notify();
    return run;
  }
}

export const blobPool = new MediaBlobPoolManager();
