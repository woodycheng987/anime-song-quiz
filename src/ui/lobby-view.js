/* =========================================================================
 * Multiplayer Lobby View
 * Player roster, host controls, 4-mode settings console, invite link & chat.
 * ========================================================================= */

import { el, clear, h, copyText, showToast, renderAvatarEl } from "./dom.js";
import { NOW_YEAR } from "../state/solo-store.js";
import { roomStore } from "../state/room-store.js";
import { roomClient } from "../net/room-client.js";
import { soundFx } from "../net/sound-fx.js";

const RULE_DESCS = {
  speed: "全體獨立作答，越快答對分數越高（基礎 100＋速度最高 +100＋連對加成）；全員作答完畢立即提前揭曉！",
  buzzer: "搶按 🔔 搶答獲得 5 秒專屬作答權！答對獨得 200 分＋連對加成；答錯或超時扣 50 分並由其餘玩家續搶！",
};

function getInviteUrl(roomCode) {
  const base = location.href.split("?")[0].split("#")[0];
  return `${base}?room=${encodeURIComponent(roomCode)}`;
}

function sendHostSettingsPatch(patch) {
  if (!roomStore.isHost()) return;
  roomClient.updateSettings(patch);
}

export function initLobbyView({ onLeave }) {
  // Populate lobby year selects
  const fromSel = el("lobby-year-from");
  const toSel = el("lobby-year-to");
  for (let y = NOW_YEAR; y >= 1963; y--) {
    fromSel.add(new Option(y, y));
    toSel.add(new Option(y, y));
  }

  el("btn-lobby-leave").onclick = () => onLeave();

  el("btn-copy-room-code").onclick = async () => {
    const code = roomStore.roomCode;
    if (!code) return;
    const ok = await copyText(code);
    showToast(ok ? `✅ 已複製房間代碼：${code}` : `房號：${code}`, "good");
  };

  el("btn-copy-invite").onclick = async () => {
    const code = roomStore.roomCode;
    if (!code) return;
    const url = getInviteUrl(code);
    const ok = await copyText(url);
    showToast(ok ? "✅ 已複製邀請連結！快傳給朋友吧" : url, "good");
  };

  el("lobby-spectator-toggle").onchange = e => {
    roomClient.setSpectator(e.target.checked);
  };

  el("btn-lobby-ready").onclick = () => {
    soundFx.unlock();
    soundFx.click();
    const me = roomStore.getMyPlayer();
    if (!me || me.spectator) return;
    roomClient.setReady(!me.ready);
  };

  el("btn-lobby-start").onclick = () => {
    soundFx.unlock();
    soundFx.click();
    roomClient.startMatch();
  };

  // Mode segmented buttons
  for (const btn of document.querySelectorAll("#lobby-mode-seg button")) {
    btn.onclick = () => {
      if (!roomStore.isHost()) return;
      soundFx.click();
      sendHostSettingsPatch({ mode: btn.dataset.mode });
    };
  }

  // Mix mode sub-checkboxes
  for (const cb of document.querySelectorAll(".lobby-mix-cb")) {
    cb.onchange = () => {
      if (!roomStore.isHost()) return;
      const checked = [...document.querySelectorAll(".lobby-mix-cb")]
        .filter(x => x.checked)
        .map(x => x.value);
      if (checked.length < 2) {
        cb.checked = true;
        showToast("派對混搭至少需要勾選 2 種模式", "warn");
        return;
      }
      sendHostSettingsPatch({ mixModes: checked });
    };
  }

  // Rule preset segmented buttons
  for (const btn of document.querySelectorAll("#lobby-rule-seg button")) {
    btn.onclick = () => {
      if (!roomStore.isHost()) return;
      soundFx.click();
      sendHostSettingsPatch({ rulePreset: btn.dataset.rule });
    };
  }

  // Select / checkbox controls
  el("lobby-rounds").onchange = e => sendHostSettingsPatch({ rounds: Number(e.target.value) });
  el("lobby-answer-sec").onchange = e => sendHostSettingsPatch({ answerSeconds: Number(e.target.value) });
  el("lobby-reveal-sec").onchange = e => sendHostSettingsPatch({ revealSeconds: Number(e.target.value) });
  el("lobby-hints-mode").onchange = e => sendHostSettingsPatch({ hintsMode: e.target.value });
  el("lobby-anime-pool").onchange = e => sendHostSettingsPatch({ animePool: e.target.value });
  el("lobby-year-from").onchange = e => sendHostSettingsPatch({ from: Number(e.target.value) });
  el("lobby-year-to").onchange = e => sendHostSettingsPatch({ to: Number(e.target.value) });
  el("lobby-difficulty").onchange = e => sendHostSettingsPatch({ difficulty: e.target.value });
  el("lobby-audio-start").onchange = e => sendHostSettingsPatch({ audioStartPoint: e.target.value });
  el("lobby-op-only").onchange = e => sendHostSettingsPatch({ opOnly: e.target.checked });
  el("lobby-video-play").onchange = e => sendHostSettingsPatch({ videoPlayMode: e.target.value });
  el("lobby-video-audio").onchange = e => sendHostSettingsPatch({ videoAudioMode: e.target.value });
  el("lobby-nc-only").onchange = e => sendHostSettingsPatch({ ncOnly: e.target.checked });
  el("lobby-voca-pool").onchange = e => sendHostSettingsPatch({ vocaPool: e.target.value });
  el("lobby-voca-start").onchange = e => sendHostSettingsPatch({ vocaStartPoint: e.target.value });

  for (const btn of document.querySelectorAll("#lobby-year-presets .chip")) {
    btn.onclick = () => {
      if (!roomStore.isHost()) return;
      let pf = +btn.dataset.from;
      let pt = +btn.dataset.to;
      if (btn.dataset.preset === "recent5") {
        pf = Math.max(1963, NOW_YEAR - 4);
        pt = NOW_YEAR;
      } else if (btn.dataset.preset === "all") {
        pf = 1963;
        pt = NOW_YEAR;
      }
      sendHostSettingsPatch({ from: pf, to: pt });
    };
  }

  // Lobby Chat
  el("lobby-chat-form").onsubmit = e => {
    e.preventDefault();
    const input = el("lobby-chat-input");
    const text = input.value.trim();
    if (!text) return;
    roomClient.sendChat(text);
    input.value = "";
  };

  roomStore.subscribe(ev => {
    if (ev === "latency" || ev === "connection") updateLobbyLatency();
  });
}

function updateLobbyLatency() {
  const pill = el("lobby-latency-pill");
  if (!pill) return;
  if (roomStore.reconnecting) {
    pill.textContent = "🟠 重新連線中…";
    pill.className = "badge warn";
  } else if (roomStore.connected) {
    const ms = roomStore.latencyMs != null ? `${roomStore.latencyMs}ms` : "已連線";
    pill.textContent = `🟢 ${ms}`;
    pill.className = "badge good";
  } else {
    pill.textContent = "🔴 未連線";
    pill.className = "badge bad";
  }
}

export function renderLobby() {
  const room = roomStore.room;
  if (!room) return;

  const isHost = roomStore.isHost();
  const me = roomStore.getMyPlayer();
  const st = room.settings || {};

  document.body.dataset.mode = st.mode || "audio";
  document.body.classList.toggle("mode-video", st.mode === "video");

  el("lobby-room-code").textContent = room.roomCode;
  el("topbar-room-code").textContent = room.roomCode;
  updateLobbyLatency();

  const connectedPlayers = (room.players || []).filter(p => p.connected);
  el("lobby-player-count").textContent = String(connectedPlayers.length);

  if (me) {
    el("lobby-spectator-toggle").checked = Boolean(me.spectator);
  }

  // Render Roster
  const roster = el("lobby-roster");
  clear(roster);
  for (const p of (room.players || [])) {
    const pIsHost = p.id === room.hostId;
    const pIsMe = p.id === roomStore.myPlayerId;
    const cardCls = [
      "player-card",
      pIsMe ? "is-me" : "",
      !p.spectator && (p.ready || pIsHost) ? "is-ready" : "",
      !p.connected ? "disconnected" : "",
    ].filter(Boolean).join(" ");

    const statusTag = !p.connected
      ? "📡 斷線中"
      : (p.spectator ? "👀 觀戰席" : (pIsHost ? "👑 房主" : (p.ready ? "✅ 已準備" : "⏳ 準備中")));

    const actions = [];
    if (isHost && !pIsMe) {
      if (p.connected) {
        actions.push(h("button", {
          type: "button",
          class: "mini-icon-btn",
          title: "移交房主權限",
          text: "👑",
          onClick: () => roomClient.transferHost(p.id),
        }));
      }
      actions.push(h("button", {
        type: "button",
        class: "mini-icon-btn danger",
        title: "移出房間",
        text: "✕",
        onClick: () => roomClient.kickPlayer(p.id),
      }));
    }

    roster.appendChild(h("div", { class: cardCls }, [
      renderAvatarEl(p.avatarId),
      h("div", { class: "player-meta" }, [
        h("div", { class: "player-name", text: p.nickname + (pIsMe ? "（你）" : "") }),
        h("div", { class: "player-sub", text: statusTag }),
      ]),
      actions.length ? h("div", { class: "player-actions" }, actions) : null,
    ]));
  }

  // Ready & Start Controls
  const activePlayers = (room.players || []).filter(p => p.connected && !p.spectator);
  const nonHostActive = activePlayers.filter(p => p.id !== room.hostId);
  const readyCount = nonHostActive.filter(p => p.ready).length;

  const readyBtn = el("btn-lobby-ready");
  const startBtn = el("btn-lobby-start");
  const hint = el("lobby-ready-hint");

  if (isHost) {
    readyBtn.classList.add("hidden");
    startBtn.classList.remove("hidden");
    startBtn.disabled = activePlayers.length === 0;
    if (activePlayers.length === 0) {
      hint.textContent = "至少需 1 位非觀戰玩家才可開始";
    } else if (activePlayers.length === 1) {
      hint.textContent = "目前僅你一人：可直接開局試玩，或先複製邀請連結邀朋友進房！";
    } else if (readyCount < nonHostActive.length) {
      hint.textContent = `已準備 ${readyCount}/${nonHostActive.length} 位玩家（房主仍可直接開始）`;
    } else {
      hint.textContent = "✨ 全員準備就緒，隨時可以開戰！";
    }
  } else {
    startBtn.classList.add("hidden");
    if (me && me.spectator) {
      readyBtn.classList.add("hidden");
      hint.textContent = "你目前在觀戰席，等待房主開始對戰…";
    } else {
      readyBtn.classList.remove("hidden");
      const isReady = Boolean(me && me.ready);
      readyBtn.textContent = isReady ? "✅ 已準備（點擊取消）" : "🙋 點擊準備就緒";
      readyBtn.className = isReady ? "btn btn-good" : "btn btn-secondary";
      hint.textContent = isReady ? "已就緒！等待房主按下開始對戰…" : "準備好後請按下準備按鈕";
    }
  }

  // Sync Room Rules Console
  el("lobby-role-badge").textContent = isHost ? "👑 房主可即時編輯" : "👀 唯讀預覽（房主設定）";
  el("lobby-role-badge").className = isHost ? "badge" : "badge neutral";

  for (const btn of document.querySelectorAll("#lobby-mode-seg button")) {
    btn.classList.toggle("on", btn.dataset.mode === st.mode);
    btn.disabled = !isHost;
  }

  const isMix = st.mode === "mix";
  const mixSet = new Set(Array.isArray(st.mixModes) ? st.mixModes : ["audio", "video", "vocaloid"]);
  el("lobby-mix-wrap").classList.toggle("hidden", !isMix);
  for (const cb of document.querySelectorAll(".lobby-mix-cb")) {
    cb.checked = mixSet.has(cb.value);
    cb.disabled = !isHost;
  }

  for (const btn of document.querySelectorAll("#lobby-rule-seg button")) {
    btn.classList.toggle("on", btn.dataset.rule === st.rulePreset);
    btn.disabled = !isHost;
  }
  el("lobby-rule-desc").textContent = RULE_DESCS[st.rulePreset] || RULE_DESCS.speed;

  const syncSelect = (id, val) => {
    const node = el(id);
    if (!node) return;
    node.value = String(val);
    node.disabled = !isHost;
  };
  const syncCheck = (id, val) => {
    const node = el(id);
    if (!node) return;
    node.checked = Boolean(val);
    node.disabled = !isHost;
  };

  syncSelect("lobby-rounds", st.rounds ?? 10);
  syncSelect("lobby-answer-sec", st.answerSeconds ?? 20);
  syncSelect("lobby-reveal-sec", st.revealSeconds ?? 8);
  syncSelect("lobby-hints-mode", st.hintsMode ?? "auto");
  syncSelect("lobby-anime-pool", st.animePool ?? "random");
  syncSelect("lobby-year-from", st.from ?? 2010);
  syncSelect("lobby-year-to", st.to ?? NOW_YEAR);
  syncSelect("lobby-difficulty", st.difficulty ?? "normal");
  syncSelect("lobby-audio-start", st.audioStartPoint ?? "start");
  syncCheck("lobby-op-only", st.opOnly);
  syncSelect("lobby-video-play", st.videoPlayMode ?? "random_seek");
  syncSelect("lobby-video-audio", st.videoAudioMode ?? "unmuted");
  syncCheck("lobby-nc-only", st.ncOnly);
  syncSelect("lobby-voca-pool", st.vocaPool ?? "hot");
  syncSelect("lobby-voca-start", st.vocaStartPoint ?? "start");

  for (const btn of document.querySelectorAll("#lobby-year-presets .chip")) {
    btn.disabled = !isHost;
    let pf = +btn.dataset.from;
    let pt = +btn.dataset.to;
    if (btn.dataset.preset === "recent5") {
      pf = Math.max(1963, NOW_YEAR - 4);
      pt = NOW_YEAR;
    } else if (btn.dataset.preset === "all") {
      pf = 1963;
      pt = NOW_YEAR;
    }
    btn.classList.toggle("active", Number(st.from) === pf && Number(st.to) === pt);
  }

  // Show mode-relevant option blocks (all included ones in mix mode!)
  const showAudio = st.mode === "audio" || (isMix && mixSet.has("audio"));
  const showVideo = st.mode === "video" || (isMix && mixSet.has("video"));
  const showVoca = st.mode === "vocaloid" || (isMix && mixSet.has("vocaloid"));
  const showAnimePool = showAudio || showVideo;
  el("lobby-anime-pool-block").classList.toggle("hidden", !showAnimePool);
  el("lobby-audio-opts").classList.toggle("hidden", !showAudio && !showVideo);
  el("lobby-audio-start").closest("div").classList.toggle("hidden", !showAudio);
  el("lobby-video-opts").classList.toggle("hidden", !showVideo);
  el("lobby-voca-opts").classList.toggle("hidden", !showVoca);

  const fixedAnime = ["popular_top100", "popular_top300", "popular_top500", "top_rated", "seasonal"].includes(st.animePool);
  const yearOverride = (showAnimePool && fixedAnime && !showVoca) || (!showAnimePool && showVoca && st.vocaPool === "recent_hot");
  el("lobby-year-block").classList.toggle("pool-override", yearOverride);
  el("lobby-pool-hint").textContent = fixedAnime
    ? "✨ 目前使用固定熱門／當季榜單（動漫題不受下方年份區間限制，且干擾選項也來自同熱門榜並保持零重複！）。"
    : "選擇總熱門、高分或當季新番時，選項也會優先從同榜單熱門作中挑選且零重複！";
}
