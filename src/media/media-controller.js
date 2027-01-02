/* =========================================================================
 * Unified Media Controller (Audio / 4-Slot Video + Blob Pool / YouTube)
 * Drives both Solo mode (with wave prefetching) and Multiplayer mode
 * (with Ready-Barrier pre-buffering, deterministic clip sync & scrubber lock).
 * ========================================================================= */

import { MEDIA_PROXY_PREFIX } from "../config.js";
import { el, fmtTime, safeHttpUrl } from "../ui/dom.js";
import { loadVolume, saveVolume } from "../state/solo-store.js";
import { YT_ID_RE } from "../api/vocadb.js";
import { YouTubeAudioAdapter } from "./youtube-adapter.js";
import {
  blobPool,
  WAVE_ORIGIN_LIMIT,
  WAVE_COOLDOWN_MS,
  VIDEO_REQUEST_GAP_MS,
  BLOB_POOL_MAX_BYTES,
  buildMediaSrcWithFragment,
  estimateInitialStart,
  resolveInitialWindow,
  computeRandomWindow,
  computeDeterministicWindow,
} from "./video-pool.js";

const VOCA_MAX_AUTO_SKIP = 6;
const isYtMode = m => m === "vocaloid" || m === "yt_playlist";
const isAudioMode = m => m === "audio" || m === "vgm";

export class MediaController {
  constructor() {
    this.audio = null;
    this.preloadAudio = null;
    this.videoSlots = [];
    this.ytMedia = null;

    this.slotCleanups = [null, null, null, null];
    this.slotState = [null, null, null, null];
    this.slotBlobUrls = [null, null, null, null];
    this.activeVideoIdx = 0;

    this.mode = "audio"; // active media mode: "audio" | "video" | "vocaloid"
    this.isMultiplayer = false;
    this.answered = false;
    this.clipRange = null;
    this.videoPlayMode = "random_seek";
    this.videoAudioMode = "unmuted";
    this.videoPreloadCount = 6;
    this.curQuestion = null;
    this.scrubberLocked = false;

    this.savedVol = loadVolume();
    this.userMuted = false;
    this.mpWaitingForGo = false;
    this.curObjUrl = null;
    this.mediaToken = null;
    this.activeVideoRetry = null;
    this.activeProxyCacheStatus = "";
    this.preloadScheduleTimer = null;
    this.preloadHudTicker = null;

    this.vocaAttempt = null;
    this.vocaAutoSkipStreak = 0;

    // External callbacks wired by SoloEngine / MultiEngine
    this.hooks = {
      getPool: () => [],
      ensurePool: async () => {},
      onSoloVocaAutoSkip: () => {},
      onMpYtError: () => {},
      onMpAutoplayBlocked: () => {},
    };
  }

  init() {
    this.audio = el("audio");
    this.preloadAudio = el("preload-audio");
    this.videoSlots = [el("video-a"), el("video-b"), el("video-c"), el("video-d")];
    this.ytMedia = new YouTubeAudioAdapter(el("yt-holder"));

    this.audio.volume = this.savedVol;
    for (const v of this.videoSlots) v.volume = this.savedVol;
    this.ytMedia.volume = this.savedVol;
    el("vol").value = String(this.savedVol);

    blobPool.onChange = () => this.updatePreloadPill();

    this._bindDomControls();
    this._bindMediaEvents(this.audio, "audio");
    this._bindMediaEvents(this.ytMedia, "vocaloid");
    for (let i = 0; i < this.videoSlots.length; i++) {
      this._bindMediaEvents(this.videoSlots[i], "video", i);
    }
    this.ytMedia.addEventListener("playing", () => this._onVocaPlaying());
    this.syncMuteIcon();
  }

  setHooks(hooks) {
    this.hooks = { ...this.hooks, ...hooks };
  }

  configureContext({ mode, isMultiplayer = false, videoPlayMode = "random_seek", videoAudioMode = "unmuted", videoPreloadCount = 6, curQuestion = null }) {
    this.mode = mode;
    this.isMultiplayer = isMultiplayer;
    this.videoPlayMode = videoPlayMode;
    this.videoAudioMode = videoAudioMode;
    this.videoPreloadCount = videoPreloadCount;
    this.curQuestion = curQuestion;
    this.answered = false;
    this.scrubberLocked = isMultiplayer;
    this._syncControlLocks();
  }

  setAnswered(answered) {
    this.answered = Boolean(answered);
    if (answered) {
      this.mpWaitingForGo = false;
      this.scrubberLocked = false;
      this._syncControlLocks();
      if (isYtMode(this.mode)) this.revealVocaloidPv();
      if (this.mode === "video") this.updateVideoHud();
    }
  }

  _syncControlLocks() {
    const locked = this.isMultiplayer && this.scrubberLocked && !this.answered;
    el("seek").disabled = locked;
    el("back10").disabled = locked;
    el("fwd10").disabled = locked;
    el("chorusbtn").disabled = locked;
    if (locked) {
      el("chorusbtn").classList.add("hidden");
    } else {
      el("chorusbtn").classList.remove("hidden");
    }
  }

  getActiveVideo() {
    return this.videoSlots[this.activeVideoIdx];
  }

  getActiveMedia() {
    if (this.mode === "video") return this.getActiveVideo();
    if (isYtMode(this.mode)) return this.ytMedia;
    return this.audio;
  }

  getPinnedPoolIds() {
    const pinned = [];
    for (let i = 0; i < this.slotState.length; i++) {
      if (i !== this.activeVideoIdx && this.slotState[i] && !this.slotState[i].failed && this.slotState[i].qId) {
        pinned.push(this.slotState[i].qId);
      }
    }
    return pinned;
  }

  getEffectivePreloadLimit() {
    const maxAllowed = MEDIA_PROXY_PREFIX ? 8 : 3;
    return Math.min(maxAllowed, Math.max(0, this.videoPreloadCount || 0));
  }

  getPreloadDelays() {
    if (MEDIA_PROXY_PREFIX) {
      return { firstMs: 350, nextMs: 200, cooldownMs: WAVE_COOLDOWN_MS };
    }
    return { firstMs: 5500, nextMs: 9000, cooldownMs: 28000 };
  }

  _setEqPlaying(playing) {
    const on = Boolean(playing);
    const eq = el("cover-eq");
    if (eq) eq.classList.toggle("playing", on);
    const wrap = el("cover-wrap");
    if (wrap) wrap.classList.toggle("is-playing", on);
  }

  setBuffering(on, msg = "") {
    const b = el("bufmsg");
    if (on) {
      b.textContent = msg || (this.mode === "video" ? "載入影片中…" : "載入歌曲中…");
      el("playbtn").disabled = true;
    } else {
      b.textContent = msg;
      el("playbtn").disabled = false;
    }
  }

  syncMuteIcon() {
    if (this.isMultiplayer && this.mpWaitingForGo) {
      el("mutebtn").textContent = (this.userMuted || this.savedVol === 0) ? "🔇" : "🔊";
      return;
    }
    const m = this.getActiveMedia();
    if (!m) return;
    el("mutebtn").textContent = (m.muted || m.volume === 0) ? "🔇" : "🔊";
    if (this.mode === "video") this.updateVideoHud();
  }

  updateVideoHud() {
    if (this.mode !== "video") return;
    const v = this.getActiveVideo();
    const ncLabel = this.curQuestion && this.curQuestion.videoNc ? "無字幕 (NC)" : "一般版";
    const proxyTag = (MEDIA_PROXY_PREFIX || this.isMultiplayer)
      ? (this.activeProxyCacheStatus === "HIT" ? " · ⚡ 邊緣快取命中" : " · ⚡ 代理快取")
      : "";
    let clipText = "準備中…";
    if (this.clipRange) {
      if (this.videoPlayMode === "clip10" && this.clipRange.end != null && !this.answered) {
        clipText = `隨機 10 秒循環 ${fmtTime(this.clipRange.start)}–${fmtTime(this.clipRange.end)}`;
      } else if (this.answered) {
        clipText = "已解鎖完整影片";
      } else {
        clipText = `隨機空降 ${fmtTime(this.clipRange.start)}`;
      }
    }
    el("video-badge").textContent = `🎬 ${ncLabel}${proxyTag} · ${clipText}`;

    const pill = el("video-unmute-pill");
    if (v && (v.muted || v.volume === 0)) {
      pill.classList.remove("hidden");
      pill.textContent = this.answered ? "🔇 點此開啟聲音" : "🔇 靜音盲猜中 · 點此開聲";
    } else {
      pill.classList.add("hidden");
    }
    this.updatePreloadPill();
  }

  _ensurePreloadHudTicker(needTick) {
    if (needTick && !this.preloadHudTicker) {
      this.preloadHudTicker = setInterval(() => this.updatePreloadPill(), 1000);
    } else if (!needTick && this.preloadHudTicker) {
      clearInterval(this.preloadHudTicker);
      this.preloadHudTicker = null;
    }
  }

  updatePreloadPill() {
    const pill = el("video-preload-pill");
    if (!pill) return;
    if (this.mode !== "video" || this.isMultiplayer) {
      pill.classList.add("hidden");
      this._ensurePreloadHudTicker(false);
      return;
    }
    const now = Date.now();
    blobPool.syncWaveWindow(now);
    const maxPre = this.getEffectivePreloadLimit();
    if (maxPre <= 0) {
      pill.classList.add("hidden");
      this._ensurePreloadHudTicker(false);
      return;
    }

    let readyCount = 0;
    if (MEDIA_PROXY_PREFIX) {
      readyCount = blobPool.pool.size;
    } else {
      for (let i = 0; i < this.slotState.length; i++) {
        if (i !== this.activeVideoIdx && this.slotState[i] && this.slotState[i].ready && !this.slotState[i].failed) {
          readyCount++;
        }
      }
    }

    const retryRemainSec = blobPool.videoRetryAt > now ? Math.ceil((blobPool.videoRetryAt - now) / 1000) : 0;
    const waveCdSec = blobPool.waveCooldownUntil > now ? Math.ceil((blobPool.waveCooldownUntil - now) / 1000) : 0;
    const isPrefetching = !!(blobPool.inFlightMedia && blobPool.inFlightMedia.kind === "prefetch");
    const memFull = MEDIA_PROXY_PREFIX && blobPool.getTotalBytes() >= BLOB_POOL_MAX_BYTES;

    pill.classList.remove("preload-ok", "cooldown");
    let needTick = false;

    if (retryRemainSec > 0) {
      pill.textContent = readyCount > 0
        ? `🛡️ 限流冷卻 ${retryRemainSec}s（已備 ${readyCount} 題）`
        : `🛡️ 限流冷卻 ${retryRemainSec}s`;
      pill.classList.add("cooldown");
      pill.classList.remove("hidden");
      needTick = true;
    } else if (MEDIA_PROXY_PREFIX && isPrefetching) {
      const waveStep = Math.min(WAVE_ORIGIN_LIMIT, blobPool.waveOriginCount + 1);
      pill.textContent = `⬇️ 預載中 ${readyCount}/${maxPre} 題（本波 ${waveStep}/${WAVE_ORIGIN_LIMIT}）`;
      pill.classList.add("preload-ok");
      pill.classList.remove("hidden");
    } else if (MEDIA_PROXY_PREFIX && readyCount < maxPre && !memFull && waveCdSec > 0) {
      pill.textContent = `📦 已預載 ${readyCount}/${maxPre} 題 · ⏳ 下波 ${waveCdSec}s`;
      pill.classList.add("cooldown");
      pill.classList.remove("hidden");
      needTick = true;
    } else if (readyCount > 0) {
      if (MEDIA_PROXY_PREFIX && memFull && readyCount < maxPre) {
        pill.textContent = `📦 已預載 ${readyCount} 題（記憶體上限）`;
      } else if (readyCount >= maxPre) {
        pill.textContent = `📦 已預載 ${maxPre}/${maxPre} 題（已滿）`;
      } else {
        pill.textContent = `📦 已預載 ${readyCount}/${maxPre} 題`;
      }
      pill.classList.add("preload-ok");
      pill.classList.remove("hidden");
    } else if (now < blobPool.preloadCooldownUntil) {
      const cdSec = Math.ceil((blobPool.preloadCooldownUntil - now) / 1000);
      pill.textContent = `🛡️ 限流保護冷卻 ${cdSec}s`;
      pill.classList.add("cooldown");
      pill.classList.remove("hidden");
      needTick = true;
    } else {
      pill.classList.add("hidden");
    }
    this._ensurePreloadHudTicker(needTick);
  }

  _clearActiveRetry() {
    if (this.activeVideoRetry) {
      clearTimeout(this.activeVideoRetry.slowTimer);
      if (this.activeVideoRetry.timer) clearTimeout(this.activeVideoRetry.timer);
    }
    this.activeVideoRetry = null;
    const rb = el("retrybtn");
    if (rb) rb.classList.add("hidden");
  }

  _triggerPreloadCooldown(ms) {
    const wait = ms != null ? ms : this.getPreloadDelays().cooldownMs;
    const until = Date.now() + wait;
    if (until > blobPool.preloadCooldownUntil) blobPool.preloadCooldownUntil = until;
    if (this.preloadScheduleTimer) {
      clearTimeout(this.preloadScheduleTimer);
      this.preloadScheduleTimer = null;
    }
    for (let i = 0; i < this.slotState.length; i++) {
      if (i === this.activeVideoIdx) continue;
      const st = this.slotState[i];
      if (st && !st.ready) this._resetVideoSlot(i);
    }
    this.updatePreloadPill();
  }

  _resetVideoSlot(idx) {
    if (this.slotCleanups[idx]) {
      this.slotCleanups[idx]();
      this.slotCleanups[idx] = null;
    }
    if (this.slotState[idx] && this.slotState[idx].retryTimer) {
      clearTimeout(this.slotState[idx].retryTimer);
    }
    this.slotState[idx] = null;
    const v = this.videoSlots[idx];
    if (v) {
      v.classList.remove("active");
      try { v.pause(); } catch (_) {}
      v.removeAttribute("src");
      try { v.load(); } catch (_) {}
      v.muted = true;
    }
    if (this.slotBlobUrls[idx]) {
      URL.revokeObjectURL(this.slotBlobUrls[idx]);
      this.slotBlobUrls[idx] = null;
    }
  }

  stopVocaloidPlayback() {
    if (this.vocaAttempt) {
      clearTimeout(this.vocaAttempt.watchdog);
      this.vocaAttempt = null;
    }
    if (this.ytMedia) this.ytMedia.stop();
    const frame = el("yt-frame");
    if (frame) frame.classList.remove("revealed");
  }

  _releaseIframeFocus() {
    try {
      if (document.activeElement && document.activeElement.tagName === "IFRAME") {
        document.activeElement.blur();
        window.focus();
      }
    } catch (_) {}
  }

  stopActive() {
    this._releaseIframeFocus();
    this.mpWaitingForGo = false;
    this.mediaToken = Symbol("stopped");
    this.clipRange = null;
    this._clearActiveRetry();
    this._setEqPlaying(false);
    try { this.audio.pause(); } catch (_) {}
    this.audio.removeAttribute("src");
    try { this.audio.load(); } catch (_) {}
    this.stopVocaloidPlayback();
    this._resetVideoSlot(this.activeVideoIdx);

    if (this.curObjUrl) {
      URL.revokeObjectURL(this.curObjUrl);
      this.curObjUrl = null;
    }
    el("video-frame").classList.remove("seeking");
    el("playbtn").textContent = "▶";
    this.updatePreloadPill();
  }

  stopAll() {
    if (this.preloadScheduleTimer) {
      clearTimeout(this.preloadScheduleTimer);
      this.preloadScheduleTimer = null;
    }
    this._ensurePreloadHudTicker(false);
    blobPool.abortInFlight();
    blobPool.clear();
    this.stopActive();
    for (let i = 0; i < this.videoSlots.length; i++) {
      if (i !== this.activeVideoIdx) this._resetVideoSlot(i);
    }
    this.updatePreloadPill();
  }

  /* =====================================================================
   * SOLO MODE MEDIA LOADERS
   * ===================================================================== */

  prewarmNextSoloTrack() {
    if (MEDIA_PROXY_PREFIX || this.isMultiplayer) return;
    const pool = this.hooks.getPool();
    if (!isAudioMode(this.mode) || !this.preloadAudio || pool.length === 0) return;
    const nextQ = pool[pool.length - 1];
    const safeNext = nextQ && safeHttpUrl(nextQ.audio);
    if (safeNext && this.preloadAudio.getAttribute("src") !== safeNext) {
      this.preloadAudio.src = safeNext;
    }
  }

  async loadSoloAudio(orig) {
    this.stopActive();
    this.audio.muted = this.userMuted;
    this.audio.volume = this.savedVol;
    const safeOrig = safeHttpUrl(orig);
    if (!safeOrig) {
      this.setBuffering(false, "音訊網址無效，請按「略過」換一首。");
      return;
    }
    this.setBuffering(true, "載入歌曲中…");
    this.syncMuteIcon();
    const token = Symbol("audio");
    this.mediaToken = token;

    if (MEDIA_PROXY_PREFIX && this.mode !== "vgm") {
      let loaded = false;
      let fallbackDirect = false;
      while (this.mediaToken === token) {
        if (blobPool.inFlightMedia) {
          this.setBuffering(true, "⏳ 等待上一筆媒體下載完成…");
          await blobPool.inFlightMedia.promise.catch(() => {});
          continue;
        }
        const now = Date.now();
        const gateUntil = blobPool.getWaveGateUntil(now);
        if (gateUntil > now) {
          const sec = Math.ceil((gateUntil - now) / 1000);
          if (blobPool.videoRetryAt > now) {
            this.setBuffering(true, `音訊來源回應 HTTP ${blobPool.videoRetryStatus}，${sec} 秒後載入…`);
          } else if (blobPool.waveCooldownUntil > now) {
            this.setBuffering(true, `⏳ 本波額度冷卻中，${sec} 秒後載入歌曲…`);
          }
          await new Promise(r => setTimeout(r, Math.min(gateUntil - now, 500)));
          continue;
        }
        try {
          const res = await blobPool.runSingleFlightFetch({
            kind: "audio",
            qId: this.curQuestion && this.curQuestion.id,
            fetchUrl: safeOrig,
          });
          if (this.mediaToken !== token) return;
          if (res && res.blob) {
            this.curObjUrl = URL.createObjectURL(res.blob);
            this.audio.src = this.curObjUrl;
            loaded = true;
          }
          break;
        } catch (err) {
          if (this.mediaToken !== token) return;
          if (err && err.code === "BUSY") continue;
          if (err && (err.status === 429 || err.status === 503)) continue;
          if (err instanceof TypeError || (err && (err.status === 403 || err.status === 404))) {
            fallbackDirect = true;
            break;
          }
          this.setBuffering(false, "音訊載入失敗，請按「略過」換一首。");
          return;
        }
      }
      if (this.mediaToken !== token) return;
      if (!loaded && fallbackDirect) this.audio.src = safeOrig;
      else if (!loaded) return;
    } else {
      this.audio.src = safeOrig;
    }

    if (this.mediaToken !== token) return;
    this.audio.currentTime = 0;
    try {
      await this.audio.play();
      if (this.mediaToken === token) this.setBuffering(false);
    } catch (err) {
      if (this.mediaToken !== token) return;
      if (err && err.name === "NotAllowedError") {
        this.setBuffering(false, "瀏覽器已阻擋自動播放，請按 ▶ 開始播放");
      } else {
        this.setBuffering(false);
      }
    }
  }

  loadSoloVideo(q) {
    const urls = (Array.isArray(q && q.videoUrls) && q.videoUrls.length)
      ? q.videoUrls.filter(Boolean)
      : (q && q.video ? [q.video] : []);

    if (!urls.length) {
      this.stopActive();
      this.setBuffering(false, "影片網址無效，請按「略過」換一題。");
      return;
    }

    const pooledBlob = blobPool.take(q.id);
    if (pooledBlob && pooledBlob.objUrl) {
      this.stopActive();
      const v = this.getActiveVideo();
      v.classList.add("active");
      const token = Symbol("video");
      this.mediaToken = token;
      this.clipRange = null;
      this.activeVideoRetry = { token, urls, urlIdx: 0, retries: 0, timer: null };
      v.muted = this.videoAudioMode === "muted";
      v.volume = this.savedVol;
      this.syncMuteIcon();
      el("video-mask-msg").textContent = "⚡ 命中預下載緩衝，正在空降片段…";
      this.setBuffering(true, "載入預下載影片…");
      this._mountSoloVideoBlob(token, pooledBlob.objUrl, pooledBlob.cacheStatus);
      return;
    }

    let hitSlotIdx = -1;
    for (let i = 0; i < this.slotState.length; i++) {
      if (i === this.activeVideoIdx) continue;
      const st = this.slotState[i];
      if (st && st.qId === q.id && !st.failed && st.playMode === this.videoPlayMode) {
        hitSlotIdx = i;
        break;
      }
    }

    if (hitSlotIdx !== -1) {
      const hit = this.slotState[hitSlotIdx];
      this.slotState[hitSlotIdx] = null;
      if (hit.retryTimer) clearTimeout(hit.retryTimer);
      if (this.slotCleanups[hitSlotIdx]) {
        this.slotCleanups[hitSlotIdx]();
        this.slotCleanups[hitSlotIdx] = null;
      }
      this.stopActive();
      this.activeVideoIdx = hitSlotIdx;
      const v = this.getActiveVideo();
      v.classList.add("active");
      v.muted = this.videoAudioMode === "muted";
      v.volume = this.savedVol;

      const token = Symbol("video");
      this.mediaToken = token;
      this.activeProxyCacheStatus = hit.cacheStatus || "";
      this.activeVideoRetry = { token, urls: hit.urls, urlIdx: hit.urlIdx, retries: 0, timer: null };
      this.syncMuteIcon();

      if (hit.ready && hit.win && v.readyState >= 2) {
        this.clipRange = hit.win;
        this.setBuffering(false);
        this._playRevealedActiveVideo(token);
        return;
      }

      el("video-frame").classList.add("seeking");
      el("video-mask-msg").textContent = "⚡ 預載緩衝即將完成…";
      el("chorusbtn").disabled = true;
      this.setBuffering(true, "完成預載緩衝中…");
      this._showRetryIfSlow(this.activeVideoRetry);

      let settled = false;
      const onPromotedReady = () => {
        if (settled || this.mediaToken !== token || v.error) return;
        settled = true;
        if (hit.win) {
          this.clipRange = hit.win;
          this._playRevealedActiveVideo(token);
        } else if (Number.isFinite(v.duration) && v.duration > 0) {
          const res = resolveInitialWindow(v.duration, this.videoPlayMode, hit.estStart);
          this.clipRange = { start: res.start, end: res.end };
          if (res.needsSeek || Math.abs((v.currentTime || 0) - res.start) > 3) {
            this._seekActiveVideoToRandom(token, false, this.clipRange);
          } else {
            this._playRevealedActiveVideo(token);
          }
        }
      };

      if (hit.win) {
        this.clipRange = hit.win;
        if (!v.seeking && v.readyState >= 2) onPromotedReady();
        else {
          v.addEventListener("seeked", onPromotedReady, { once: true });
          v.addEventListener("canplay", onPromotedReady, { once: true });
          setTimeout(onPromotedReady, 5500);
        }
      } else if (v.readyState >= 1 && Number.isFinite(v.duration) && v.duration > 0) {
        onPromotedReady();
      } else {
        v.addEventListener("loadedmetadata", onPromotedReady, { once: true });
      }
      return;
    }

    this.stopActive();
    const v = this.getActiveVideo();
    v.classList.add("active");
    const token = Symbol("video");
    this.mediaToken = token;
    this.clipRange = null;
    this.activeVideoRetry = { token, urls, urlIdx: 0, retries: 0, timer: null };
    v.muted = this.videoAudioMode === "muted";
    v.volume = this.savedVol;
    this.syncMuteIcon();
    el("video-mask-msg").textContent = "🎲 正在載入並隨機抽取片段…";
    this.setBuffering(true, "載入影片中…");
    this._startActiveVideoSrc(token, urls[0]);
  }

  _playRevealedActiveVideo(token) {
    if (this.mediaToken !== token) return;
    clearTimeout(this.activeVideoRetry && this.activeVideoRetry.slowTimer);
    const v = this.getActiveVideo();
    el("video-frame").classList.remove("seeking");
    if (!this.isMultiplayer || this.answered) el("chorusbtn").disabled = false;
    el("retrybtn").classList.add("hidden");
    if (Number.isFinite(v.duration) && v.duration > 0) {
      el("dur").textContent = fmtTime(v.duration);
      el("seek").value = (v.currentTime / v.duration) * 100;
    }
    el("cur").textContent = fmtTime(v.currentTime);
    this.updateVideoHud();

    v.play().then(() => {
      if (this.mediaToken === token) {
        this.setBuffering(false);
        if (!this.isMultiplayer) this.schedulePreloadVideos(this.getPreloadDelays().firstMs);
      }
    }).catch(err => {
      if (this.mediaToken !== token) return;
      if (err && err.name === "NotAllowedError") {
        this.setBuffering(false, "瀏覽器已阻擋自動播放，請按 ▶ 開始播放（或先點 🔇 靜音播放）");
      } else {
        this.setBuffering(false);
      }
      if (!this.isMultiplayer) this.schedulePreloadVideos(this.getPreloadDelays().firstMs);
    });
  }

  _seekActiveVideoToRandom(token, isReroll = false, forcedWin = null) {
    const v = this.getActiveVideo();
    if (this.mediaToken !== token || !v.src) return;
    const dur = v.duration;
    const prevStart = isReroll && this.clipRange ? this.clipRange.start : null;
    const win = forcedWin || computeRandomWindow(dur, this.videoPlayMode, prevStart);
    this.clipRange = win;
    this.updateVideoHud();

    const frame = el("video-frame");
    frame.classList.add("seeking");
    el("video-mask-msg").textContent = isReroll ? "🎲 正在切換隨機片段…" : "🎲 正在隨機空降片段…";
    el("chorusbtn").disabled = true;

    let finished = false;
    const finishSeek = () => {
      if (finished || this.mediaToken !== token) return;
      finished = true;
      this._playRevealedActiveVideo(token);
    };

    v.addEventListener("seeked", finishSeek, { once: true });
    setTimeout(() => {
      if (!finished && this.mediaToken === token && !v.error) finishSeek();
    }, 5500);

    v.preload = "auto";
    try { v.currentTime = win.start; } catch (_) { finishSeek(); }
  }

  _showRetryIfSlow(retry) {
    clearTimeout(retry.slowTimer);
    retry.slowTimer = setTimeout(() => {
      if (this.activeVideoRetry !== retry || !el("playbtn").disabled || blobPool.videoRetryAt > Date.now()) return;
      el("retrybtn").classList.remove("hidden");
      const msg = "影片仍在載入，可繼續等待、重新載入或略過這題。";
      el("video-mask-msg").textContent = msg;
      el("bufmsg").textContent = msg;
    }, 15000);
  }

  _mountSoloVideoBlob(token, objUrl, cacheStatus = "") {
    if (this.mediaToken !== token || !objUrl) {
      if (objUrl) URL.revokeObjectURL(objUrl);
      return;
    }
    const v = this.getActiveVideo();
    if (this.slotCleanups[this.activeVideoIdx]) {
      this.slotCleanups[this.activeVideoIdx]();
      this.slotCleanups[this.activeVideoIdx] = null;
    }
    if (this.slotBlobUrls[this.activeVideoIdx] && this.slotBlobUrls[this.activeVideoIdx] !== objUrl) {
      URL.revokeObjectURL(this.slotBlobUrls[this.activeVideoIdx]);
    }
    this.slotBlobUrls[this.activeVideoIdx] = objUrl;
    this.activeProxyCacheStatus = cacheStatus || "";

    el("video-frame").classList.add("seeking");
    el("chorusbtn").disabled = true;

    const onMeta = () => {
      this.slotCleanups[this.activeVideoIdx] = null;
      if (this.mediaToken !== token) return;
      el("dur").textContent = fmtTime(v.duration);
      const win = computeRandomWindow(v.duration, this.videoPlayMode);
      this.clipRange = { start: win.start, end: win.end };
      this._seekActiveVideoToRandom(token, false, this.clipRange);
    };
    v.addEventListener("loadedmetadata", onMeta, { once: true });
    this.slotCleanups[this.activeVideoIdx] = () => v.removeEventListener("loadedmetadata", onMeta);
    v.preload = "auto";
    v.src = objUrl;
  }

  _startActiveVideoSrc(token, rawUrl, bypassProxy = false) {
    if (this.mediaToken !== token) return;
    const retry = this.activeVideoRetry;
    if (!retry) return;
    const activeQId = this.curQuestion && this.curQuestion.id;

    if (MEDIA_PROXY_PREFIX && !bypassProxy && blobPool.inFlightMedia) {
      if (activeQId && blobPool.inFlightMedia.qId === activeQId && blobPool.inFlightMedia.poolReady) {
        el("video-mask-msg").textContent = "⚡ 預載緩衝即將完成…";
        this.setBuffering(true, "完成預載緩衝中…");
        blobPool.inFlightMedia.poolReady.then(() => {
          if (this.mediaToken !== token) return;
          const entry = blobPool.take(activeQId);
          if (entry && entry.objUrl) this._mountSoloVideoBlob(token, entry.objUrl, entry.cacheStatus);
          else this._startActiveVideoSrc(token, rawUrl, bypassProxy);
        }).catch(() => {
          if (this.mediaToken === token) this._startActiveVideoSrc(token, rawUrl, bypassProxy);
        });
        return;
      }
      const waitMsg = "⏳ 等待上一筆下載完成（單請求保護中）…";
      el("video-mask-msg").textContent = waitMsg;
      this.setBuffering(true, waitMsg);
      blobPool.inFlightMedia.promise.finally(() => {
        if (this.mediaToken === token) this._startActiveVideoSrc(token, rawUrl, bypassProxy);
      });
      return;
    }

    const now = Date.now();
    const gateUntil = (MEDIA_PROXY_PREFIX && !bypassProxy)
      ? blobPool.getWaveGateUntil(now)
      : Math.max(blobPool.videoRetryAt, blobPool.nextVideoRequestAt);
    const waitMs = gateUntil - now;
    if (waitMs > 0) {
      if (blobPool.videoRetryAt > now) {
        const seconds = Math.ceil((blobPool.videoRetryAt - now) / 1000);
        const msg = `影片來源回應 HTTP ${blobPool.videoRetryStatus}，${seconds} 秒後載入目前這題。`;
        el("video-mask-msg").textContent = msg;
        this.setBuffering(true, msg);
      } else if (MEDIA_PROXY_PREFIX && !bypassProxy && blobPool.waveCooldownUntil > now) {
        const seconds = Math.ceil((blobPool.waveCooldownUntil - now) / 1000);
        const msg = `⏳ 本波 3 題額度冷卻中，${seconds} 秒後自動載入下一波…`;
        el("video-mask-msg").textContent = msg;
        this.setBuffering(true, msg);
      }
      retry.timer = setTimeout(() => this._startActiveVideoSrc(token, rawUrl, bypassProxy), Math.min(waitMs, 500));
      return;
    }
    retry.timer = null;
    this._showRetryIfSlow(retry);

    const v = this.getActiveVideo();
    const estStart = estimateInitialStart(this.videoPlayMode);

    if (this.slotCleanups[this.activeVideoIdx]) {
      this.slotCleanups[this.activeVideoIdx]();
      this.slotCleanups[this.activeVideoIdx] = null;
    }

    el("video-frame").classList.add("seeking");
    el("chorusbtn").disabled = true;

    if (MEDIA_PROXY_PREFIX && !bypassProxy) {
      this.activeProxyCacheStatus = "";
      el("video-mask-msg").textContent = "⚡ 正在透過單通道邊緣快取載入影片…";
      blobPool.runSingleFlightFetch({ kind: "active", qId: activeQId, fetchUrl: rawUrl }).then(res => {
        if (!res || !res.blob) return;
        if (this.mediaToken !== token) {
          const pool = this.hooks.getPool();
          if (activeQId && pool.some(item => item.id === activeQId)) {
            blobPool.put(activeQId, res.rawUrl, res.blob, res.cacheStatus);
          }
          return;
        }
        const objUrl = URL.createObjectURL(res.blob);
        this._mountSoloVideoBlob(token, objUrl, res.cacheStatus);
      }).catch(err => {
        if (err && err.code === "BUSY") {
          if (this.mediaToken === token) this._startActiveVideoSrc(token, rawUrl, bypassProxy);
          return;
        }
        this._handleProxyVideoError(err, token, rawUrl);
      });
      return;
    }

    blobPool.nextVideoRequestAt = now + VIDEO_REQUEST_GAP_MS;
    const onMeta = () => {
      this.slotCleanups[this.activeVideoIdx] = null;
      if (this.mediaToken !== token) return;
      el("dur").textContent = fmtTime(v.duration);
      const resolved = resolveInitialWindow(v.duration, this.videoPlayMode, estStart);
      this.clipRange = { start: resolved.start, end: resolved.end };
      const needManualSeek = resolved.needsSeek || Math.abs((v.currentTime || 0) - resolved.start) > 3;
      if (needManualSeek) {
        this._seekActiveVideoToRandom(token, false, this.clipRange);
      } else if (v.readyState >= 2 && !v.seeking) {
        this._playRevealedActiveVideo(token);
      } else {
        let done = false;
        const revealWhenReady = () => {
          if (done || this.mediaToken !== token || v.error) return;
          done = true;
          this._playRevealedActiveVideo(token);
        };
        v.addEventListener("canplay", revealWhenReady, { once: true });
        v.addEventListener("seeked", revealWhenReady, { once: true });
        setTimeout(revealWhenReady, 4500);
      }
    };

    const src = buildMediaSrcWithFragment(rawUrl, estStart, bypassProxy);
    if (!src) return;
    v.addEventListener("loadedmetadata", onMeta, { once: true });
    this.slotCleanups[this.activeVideoIdx] = () => v.removeEventListener("loadedmetadata", onMeta);
    v.preload = "auto";
    v.src = src;
  }

  _handleProxyVideoError(err, token, rawUrl) {
    if (this.mediaToken !== token || (err && err.name === "AbortError")) return;
    if (err instanceof TypeError || (err && (err.status === 403 || err.status === 404))) {
      this._startActiveVideoSrc(token, rawUrl, true);
      return;
    }
    this._handleActiveVideoError(err);
  }

  _handleActiveVideoError(err) {
    const retry = this.activeVideoRetry;
    const v = this.getActiveVideo();
    if (!retry || retry.token !== this.mediaToken || (!err && !v.getAttribute("src"))) return;
    clearTimeout(retry.timer);
    clearTimeout(retry.slowTimer);
    el("retrybtn").classList.remove("hidden");

    const throttled = err && (err.status === 429 || err.status === 503);
    if (!throttled) this._triggerPreloadCooldown(this.getPreloadDelays().cooldownMs);
    const detail = err && err.status ? `影片來源回應 HTTP ${err.status}` : "影片載入失敗";
    if (retry.retries >= 2) {
      el("video-frame").classList.remove("seeking");
      el("chorusbtn").disabled = false;
      this.setBuffering(false, `${detail}。可按「重新載入影片」或略過這題。`);
      return;
    }

    retry.retries++;
    if (!throttled && retry.urlIdx + 1 < retry.urls.length) retry.urlIdx++;
    const resume = () => this._startActiveVideoSrc(retry.token, retry.urls[retry.urlIdx]);
    if (throttled) {
      resume();
    } else {
      const seconds = retry.retries * 5;
      const msg = `${detail}，${seconds} 秒後重試（${retry.retries}/2）。`;
      el("video-mask-msg").textContent = msg;
      this.setBuffering(true, msg);
      retry.timer = setTimeout(resume, seconds * 1000);
    }
  }

  schedulePreloadVideos(delayMs) {
    if (this.mode !== "video" || this.isMultiplayer) return;
    const limit = this.getEffectivePreloadLimit();
    if (limit <= 0) {
      this.updatePreloadPill();
      return;
    }
    const now = Date.now();
    const baseDelay = delayMs != null ? delayMs : this.getPreloadDelays().firstMs;
    const gateUntil = MEDIA_PROXY_PREFIX
      ? Math.max(blobPool.getWaveGateUntil(now), blobPool.preloadCooldownUntil)
      : Math.max(blobPool.preloadCooldownUntil, blobPool.nextVideoRequestAt);
    const gateRemain = Math.max(0, gateUntil - now);
    const waitMs = Math.max(baseDelay, gateRemain > 0 ? gateRemain + 150 : 0);
    if (this.preloadScheduleTimer) clearTimeout(this.preloadScheduleTimer);
    this.preloadScheduleTimer = setTimeout(() => {
      this.preloadScheduleTimer = null;
      this._pumpPreloadQueue();
    }, waitMs);
    this.updatePreloadPill();
  }

  _pumpPreloadQueue() {
    if (this.mode !== "video" || this.isMultiplayer) {
      this.updatePreloadPill();
      return;
    }
    const limit = this.getEffectivePreloadLimit();
    if (limit <= 0) {
      this.updatePreloadPill();
      return;
    }

    const pool = this.hooks.getPool();
    if (pool.length < limit && el("question") && !el("question").classList.contains("hidden")) {
      this.hooks.ensurePool().then(() => this.schedulePreloadVideos(200)).catch(() => {});
    }
    if (pool.length === 0) {
      this.updatePreloadPill();
      return;
    }

    const targets = [];
    for (let offset = 1; offset <= limit; offset++) {
      if (pool.length >= offset) targets.push(pool[pool.length - offset]);
    }
    const targetIds = new Set(targets.map(t => t.id));

    if (MEDIA_PROXY_PREFIX) {
      if (this.curQuestion && this.curQuestion.id) targetIds.add(this.curQuestion.id);
      blobPool.prune(targetIds);

      if (blobPool.inFlightMedia || (this.activeVideoRetry && this.activeVideoRetry.timer) || this.getActiveVideo().readyState < 2) {
        this.updatePreloadPill();
        return;
      }
      if (blobPool.pool.size >= limit || blobPool.getTotalBytes() >= BLOB_POOL_MAX_BYTES) {
        this.updatePreloadPill();
        return;
      }

      const now = Date.now();
      const waitUntil = Math.max(blobPool.getWaveGateUntil(now), blobPool.preloadCooldownUntil);
      if (now < waitUntil) {
        this.schedulePreloadVideos(waitUntil - now + 150);
        return;
      }

      for (const targetQ of targets) {
        if (blobPool.has(targetQ.id) || blobPool.permanentFails.has(targetQ.id)) continue;
        this._startWaveBlobPrefetch(targetQ);
        return;
      }
      this.updatePreloadPill();
      return;
    }

    if ((this.activeVideoRetry && this.activeVideoRetry.timer) || this.getActiveVideo().readyState < 2) return;
    const waitUntil = Math.max(blobPool.preloadCooldownUntil, blobPool.nextVideoRequestAt);
    if (Date.now() < waitUntil) {
      this.schedulePreloadVideos(waitUntil - Date.now() + 300);
      return;
    }

    for (let i = 0; i < this.slotState.length; i++) {
      if (i === this.activeVideoIdx) continue;
      const st = this.slotState[i];
      if (st && (!targetIds.has(st.qId) || st.playMode !== this.videoPlayMode || st.failed)) {
        this._resetVideoSlot(i);
      }
    }
    this.updatePreloadPill();

    for (let i = 0; i < this.slotState.length; i++) {
      if (i === this.activeVideoIdx) continue;
      const st = this.slotState[i];
      if (st && !st.ready && !st.failed) return;
    }

    for (const targetQ of targets) {
      const alreadyInSlot = this.slotState.some((st, i) => i !== this.activeVideoIdx && st && st.qId === targetQ.id && !st.failed);
      if (alreadyInSlot) continue;
      const freeIdx = this.slotState.findIndex((st, i) => i !== this.activeVideoIdx && !st);
      if (freeIdx === -1) return;
      this._startStandbyPreload(freeIdx, targetQ);
      return;
    }
  }

  _startWaveBlobPrefetch(q) {
    const urls = (Array.isArray(q.videoUrls) && q.videoUrls.length) ? q.videoUrls.filter(Boolean) : (q.video ? [q.video] : []);
    if (!urls.length) {
      blobPool.permanentFails.add(q.id);
      this.schedulePreloadVideos(200);
      return;
    }
    const rawUrl = urls[0];
    const fetchPromise = blobPool.runSingleFlightFetch({ kind: "prefetch", qId: q.id, fetchUrl: rawUrl });
    const job = blobPool.inFlightMedia;
    const poolReady = fetchPromise.then(res => {
      if (!res || !res.blob) return null;
      if (this.getEffectivePreloadLimit() <= 0 && (!this.curQuestion || this.curQuestion.id !== q.id)) return null;
      const entry = blobPool.put(q.id, res.rawUrl, res.blob, res.cacheStatus);
      this.schedulePreloadVideos(this.getPreloadDelays().nextMs);
      return entry;
    }).catch(err => {
      if (err && (err.name === "AbortError" || err.code === "BUSY")) {
        this.schedulePreloadVideos(500);
        return null;
      }
      const status = err && err.status;
      if (status && status !== 429 && status !== 503 && status < 500) {
        blobPool.permanentFails.add(q.id);
      }
      this.schedulePreloadVideos(this.getPreloadDelays().nextMs);
      return null;
    });
    if (job) job.poolReady = poolReady;
  }

  _startStandbyPreload(slotIdx, q) {
    const urls = (Array.isArray(q.videoUrls) && q.videoUrls.length) ? q.videoUrls.filter(Boolean) : (q.video ? [q.video] : []);
    if (!urls.length) return;
    this._resetVideoSlot(slotIdx);
    const v = this.videoSlots[slotIdx];
    const estStart = estimateInitialStart(this.videoPlayMode);
    const entry = {
      token: Symbol("preload"),
      qId: q.id,
      urls,
      urlIdx: 0,
      slotIdx,
      playMode: this.videoPlayMode,
      estStart,
      win: null,
      ready: false,
      failed: false,
      retryTimer: null,
    };
    this.slotState[slotIdx] = entry;
    let stallTimer = null;

    const markReady = () => {
      if (this.slotState[slotIdx] !== entry || entry.ready || entry.failed || !entry.win) return;
      if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
      entry.ready = true;
      try { v.pause(); } catch (_) {}
      this.updatePreloadPill();
      this.schedulePreloadVideos(this.getPreloadDelays().nextMs);
    };

    const onMeta = () => {
      if (this.slotState[slotIdx] !== entry) return;
      const resolved = resolveInitialWindow(v.duration, entry.playMode, entry.estStart);
      entry.win = { start: resolved.start, end: resolved.end };
      const needManualSeek = resolved.needsSeek || Math.abs((v.currentTime || 0) - resolved.start) > 3;
      if (needManualSeek) {
        try { v.currentTime = resolved.start; } catch (_) { markReady(); }
      } else if (v.readyState >= 2 && !v.seeking) {
        markReady();
      }
    };
    const onSeeked = () => { if (this.slotState[slotIdx] === entry && entry.win && v.readyState >= 2) markReady(); };
    const onCanPlay = () => { if (this.slotState[slotIdx] === entry && entry.win && !v.seeking) markReady(); };
    const onError = () => {
      if (this.slotState[slotIdx] !== entry || entry.failed) return;
      entry.failed = true;
      this._resetVideoSlot(slotIdx);
      this._triggerPreloadCooldown(this.getPreloadDelays().cooldownMs);
    };

    v.addEventListener("loadedmetadata", onMeta);
    v.addEventListener("seeked", onSeeked);
    v.addEventListener("canplay", onCanPlay);
    v.addEventListener("error", onError);
    this.slotCleanups[slotIdx] = () => {
      if (stallTimer) clearTimeout(stallTimer);
      v.removeEventListener("loadedmetadata", onMeta);
      v.removeEventListener("seeked", onSeeked);
      v.removeEventListener("canplay", onCanPlay);
      v.removeEventListener("error", onError);
    };

    stallTimer = setTimeout(() => {
      if (this.slotState[slotIdx] === entry && !entry.ready && !entry.failed) onError();
    }, 15000);
    blobPool.nextVideoRequestAt = Date.now() + VIDEO_REQUEST_GAP_MS;
    const src = buildMediaSrcWithFragment(entry.urls[0], entry.estStart);
    if (!src) return;
    v.muted = true;
    v.preload = "auto";
    v.src = src;
  }

  /* ---- Solo VOCALOID ---- */
  setVocaMask(msg, loading) {
    const frame = el("yt-frame");
    frame.classList.toggle("loading", !!loading);
    el("yt-mask-msg").textContent = msg;
  }

  revealVocaloidPv() {
    const frame = el("yt-frame");
    frame.classList.remove("loading");
    frame.classList.add("revealed");
  }

  loadSoloVocaloid(q, startPoint = "start") {
    this.stopActive();
    const ids = Array.isArray(q && q.ytIds) ? q.ytIds.filter(id => YT_ID_RE.test(id)) : [];
    if (!ids.length) {
      this.setVocaMask("這首沒有可播放的 YouTube 影片", false);
      this.setBuffering(false, "這首沒有可播放的影片，請按「略過」換一首。");
      return;
    }
    const isCustomYt = this.mode === "yt_playlist";
    let startSec = 0;
    if (startPoint === "chorus") startSec = isCustomYt ? 55 : 60;
    else if (startPoint === "random") startSec = 25 + Math.floor(Math.random() * 50);

    const token = Symbol("vocaloid");
    this.mediaToken = token;
    this.vocaAttempt = { token, q, ids, idx: 0, startSec, watchdog: null };
    el("yt-frame").classList.remove("revealed");
    this.setVocaMask(isCustomYt ? "正在載入 YouTube 歌單曲目…" : "正在載入 VOCALOID 曲目…", true);
    this.setBuffering(true, "載入歌曲中…");
    this.syncMuteIcon();
    this._startSoloVocaAttempt(this.vocaAttempt);
  }

  _startSoloVocaAttempt(att) {
    if (!att || this.mediaToken !== att.token) return;
    clearTimeout(att.watchdog);
    att.watchdog = setTimeout(() => {
      if (this.vocaAttempt !== att || this.mediaToken !== att.token || !this.ytMedia.paused) return;
      this.setVocaMask("▶ 點這裡或按播放鍵開始聽歌", false);
      this.setBuffering(false, "瀏覽器可能擋下自動播放，請按 ▶ 開始播放。");
    }, 8000);
    this.ytMedia.volume = this.savedVol;
    this.ytMedia.loadVideoId(att.ids[att.idx], { startSeconds: att.startSec || 0, autoplay: true }).catch(err => {
      if (this.vocaAttempt !== att || this.mediaToken !== att.token) return;
      clearTimeout(att.watchdog);
      this.setVocaMask("YouTube 播放器載入失敗", false);
      this.setBuffering(false, `${err && err.message ? err.message : "YouTube 播放器載入失敗"}，請檢查網路或擋廣告外掛後按「略過」。`);
    });
  }

  _onVocaPlaying() {
    if (!isYtMode(this.mode)) return;
    const listenText = this.mode === "yt_playlist"
      ? "🎧 仔細聽…這首是歌單裡的哪一首？"
      : "🎧 仔細聽…這首 VOCALOID 曲是？";
    if (this.isMultiplayer) {
      if (!this.answered) this.setVocaMask(listenText, false);
      this.setBuffering(false);
      return;
    }
    const att = this.vocaAttempt;
    if (!att || this.mediaToken !== att.token) return;
    clearTimeout(att.watchdog);
    this.vocaAutoSkipStreak = 0;
    if (!this.answered) this.setVocaMask(listenText, false);
    this.setBuffering(false);
  }

  _handleSoloVocaError(code) {
    const att = this.vocaAttempt;
    if (!att || this.mediaToken !== att.token) return;
    clearTimeout(att.watchdog);
    if (code === 153) {
      this.setVocaMask("YouTube 播放器設定錯誤（153）", false);
      this.setBuffering(false, "YouTube 播放器設定錯誤（153），請重新整理頁面後再試。");
      return;
    }
    if (att.idx + 1 < att.ids.length) {
      att.idx++;
      this.setVocaMask("這支影片無法播放，改用其他上傳版本…", true);
      this._startSoloVocaAttempt(att);
      return;
    }
    if (this.answered) {
      this.setVocaMask("這首的 YouTube 影片無法嵌入播放", false);
      this.setBuffering(false, "這首的 YouTube 影片無法嵌入播放。");
      return;
    }
    this.vocaAutoSkipStreak++;
    if (this.vocaAutoSkipStreak > VOCA_MAX_AUTO_SKIP) {
      this.setVocaMask("連續多首無法播放", false);
      this.setBuffering(false, "連續多首 YouTube 影片無法播放，請檢查網路或擋廣告外掛後按「略過」。");
      return;
    }
    this.setVocaMask("這首的影片不允許嵌入，自動換下一首…", true);
    this.setBuffering(true, `YouTube 錯誤 ${code || "?"}：這首無法播放，自動換下一首（不計分）…`);
    setTimeout(() => {
      if (this.vocaAttempt === att && this.mediaToken === att.token && !this.answered) {
        this.hooks.onSoloVocaAutoSkip();
      }
    }, 900);
  }

  /* =====================================================================
   * MULTIPLAYER SYNCHRONIZED MEDIA LOADER & PREFETCH
   * ===================================================================== */

  prefetchMultiplayerMedia(roundKey, tokenizedUrl) {
    if (!roundKey || !tokenizedUrl || blobPool.has(roundKey)) return;
    if (blobPool.getTotalBytes() >= BLOB_POOL_MAX_BYTES) return;
    // Fetch quietly into blobPool via direct fetch to the room's tokenized worker URL
    fetch(tokenizedUrl).then(async res => {
      if (!res.ok) return;
      const cacheHeader = res.headers.get("X-Proxy-Cache") || "";
      const blob = await res.blob();
      blobPool.put(roundKey, tokenizedUrl, blob, cacheHeader);
    }).catch(() => {});
  }

  async prepareMultiplayerMedia({ roundKey, mode, mediaUrl, ytIds, ytIdx = 0, playMode = "random_seek", startRatio = 0.4, audioMode = "unmuted", startPoint = "start", ytRandomStartSec = 0, videoNc = false }) {
    this.stopActive();
    this.configureContext({
      mode,
      isMultiplayer: true,
      videoPlayMode: playMode,
      videoAudioMode: audioMode,
      curQuestion: { id: roundKey, videoNc },
    });

    const token = Symbol("mp-round");
    this.mediaToken = token;
    this.mpPreparedStartSec = 0;
    this.mpWaitingForGo = true; // Hard silent gate until synchronized GO!

    if (isAudioMode(mode)) {
      this.audio.muted = true; // Never emit a sample while buffering/seeking
      try { this.audio.pause(); } catch (_) {}
      this.syncMuteIcon();
      this.setBuffering(true, mode === "vgm" ? "正在同步緩衝遊戲原聲帶…" : "正在同步緩衝歌曲…");
      let srcUrl = mediaUrl;
      const pooled = blobPool.take(roundKey);
      if (pooled && pooled.objUrl) {
        this.curObjUrl = pooled.objUrl;
        srcUrl = pooled.objUrl;
      } else if (mediaUrl) {
        try {
          const res = await fetch(mediaUrl);
          if (this.mediaToken !== token) return false;
          if (res.ok) {
            const blob = await res.blob();
            if (this.mediaToken !== token) return false;
            this.curObjUrl = URL.createObjectURL(blob);
            srcUrl = this.curObjUrl;
          }
        } catch (_) {}
      }
      if (this.mediaToken !== token) return false;

      return await new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done || this.mediaToken !== token) return;
          done = true;
          try { this.audio.pause(); } catch (_) {}
          const dur = Number.isFinite(this.audio.duration) && this.audio.duration > 0 ? this.audio.duration : (mode === "vgm" ? 30 : 90);
          const startSec = mode === "audio" && startPoint === "chorus"
            ? (dur < 60 ? Math.max(0, dur * 0.45) : 45)
            : 0;
          this.mpPreparedStartSec = startSec;
          try { this.audio.currentTime = startSec; } catch (_) {}
          el("dur").textContent = fmtTime(dur);
          el("cur").textContent = fmtTime(startSec);
          this.setBuffering(false, "");
          resolve(true);
        };
        this.audio.addEventListener("canplaythrough", finish, { once: true });
        this.audio.addEventListener("canplay", () => {
          if (this.audio.readyState >= 3) finish();
        }, { once: true });
        this.audio.addEventListener("error", () => finish(), { once: true });
        setTimeout(finish, 4500);
        this.audio.src = srcUrl;
        try { this.audio.load(); } catch (_) {}
      });
    }

    if (mode === "video") {
      const v = this.getActiveVideo();
      v.classList.add("active");
      v.muted = true; // Hard-muted until synchronized GO!
      try { v.pause(); } catch (_) {}
      v.volume = this.savedVol;
      this.syncMuteIcon();
      el("video-frame").classList.add("seeking");
      el("video-mask-msg").textContent = "⏳ 正在與所有人同步下載影片片段…";
      this.setBuffering(true, "正在同步下載影片…");

      let objUrl = null;
      const pooled = blobPool.take(roundKey);
      if (pooled && pooled.objUrl) {
        objUrl = pooled.objUrl;
        this.activeProxyCacheStatus = pooled.cacheStatus || "HIT";
      } else if (mediaUrl) {
        try {
          const res = await fetch(mediaUrl);
          if (this.mediaToken !== token) return false;
          if (res.ok) {
            this.activeProxyCacheStatus = res.headers.get("X-Proxy-Cache") || "";
            const blob = await res.blob();
            if (this.mediaToken !== token) return false;
            objUrl = URL.createObjectURL(blob);
          }
        } catch (_) {}
      }
      if (this.mediaToken !== token) {
        if (objUrl) URL.revokeObjectURL(objUrl);
        return false;
      }
      if (objUrl) {
        this.slotBlobUrls[this.activeVideoIdx] = objUrl;
      }

      return await new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done || this.mediaToken !== token) return;
          done = true;
          try { v.pause(); } catch (_) {}
          this.setBuffering(false, "");
          this.updateVideoHud();
          resolve(true);
        };
        const onMeta = () => {
          if (this.mediaToken !== token) return;
          el("dur").textContent = fmtTime(v.duration);
          const win = computeDeterministicWindow(v.duration, playMode, startRatio);
          this.clipRange = win;
          this.mpPreparedStartSec = win.start;
          this.updateVideoHud();
          v.addEventListener("seeked", finish, { once: true });
          setTimeout(finish, 3500);
          try { v.currentTime = win.start; } catch (_) { finish(); }
        };
        v.addEventListener("loadedmetadata", onMeta, { once: true });
        v.addEventListener("error", finish, { once: true });
        setTimeout(finish, 8000);
        v.preload = "auto";
        v.src = objUrl || mediaUrl;
      });
    }

    if (isYtMode(mode)) {
      const ids = Array.isArray(ytIds) ? ytIds.filter(id => YT_ID_RE.test(id)) : [];
      const targetId = ids[ytIdx] || ids[0];
      const isCustomYt = mode === "yt_playlist";
      el("yt-frame").classList.remove("revealed");
      this.setVocaMask(
        isCustomYt ? "⏳ 正在與所有人同步載入 YouTube 歌單曲目…" : "⏳ 正在與所有人同步載入 VOCALOID 曲目…",
        true,
      );
      this.setBuffering(true, "正在同步載入 YouTube 音源…");
      this.syncMuteIcon();
      if (!targetId) {
        this.setVocaMask("這首沒有可用的 YouTube 音源", false);
        return true;
      }
      let startSec = 0;
      if (startPoint === "random") startSec = ytRandomStartSec > 0 ? ytRandomStartSec : 35;
      else if (startPoint === "chorus") startSec = isCustomYt ? 55 : 60;

      this.mpPreparedStartSec = startSec;
      this.vocaAttempt = { token, ids, idx: ytIdx, startSec };
      return await new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done || this.mediaToken !== token) return;
          done = true;
          this.setBuffering(false, "");
          resolve(true);
        };
        this.ytMedia.addEventListener("cued", finish, { once: true });
        this.ytMedia.addEventListener("error", finish, { once: true });
        setTimeout(finish, 7500);
        // Store desired audio WITHOUT calling unMute() on the live iframe before prebuffer!
        this.ytMedia.setDesiredAudio(this.savedVol, this.userMuted);
        // Silently pre-buffer real audio chunks (verified mute + volume=0) before signalling client_ready!
        this.ytMedia.loadVideoId(targetId, { startSeconds: startSec, autoplay: false, prebuffer: true }).catch(finish);
      });
    }

    return true;
  }

  async switchMultiplayerYoutube(ytIds, ytIdx, elapsedSec = 0) {
    if (!isYtMode(this.mode)) return;
    const targetId = (ytIds || [])[ytIdx];
    if (!targetId || !YT_ID_RE.test(targetId)) return;
    const baseStart = (this.vocaAttempt && this.vocaAttempt.startSec) || 0;
    if (this.vocaAttempt) this.vocaAttempt.idx = ytIdx;
    this.setVocaMask("🔄 切換備用 YouTube 音源中…", true);
    try {
      if (this.mpWaitingForGo) {
        // Still in PREPARING / 3-2-1 countdown: keep hard-silent prebuffer, NEVER autoplay!
        this.ytMedia.setDesiredAudio(this.savedVol, this.userMuted);
        await this.ytMedia.loadVideoId(targetId, { startSeconds: baseStart, autoplay: false, prebuffer: true });
      } else {
        const seekSec = Math.max(0, baseStart + elapsedSec);
        await this.ytMedia.loadVideoId(targetId, { startSeconds: seekSec, autoplay: true });
      }
    } catch (_) {}
  }

  async startSynchronizedPlayback(elapsedSec = 0) {
    this._releaseIframeFocus();
    this.mpWaitingForGo = false;
    const m = this.getActiveMedia();
    if (!m) return;

    if (this.mode === "video") {
      el("video-frame").classList.remove("seeking");
      const v = this.getActiveVideo();
      v.volume = this.savedVol;
      v.muted = (this.videoAudioMode === "muted") || this.userMuted;
      this.syncMuteIcon();
      if (this.clipRange) {
        let target = this.clipRange.start + Math.max(0, elapsedSec);
        if (this.videoPlayMode === "clip10" && this.clipRange.end != null && this.clipRange.end > this.clipRange.start) {
          const span = this.clipRange.end - this.clipRange.start;
          target = this.clipRange.start + (Math.max(0, elapsedSec) % span);
        }
        if (Math.abs((v.currentTime || 0) - target) > 0.8) {
          try { v.currentTime = target; } catch (_) {}
        }
      }
      this.updateVideoHud();
      try {
        await v.play();
      } catch (err) {
        if (err && err.name === "NotAllowedError") this.hooks.onMpAutoplayBlocked();
      }
      return;
    }

    if (isAudioMode(this.mode)) {
      this.audio.volume = this.savedVol;
      this.audio.muted = this.userMuted;
      this.syncMuteIcon();
      const target = (this.mpPreparedStartSec || 0) + Math.max(0, elapsedSec);
      if (Math.abs((this.audio.currentTime || 0) - target) > 0.8) {
        try { this.audio.currentTime = target; } catch (_) {}
      }
      try {
        await this.audio.play();
      } catch (err) {
        if (err && err.name === "NotAllowedError") this.hooks.onMpAutoplayBlocked();
      }
      return;
    }

    if (isYtMode(this.mode)) {
      this.setVocaMask(
        this.mode === "yt_playlist" ? "🎧 仔細聽…這首是歌單裡的哪一首？" : "🎧 仔細聽…這首 VOCALOID 曲是？",
        false,
      );
      const target = (this.mpPreparedStartSec || 0) + Math.max(0, elapsedSec);
      this.ytMedia.setDesiredAudio(this.savedVol, this.userMuted);
      this.syncMuteIcon();
      try {
        await this.ytMedia.play(target);
      } catch (_) {
        this.hooks.onMpAutoplayBlocked();
      }
    }
  }

  /* =====================================================================
   * SHARED PLAYBACK CONTROLS
   * ===================================================================== */

  togglePlayPause() {
    if (this.isMultiplayer && this.mpWaitingForGo) return;
    const m = this.getActiveMedia();
    if (!m || !m.src) return;
    if (m.paused) {
      m.play().catch(() => {
        el("bufmsg").textContent = this.mode === "video"
          ? "無法播放此影片，請稍候或重試。"
          : "無法播放此音檔。";
      });
    } else {
      m.pause();
    }
  }

  jumpToChorusOrRandom() {
    if (this.isMultiplayer && (this.mpWaitingForGo || (this.scrubberLocked && !this.answered))) return;
    if (isYtMode(this.mode)) {
      if (!this.ytMedia.src) return;
      const vdur = Number.isFinite(this.ytMedia.duration) && this.ytMedia.duration > 0 ? this.ytMedia.duration : 180;
      const chorusTarget = this.mode === "yt_playlist" ? 55 : 60;
      this.ytMedia.currentTime = vdur >= 150 ? chorusTarget : Math.max(0, vdur * 0.35);
      if (this.ytMedia.paused) this.ytMedia.play().catch(() => {});
      return;
    }
    if (this.mode === "video") {
      const v = this.getActiveVideo();
      if (!v.src || !Number.isFinite(v.duration) || v.duration <= 0) return;
      if (!this.mediaToken) return;
      this._seekActiveVideoToRandom(this.mediaToken, true);
      return;
    }
    if (!this.audio.src) return;
    const dur = Number.isFinite(this.audio.duration) && this.audio.duration > 0 ? this.audio.duration : (this.mode === "vgm" ? 30 : 90);
    const target = this.mode === "vgm"
      ? Math.max(0, dur * 0.42)
      : (dur < 60 ? Math.max(0, dur * 0.45) : 45);
    this.audio.currentTime = Math.min(dur, target);
    if (this.audio.paused) this.audio.play().catch(() => {});
  }

  toggleMute() {
    const m = this.getActiveMedia();
    if (!m) return;
    if (this.isMultiplayer && this.mpWaitingForGo) {
      this.userMuted = !this.userMuted;
      this.ytMedia.setDesiredAudio(this.savedVol, this.userMuted);
      this.syncMuteIcon();
      return;
    }
    m.muted = !m.muted;
    this.userMuted = Boolean(m.muted);
    this.syncMuteIcon();
  }

  toggleFullscreen() {
    if (this.mode !== "video") return;
    const frame = el("video-frame");
    if (!frame) return;
    try {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (frame.requestFullscreen) frame.requestFullscreen();
      else if (this.getActiveVideo().webkitEnterFullscreen) this.getActiveVideo().webkitEnterFullscreen();
    } catch (_) {}
  }

  _bindDomControls() {
    el("mutebtn").onclick = () => this.toggleMute();
    el("video-fs-btn").onclick = () => this.toggleFullscreen();
    el("yt-mask").onclick = () => this.togglePlayPause();
    el("playbtn").onclick = () => this.togglePlayPause();
    for (const vs of this.videoSlots) vs.onclick = () => this.togglePlayPause();
    el("chorusbtn").onclick = () => this.jumpToChorusOrRandom();

    el("video-unmute-pill").onclick = () => {
      if (this.isMultiplayer && this.mpWaitingForGo) return;
      const v = this.getActiveVideo();
      v.muted = false;
      if (v.volume === 0) {
        this.savedVol = 0.8;
        for (const vs of this.videoSlots) vs.volume = this.savedVol;
        this.audio.volume = this.savedVol;
        this.ytMedia.volume = this.savedVol;
        el("vol").value = String(this.savedVol);
      }
      this.syncMuteIcon();
    };

    el("vol").oninput = e => {
      const v = Math.min(1, Math.max(0, +e.target.value));
      this.savedVol = v;
      if (v > 0) this.userMuted = false;
      saveVolume(v);
      if (this.isMultiplayer && this.mpWaitingForGo) {
        this.ytMedia.setDesiredAudio(v, this.userMuted);
        this.syncMuteIcon();
        return;
      }
      this.audio.volume = v;
      for (const vs of this.videoSlots) vs.volume = v;
      this.ytMedia.volume = v;
      const m = this.getActiveMedia();
      if (v > 0 && m && m.muted) m.muted = false;
      this.syncMuteIcon();
    };

    el("back10").onclick = () => {
      if (this.isMultiplayer && this.scrubberLocked && !this.answered) return;
      const m = this.getActiveMedia();
      if (!m || !m.src) return;
      if (this.mode === "video" && !this.answered && this.videoPlayMode === "clip10" && this.clipRange) {
        m.currentTime = this.clipRange.start;
        return;
      }
      m.currentTime = Math.max(0, (m.currentTime || 0) - 10);
    };

    el("fwd10").onclick = () => {
      if (this.isMultiplayer && this.scrubberLocked && !this.answered) return;
      const m = this.getActiveMedia();
      if (!m || !m.src) return;
      if (this.mode === "video" && !this.answered && this.videoPlayMode === "clip10" && this.clipRange && this.clipRange.end != null) {
        m.currentTime = Math.min(this.clipRange.end - 0.5, (m.currentTime || 0) + 3);
        return;
      }
      const dur = Number.isFinite(m.duration) && m.duration > 0 ? m.duration : Infinity;
      m.currentTime = Math.min(dur, (m.currentTime || 0) + 10);
    };

    el("seek").oninput = e => {
      if (this.isMultiplayer && this.scrubberLocked && !this.answered) return;
      const m = this.getActiveMedia();
      if (!m || !Number.isFinite(m.duration) || m.duration <= 0) return;
      let target = (e.target.value / 100) * m.duration;
      if (this.mode === "video" && !this.answered && this.videoPlayMode === "clip10" && this.clipRange && this.clipRange.end != null) {
        target = Math.max(this.clipRange.start, Math.min(this.clipRange.end - 0.2, target));
      }
      m.currentTime = target;
    };
  }

  _bindMediaEvents(m, modeName, slotIdx = -1) {
    const isActive = () => (
      modeName === "vocaloid"
        ? isYtMode(this.mode)
        : (modeName === "audio" ? isAudioMode(this.mode) : this.mode === modeName)
    ) && (modeName !== "video" || this.activeVideoIdx === slotIdx);

    m.addEventListener("play", () => {
      if (!isActive()) return;
      if (this.isMultiplayer && this.mpWaitingForGo && (modeName === "audio" || modeName === "video")) {
        // Hard guard: never let <audio>/<video> emit sound before synchronized GO!
        try {
          m.muted = true;
          m.pause();
        } catch (_) {}
        return;
      }
      el("playbtn").textContent = "⏸";
      el("bufmsg").textContent = "";
      this._setEqPlaying(true);
    });
    m.addEventListener("pause", () => {
      if (!isActive()) return;
      el("playbtn").textContent = "▶";
      this._setEqPlaying(false);
    });
    m.addEventListener("canplay", () => {
      if (!isActive()) return;
      el("playbtn").disabled = false;
      if (!m.paused) el("bufmsg").textContent = "";
    });
    m.addEventListener("loadedmetadata", () => {
      if (!isActive()) return;
      el("dur").textContent = fmtTime(m.duration);
    });
    m.addEventListener("ended", () => {
      if (!isActive()) return;
      this._setEqPlaying(false);
      if (modeName === "video" && !this.answered && this.clipRange) {
        m.currentTime = this.clipRange.start;
        m.play().catch(() => {});
        return;
      }
      if (this.mode === "vgm" && !this.answered) {
        m.currentTime = 0;
        m.play().catch(() => {});
        return;
      }
      el("playbtn").textContent = "▶";
    });
    m.addEventListener("timeupdate", () => {
      if (!isActive()) return;
      if (modeName === "video" && !this.answered && !el("video-frame").classList.contains("seeking") && this.videoPlayMode === "clip10" && this.clipRange && this.clipRange.end != null) {
        if (m.currentTime >= this.clipRange.end || m.currentTime < this.clipRange.start - 0.5) {
          m.currentTime = this.clipRange.start;
        }
      }
      if (Number.isFinite(m.duration) && m.duration > 0) {
        el("seek").value = (m.currentTime / m.duration) * 100;
      }
      el("cur").textContent = fmtTime(m.currentTime);
    });
    m.addEventListener("error", () => {
      if (!isActive() || !m.getAttribute("src")) return;
      if (modeName === "video") {
        if (!this.isMultiplayer) this._handleActiveVideoError();
        return;
      }
      if (modeName === "vocaloid") {
        if (this.isMultiplayer) {
          const idx = this.vocaAttempt ? this.vocaAttempt.idx : 0;
          this.hooks.onMpYtError(idx, m.lastErrorCode);
        } else {
          this._handleSoloVocaError(m.lastErrorCode);
        }
        return;
      }
      el("playbtn").disabled = false;
      if (!this.isMultiplayer) {
        const actionName = this.answered ? "下一題" : "略過";
        el("bufmsg").textContent = `這首載入失敗，請按「${actionName}」換一首。`;
      }
    });
  }
}

export const mediaController = new MediaController();
