/* =========================================================================
 * Multiplayer Match Engine (Frontend Orchestrator)
 * Connects RoomClient WebSocket events with MediaController, SoundFx,
 * StageView, LobbyView, and PodiumView across all 4 modes & 2 rule presets.
 * ========================================================================= */

import { buildTokenMediaUrl } from "../config.js";
import { el, clear, h, showToast, renderAvatarEl } from "../ui/dom.js";
import { roomStore } from "../state/room-store.js";
import { roomClient } from "../net/room-client.js";
import { mediaController } from "../media/media-controller.js";
import { soundFx } from "../net/sound-fx.js";
import {
  applyStageModeLayout,
  setStageKind,
  resetCoverPlaceholder,
  showCoverImage,
  renderChoices,
  renderRevealDetails,
  resetHintCards,
  revealHintCard,
  renderLeaderboard,
  appendChatMessage,
  spawnFloatingReaction,
  initReactionDock,
  getModeBadgeText,
} from "../ui/stage-view.js";

class MultiEngine {
  constructor() {
    this.active = false;
    this.timerRaf = null;
    this.timerDeadlineMs = 0;
    this.timerTotalMs = 20000;
    this.timerPaused = false;
    this.lastTickSec = -1;
    this.currentRound = null;
    this.roundPhase = "IDLE";
    this.roundLaunched = false;
    this.roundStartedServerMs = 0;
    this.mediaPrepareInFlight = false;
    this.pendingStartPlayback = null;
    this.pendingSubmit = null;
    this.startLeadTimer = null;
    this.startLeadRaf = null;
    this.callbacks = {
      onViewChange: () => {},
      onRenderLobby: () => {},
      onRenderPodium: () => {},
      onLeftRoom: () => {},
    };
  }

  init(callbacks) {
    this.callbacks = { ...this.callbacks, ...callbacks };

    initReactionDock(reactionId => {
      if (this.active) roomClient.sendReaction(reactionId);
    });

    el("btn-unlock-autoplay").onclick = () => {
      el("autoplay-overlay").classList.add("hidden");
      const elapsedSec = this.roundStartedServerMs
        ? Math.max(0, (roomStore.getServerNow() - this.roundStartedServerMs) / 1000)
        : 0;
      mediaController.startSynchronizedPlayback(elapsedSec);
    };

    el("mp-host-next-btn").onclick = () => roomClient.nextRound();
    el("mp-host-lobby-btn").onclick = () => roomClient.returnToLobby();
    el("btn-match-leave").onclick = () => this.leaveRoom();

    el("mp-match-chat-form").onsubmit = e => {
      e.preventDefault();
      const input = el("mp-match-chat-input");
      const text = input.value.trim();
      if (!text) return;
      roomClient.sendChat(text);
      input.value = "";
    };

    // Clicking anywhere on the big hint card requests personal hint in penalty mode
    el("fact-year").addEventListener("click", () => {
      if (this.active) this._requestPersonalHint("year");
    });
    el("fact-song").addEventListener("click", () => {
      if (this.active) this._requestPersonalHint("song");
    });
    el("fact-artist").addEventListener("click", () => {
      if (this.active) this._requestPersonalHint("artist");
    });

    this._bindClientEvents();
  }

  leaveRoom() {
    this._stopTimer();
    this._cancelScheduledStart();
    this._clearPendingSubmit();
    mediaController.stopAll();
    roomClient.disconnect(true);
    roomStore.reset();
    this.active = false;
    this.currentRound = null;
    this.roundPhase = "IDLE";
    this.roundLaunched = false;
    this.mediaPrepareInFlight = false;
    this.pendingStartPlayback = null;
    this.callbacks.onLeftRoom();
  }

  _bindClientEvents() {
    roomClient.on("welcome", () => {
      this.active = true;
      mediaController.setHooks({
        onMpYtError: (ytIdx, code) => {
          if (this.currentRound) {
            roomClient.reportYtError(this.currentRound.roundIndex, ytIdx, code);
          }
        },
        onMpAutoplayBlocked: () => {
          el("autoplay-overlay").classList.remove("hidden");
        },
      });
    });

    roomClient.on("room_state", msg => {
      roomStore.room = msg;
      roomStore.emit("room_state", msg);
      this._syncViewForPhase(msg);
      this._updateHostControls();
      if (msg.phase !== "LOBBY" && msg.phase !== "PODIUM") {
        renderLeaderboard(el("mp-leaderboard"), msg.players, roomStore.myPlayerId, {
          showDelta: msg.phase === "REVEAL" || (msg.settings && msg.settings.rulePreset === "buzzer"),
        });
      }
    });

    roomClient.on("chat_history", msg => {
      roomStore.chat = Array.isArray(msg.messages) ? msg.messages : [];
      const lobbyFeed = el("lobby-chat-feed");
      const matchFeed = el("mp-match-chat-feed");
      clear(lobbyFeed);
      clear(matchFeed);
      for (const m of roomStore.chat) {
        appendChatMessage(lobbyFeed, m);
        appendChatMessage(matchFeed, m);
      }
    });

    roomClient.on("chat_message", msg => {
      if (!msg.message) return;
      roomStore.pushChat(msg.message);
      appendChatMessage(el("lobby-chat-feed"), msg.message);
      appendChatMessage(el("mp-match-chat-feed"), msg.message);
    });

    roomClient.on("reaction", msg => {
      spawnFloatingReaction(msg);
    });

    roomClient.on("match_loading", msg => {
      this.callbacks.onViewChange("stage");
      setStageKind(true);
      el("question").classList.add("hidden");
      el("error").classList.add("hidden");
      el("sync-overlay").classList.add("hidden");
      el("loading").classList.remove("hidden");
      el("loadmsg").textContent = msg.message || "正在抽取本局題庫…";
    });

    roomClient.on("match_load_failed", msg => {
      showToast(msg.message || "抽題失敗", "bad", 4500);
      this.callbacks.onViewChange("lobby");
      this.callbacks.onRenderLobby();
    });

    roomClient.on("round_prefetch", msg => {
      if (!msg.mediaToken || !roomStore.roomCode) return;
      const url = buildTokenMediaUrl(roomStore.roomCode, msg.mediaToken);
      const roundKey = `mp_r${msg.roundIndex}_${msg.mediaToken}`;
      mediaController.prefetchMultiplayerMedia(roundKey, url);
    });

    roomClient.on("round_prepare", async msg => {
      this._stopTimer();
      this._cancelScheduledStart();
      // Preserve an in-flight submission only if this is a mid-round reconnect resync for the SAME round
      if (!this.pendingSubmit || this.pendingSubmit.roundIndex !== msg.roundIndex) {
        this._clearPendingSubmit();
      }
      this.currentRound = msg;
      this.roundPhase = "PREPARING";
      this.roundLaunched = false;
      this.roundStartedServerMs = 0;
      this.pendingStartPlayback = null;
      this.mediaPrepareInFlight = true;
      roomStore.round = msg;
      roomStore.reveal = null;
      roomStore.mySelectedChoiceId = null;
      roomStore.myBuzzerLockedOut = false;
      roomStore.myAnswerMs = null;
      roomStore.myUsedHints = new Set();
      roomStore.myHintData = {};

      this.callbacks.onViewChange("stage");
      setStageKind(true);
      applyStageModeLayout(msg.mode, { isMultiplayer: true, rulePreset: msg.rulePreset });

      el("loading").classList.add("hidden");
      el("error").classList.add("hidden");
      el("autoplay-overlay").classList.add("hidden");
      el("question").classList.remove("hidden");
      el("reveal").classList.remove("show");
      el("verdict").textContent = "";
      el("verdict").className = "verdict";
      el("mp-host-next-btn").classList.add("hidden");

      // Match HUD
      el("mp-round-counter").textContent = `第 ${msg.roundIndex + 1} / ${msg.totalRounds} 題`;
      el("mp-mode-badge").textContent = getModeBadgeText(msg.mode);
      el("mp-rule-badge").textContent = msg.rulePreset === "buzzer" ? "🔔 極速搶答" : "⚡ 競速積分";
      const climaxBadge = el("mp-climax-badge");
      const rMult = Number(msg.roundMultiplier) || (msg.isClimax ? 1.5 : 1);
      if (climaxBadge) {
        climaxBadge.classList.toggle("hidden", !(rMult > 1));
        if (rMult > 1) climaxBadge.textContent = `🔥 最終翻盤題 ×${rMult}`;
      }
      el("mp-progress-badge").textContent = "⏳ 同步緩衝中…";
      el("mp-timer-text").textContent = `${msg.answerSeconds}.0s`;
      el("mp-timer-text").classList.remove("urgent");
      el("mp-timer-fill").style.width = "100%";
      el("mp-timer-fill").classList.remove("urgent");

      // Question info & big spotlight hint cards
      resetCoverPlaceholder(false, msg.mode === "vgm" ? "遊戲音樂" : "聽歌猜動畫");
      el("qtype").textContent = msg.mode === "video"
        ? "🎬 觀看 OP/ED 猜動畫"
        : (msg.mode === "vocaloid"
            ? "🎤 聽 VOCALOID 猜曲名"
            : (msg.mode === "vgm"
                ? "🎮 聽遊戲 BGM 猜作品"
                : (msg.mode === "yt_playlist" ? "📺 聽 YouTube 歌單猜歌名" : "🎵 聽歌猜動畫")));
      el("qtitle").textContent = "???";

      resetHintCards({
        isMultiplayer: true,
        hintsMode: msg.hintsMode,
        canClick: false, // enabled once PLAYING starts
        hasYear: Boolean(msg.hasYear),
      });

      // Render choices (disabled until synchronized 3-2-1-GO launch!)
      renderChoices(msg.choices, (btn, aid) => this._onChoiceClicked(btn, aid), { disabled: true });

      // Ready Barrier overlay
      el("sync-overlay").classList.remove("hidden");
      el("sync-overlay").classList.remove("is-countdown");
      const goEl = el("sync-go-count");
      if (goEl) goEl.classList.add("hidden");
      const spinEl = el("sync-spinner");
      if (spinEl) spinEl.classList.remove("hidden");
      el("sync-overlay-title").textContent = `第 ${msg.roundIndex + 1} 題 · ${getModeBadgeText(msg.mode)}`;
      el("sync-overlay-sub").textContent = "正在預載音源緩衝，待全員就位後同步倒數開播…";
      this._renderReadyChips(msg.readyIds || []);

      // Load media quietly while paused
      const mediaUrl = msg.mediaToken ? buildTokenMediaUrl(roomStore.roomCode, msg.mediaToken) : null;
      const roundKey = `mp_r${msg.roundIndex}_${msg.mediaToken || msg.ytIds?.[0] || "yt"}`;
      await mediaController.prepareMultiplayerMedia({
        roundKey,
        mode: msg.mode,
        mediaUrl,
        ytIds: msg.ytIds,
        ytIdx: msg.ytIdx || 0,
        playMode: msg.playMode,
        startRatio: msg.startRatio,
        audioMode: msg.audioMode,
        startPoint: msg.startPoint,
        ytRandomStartSec: msg.ytRandomStartSec || 0,
        videoNc: msg.videoNc,
      });

      // Notify DO that our media is buffered and ready!
      this.mediaPrepareInFlight = false;
      if (this.currentRound && this.currentRound.roundIndex === msg.roundIndex) {
        if (this.pendingStartPlayback && this.pendingStartPlayback.roundIndex === msg.roundIndex) {
          const startMsg = this.pendingStartPlayback;
          this.pendingStartPlayback = null;
          const elapsedSec = Math.max(0, (roomStore.getServerNow() - startMsg.serverStartTime) / 1000);
          mediaController.startSynchronizedPlayback(elapsedSec);
        } else if (this.roundPhase === "PREPARING") {
          roomClient.sendClientReady(msg.roundIndex);
        }
      }
    });

    roomClient.on("ready_progress", msg => {
      if (!this.currentRound || msg.roundIndex !== this.currentRound.roundIndex) return;
      el("sync-overlay-sub").textContent = `已就緒 ${msg.readyIds.length} / ${msg.expectedReadyCount} 人，全員完成即同時開始！`;
      this._renderReadyChips(msg.readyIds || []);
    });

    roomClient.on("round_start", msg => {
      if (!this.currentRound || msg.roundIndex !== this.currentRound.roundIndex) return;
      this.roundPhase = "PLAYING";
      this.roundStartedServerMs = msg.serverStartTime;
      if (Number.isFinite(msg.serverNow) && !roomStore.clockOffsetMs) {
        roomStore.clockOffsetMs = Math.round(msg.serverNow - Date.now());
      }

      const waitMs = msg.serverStartTime - roomStore.getServerNow();
      if (waitMs > 90) {
        this._scheduleSynchronizedStart(msg);
      } else {
        this._executeRoundGo(msg);
      }
    });

    roomClient.on("answer_locked", msg => {
      if (!this.currentRound || msg.roundIndex !== this.currentRound.roundIndex) return;
      const alreadyPlayedLockFx = Boolean(
        this.pendingSubmit
        && this.pendingSubmit.roundIndex === msg.roundIndex
        && this.pendingSubmit.soundPlayed
      );
      this._clearPendingSubmit();
      roomStore.mySelectedChoiceId = msg.choiceId;
      roomStore.myAnswerMs = msg.elapsedMs;
      if (!alreadyPlayedLockFx) soundFx.lock();
      this._applyChoiceLockVisual(msg.choiceId, false);
      el("verdict").textContent = `🔒 已鎖定（${(msg.elapsedMs / 1000).toFixed(2)}s），等待其他玩家…`;
      el("verdict").className = "verdict";
    });

    roomClient.on("player_answered", msg => {
      if (!this.currentRound || msg.roundIndex !== this.currentRound.roundIndex) return;
      el("mp-progress-badge").textContent = `已作答 ${msg.answeredCount} / ${msg.expectedCount}`;
    });

    roomClient.on("buzzer_wrong", msg => {
      if (!this.currentRound || msg.roundIndex !== this.currentRound.roundIndex) return;
      const isMe = msg.playerId === roomStore.myPlayerId;
      if (isMe) {
        this._clearPendingSubmit();
        roomStore.myBuzzerLockedOut = true;
        if (!msg.resync) soundFx.wrong();
        document.querySelectorAll("#choices .choice").forEach(c => {
          c.disabled = true;
          c.classList.remove("locked", "pending-lock", "dim");
          if (msg.wrongChoiceId && c.dataset.aid === String(msg.wrongChoiceId)) {
            c.classList.add("wrong");
          } else {
            c.classList.add("dim");
          }
        });
        // Disable remaining personal hint cards for locked-out player
        for (const [cardId, tipId] of [["fact-year", "tip-year"], ["fact-song", "tip-song"], ["fact-artist", "tip-artist"]]) {
          const t = el(tipId);
          const c = el(cardId);
          if (t) t.disabled = true;
          if (c) c.classList.remove("can-click");
        }
        const penStr = msg.penalty ? `（${msg.penalty} 分）` : "";
        el("verdict").textContent = `❌ 搶答失誤${penStr}！本題已喪失作答權，等待其他人搶答…`;
        el("verdict").className = "verdict bad";
      } else if (!msg.resync) {
        showToast(`❌ ${msg.nickname} 搶答失誤（${msg.penalty} 分）！剩餘 ${msg.remainingCount} 人繼續搶答！`, "warn", 2600);
      }
      if (Number.isFinite(msg.remainingCount)) {
        el("mp-progress-badge").textContent = `🔔 搶答中 · 剩 ${msg.remainingCount} 人`;
      }
    });

    roomClient.on("auto_hint", msg => {
      if (!this.currentRound || msg.roundIndex !== this.currentRound.roundIndex) return;
      this._applyHintValue(msg.hintType, msg.value, "全場自動提示");
    });

    roomClient.on("personal_hint", msg => {
      if (!this.currentRound || msg.roundIndex !== this.currentRound.roundIndex) return;
      roomStore.myUsedHints.add(msg.hintType);
      this._applyHintValue(msg.hintType, msg.value, "個人提示");
    });

    roomClient.on("yt_switch_fallback", msg => {
      if (!this.currentRound || msg.roundIndex !== this.currentRound.roundIndex) return;
      showToast("原 YouTube 影片無法嵌入，已全體同步切換備用音源！", "info");
      mediaController.switchMultiplayerYoutube(this.currentRound.ytIds, msg.ytIdx, msg.elapsedSec || 0);
    });

    roomClient.on("round_void", msg => {
      showToast(msg.message || "此題無法播放，已自動更換新題", "warn", 4000);
    });

    roomClient.on("round_reveal", msg => {
      this._stopTimer();
      this._cancelScheduledStart();
      this._clearPendingSubmit();
      this.roundPhase = "REVEAL";
      roomStore.reveal = msg;
      mediaController.setAnswered(true);
      el("sync-overlay").classList.add("hidden");
      el("autoplay-overlay").classList.add("hidden");
      ["tip-year", "tip-song", "tip-artist"].forEach(id => el(id).classList.add("hidden"));

      const myRes = msg.roundResults && msg.roundResults[roomStore.myPlayerId];
      if (myRes) {
        if (myRes.correct) {
          const parts = [];
          const bd = myRes.breakdown;
          if (bd) {
            if (bd.firstBonus > 0) parts.push(`⚡首殺+${bd.firstBonus}`);
            if (bd.catchUpBonus > 0) parts.push(`🔥追分+${bd.catchUpBonus}`);
            if (bd.streakBonus > 0) parts.push(`連勝+${bd.streakBonus}`);
            if (bd.climaxMult > 1) parts.push(`🔥×${bd.climaxMult}最終題`);
          }
          const detail = parts.length ? `（${parts.join(" · ")}）` : "";
          el("verdict").textContent = `${myRes.isFirstCorrect ? "⚡ 首殺答對！" : "答對了！"} +${myRes.delta} 分${detail}`;
          el("verdict").className = "verdict good";
          soundFx.correct();
        } else if (myRes.delta < 0) {
          el("verdict").textContent = `搶答失誤 ${myRes.delta} 分`;
          el("verdict").className = "verdict bad";
          soundFx.wrong();
        } else {
          el("verdict").textContent = myRes.choiceId ? "答錯了…" : "時間到，未作答";
          el("verdict").className = "verdict bad";
          soundFx.reveal();
        }
      } else {
        el("verdict").textContent = "👀 揭曉答案！";
        el("verdict").className = "verdict";
        soundFx.reveal();
      }

      // Highlight choices + inject Vote Bubbles!
      const playersById = new Map((roomStore.room ? roomStore.room.players : []).map(p => [p.id, p]));
      document.querySelectorAll("#choices .choice").forEach(btn => {
        btn.disabled = true;
        btn.classList.remove("locked", "dim");
        const cid = btn.dataset.aid;
        if (cid === String(msg.correctId)) btn.classList.add("correct");
        else if (myRes && myRes.choiceId === cid) btn.classList.add("wrong");
        else btn.classList.add("dim");

        const voters = (msg.voteMap && msg.voteMap[cid]) || [];
        const bubbleWrap = btn.querySelector(".vote-bubbles");
        if (bubbleWrap) {
          clear(bubbleWrap);
          for (const pid of voters) {
            const p = playersById.get(pid);
            if (!p) continue;
            const av = renderAvatarEl(p.avatarId, "sm", p.customAvatar);
            av.title = p.nickname;
            bubbleWrap.appendChild(av);
          }
        }
      });

      const mode = this.currentRound ? this.currentRound.mode : "audio";
      renderRevealDetails(
        msg.answer,
        mode,
        msg.answer.ytIds && msg.answer.ytIds[msg.answer.ytIdx || 0],
        {
          firstCorrectNickname: msg.firstCorrectNickname,
          isClimax: msg.isClimax,
          roundMultiplier: msg.roundMultiplier || (msg.isClimax ? 1.5 : 1),
        },
      );
      if (mode === "audio" || mode === "vgm") {
        showCoverImage(msg.answer.cover, msg.answer.animeDisplay);
      }

      el("mp-progress-badge").textContent = msg.isLastRound ? "🏁 最後一題揭曉" : "✨ 揭曉答案";
      this._updateHostControls();

      if (msg.revealEndsAt) {
        const totalRevealMs = Math.max(1000, msg.revealEndsAt - roomStore.getServerNow());
        this._startTimer(msg.revealEndsAt, totalRevealMs, { silent: true });
      } else {
        el("mp-timer-text").textContent = "等待房主";
        el("mp-timer-fill").style.width = "100%";
      }
    });

    roomClient.on("match_finished", msg => {
      this._stopTimer();
      this._cancelScheduledStart();
      this._clearPendingSubmit();
      this.roundPhase = "PODIUM";
      mediaController.stopAll();
      roomStore.podium = msg;
      soundFx.podium();
      this.callbacks.onViewChange("podium");
      this.callbacks.onRenderPodium(msg);
    });

    roomClient.on("kicked", msg => {
      showToast(msg.reason || "你已被移出房間", "bad", 4000);
      this.leaveRoom();
    });

    roomClient.on("error", msg => {
      showToast(msg.message || "發生錯誤", "bad", 3800);
    });

    roomClient.on("closed", msg => {
      if (this.active && msg.code !== 1000) {
        showToast(msg.reason || "與房間連線已中斷", "bad", 4000);
        this.leaveRoom();
      }
    });
  }

  _syncViewForPhase(room) {
    if (!this.active) return;
    if (room.phase === "LOBBY") {
      this._stopTimer();
      this._cancelScheduledStart();
      this._clearPendingSubmit();
      mediaController.stopAll();
      this.callbacks.onViewChange("lobby");
      this.callbacks.onRenderLobby();
    } else if (room.phase === "PODIUM") {
      this.callbacks.onViewChange("podium");
      if (roomStore.podium) this.callbacks.onRenderPodium(roomStore.podium);
    }
  }

  _cancelScheduledStart() {
    if (this.startLeadTimer) {
      clearTimeout(this.startLeadTimer);
      this.startLeadTimer = null;
    }
    if (this.startLeadRaf) {
      cancelAnimationFrame(this.startLeadRaf);
      this.startLeadRaf = null;
    }
    const goEl = el("sync-go-count");
    if (goEl) goEl.classList.add("hidden");
    const spinEl = el("sync-spinner");
    if (spinEl) spinEl.classList.remove("hidden");
    const ov = el("sync-overlay");
    if (ov) ov.classList.remove("is-countdown");
  }

  _scheduleSynchronizedStart(msg) {
    this._cancelScheduledStart();
    const ov = el("sync-overlay");
    const spinEl = el("sync-spinner");
    const goEl = el("sync-go-count");
    if (ov) {
      ov.classList.remove("hidden");
      ov.classList.add("is-countdown");
    }
    if (spinEl) spinEl.classList.add("hidden");
    if (goEl) goEl.classList.remove("hidden");

    const isBuzzer = this.currentRound && this.currentRound.rulePreset === "buzzer";
    const rMult = Number(this.currentRound && this.currentRound.roundMultiplier) || 1;
    el("sync-overlay-title").textContent = rMult > 1
      ? `🔥 最後一題！得分 ×${rMult} 倍大翻盤倒數！`
      : "🎯 全員音源就緒！同步開搶倒數";
    el("sync-overlay-sub").textContent = isBuzzer
      ? "歸零瞬間全體同時開播！直接點選答案（首位答對即勝・選錯禁選）"
      : "歸零瞬間全體同時開播並解鎖選項！";
    el("mp-progress-badge").textContent = "🎯 同步倒數中…";
    this._setChoicesDisabled(true);

    let lastBeat = -1;
    const tickLaunch = () => {
      if (this.roundLaunched || !this.currentRound || this.currentRound.roundIndex !== msg.roundIndex) return;
      const remain = msg.serverStartTime - roomStore.getServerNow();
      if (remain <= 14) {
        this._executeRoundGo(msg);
        return;
      }
      const beat = Math.min(3, Math.max(1, Math.ceil(remain / 500)));
      if (beat !== lastBeat) {
        lastBeat = beat;
        if (goEl) {
          goEl.textContent = String(beat);
          goEl.classList.remove("pop");
          void goEl.offsetWidth;
          goEl.classList.add("pop");
        }
        soundFx.tick(beat === 1);
      }
      this.startLeadRaf = requestAnimationFrame(tickLaunch);
    };

    const initialWait = Math.max(0, msg.serverStartTime - roomStore.getServerNow());
    // Backup timer ensures exact firing even if tab throttles requestAnimationFrame
    this.startLeadTimer = setTimeout(() => {
      if (!this.roundLaunched && this.currentRound && this.currentRound.roundIndex === msg.roundIndex) {
        this._executeRoundGo(msg);
      }
    }, initialWait);
    this.startLeadRaf = requestAnimationFrame(tickLaunch);
  }

  _executeRoundGo(msg) {
    if (this.roundLaunched || !this.currentRound || this.currentRound.roundIndex !== msg.roundIndex) return;
    this.roundLaunched = true;
    this._cancelScheduledStart();
    el("sync-overlay").classList.add("hidden");
    soundFx.roundStart();

    if (this.mediaPrepareInFlight) {
      this.pendingStartPlayback = msg;
    } else {
      const elapsedSec = Math.max(0, (roomStore.getServerNow() - msg.serverStartTime) / 1000);
      mediaController.startSynchronizedPlayback(elapsedSec);
    }

    const amSpec = this._amSpectator();
    const isBuzzer = this.currentRound.rulePreset === "buzzer";
    const activeCount = this._activePlayerCount();

    if (this.pendingSubmit && this.pendingSubmit.roundIndex === msg.roundIndex) {
      this._applyChoiceLockVisual(this.pendingSubmit.choiceId, true);
      this._dispatchPendingSubmit();
    } else if (isBuzzer) {
      el("mp-progress-badge").textContent = `🔔 直接搶答！共 ${activeCount} 人競爭`;
      this._setChoicesDisabled(amSpec || Boolean(roomStore.myBuzzerLockedOut));
    } else if (!roomStore.mySelectedChoiceId) {
      el("mp-progress-badge").textContent = `已作答 0 / ${activeCount}`;
      this._setChoicesDisabled(amSpec);
    }

    if (this.currentRound.hintsMode === "penalty" && !amSpec && !roomStore.myBuzzerLockedOut) {
      [
        ["fact-year", "tip-year"],
        ["fact-song", "tip-song"],
        ["fact-artist", "tip-artist"],
      ].forEach(([cardId, tipId]) => {
        const t = el(tipId);
        const c = el(cardId);
        if (t && !t.classList.contains("spent")) {
          t.disabled = false;
          if (c) c.classList.add("can-click");
        }
      });
    }

    this._startTimer(msg.endsAt, msg.totalMs);
  }

  _updateHostControls() {
    const isHost = roomStore.isHost();
    const phase = roomStore.room ? roomStore.room.phase : "";
    const nextBtn = el("mp-host-next-btn");
    const lobbyBtn = el("mp-host-lobby-btn");
    if (phase === "REVEAL" && isHost) {
      nextBtn.classList.remove("hidden");
      nextBtn.textContent = (roomStore.reveal && roomStore.reveal.isLastRound) ? "🏆 查看頒獎台" : "下一題 ▸";
      lobbyBtn.classList.remove("hidden");
    } else {
      nextBtn.classList.add("hidden");
      lobbyBtn.classList.toggle("hidden", !(isHost && phase !== "LOBBY" && phase !== "PODIUM"));
    }
  }

  _amSpectator() {
    const me = roomStore.getMyPlayer();
    return Boolean(me && me.spectator);
  }

  _activePlayerCount() {
    if (!roomStore.room) return 0;
    return roomStore.room.players.filter(p => p.connected && !p.spectator).length;
  }

  _setChoicesDisabled(disabled) {
    document.querySelectorAll("#choices .choice").forEach(c => {
      c.disabled = Boolean(disabled);
    });
  }

  _renderReadyChips(readyIds) {
    const box = el("sync-ready-chips");
    clear(box);
    const players = (roomStore.room ? roomStore.room.players : []).filter(p => p.connected && !p.spectator);
    for (const p of players) {
      const ok = readyIds.includes(p.id);
      box.appendChild(h("span", {
        class: `badge ${ok ? "good" : "neutral"}`,
        text: `${ok ? "✅" : "⏳"} ${p.nickname}`,
      }));
    }
  }

  _applyChoiceLockVisual(choiceId, isPending = false) {
    document.querySelectorAll("#choices .choice").forEach(c => {
      c.disabled = true;
      if (c.dataset.aid === String(choiceId)) {
        c.classList.remove("dim");
        c.classList.add("locked");
        c.classList.toggle("pending-lock", isPending);
      } else {
        c.classList.remove("locked", "pending-lock");
        c.classList.add("dim");
      }
    });
  }

  _clearPendingSubmit({ unlockChoices = false } = {}) {
    if (this.pendingSubmit && this.pendingSubmit.timer) {
      clearTimeout(this.pendingSubmit.timer);
    }
    this.pendingSubmit = null;
    if (unlockChoices) {
      document.querySelectorAll("#choices .choice").forEach(c => {
        c.classList.remove("locked", "pending-lock", "dim");
        c.disabled = this._amSpectator();
      });
    }
  }

  _dispatchPendingSubmit() {
    const p = this.pendingSubmit;
    if (!p || !this.active || !this.currentRound || p.roundIndex !== this.currentRound.roundIndex) return;
    if (roomStore.mySelectedChoiceId || roomStore.reveal) {
      this._clearPendingSubmit();
      return;
    }

    p.attempts++;
    const sent = roomClient.submitAnswer(p.roundIndex, p.choiceId);

    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(() => {
      if (this.pendingSubmit !== p) return;
      if (roomStore.mySelectedChoiceId || roomStore.reveal) {
        this._clearPendingSubmit();
        return;
      }
      if (p.attempts < 4) {
        this._dispatchPendingSubmit();
      } else {
        // Never leave choices permanently stuck if connection dropped mid-click
        const stillPlayable = this.roundPhase === "PLAYING" && this.roundLaunched && !roomStore.myBuzzerLockedOut;
        this._clearPendingSubmit({ unlockChoices: stillPlayable });
        if (stillPlayable) {
          el("verdict").textContent = "⚠️ 網路不穩，請再點選一次答案";
          el("verdict").className = "verdict warn";
          showToast("⚠️ 網路延遲導致送出逾時，請重新點選答案！", "warn", 3000);
        }
      }
    }, sent ? 900 : 500);
  }

  _onChoiceClicked(btn, choiceId) {
    if (!this.active || !this.currentRound || !this.roundLaunched) return;
    if (this._amSpectator() || roomStore.myBuzzerLockedOut) return;
    if (btn && btn.disabled) return;
    if (roomStore.mySelectedChoiceId || roomStore.reveal) return;
    const roundIndex = this.currentRound.roundIndex;
    if (this.pendingSubmit && this.pendingSubmit.roundIndex === roundIndex) return;

    // Optimistic 0ms visual lock + audio confirmation, with automatic retry until server acks!
    this._applyChoiceLockVisual(choiceId, true);
    soundFx.lock();
    el("verdict").textContent = this.currentRound.rulePreset === "buzzer"
      ? "⚡ 搶答送出中，判定勝負…"
      : "🔒 已選取，傳送鎖定中…";
    el("verdict").className = "verdict";

    this.pendingSubmit = {
      roundIndex,
      choiceId: String(choiceId),
      sentAt: Date.now(),
      attempts: 0,
      timer: null,
      soundPlayed: true,
    };
    this._dispatchPendingSubmit();
  }

  _requestPersonalHint(hintType) {
    if (!this.active || !this.currentRound || !this.roundLaunched) return;
    if (this.currentRound.hintsMode !== "penalty") return;
    const phase = roomStore.room && roomStore.room.phase;
    if (phase !== "PLAYING") return;
    if (roomStore.mySelectedChoiceId || roomStore.myBuzzerLockedOut || this._amSpectator()) return;
    roomClient.requestHint(this.currentRound.roundIndex, hintType);
  }

  _applyHintValue(hintType, value, sourceLabel) {
    const mode = this.currentRound && this.currentRound.mode;
    const labelMap = {
      year: mode === "yt_playlist" ? "上傳年份" : (mode === "vgm" ? "發行年份" : "播出年份"),
      song: mode === "yt_playlist" ? "頻道名稱" : (mode === "vocaloid" ? "P主名稱" : (mode === "vgm" ? "曲目名稱" : "歌曲名稱")),
      artist: mode === "yt_playlist" ? "歌名字數" : (mode === "vocaloid" ? "VOCALOID 歌手" : (mode === "vgm" ? "作曲 / 演唱" : "演唱歌手")),
    };
    const label = labelMap[hintType];
    if (!label) return;
    revealHintCard(hintType, value, sourceLabel === "全場自動提示" ? "✨ 自動公開" : "💡 已揭示");
    soundFx.click();
    showToast(`💡 ${sourceLabel}：${label}「${value}」`, "warn", 2800);
  }

  _startTimer(serverEndsAt, totalMs, { silent = false } = {}) {
    this._stopTimer();
    this.timerDeadlineMs = serverEndsAt;
    this.timerTotalMs = Math.max(1000, totalMs || 20000);
    this.lastTickSec = -1;

    const tick = () => {
      const remainMs = Math.max(0, this.timerDeadlineMs - roomStore.getServerNow());
      const pct = Math.min(100, Math.max(0, (remainMs / this.timerTotalMs) * 100));
      const sec = remainMs / 1000;
      const urgent = !silent && sec <= 5 && sec > 0;

      el("mp-timer-text").textContent = `${sec.toFixed(1)}s`;
      el("mp-timer-text").classList.toggle("urgent", urgent);
      el("mp-timer-fill").style.width = `${pct}%`;
      el("mp-timer-fill").classList.toggle("urgent", urgent);

      if (urgent) {
        const ceilSec = Math.ceil(sec);
        if (ceilSec !== this.lastTickSec && ceilSec <= 5 && ceilSec >= 1) {
          this.lastTickSec = ceilSec;
          soundFx.tick(ceilSec <= 3);
        }
      }

      if (remainMs > 0) {
        this.timerRaf = requestAnimationFrame(tick);
      } else {
        this.timerRaf = null;
      }
    };

    this.timerRaf = requestAnimationFrame(tick);
  }

  _stopTimer() {
    if (this.timerRaf) {
      cancelAnimationFrame(this.timerRaf);
      this.timerRaf = null;
    }
  }

  handleKeydown(e) {
    if (!this.active || !roomStore.room) return false;
    const phase = roomStore.room.phase;
    if (phase !== "PLAYING" && phase !== "REVEAL") return false;

    if (e.key >= "1" && e.key <= "6" && phase === "PLAYING" && this.roundLaunched) {
      const idx = parseInt(e.key, 10) - 1;
      const btns = document.querySelectorAll("#choices .choice");
      if (btns[idx] && !btns[idx].disabled) {
        e.preventDefault();
        btns[idx].click();
        return true;
      }
    } else if (e.code === "Space" && phase === "REVEAL") {
      e.preventDefault();
      mediaController.togglePlayPause();
      return true;
    } else if (e.code === "KeyM" && (phase === "REVEAL" || this.roundLaunched)) {
      e.preventDefault();
      mediaController.toggleMute();
      return true;
    } else if (e.code === "KeyF" && this.currentRound && this.currentRound.mode === "video") {
      e.preventDefault();
      mediaController.toggleFullscreen();
      return true;
    } else if (e.code === "KeyH" && this.currentRound && this.currentRound.hintsMode === "penalty" && phase === "PLAYING" && this.roundLaunched) {
      e.preventDefault();
      for (const ht of ["year", "song", "artist"]) {
        if (ht === "year" && !this.currentRound.hasYear) continue;
        if (!roomStore.myUsedHints.has(ht)) {
          this._requestPersonalHint(ht);
          break;
        }
      }
      return true;
    }
    return false;
  }
}

export const multiEngine = new MultiEngine();
