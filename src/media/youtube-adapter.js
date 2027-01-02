/* =========================================================================
 * YouTube IFrame API Audio Adapter
 * Presents an HTMLMediaElement-compatible interface for VOCALOID mode,
 * supporting both Solo autoplay and Multiplayer cued Ready-Barrier sync.
 * ========================================================================= */

import { YT_ID_RE } from "../api/vocadb.js";

let ytApiPromise = null;

export function loadYouTubeApi() {
  if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((resolve, reject) => {
    const prevReady = window.onYouTubeIframeAPIReady;
    const timer = setTimeout(() => {
      ytApiPromise = null;
      reject(new Error("YouTube 播放器載入逾時"));
    }, 15000);
    window.onYouTubeIframeAPIReady = () => {
      clearTimeout(timer);
      if (typeof prevReady === "function") {
        try { prevReady(); } catch (_) {}
      }
      resolve(window.YT);
    };
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    s.async = true;
    s.onerror = () => {
      clearTimeout(timer);
      ytApiPromise = null;
      s.remove();
      reject(new Error("無法載入 YouTube 播放器（可能被擋廣告外掛或網路阻擋）"));
    };
    document.head.appendChild(s);
  });
  return ytApiPromise;
}

export class YouTubeAudioAdapter extends EventTarget {
  constructor(holder) {
    super();
    this.holder = holder;
    this.player = null;
    this.videoId = "";
    this.lastErrorCode = 0;
    this._ready = false;
    this._initPromise = null;
    this._loadToken = 0;
    this._paused = true;
    this._muted = false;
    this._volume = 0.8;
    this._duration = NaN;
    this._metaSent = false;
    this._pollTimer = null;
    this._pendingCueOnly = false;
    this._prebufferState = "idle"; // "idle" | "buffering" | "parked"
    this._prebufferStartSec = 0;
    this._silentLock = false;
  }

  get src() { return this.videoId; }
  getAttribute(name) { return name === "src" ? (this.videoId || null) : null; }
  removeAttribute(name) { if (name === "src") this.stop(); }
  get paused() { return this._paused; }
  get duration() { return this._duration; }

  get currentTime() {
    if (!this.player || !this._ready || !this.videoId) return 0;
    try {
      const t = this.player.getCurrentTime();
      return Number.isFinite(t) ? t : 0;
    } catch (_) {
      return 0;
    }
  }

  set currentTime(t) {
    if (!this.player || !this._ready || !this.videoId || !Number.isFinite(t)) return;
    try { this.player.seekTo(Math.max(0, t), true); } catch (_) {}
    this.dispatchEvent(new Event("timeupdate"));
  }

  get muted() { return this._muted; }
  set muted(m) {
    this._muted = !!m;
    this._applyAudioSettings();
  }

  get volume() { return this._volume; }
  set volume(v) {
    if (!Number.isFinite(v)) return;
    this._volume = Math.min(1, Math.max(0, v));
    this._applyAudioSettings();
  }

  /**
   * Stores user's desired volume/mute purely in JS state WITHOUT touching the
   * live YouTube iframe (applied only when synchronized play() fires!).
   */
  setDesiredAudio(volume, muted) {
    if (Number.isFinite(volume)) this._volume = Math.min(1, Math.max(0, volume));
    if (typeof muted === "boolean") this._muted = muted;
  }

  _enforceSilence() {
    if (!this.player || !this._ready) return;
    try { this.player.mute(); } catch (_) {}
    try { this.player.setVolume(0); } catch (_) {}
  }

  _applyAudioSettings() {
    if (!this.player || !this._ready) return;
    if (this._silentLock || this._prebufferState !== "idle") {
      // Hard silent lock: NEVER unmute or raise volume while preparing/parked!
      this._enforceSilence();
      return;
    }
    try {
      this.player.setVolume(Math.round(this._volume * 100));
      if (this._muted) this.player.mute();
      else this.player.unMute();
    } catch (_) {}
  }

  async _waitForConfirmedSilence(token, maxWaitMs = 450) {
    if (!this.player || !this._ready) return false;
    try { this.player.pauseVideo(); } catch (_) {}
    this._enforceSilence();
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (token !== this._loadToken) return false;
      let isMuted = false;
      let vol = 100;
      try {
        isMuted = Boolean(this.player.isMuted && this.player.isMuted());
        vol = typeof this.player.getVolume === "function" ? Number(this.player.getVolume()) : 0;
      } catch (_) {}
      if (isMuted && vol === 0) {
        // Extra settle tick so cross-origin iframe state is 100% latched before loadVideoById
        await new Promise(r => setTimeout(r, 40));
        return token === this._loadToken;
      }
      this._enforceSilence();
      await new Promise(r => setTimeout(r, 25));
    }
    return false;
  }

  async _createPlayer(videoId, { startSeconds = 0, autoplay = true, prebuffer = false } = {}) {
    const YT = await loadYouTubeApi();
    const iframe = document.createElement("iframe");
    iframe.id = "yt-iframe";
    iframe.title = "VOCALOID 曲目播放器";
    iframe.tabIndex = -1;
    iframe.allow = "autoplay; encrypted-media";
    iframe.referrerPolicy = "strict-origin-when-cross-origin";
    const shouldAutoplay = autoplay || prebuffer;
    const params = new URLSearchParams({
      enablejsapi: "1",
      autoplay: shouldAutoplay ? "1" : "0",
      mute: prebuffer ? "1" : "0",
      controls: "0",
      disablekb: "1",
      fs: "0",
      iv_load_policy: "3",
      playsinline: "1",
      rel: "0",
      start: String(Math.max(0, Math.floor(startSeconds || 0))),
      origin: location.origin,
    });
    iframe.src = `https://www.youtube.com/embed/${encodeURIComponent(videoId)}?${params.toString()}`;
    this.holder.textContent = "";
    this.holder.appendChild(iframe);

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("YouTube 播放器初始化逾時")), 15000);
        this.player = new YT.Player(iframe, {
          events: {
            onReady: () => {
              clearTimeout(timer);
              this._ready = true;
              if (this.videoId !== videoId) {
                try { this.player.stopVideo(); } catch (_) {}
              } else if (this._prebufferState === "buffering" || this._silentLock) {
                // Keep hard-muted at volume 0 while silently decoding audio buffer
                this._enforceSilence();
                try { this.player.playVideo(); } catch (_) {}
              } else if (!autoplay) {
                this._enforceSilence();
                try { this.player.cueVideoById({ videoId, startSeconds: Math.max(0, startSeconds || 0) }); } catch (_) {}
              } else {
                this._applyAudioSettings();
              }
              resolve();
            },
            onStateChange: e => this._onState(e && e.data),
            onError: e => this._onError(e && e.data),
          },
        });
      });
    } catch (err) {
      try { if (this.player && this.player.destroy) this.player.destroy(); } catch (_) {}
      this.player = null;
      this._ready = false;
      this.holder.textContent = "";
      throw err;
    }
  }

  async _ensurePlayer(videoId, opts) {
    if (this.player && this._ready) return false;
    if (!this._initPromise) {
      this._initPromise = this._createPlayer(videoId, opts).catch(err => {
        this._initPromise = null;
        throw err;
      });
      await this._initPromise;
      return true;
    }
    await this._initPromise;
    return false;
  }

  async loadVideoId(videoId, { startSeconds = 0, autoplay = true, prebuffer = false } = {}) {
    if (!YT_ID_RE.test(String(videoId || ""))) throw new Error("無效的 YouTube 影片 ID");
    const token = ++this._loadToken;
    const cleanStart = Math.max(0, startSeconds || 0);
    this.videoId = videoId;
    this.lastErrorCode = 0;
    this._paused = true;
    this._duration = NaN;
    this._metaSent = false;
    this._pendingCueOnly = !autoplay && !prebuffer;
    this._prebufferState = prebuffer ? "buffering" : "idle";
    this._prebufferStartSec = cleanStart;
    this._silentLock = !autoplay; // Hard-lock silence whenever NOT explicitly playing live!
    this._stopPoll();

    if (this.player && this._ready && this._silentLock) {
      this._enforceSilence();
    }

    const created = await this._ensurePlayer(videoId, { startSeconds: cleanStart, autoplay, prebuffer });
    if (token !== this._loadToken) return;
    if (!created) {
      if (prebuffer) {
        // Wait for iframe to CONFIRM mute + volume=0 BEFORE sending loadVideoById!
        // If not confirmed within 450ms, fall back to cueVideoById so audio can NEVER leak.
        const silentConfirmed = await this._waitForConfirmedSilence(token, 450);
        if (token !== this._loadToken) return;
        if (silentConfirmed) {
          this._enforceSilence();
          this.player.loadVideoById({ videoId, startSeconds: cleanStart });
        } else {
          this._prebufferState = "parked";
          this._pendingCueOnly = true;
          this._enforceSilence();
          this.player.cueVideoById({ videoId, startSeconds: cleanStart });
        }
      } else if (autoplay) {
        this._applyAudioSettings();
        this.player.loadVideoById({ videoId, startSeconds: cleanStart });
      } else {
        this._enforceSilence();
        this.player.cueVideoById({ videoId, startSeconds: cleanStart });
      }
    }
    this._startPoll();
  }

  play(targetStartSec = null) {
    const wasParked = this._prebufferState === "parked" || this._prebufferState === "buffering";
    const expectedStart = Number.isFinite(targetStartSec) ? Math.max(0, targetStartSec) : this._prebufferStartSec;
    this._pendingCueOnly = false;
    this._prebufferState = "idle";
    this._silentLock = false;
    if (!this.player || !this._ready || !this.videoId) return Promise.reject(new Error("尚未載入曲目"));
    this._applyAudioSettings();
    try {
      if (wasParked && Number.isFinite(expectedStart)) {
        const cur = this.currentTime;
        if (Math.abs(cur - expectedStart) > 0.45) {
          this.player.seekTo(expectedStart, true);
        }
      }
      this.player.playVideo();
    } catch (err) {
      return Promise.reject(err);
    }
    return Promise.resolve();
  }

  pause() {
    if (!this.player || !this._ready) return;
    try { this.player.pauseVideo(); } catch (_) {}
  }

  stop() {
    this._loadToken++;
    this._pendingCueOnly = false;
    this._prebufferState = "idle";
    this._silentLock = false;
    const wasPlaying = !this._paused;
    this.videoId = "";
    this._paused = true;
    this._duration = NaN;
    this._metaSent = false;
    this._stopPoll();
    if (this.player && this._ready) {
      try { this.player.pauseVideo(); } catch (_) {}
      try { this.player.stopVideo(); } catch (_) {}
    }
    if (wasPlaying) this.dispatchEvent(new Event("pause"));
  }

  _isCurrentVideo() {
    if (!this.videoId) return false;
    try {
      const vd = this.player && this.player.getVideoData ? this.player.getVideoData() : null;
      if (vd && vd.video_id && vd.video_id !== this.videoId) return false;
    } catch (_) {}
    return true;
  }

  _refreshDuration() {
    if (Number.isFinite(this._duration) && this._duration > 0) return;
    try {
      const d = this.player.getDuration();
      if (Number.isFinite(d) && d > 0) this._duration = d;
    } catch (_) {}
  }

  _onState(state) {
    if (!this._isCurrentVideo()) return;
    if (state === 5) { // CUED
      this._refreshDuration();
      if (this._prebufferState === "buffering" && this._silentLock) {
        // Keep hard-muted at volume 0 and force active buffering so audio chunks decode in memory
        this._enforceSilence();
        try { this.player.playVideo(); } catch (_) {}
        return;
      }
      if (this._silentLock) this._enforceSilence();
      this.dispatchEvent(new Event("cued"));
    } else if (state === 1) { // PLAYING
      if (this._prebufferState === "buffering") {
        // Real audio stream is now decoded & hot in memory! Park silently WITHOUT seekTo()
        // (calling seekTo() on a paused YouTube iframe auto-resumes playback and leaks audio!).
        this._prebufferState = "parked";
        this._refreshDuration();
        this._enforceSilence();
        try { this.player.pauseVideo(); } catch (_) {}
        this.dispatchEvent(new Event("cued"));
        return;
      }
      if (this._silentLock || this._prebufferState === "parked" || this._pendingCueOnly) {
        // Hard block: never allow stray resume or sound leak before synchronized GO!
        this._enforceSilence();
        try { this.player.pauseVideo(); } catch (_) {}
        return;
      }
      this._refreshDuration();
      if (!this._metaSent) {
        this._metaSent = true;
        this.dispatchEvent(new Event("loadedmetadata"));
        this.dispatchEvent(new Event("canplay"));
      }
      if (this._paused) {
        this._paused = false;
        this.dispatchEvent(new Event("play"));
      }
      this.dispatchEvent(new Event("playing"));
    } else if (state === 2) { // PAUSED
      if (this._silentLock || this._prebufferState !== "idle") return;
      if (!this._paused) {
        this._paused = true;
        this.dispatchEvent(new Event("pause"));
      }
    } else if (state === 0) { // ENDED
      if (this._silentLock) return;
      const wasPlaying = !this._paused;
      this._paused = true;
      if (wasPlaying) this.dispatchEvent(new Event("pause"));
      this.dispatchEvent(new Event("ended"));
    } else if (state === 3) { // BUFFERING
      if (this._silentLock) this._enforceSilence();
      if (this._prebufferState === "idle" && !this._silentLock) this.dispatchEvent(new Event("waiting"));
    }
  }

  _onError(code) {
    if (!this.videoId) return;
    this.lastErrorCode = Number(code) || 0;
    this._paused = true;
    this._stopPoll();
    this.dispatchEvent(new Event("error"));
  }

  _startPoll() {
    this._stopPoll();
    this._pollTimer = setInterval(() => {
      if (!this.videoId || !this.player || !this._ready) return;
      this._refreshDuration();
      if (this._silentLock) {
        // Belt-and-suspenders watchdog: guarantee silence & parked pause until GO!
        this._enforceSilence();
        if (this._prebufferState === "parked" || this._pendingCueOnly) {
          try {
            if (this.player.getPlayerState && this.player.getPlayerState() === 1) {
              this.player.pauseVideo();
            }
          } catch (_) {}
        }
        return;
      }
      if (!this._paused) this.dispatchEvent(new Event("timeupdate"));
    }, 200);
  }

  _stopPoll() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }
}
