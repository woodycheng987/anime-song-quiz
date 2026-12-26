/* =========================================================================
 * Multiplayer Lobby View
 * Player roster, host controls, 4-mode settings console, invite link & chat.
 * ========================================================================= */

import { el, clear, h, copyText, showToast, renderAvatarEl } from "./dom.js";
import { NOW_YEAR, CHOICES_BY_DIFF } from "../state/solo-store.js";
import { loadSavedPlaylists, mergeYoutubePlaylists } from "../api/youtube-playlist.js";
import { roomStore } from "../state/room-store.js";
import { roomClient } from "../net/room-client.js";
import { soundFx } from "../net/sound-fx.js";

function formatRuleDesc(rulePreset, finalMult = 2) {
  const m = Number(finalMult) || 1;
  const finalNote = m > 1 ? `＋最後一題翻盤 ×${m} 倍` : "（最後一題正常計分）";
  if (rulePreset === "buzzer") {
    return `無搶答鈴直接搶選！全員同步倒數開播，第一位答對立刻獨得 200 分（微幅連勝＋🔥追分${finalNote}）並結束本題；選錯扣 50 分且本題禁選，其餘玩家繼續搶答！`;
  }
  return `全體獨立作答：基礎 100＋速度最高 +100＋⚡首位答對 +40（連勝微幅 +5/題封頂 +25）；落後享🔥追分加成（最高 +75）${finalNote}！`;
}

let lobbyYtPickedIds = new Set();
let lobbyYtBootstrapped = false;

function renderLobbyYtChecklist() {
  const listEl = el("lobby-yt-checklist");
  const loadBtn = el("btn-lobby-yt-load");
  const selAllBtn = el("btn-lobby-yt-select-all");
  const tipEl = el("lobby-yt-empty-tip");
  if (!listEl) return;

  const saved = loadSavedPlaylists();
  const validIds = new Set(saved.map(p => p.id));
  for (const id of [...lobbyYtPickedIds]) {
    if (!validIds.has(id)) lobbyYtPickedIds.delete(id);
  }
  if (!lobbyYtBootstrapped && saved.length > 0 && lobbyYtPickedIds.size === 0) {
    lobbyYtPickedIds.add(saved[0].id);
    lobbyYtBootstrapped = true;
  }

  clear(listEl);
  for (const pl of saved) {
    const checked = lobbyYtPickedIds.has(pl.id);
    const cb = h("input", {
      type: "checkbox",
      class: "yt-pl-check",
      onChange: e => {
        if (e.target.checked) lobbyYtPickedIds.add(pl.id);
        else lobbyYtPickedIds.delete(pl.id);
        soundFx.click();
        renderLobbyYtChecklist();
      },
    });
    cb.checked = checked;
    listEl.appendChild(h("label", { class: `lobby-yt-check-item ${checked ? "checked" : ""}` }, [
      cb,
      h("span", { class: "lobby-yt-check-name", text: pl.title }),
      h("span", { class: "lobby-yt-check-cnt", text: `${pl.tracks.length.toLocaleString()} 首` }),
    ]));
  }

  const pickedCount = lobbyYtPickedIds.size;
  if (selAllBtn) {
    selAllBtn.classList.toggle("hidden", saved.length < 2);
    selAllBtn.textContent = pickedCount === saved.length ? "☑️ 只選第一份" : "🎲 全選混搭";
  }
  if (loadBtn) {
    loadBtn.disabled = saved.length === 0 || pickedCount === 0;
    loadBtn.textContent = pickedCount > 1
      ? `📤 同步這 ${pickedCount} 份混搭歌單到房間`
      : "📤 同步所選歌單到房間";
  }
  if (tipEl) {
    tipEl.textContent = saved.length === 0
      ? "你尚未匯入任何 YouTube 歌單：請先離開房間到頂部「📺 YT 歌單」頁匯入，再一鍵開房！"
      : "勾選 2 份以上歌單即可自動去重混搭，點擊上方「📤 同步」立即替換房間題庫。";
  }
}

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
  const finalMultInput = el("lobby-final-mult");
  if (finalMultInput) {
    finalMultInput.onchange = e => {
      if (!roomStore.isHost()) return;
      const raw = Number(e.target.value);
      const clamped = Number.isFinite(raw) ? Math.round(Math.min(20, Math.max(1, raw)) * 10) / 10 : 2;
      e.target.value = String(clamped);
      sendHostSettingsPatch({ finalRoundMultiplier: clamped });
    };
  }
  for (const btn of document.querySelectorAll("#lobby-final-mult-presets .chip")) {
    btn.onclick = () => {
      if (!roomStore.isHost()) return;
      soundFx.click();
      const mult = Number(btn.dataset.mult) || 1;
      sendHostSettingsPatch({ finalRoundMultiplier: mult });
    };
  }
  el("lobby-answer-sec").onchange = e => sendHostSettingsPatch({ answerSeconds: Number(e.target.value) });
  el("lobby-reveal-sec").onchange = e => sendHostSettingsPatch({ revealSeconds: Number(e.target.value) });
  el("lobby-hints-mode").onchange = e => sendHostSettingsPatch({ hintsMode: e.target.value });
  el("lobby-ranking-source").onchange = e => sendHostSettingsPatch({ rankingSource: e.target.value });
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
  if (el("lobby-vgm-pool")) {
    el("lobby-vgm-pool").onchange = e => sendHostSettingsPatch({ vgmPool: e.target.value });
  }
  el("lobby-yt-start").onchange = e => sendHostSettingsPatch({ ytStartPoint: e.target.value });
  const lobbySelAllBtn = el("btn-lobby-yt-select-all");
  if (lobbySelAllBtn) {
    lobbySelAllBtn.onclick = () => {
      if (!roomStore.isHost()) return;
      const saved = loadSavedPlaylists();
      if (saved.length < 2) return;
      soundFx.click();
      if (lobbyYtPickedIds.size === saved.length) {
        lobbyYtPickedIds = new Set([saved[0].id]);
      } else {
        lobbyYtPickedIds = new Set(saved.map(p => p.id));
      }
      renderLobbyYtChecklist();
    };
  }
  el("btn-lobby-yt-load").onclick = () => {
    if (!roomStore.isHost()) return;
    const saved = loadSavedPlaylists();
    const picked = saved.filter(p => lobbyYtPickedIds.has(p.id));
    const merged = mergeYoutubePlaylists(picked);
    if (!merged) {
      showToast("請至少勾選 1 份本機歌單，或先到「📺 YT 歌單」工作坊匯入", "warn");
      return;
    }
    soundFx.click();
    roomClient.setCustomPlaylist({ title: merged.title, tracks: merged.tracks }, true);
    const kind = picked.length > 1 ? `混搭歌單「${merged.title}」` : `歌單「${merged.title}」`;
    showToast(`📤 正在同步${kind}（${merged.tracks.length.toLocaleString()} 首）到房間…`, "good");
  };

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
      renderAvatarEl(p.avatarId, "", p.customAvatar),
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
    const isYtMode = st.mode === "yt_playlist";
    const minNeed = CHOICES_BY_DIFF[st.difficulty] || 4;
    const ytPlReady = !isYtMode || (room.customPlaylistSummary && room.customPlaylistSummary.trackCount >= minNeed);
    startBtn.disabled = activePlayers.length === 0 || !ytPlReady;
    if (activePlayers.length === 0) {
      hint.textContent = "至少需 1 位非觀戰玩家才可開始";
    } else if (!ytPlReady) {
      hint.textContent = `📺 請房主先在右側「YT 自訂歌單」區塊載入至少 ${minNeed} 首曲目的歌單！`;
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
  const finalMult = Number.isFinite(Number(st.finalRoundMultiplier)) ? Number(st.finalRoundMultiplier) : 2;
  el("lobby-rule-desc").textContent = formatRuleDesc(st.rulePreset, finalMult);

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
  const finalMultEl = el("lobby-final-mult");
  if (finalMultEl) {
    if (document.activeElement !== finalMultEl) finalMultEl.value = String(finalMult);
    finalMultEl.disabled = !isHost;
  }
  for (const btn of document.querySelectorAll("#lobby-final-mult-presets .chip")) {
    btn.disabled = !isHost;
    btn.classList.toggle("active", Math.abs(Number(btn.dataset.mult) - finalMult) < 0.01);
  }
  const finalHintEl = el("lobby-final-mult-hint");
  if (finalHintEl) {
    const rTotal = st.rounds ?? 10;
    if (finalMult <= 1) {
      finalHintEl.textContent = `最後第 ${rTotal} 題維持正常計分（不加倍）；可點上方倍率或自訂 1～20 倍開啟翻盤機制！`;
    } else {
      const approxMax = Math.round((st.rulePreset === "buzzer" ? 260 : 280) * finalMult);
      finalHintEl.textContent = `🔥 最後第 ${rTotal} 題答對得分 ×${finalMult} 倍！含首殺／追分最高可一題狂拿約 ${approxMax.toLocaleString()} 分逆轉翻盤！（搶答選錯仍僅扣 50 分）`;
    }
  }
  syncSelect("lobby-answer-sec", st.answerSeconds ?? 20);
  syncSelect("lobby-reveal-sec", st.revealSeconds ?? 8);
  syncSelect("lobby-hints-mode", st.hintsMode ?? "auto");
  syncSelect("lobby-ranking-source", st.rankingSource ?? "bangumi");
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
  syncSelect("lobby-vgm-pool", st.vgmPool ?? "popular");
  syncSelect("lobby-yt-start", st.ytStartPoint ?? "start");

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

  // Show mode-relevant option blocks (keep YT Playlist rooms cleanly isolated!)
  const isYtPl = st.mode === "yt_playlist";
  const isVgmOnly = st.mode === "vgm";
  el("lobby-mode-seg").classList.toggle("hidden", isYtPl);
  const ytBanner = el("lobby-yt-mode-banner");
  if (ytBanner) ytBanner.classList.toggle("hidden", !isYtPl);
  const showAudio = st.mode === "audio" || (isMix && mixSet.has("audio"));
  const showVideo = st.mode === "video" || (isMix && mixSet.has("video"));
  const showVoca = st.mode === "vocaloid" || (isMix && mixSet.has("vocaloid"));
  const showVgm = isVgmOnly || (isMix && mixSet.has("vgm"));
  const showAnimePool = showAudio || showVideo;
  el("lobby-anime-pool-block").classList.toggle("hidden", !showAnimePool);
  el("lobby-audio-opts").classList.toggle("hidden", !showAudio && !showVideo);
  el("lobby-audio-start").closest("div").classList.toggle("hidden", !showAudio);
  el("lobby-video-opts").classList.toggle("hidden", !showVideo);
  el("lobby-voca-opts").classList.toggle("hidden", !showVoca);
  if (el("lobby-vgm-opts")) el("lobby-vgm-opts").classList.toggle("hidden", !showVgm);
  el("lobby-yt-opts").classList.toggle("hidden", !isYtPl);

  // Hide year inputs in YT custom playlist or pure VGM mode while keeping difficulty selector visible
  const hideYears = isYtPl || isVgmOnly;
  const yearHeading = el("lobby-year-heading");
  if (yearHeading) yearHeading.textContent = hideYears ? "🎯 選項難度" : "📅 曲庫年份與難度";
  for (const node of document.querySelectorAll("#lobby-year-block .lobby-year-only")) {
    node.classList.toggle("hidden", hideYears);
  }

  // Render YT playlist summary & host picker
  if (isYtPl) {
    const sum = room.customPlaylistSummary;
    el("lobby-yt-summary").textContent = sum
      ? `✅ 房間已載入歌單：「${sum.title}」（共 ${sum.trackCount} 首 · 所有好友免金鑰直接同樂！）`
      : "⚠️ 房間尚未載入 YouTube 歌單，請房主從下方選擇一份本機歌單載入。";

    const hostCtrl = el("lobby-yt-host-controls");
    hostCtrl.classList.toggle("hidden", !isHost);
    if (isHost) {
      renderLobbyYtChecklist();
    }
  }

  const fixedAnime = ["popular_top100", "popular_top300", "popular_top500", "top_rated", "seasonal"].includes(st.animePool);
  const yearOverride = !hideYears && ((showAnimePool && fixedAnime && !showVoca) || (!showAnimePool && showVoca && st.vocaPool === "recent_hot"));
  el("lobby-year-block").classList.toggle("pool-override", yearOverride);
  const rLabel = st.rankingSource === "annict" ? "🇯🇵 Annict 日本原生榜" : "🌏 Bangumi 台日／亞洲榜";
  el("lobby-pool-hint").textContent = fixedAnime
    ? `✨ 目前使用 ${rLabel} 固定榜單（動漫題不受下方年份區間限制，干擾選項也優先來自同榜單且零重複！）。`
    : `選擇 ${rLabel} 熱門、高分或當季新番時，選項也會優先從同榜單挑選且零重複！`;
}
