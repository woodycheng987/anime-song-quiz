/* =========================================================================
 * Solo Game Engine
 * Preserves 100% of original 3-mode Solo functionality (Audio, Video with
 * wave Blob pool, VOCALOID with VocaDB + YouTube embed), deep links,
 * cross-session dedup, session history, and all keyboard shortcuts.
 * ========================================================================= */

import { el, clear, h, showToast } from "../ui/dom.js";
import {
  NOW_YEAR,
  CHOICES_BY_DIFF,
  SoloState as S,
  recentIdsSet,
  getQuestionWorkKey,
  rememberPlayedQuestion,
  saveBest,
} from "../state/solo-store.js";
import {
  shuffle,
  fillPoolShuffle,
  fillPoolPagination,
  fetchAnimeDistractors,
  resetPaginationCaches,
} from "../api/animethemes.js";
import {
  fillPoolPopularAnime,
  fetchPopularAnimeDistractors,
  resetPopularPoolCache,
} from "../api/rankings.js";
import { VOCA_MIN_YEAR, vocaYearRange, fillPoolVocaloid, fetchVocaDistractors, resetVocaCaches } from "../api/vocadb.js";
import { fillPoolVgm, fetchVgmDistractors } from "../api/vgm.js";
import { playlistToSoloQuestions } from "../api/youtube-playlist.js";
import {
  countAvailableDistractors,
  orderPlaylistFreshFirst,
  selectSoloChoices,
  withTimeout,
} from "./solo-choices.js";
import { blobPool } from "../media/video-pool.js";
import { mediaController } from "../media/media-controller.js";
import { soundFx } from "../net/sound-fx.js";
import {
  applyStageModeLayout,
  setStageKind,
  showStageError,
  resetCoverPlaceholder,
  showCoverImage,
  renderChoices,
  renderRevealDetails,
  resetHintCards,
  revealHintCard,
} from "../ui/stage-view.js";

class SoloEngine {
  constructor() {
    this.active = false;
    this.activeAbort = null;
    this.bgRefillAbort = null;
    this.poolRefillInFlight = false;
    this.onNavigateStage = () => {};
  }

  init({ onNavigateStage }) {
    this.onNavigateStage = onNavigateStage;
    this.updateScore();

    el("cover").addEventListener("click", () => {
      if (this.active) this.revealCover();
    });
    const bindHintCard = (cardId, hintType, getVal) => {
      el(cardId).addEventListener("click", () => {
        if (this.active && !S.answered) this._revealHint(hintType, getVal());
      });
    };
    bindHintCard("fact-year", "year", () => S.cur && S.cur.year);
    bindHintCard("fact-song", "song", () => S.cur && S.cur.songTitle);
    bindHintCard("fact-artist", "artist", () => S.cur && S.cur.artists);
    el("retrybtn").onclick = () => {
      if (this.active && S.cfg.mode === "video" && S.cur) {
        mediaController.loadSoloVideo(S.cur);
      }
    };
    el("nextbtn").onclick = () => {
      if (this.active) this.nextQuestion();
    };
    el("skipbtn").onclick = () => {
      if (this.active) this.skip();
    };
  }

  stop() {
    this.active = false;
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (this.bgRefillAbort) {
      this.bgRefillAbort.abort();
      this.bgRefillAbort = null;
    }
    this.poolRefillInFlight = false;
    mediaController.stopAll();
  }

  _triggerBackgroundRefill(minSize) {
    if (!this.active || S.cfg.mode === "yt_playlist" || this.poolRefillInFlight) return Promise.resolve();
    if (!this.bgRefillAbort || this.bgRefillAbort.signal.aborted) {
      this.bgRefillAbort = new AbortController();
    }
    const bgSignal = this.bgRefillAbort.signal;
    this.poolRefillInFlight = true;
    return this.ensurePool(minSize, bgSignal)
      .then(() => {
        if (!this.active || bgSignal.aborted) return;
        mediaController.prewarmNextSoloTrack();
        mediaController.schedulePreloadVideos(mediaController.getPreloadDelays().firstMs);
      })
      .catch(() => {})
      .finally(() => {
        this.poolRefillInFlight = false;
      });
  }

  getDesiredPoolSize() {
    const diffNeed = (CHOICES_BY_DIFF[S.cfg.difficulty] || 4) + 5;
    const preNeed = S.cfg.mode === "video" ? (mediaController.getEffectivePreloadLimit() + 3) : 0;
    return Math.max(diffNeed, preNeed);
  }

  async ensurePool(min, signal) {
    if (S.cfg.mode === "yt_playlist") return;
    const pinned = mediaController.getPinnedPoolIds();
    if (S.cfg.mode === "vgm") {
      let vgmErr = null;
      for (let r = 0; r < 3 && S.pool.length < min; r++) {
        try {
          const added = await fillPoolVgm(S, pinned, signal);
          if (added === 0) break;
        } catch (err) {
          if (signal && signal.aborted) throw err;
          vgmErr = err;
        }
      }
      if (S.pool.length === 0 && vgmErr) throw vgmErr;
      return;
    }
    if (S.cfg.mode === "vocaloid") {
      let vocaErr = null;
      for (let r = 0; r < 5 && S.pool.length < min; r++) {
        try {
          const added = await fillPoolVocaloid(S, pinned, signal, r >= 2);
          if (added === 0 && !vocaYearRange(S.cfg).valid) break;
        } catch (err) {
          if (signal && signal.aborted) throw err;
          vocaErr = err;
        }
      }
      if (S.pool.length === 0 && vocaErr) throw vocaErr;
      return;
    }

    const maxRounds = (S.cfg.mode === "video" && S.cfg.ncOnly) ? 6 : 4;
    let lastErr = null;
    let shuffleFailed = false;
    let popularFailed = false;
    const usePopular = S.cfg.animePool && S.cfg.animePool !== "random";

    for (let r = 0; r < maxRounds && S.pool.length < min; r++) {
      const allowRecent = r >= 2;
      try {
        if (usePopular && !popularFailed) {
          const added = await fillPoolPopularAnime(S, pinned, signal, allowRecent);
          if (added === 0 && r >= 2) popularFailed = true;
        } else if (!shuffleFailed) {
          const added = await fillPoolShuffle(S, pinned, signal, allowRecent);
          if (added === 0 && r >= 1) await fillPoolPagination(S, pinned, signal, allowRecent);
        } else {
          await fillPoolPagination(S, pinned, signal, allowRecent);
        }
      } catch (err) {
        if (signal && signal.aborted) throw err;
        if (err && err.code === "ANNICT_NOT_CONFIGURED") throw err;
        lastErr = err;
        if (usePopular && !popularFailed) {
          popularFailed = true;
          try { await fillPoolShuffle(S, pinned, signal, allowRecent); } catch (e2) { lastErr = e2; }
        } else if (!shuffleFailed) {
          shuffleFailed = true;
          try {
            await fillPoolPagination(S, pinned, signal, allowRecent);
          } catch (err2) {
            lastErr = err2;
          }
        }
      }
    }

    if (S.pool.length === 0 && lastErr) throw lastErr;
  }

  updateScore() {
    if (S.score > S.bestScore) S.bestScore = S.score;
    if (S.streak > S.bestStreak) S.bestStreak = S.streak;
    saveBest(S.bestScore, S.bestStreak);

    el("sb-score").textContent = S.score;
    el("sb-streak").textContent = S.streak;
    el("sb-total").textContent = S.total;
    el("sb-best").textContent = `${S.bestScore} / ${S.bestStreak}`;
    const homeBest = el("home-best-badge");
    if (homeBest) homeBest.textContent = `最高 ${S.bestScore} 分 · ${S.bestStreak} 連對`;
  }

  updatePreloadCountLive(val) {
    S.cfg.videoPreloadCount = Math.min(8, Math.max(0, parseInt(val, 10) || 0));
    mediaController.videoPreloadCount = S.cfg.videoPreloadCount;
    if (!this.active || S.cfg.mode !== "video") return;
    if (S.cfg.videoPreloadCount === 0) {
      blobPool.abortInFlight();
      blobPool.clear();
    } else {
      const limit = mediaController.getEffectivePreloadLimit();
      const keepIds = new Set();
      if (S.cur && S.cur.id) keepIds.add(S.cur.id);
      for (let offset = 1; offset <= limit && S.pool.length >= offset; offset++) {
        keepIds.add(S.pool[S.pool.length - offset].id);
      }
      blobPool.prune(keepIds);
      mediaController.schedulePreloadVideos(mediaController.getPreloadDelays().firstMs);
    }
    mediaController.updatePreloadPill();
  }

  buildShareUrl() {
    let f = +el("yearFrom").value;
    let t = +el("yearTo").value;
    if (f > t) [f, t] = [t, f];
    const sp = new URLSearchParams();
    if (S.uiMode === "video") {
      sp.set("mode", "video");
      sp.set("vplay", el("videoPlayMode").value);
      sp.set("vaudio", el("videoAudioMode").value);
      if (el("videoPreloadCount").value !== "6") sp.set("vpre", el("videoPreloadCount").value);
      if (el("ncOnly").checked) sp.set("nc", "1");
    } else if (S.uiMode === "vocaloid") {
      sp.set("mode", "vocaloid");
      if (el("vocaPool").value !== "hot") sp.set("vpool", el("vocaPool").value);
    } else if (S.uiMode === "vgm") {
      sp.set("mode", "vgm");
      if (el("vgmPool") && el("vgmPool").value !== "popular") sp.set("vgmpool", el("vgmPool").value);
    }
    if (S.uiMode !== "vocaloid" && S.uiMode !== "vgm" && el("animePool") && el("animePool").value !== "random") {
      sp.set("apool", el("animePool").value);
      if (el("rankingSource") && el("rankingSource").value !== "bangumi") {
        sp.set("rsrc", el("rankingSource").value);
      }
    }
    if (S.uiMode !== "vgm") {
      sp.set("from", String(f));
      sp.set("to", String(t));
    }
    sp.set("diff", el("difficulty").value);
    if (el("opOnly").checked && S.uiMode !== "vocaloid" && S.uiMode !== "vgm") sp.set("op", "1");
    const base = location.href.split("?")[0].split("#")[0];
    return `${base}?${sp.toString()}`;
  }

  async startCustomYtGame(playlist, { difficulty = "normal", startPoint = "start" } = {}) {
    const questions = playlistToSoloQuestions(playlist);
    const minNeed = CHOICES_BY_DIFF[difficulty] || 4;
    if (questions.length < minNeed) {
      showToast(`此難度至少需要 ${minNeed} 首有效曲目`, "warn");
      return;
    }

    soundFx.unlock();
    if (this.activeAbort) this.activeAbort.abort();
    if (this.bgRefillAbort) this.bgRefillAbort.abort();
    this.bgRefillAbort = new AbortController();
    this.poolRefillInFlight = false;
    const ctrl = new AbortController();
    this.activeAbort = ctrl;
    const gen = ++S.reqGen;
    this.active = true;

    mediaController.stopAll();

    S.cfg.mode = "yt_playlist";
    S.cfg.difficulty = difficulty;
    S.cfg.ytStartPoint = startPoint;
    S.customYtPlaylist = playlist;

    mediaController.setHooks({
      getPool: () => S.pool,
      ensurePool: async () => {},
      onSoloVocaAutoSkip: () => {
        if (this.active && !S.answered) this.nextQuestion();
      },
    });

    this.onNavigateStage("solo");
    setStageKind(false);
    applyStageModeLayout("yt_playlist", { isMultiplayer: false });

    S.pool = orderPlaylistFreshFirst(questions, recentIdsSet);
    S.queued.clear();
    S.seen.clear();
    S.seenWorks.clear();
    S.queuedWorks.clear();
    S.nameMap.clear();
    for (const q of questions) S.nameMap.set(q.animeId, q.animeDisplay);
    S.usedChoiceIds.clear();
    S.usedChoiceLabels.clear();
    S.usedChoiceOrder = [];
    S.history = [];
    el("history-card").classList.add("hidden");
    clear(el("history-list"));
    S.score = 0;
    S.streak = 0;
    S.total = 0;
    this.updateScore();

    el("error").classList.add("hidden");
    el("question").classList.add("hidden");
    el("loading").classList.remove("hidden");
    el("loadmsg").textContent = `正在載入自訂歌單「${playlist.title}」…`;

    await this.nextQuestion(gen, ctrl.signal);
  }

  async startGame() {
    soundFx.unlock();
    if (this.activeAbort) this.activeAbort.abort();
    if (this.bgRefillAbort) this.bgRefillAbort.abort();
    this.bgRefillAbort = new AbortController();
    this.poolRefillInFlight = false;
    const ctrl = new AbortController();
    this.activeAbort = ctrl;
    const gen = ++S.reqGen;
    this.active = true;

    mediaController.stopAll();

    let fromY = +el("yearFrom").value;
    let toY = +el("yearTo").value;
    if (fromY > toY) [fromY, toY] = [toY, fromY];

    S.cfg.mode = S.uiMode;
    S.cfg.from = fromY;
    S.cfg.to = toY;
    S.cfg.difficulty = el("difficulty").value;
    S.cfg.animePool = el("animePool") ? el("animePool").value : "random";
    S.cfg.rankingSource = el("rankingSource") ? el("rankingSource").value : "bangumi";
    S.cfg.opOnly = el("opOnly").checked;
    S.cfg.videoPlayMode = el("videoPlayMode").value;
    S.cfg.videoAudioMode = el("videoAudioMode").value;
    S.cfg.videoPreloadCount = Math.min(8, Math.max(0, parseInt(el("videoPreloadCount").value, 10) || 0));
    S.cfg.ncOnly = el("ncOnly").checked;
    S.cfg.vocaPool = el("vocaPool").value;
    S.cfg.vgmPool = el("vgmPool") ? el("vgmPool").value : "popular";

    mediaController.setHooks({
      getPool: () => S.pool,
      ensurePool: async () => this._triggerBackgroundRefill(this.getDesiredPoolSize() + 3),
      onSoloVocaAutoSkip: () => {
        if (this.active && !S.answered) this.nextQuestion();
      },
    });

    this.onNavigateStage("solo");
    setStageKind(false);
    applyStageModeLayout(S.cfg.mode, { isMultiplayer: false });

    if (location.protocol !== "file:") {
      try {
        const url = this.buildShareUrl();
        history.replaceState(null, "", "?" + url.split("?")[1]);
      } catch (_) {}
    }

    S.pool = [];
    S.queued.clear();
    S.seen.clear();
    S.seenWorks.clear();
    S.queuedWorks.clear();
    S.nameMap.clear();
    S.usedChoiceIds.clear();
    S.usedChoiceLabels.clear();
    S.usedChoiceOrder = [];
    resetPaginationCaches();
    resetPopularPoolCache();
    resetVocaCaches();
    S.history = [];
    el("history-card").classList.add("hidden");
    clear(el("history-list"));
    S.score = 0;
    S.streak = 0;
    S.total = 0;
    this.updateScore();

    el("startbtn").disabled = true;
    el("error").classList.add("hidden");
    el("question").classList.add("hidden");
    el("loading").classList.remove("hidden");
    el("loadmsg").textContent = S.cfg.mode === "video"
      ? "正在隨機抽取 OP/ED 影片題庫…"
      : (S.cfg.mode === "vocaloid"
          ? "正在從 VocaDB 隨機抽取 VOCALOID 曲目…"
          : (S.cfg.mode === "vgm" ? "正在從 OSTDB × Apple Music 抽取零廣告遊戲原聲帶…" : "正在隨機抽題…"));

    try {
      await this.ensurePool(this.getDesiredPoolSize() + 2, ctrl.signal);
      if (gen !== S.reqGen || !this.active) return;
      if (S.pool.length === 0) {
        let hintLine = "這個年份範圍／條件下找不到可用曲目。試試放寬年份範圍，或取消「僅限片頭」。";
        if (S.cfg.mode === "video" && S.cfg.ncOnly) {
          hintLine = "找不到官方無字幕 (NC) 影片，試試取消勾選 NC 或放寬年份範圍。";
        } else if (S.cfg.mode === "vocaloid") {
          hintLine = vocaYearRange(S.cfg).valid
            ? "VocaDB 在此年份範圍內找不到有 YouTube PV 的原創曲，試試放寬年份或改用「進階曲庫」。"
            : `VOCALOID 曲目最早從 ${VOCA_MIN_YEAR} 年開始，請把結束年份調到 ${VOCA_MIN_YEAR} 年以後。`;
        }
        showStageError("抓不到題目 😢", [hintLine]);
        return;
      }
      await this.nextQuestion(gen, ctrl.signal);
    } catch (err) {
      if (gen !== S.reqGen || (ctrl.signal && ctrl.signal.aborted)) return;
      showStageError("抓不到題目 😢", [
        `錯誤：${err && err.message ? err.message : String(err)}`,
        S.cfg.mode === "vocaloid"
          ? "請確認網路連線正常，或稍後再試（VocaDB 伺服器可能暫時忙線）。"
          : (S.cfg.mode === "vgm"
              ? "請確認網路連線正常，或稍後再試（OSTDB / iTunes 伺服器可能暫時忙線）。"
              : "請確認網路連線正常，或稍後再試（AnimeThemes 伺服器可能暫時忙線）。"),
      ]);
    } finally {
      if (gen === S.reqGen) el("startbtn").disabled = false;
    }
  }

  async nextQuestion(callerGen, callerSignal) {
    if (!this.active) return;
    const isInternal = typeof callerGen === "number";
    let gen = callerGen;
    let signal = callerSignal;

    if (!isInternal) {
      if (this.activeAbort) this.activeAbort.abort();
      const ctrl = new AbortController();
      this.activeAbort = ctrl;
      signal = ctrl.signal;
      gen = ++S.reqGen;
    }

    el("nextbtn").disabled = true;
    el("error").classList.add("hidden");

    if (S.pool.length === 0) {
      mediaController.stopAll();
      el("question").classList.add("hidden");
      el("loading").classList.remove("hidden");
      try { await this.ensurePool(this.getDesiredPoolSize() + 2, signal); } catch (_) {}
    } else if (S.pool.length < this.getDesiredPoolSize()) {
      this._triggerBackgroundRefill(this.getDesiredPoolSize() + 4);
    }

    if (gen !== S.reqGen || !this.active) return;
    el("nextbtn").disabled = false;

    if (S.pool.length === 0) {
      showStageError("題庫抽完了 🎉", [
        S.cfg.mode === "yt_playlist"
          ? "這份 YouTube 歌單的所有曲目都已經猜完了！點擊頂部「📺 YT 歌單」可重開一局或切換其他歌單。"
          : "目前篩選條件下的題目已抽完，請打開右上角「⚙️ 題庫設定」放寬條件或重新抽題。",
      ]);
      return;
    }

    const q = S.pool.pop();
    S.seen.add(q.id);
    const workKey = getQuestionWorkKey(q);
    if (workKey) S.seenWorks.add(workKey);
    rememberPlayedQuestion(q);
    S.cur = q;
    S.answered = false;
    S.coverRevealed = false;

    mediaController.configureContext({
      mode: S.cfg.mode,
      isMultiplayer: false,
      videoPlayMode: S.cfg.videoPlayMode,
      videoAudioMode: S.cfg.videoAudioMode,
      videoPreloadCount: S.cfg.videoPreloadCount,
      curQuestion: q,
    });

    el("loading").classList.add("hidden");
    el("question").classList.remove("hidden");
    el("reveal").classList.remove("show");
    el("verdict").textContent = "";
    el("verdict").className = "verdict";
    el("nextbtn").classList.add("hidden");
    el("skipbtn").classList.remove("hidden");
    el("retrybtn").classList.add("hidden");

    resetCoverPlaceholder(true);

    el("qtype").textContent = S.cfg.mode === "video"
      ? "🎬 觀看 OP/ED 猜動畫"
      : (S.cfg.mode === "vocaloid"
          ? "🎤 聽 VOCALOID 猜曲名"
          : (S.cfg.mode === "vgm"
              ? "🎮 聽遊戲 BGM 猜作品"
              : (S.cfg.mode === "yt_playlist" ? "📺 聽 YouTube 歌單猜歌名" : "🎵 聽歌猜動畫")));
    el("qtitle").textContent = "???";

    resetHintCards({ isMultiplayer: false, canClick: true, hasYear: Boolean(q.year) });

    el("seek").value = 0;
    el("cur").textContent = "00:00";
    el("dur").textContent = "00:00";
    el("playbtn").textContent = "▶";

    // Build & render choices FIRST whenever titles are already cached (0 ms, never blank!)
    const choicesPromise = this._buildSoloChoices(q, gen, signal);

    if (S.cfg.mode === "video") {
      mediaController.loadSoloVideo(q);
    } else if (S.cfg.mode === "vocaloid") {
      mediaController.loadSoloVocaloid(q, "start");
    } else if (S.cfg.mode === "yt_playlist") {
      mediaController.loadSoloVocaloid(q, S.cfg.ytStartPoint || "start");
    } else {
      mediaController.loadSoloAudio(q.audio);
      mediaController.prewarmNextSoloTrack();
    }

    await choicesPromise;
  }

  async _buildSoloChoices(q, gen, signal) {
    const n = CHOICES_BY_DIFF[S.cfg.difficulty] || 4;
    const need = n - 1;

    const topUpDistractors = S.cfg.mode === "yt_playlist"
      ? null
      : (S.cfg.mode === "vgm"
          ? fetchVgmDistractors
          : (S.cfg.mode === "vocaloid"
              ? fetchVocaDistractors
              : (S.cfg.animePool && S.cfg.animePool !== "random" ? fetchPopularAnimeDistractors : fetchAnimeDistractors)));

    const paintChoices = options => {
      if (gen !== S.reqGen || !this.active || S.cur !== q) return;
      if (S.answered) {
        // User skipped during a rare initial top-up wait — render revealed choices cleanly!
        renderChoices(options, () => {}, { disabled: true });
        document.querySelectorAll("#choices .choice").forEach(c => {
          if (c.dataset.aid === String(q.animeId)) c.classList.add("correct");
          else c.classList.add("dim");
        });
        return;
      }
      renderChoices(options, (btn, aid) => this.answer(btn, aid, q));
    };

    const availableNow = countAvailableDistractors(S.nameMap, q);

    // Fast path (99.9% of rounds): S.nameMap already has enough titles -> render in 0ms!
    if (availableNow >= need || !topUpDistractors) {
      const { options, needsBackgroundTopUp } = selectSoloChoices(S, q, n);
      paintChoices(options);
      if (needsBackgroundTopUp && topUpDistractors) {
        topUpDistractors(S, signal).catch(() => {});
      }
      return;
    }

    // Rare initial-pool path: truly fewer than `need` distractor titles loaded yet.
    // Show explicit loading pill (NEVER blank) and cap upstream wait at 2.5s!
    const box = el("choices");
    clear(box);
    box.appendChild(h("div", { class: "choices-loading", text: "⏳ 載入選項中…" }));

    try {
      await withTimeout(topUpDistractors(S, signal).catch(() => 0), 2500);
    } catch (_) {}

    if (gen !== S.reqGen || !this.active || S.cur !== q) return;

    const { options } = selectSoloChoices(S, q, n);
    paintChoices(options);
  }

  answer(btn, aid, q) {
    if (S.answered || !this.active) return;
    S.answered = true;
    S.total++;
    const correct = String(aid) === String(q.animeId);

    document.querySelectorAll("#choices .choice").forEach(c => {
      c.disabled = true;
      if (c.dataset.aid === String(q.animeId)) c.classList.add("correct");
      else if (c === btn) c.classList.add("wrong");
      else c.classList.add("dim");
    });

    if (correct) {
      S.score += 10;
      S.streak++;
      el("verdict").textContent = "答對了！ ＋10";
      el("verdict").className = "verdict good";
      soundFx.correct();
    } else {
      S.streak = 0;
      el("verdict").textContent = "答錯了…";
      el("verdict").className = "verdict bad";
      soundFx.wrong();
    }
    this.updateScore();
    this._recordHistory(q, correct ? "✅" : "❌");
    this._revealAll(q);
  }

  skip() {
    if (S.answered || !S.cur || !this.active) return;
    S.answered = true;
    S.total++;
    S.streak = 0;
    document.querySelectorAll("#choices .choice").forEach(c => {
      c.disabled = true;
      if (c.dataset.aid === String(S.cur.animeId)) c.classList.add("correct");
      else c.classList.add("dim");
    });
    el("verdict").textContent = "已略過";
    el("verdict").className = "verdict";
    this.updateScore();
    this._recordHistory(S.cur, "⏭️");
    this._revealAll(S.cur);
  }

  _revealAll(q) {
    mediaController.setAnswered(true);
    el("nextbtn").classList.remove("hidden");
    el("skipbtn").classList.add("hidden");
    ["tip-year", "tip-song", "tip-artist"].forEach(id => el(id).classList.add("hidden"));

    const activeYtId = (mediaController.vocaAttempt && mediaController.vocaAttempt.q === q)
      ? mediaController.vocaAttempt.ids[mediaController.vocaAttempt.idx]
      : null;
    renderRevealDetails(q, S.cfg.mode, activeYtId);

    if (S.cfg.mode === "audio" || S.cfg.mode === "vgm") {
      this.revealCover();
      mediaController.prewarmNextSoloTrack();
    } else if (S.cfg.mode === "video") {
      mediaController.schedulePreloadVideos(mediaController.getPreloadDelays().firstMs);
    }
  }

  revealCover() {
    const q = S.cur;
    if (!q || S.coverRevealed) return;
    S.coverRevealed = true;
    showCoverImage(q.cover, q.animeDisplay);
  }

  _revealHint(hintType, value) {
    const tipId = hintType === "year" ? "tip-year" : (hintType === "song" ? "tip-song" : "tip-artist");
    const tip = el(tipId);
    if (!tip || tip.classList.contains("spent")) return;
    revealHintCard(hintType, value, "✨ 已提示");
    soundFx.click();
  }

  revealNextHint() {
    if (!S.cur || S.answered) return;
    if (S.cur.year && !el("tip-year").classList.contains("spent")) this._revealHint("year", S.cur.year);
    else if (!el("tip-song").classList.contains("spent")) this._revealHint("song", S.cur.songTitle);
    else if (!el("tip-artist").classList.contains("spent")) this._revealHint("artist", S.cur.artists);
    else if ((S.cfg.mode === "audio" || S.cfg.mode === "vgm") && !S.coverRevealed) this.revealCover();
  }

  _recordHistory(q, statusIcon) {
    S.history.unshift({
      icon: statusIcon,
      modeTag: S.cfg.mode === "video" ? "🎬" : (S.cfg.mode === "vocaloid" ? "🎤" : (S.cfg.mode === "vgm" ? "🎮" : (S.cfg.mode === "yt_playlist" ? "📺" : "♪"))),
      animeDisplay: q.animeDisplay,
      type: q.type,
      year: q.year,
      songTitle: q.songTitle,
      artists: q.artists,
    });
    el("history-card").classList.remove("hidden");
    el("history-count").textContent = `${S.history.length} 題`;

    const list = el("history-list");
    clear(list);
    for (const item of S.history.slice(0, 30)) {
      list.appendChild(h("div", { class: "h-item" }, [
        h("div", {}, [
          h("span", { class: "h-main", text: `${item.icon} ${item.animeDisplay}` }),
          h("span", { class: "h-tag", text: item.year ? `${item.type} · ${item.year}` : item.type }),
        ]),
        h("div", { class: "h-song", text: `${item.modeTag} ${item.songTitle} — ${item.artists}` }),
      ]));
    }
  }

  handleKeydown(e) {
    if (!this.active || el("question").classList.contains("hidden")) return false;
    if (e.key >= "1" && e.key <= "6" && !S.answered) {
      const idx = parseInt(e.key, 10) - 1;
      const btns = document.querySelectorAll("#choices .choice");
      if (btns[idx] && !btns[idx].disabled) {
        e.preventDefault();
        btns[idx].click();
        return true;
      }
    } else if (e.code === "Space") {
      e.preventDefault();
      el("playbtn").click();
      return true;
    } else if (e.code === "ArrowLeft") {
      e.preventDefault();
      el("back10").click();
      return true;
    } else if (e.code === "ArrowRight") {
      e.preventDefault();
      el("fwd10").click();
      return true;
    } else if (e.code === "KeyC" && (S.cfg.mode === "audio" || S.cfg.mode === "vgm" || S.cfg.mode === "vocaloid" || S.cfg.mode === "yt_playlist")) {
      e.preventDefault();
      mediaController.jumpToChorusOrRandom();
      return true;
    } else if (e.code === "KeyR" && S.cfg.mode === "video") {
      e.preventDefault();
      mediaController.jumpToChorusOrRandom();
      return true;
    } else if (e.code === "KeyF" && S.cfg.mode === "video") {
      e.preventDefault();
      mediaController.toggleFullscreen();
      return true;
    } else if (e.code === "KeyM") {
      e.preventDefault();
      el("mutebtn").click();
      return true;
    } else if (e.code === "KeyH" && !S.answered) {
      e.preventDefault();
      this.revealNextHint();
      return true;
    } else if (e.code === "KeyN") {
      e.preventDefault();
      if (S.answered && !el("nextbtn").disabled) el("nextbtn").click();
      else if (!S.answered) el("skipbtn").click();
      return true;
    }
    return false;
  }
}

export const soloEngine = new SoloEngine();
