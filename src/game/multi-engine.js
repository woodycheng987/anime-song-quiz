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
    this.roundStartedServerMs = 0;
    this.mediaPrepareInFlight = false;
    this.pendingStartPlayback = null;
    this.pendingSubmit = null;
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

    const buzzBtn = el("buzzer-btn");
    let lastBuzzMouseDownAt = 0;
    buzzBtn.addEventListener("pointerdown", e => {
      if (buzzBtn.disabled || buzzBtn.classList.contains("hidden")) return;
      if (e.pointerType === "mouse" && e.button === 0) {
        lastBuzzMouseDownAt = Date.now();
        this.triggerBuzz();
      }
    });
    buzzBtn.onclick = e => {
      if (e && e.detail > 0 && Date.now() - lastBuzzMouseDownAt < 500) return;
      this.triggerBuzz();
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
    this._clearPendingSubmit();
    mediaController.stopAll();
    roomClient.disconnect(true);
    roomStore.reset();
    this.active = false;
    this.currentRound = null;
    this.roundPhase = "IDLE";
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
          showDelta: msg.phase === "REVEAL" || msg.phase === "BUZZING",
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
      // Preserve an in-flight submission only if this is a mid-round reconnect resync for the SAME round
      if (!this.pendingSubmit || this.pendingSubmit.roundIndex !== msg.roundIndex) {
        this._clearPendingSubmit();
      }
      this.currentRound = msg;
      this.roundPhase = "PREPARING";
      this.roundStartedServerMs = 0;
      this.pendingStartPlayback = null;
      this.mediaPrepareInFlight = true;
      roomStore.round = msg;
      roomStore.reveal = null;
      roomStore.mySelectedChoiceId = null;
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
      if (climaxBadge) climaxBadge.classList.toggle("hidden", !msg.isClimax);
      el("mp-progress-badge").textContent = "⏳ 同步緩衝中…";
      el("mp-timer-text").textContent = `${msg.answerSeconds}.0s`;
      el("mp-timer-text").classList.remove("urgent");
      el("mp-timer-fill").style.width = "100%";
      el("mp-timer-fill").classList.remove("urgent");

      // Question info & big spotlight hint cards
      resetCoverPlaceholder(false);
      el("qtype").textContent = msg.mode === "video"
        ? "🎬 觀看 OP/ED 猜動畫"
        : (msg.mode === "vocaloid"
            ? "🎤 聽 VOCALOID 猜曲名"
            : (msg.mode === "yt_playlist" ? "📺 聽 YouTube 歌單猜歌名" : "🎵 聽歌猜動畫"));
      el("qtitle").textContent = "???";

      resetHintCards({
        isMultiplayer: true,
        hintsMode: msg.hintsMode,
        canClick: false, // enabled once PLAYING starts
        hasYear: Boolean(msg.hasYear),
      });

      // Buzzer UI setup
      const isBuzzer = msg.rulePreset === "buzzer";
      el("buzzer-panel").classList.toggle("hidden", !isBuzzer);
      el("buzzer-btn").classList.remove("hidden");
      el("buzzer-btn").disabled = true;
      el("buzzer-status").classList.add("hidden");

      // Render choices (disabled until PLAYING, or until buzzed in buzzer mode)
      renderChoices(msg.choices, (btn, aid) => this._onChoiceClicked(btn, aid), { disabled: true });

      // Ready Barrier overlay
      el("sync-overlay").classList.remove("hidden");
      el("sync-overlay-title").textContent = `第 ${msg.roundIndex + 1} 題 · ${getModeBadgeText(msg.mode)}`;
      el("sync-overlay-sub").textContent = "正在與全房玩家同步預載媒體…";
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
      el("sync-overlay").classList.add("hidden");
      this.roundStartedServerMs = msg.serverStartTime;
      soundFx.roundStart();

      if (this.mediaPrepareInFlight) {
        this.pendingStartPlayback = msg;
      } else {
        const elapsedSec = Math.max(0, (roomStore.getServerNow() - msg.serverStartTime) / 1000);
        mediaController.startSynchronizedPlayback(elapsedSec);
      }

      const amSpec = this._amSpectator();
      const isBuzzer = this.currentRound.rulePreset === "buzzer";

      if (isBuzzer) {
        el("mp-progress-badge").textContent = "🔔 搶答進行中！";
        el("buzzer-btn").disabled = amSpec;
        this._setChoicesDisabled(true);
      } else if (this.pendingSubmit && this.pendingSubmit.roundIndex === msg.roundIndex) {
        // Re-deliver an in-flight choice after a transient reconnect
        this._applyChoiceLockVisual(this.pendingSubmit.choiceId, true);
        this._dispatchPendingSubmit();
      } else if (!roomStore.mySelectedChoiceId) {
        const activeCount = this._activePlayerCount();
        el("mp-progress-badge").textContent = `已作答 0 / ${activeCount}`;
        this._setChoicesDisabled(amSpec);
      }

      if (this.currentRound.hintsMode === "penalty" && !amSpec) {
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

    roomClient.on("buzz_claimed", msg => {
      if (!this.currentRound || msg.roundIndex !== this.currentRound.roundIndex) return;
      this.roundPhase = "BUZZING";
      this._clearPendingSubmit();
      soundFx.buzz();
      const isMe = msg.playerId === roomStore.myPlayerId;
      el("buzzer-btn").classList.add("hidden");
      const status = el("buzzer-status");
      status.classList.remove("hidden");
      clear(status);
      status.append(
        renderAvatarEl(msg.avatarId, "sm", msg.customAvatar),
        h("span", { text: isMe ? "⚡ 你搶到了答題權！請在 5 秒內作答！" : `⚡ ${msg.nickname} 搶到了答題權！` })
      );
      el("mp-progress-badge").textContent = `🔔 ${msg.nickname} 作答中`;

      if (isMe) {
        this._setChoicesDisabled(false);
        el("verdict").textContent = "⚡ 快選答案！";
        el("verdict").className = "verdict warn";
      } else {
        this._setChoicesDisabled(true);
      }

      this._startTimer(msg.endsAt, 5000);
    });

    roomClient.on("buzz_released", msg => {
      if (!this.currentRound || msg.roundIndex !== this.currentRound.roundIndex) return;
      this.roundPhase = "PLAYING";
      this._clearPendingSubmit();
      soundFx.wrong();
      const reasonText = msg.reason === "timeout" ? "超時" : "答錯";
      showToast(`${msg.nickname} 搶答${reasonText}（${msg.penalty} 分）！其餘玩家繼續搶答！`, "warn", 3200);

      const lockedOut = Array.isArray(msg.lockedOutIds) && msg.lockedOutIds.includes(roomStore.myPlayerId);
      el("buzzer-status").classList.add("hidden");
      el("buzzer-btn").classList.remove("hidden");
      el("buzzer-btn").disabled = lockedOut || this._amSpectator();
      el("buzzer-btn").textContent = lockedOut ? "🚫 本題已失去搶答權" : "🔔 按下搶答！(Space)";
      this._setChoicesDisabled(true);
      el("mp-progress-badge").textContent = "🔔 繼續搶答！";

      this._startTimer(msg.resumedEndsAt, this.currentRound.answerSeconds * 1000);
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
      this._clearPendingSubmit();
      this.roundPhase = "REVEAL";
      roomStore.reveal = msg;
      mediaController.setAnswered(true);
      el("sync-overlay").classList.add("hidden");
      el("autoplay-overlay").classList.add("hidden");
      el("buzzer-panel").classList.add("hidden");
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
            if (bd.climaxMult > 1) parts.push(`×${bd.climaxMult}終盤`);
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
        { firstCorrectNickname: msg.firstCorrectNickname, isClimax: msg.isClimax },
      );
      if (mode === "audio") {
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
      mediaController.stopAll();
      this.callbacks.onViewChange("lobby");
      this.callbacks.onRenderLobby();
    } else if (room.phase === "PODIUM") {
      this.callbacks.onViewChange("podium");
      if (roomStore.podium) this.callbacks.onRenderPodium(roomStore.podium);
    }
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
        const stillPlayable = this.roundPhase === "PLAYING" || this.roundPhase === "BUZZING";
        this._clearPendingSubmit({ unlockChoices: stillPlayable && this.currentRound?.rulePreset !== "buzzer" });
        if (stillPlayable) {
          el("verdict").textContent = "⚠️ 網路不穩，請再點選一次答案";
          el("verdict").className = "verdict warn";
          showToast("⚠️ 網路延遲導致送出逾時，請重新點選答案！", "warn", 3000);
        }
      }
    }, sent ? 900 : 500);
  }

  _onChoiceClicked(btn, choiceId) {
    if (!this.active || !this.currentRound) return;
    if (this._amSpectator()) return;
    if (btn && btn.disabled) return;
    if (roomStore.mySelectedChoiceId || roomStore.reveal) return;
    const roundIndex = this.currentRound.roundIndex;
    if (this.pendingSubmit && this.pendingSubmit.roundIndex === roundIndex) return;

    // Optimistic 0ms visual lock + audio confirmation, with automatic retry until server acks!
    this._applyChoiceLockVisual(choiceId, true);
    soundFx.lock();
    el("verdict").textContent = this.currentRound.rulePreset === "buzzer"
      ? "⚡ 已送出搶答答案，判定中…"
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

  triggerBuzz() {
    if (!this.active || !this.currentRound) return;
    if (this.currentRound.rulePreset !== "buzzer") return;
    if (el("buzzer-btn").disabled || el("buzzer-btn").classList.contains("hidden")) return;
    roomClient.sendBuzz(this.currentRound.roundIndex);
  }

  _requestPersonalHint(hintType) {
    if (!this.active || !this.currentRound) return;
    if (this.currentRound.hintsMode !== "penalty") return;
    const phase = roomStore.room && roomStore.room.phase;
    if (phase !== "PLAYING" && phase !== "BUZZING") return;
    if (roomStore.mySelectedChoiceId || this._amSpectator()) return;
    roomClient.requestHint(this.currentRound.roundIndex, hintType);
  }

  _applyHintValue(hintType, value, sourceLabel) {
    const mode = this.currentRound && this.currentRound.mode;
    const labelMap = {
      year: mode === "yt_playlist" ? "上傳年份" : "播出年份",
      song: mode === "yt_playlist" ? "頻道名稱" : (mode === "vocaloid" ? "P主名稱" : "歌曲名稱"),
      artist: mode === "yt_playlist" ? "字數與首字" : (mode === "vocaloid" ? "VOCALOID 歌手" : "演唱歌手"),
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
    if (phase !== "PLAYING" && phase !== "BUZZING" && phase !== "REVEAL") return false;

    if (e.key >= "1" && e.key <= "6" && (phase === "PLAYING" || phase === "BUZZING")) {
      const idx = parseInt(e.key, 10) - 1;
      const btns = document.querySelectorAll("#choices .choice");
      if (btns[idx] && !btns[idx].disabled) {
        e.preventDefault();
        btns[idx].click();
        return true;
      }
    } else if (e.code === "Space") {
      if (this.currentRound && this.currentRound.rulePreset === "buzzer" && phase === "PLAYING") {
        e.preventDefault();
        this.triggerBuzz();
        return true;
      }
      if (phase === "REVEAL") {
        e.preventDefault();
        mediaController.togglePlayPause();
        return true;
      }
    } else if (e.code === "KeyM") {
      e.preventDefault();
      mediaController.toggleMute();
      return true;
    } else if (e.code === "KeyF" && this.currentRound && this.currentRound.mode === "video") {
      e.preventDefault();
      mediaController.toggleFullscreen();
      return true;
    } else if (e.code === "KeyH" && this.currentRound && this.currentRound.hintsMode === "penalty" && (phase === "PLAYING" || phase === "BUZZING")) {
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
