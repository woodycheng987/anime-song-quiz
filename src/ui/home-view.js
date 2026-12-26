/* =========================================================================
 * Home Hub View (Solo Studio + Multiplayer Party Entry + Server Config)
 * ========================================================================= */

import {
  getCustomMultiplayerUrl,
  getMultiplayerConfigInfo,
  setCustomMultiplayerUrl,
} from "../config.js";
import { el, copyText, showToast } from "./dom.js";
import { mountProfilePicker } from "./avatar-picker.js";
import { NOW_YEAR, CHOICES_BY_DIFF, SoloState as S } from "../state/solo-store.js";
import { roomStore } from "../state/room-store.js";
import { roomClient } from "../net/room-client.js";
import { soundFx } from "../net/sound-fx.js";
import { soloEngine } from "../game/solo-engine.js";

const FIXED_ANIME_POOLS = new Set(["popular_top100", "popular_top300", "popular_top500", "top_rated", "seasonal"]);

export function syncSoloPoolYearState() {
  const isVoca = S.uiMode === "vocaloid";
  const isVgm = S.uiMode === "vgm";
  const aPool = el("animePool") ? el("animePool").value : "random";
  const rSrc = el("rankingSource") ? el("rankingSource").value : "bangumi";
  const vPool = el("vocaPool") ? el("vocaPool").value : "hot";
  const override = isVgm ? false : (isVoca ? (vPool === "recent_hot") : FIXED_ANIME_POOLS.has(aPool));

  const yearBlock = el("solo-year-block");
  if (yearBlock) {
    yearBlock.classList.toggle("hidden", isVgm);
    yearBlock.classList.toggle("pool-override", override);
  }
  const srcLabel = rSrc === "annict" ? "🇯🇵 Annict 日本原生追番榜" : "🌏 Bangumi 台日／亞洲熱度評分榜";
  const hint = el("anime-pool-hint");
  if (hint && !isVoca && !isVgm) {
    hint.textContent = override
      ? `✨ 目前使用 ${srcLabel} 固定榜單（不受下方年份區間限制；切回「年份內熱門」或「全曲庫真隨機」可自訂年份）。`
      : `「熱門／高分／當季」採用 ${srcLabel} 對應 AnimeThemes 無損片源，口味更貼近台日動漫圈！`;
  }
}

export function setSoloUiMode(mode) {
  S.uiMode = (mode === "video" || mode === "vocaloid" || mode === "vgm") ? mode : "audio";
  const isVideo = S.uiMode === "video";
  const isVoca = S.uiMode === "vocaloid";
  const isVgm = S.uiMode === "vgm";
  const isAudio = S.uiMode === "audio";

  el("mode-audio").classList.toggle("on", isAudio);
  el("mode-audio").setAttribute("aria-selected", String(isAudio));
  el("mode-video").classList.toggle("on", isVideo);
  el("mode-video").setAttribute("aria-selected", String(isVideo));
  el("mode-vocaloid").classList.toggle("on", isVoca);
  el("mode-vocaloid").setAttribute("aria-selected", String(isVoca));
  if (el("mode-vgm")) {
    el("mode-vgm").classList.toggle("on", isVgm);
    el("mode-vgm").setAttribute("aria-selected", String(isVgm));
  }

  el("video-settings-block").classList.toggle("hidden", !isVideo);
  el("voca-settings-block").classList.toggle("hidden", !isVoca);
  if (el("vgm-settings-block")) el("vgm-settings-block").classList.toggle("hidden", !isVgm);
  el("anime-pool-block").classList.toggle("hidden", isVoca || isVgm);
  el("op-block").classList.toggle("hidden", isVoca || isVgm);
  el("startbtn").textContent = isVideo
    ? "🎬 開始看影片猜題！"
    : (isVoca ? "🎤 開始 VOCALOID 猜歌！" : (isVgm ? "🎮 開始遊戲音樂猜歌！" : "🎵 開始聽歌猜題！"));

  document.body.dataset.mode = S.uiMode;
  document.body.classList.toggle("mode-video", isVideo);
  syncSoloPoolYearState();
}

function syncSoloYearLabels() {
  el("lbl-from").textContent = el("yearFrom").value;
  el("lbl-to").textContent = el("yearTo").value;
  const f = +el("yearFrom").value;
  const t = +el("yearTo").value;
  for (const btn of document.querySelectorAll("#year-presets .chip")) {
    let pf = +btn.dataset.from;
    let pt = +btn.dataset.to;
    if (btn.dataset.preset === "recent5") {
      pf = Math.max(1963, NOW_YEAR - 4);
      pt = NOW_YEAR;
    } else if (btn.dataset.preset === "all") {
      pf = 1963;
      pt = NOW_YEAR;
    }
    btn.classList.toggle("active", f === pf && t === pt);
  }
}

function applyUrlQueryParams() {
  let inviteRoomCode = "";
  try {
    const sp = new URLSearchParams(location.search || "");
    const roomParam = (sp.get("room") || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (roomParam.length >= 4) {
      inviteRoomCode = roomParam;
      el("mp-join-code").value = roomParam;
      el("mp-invite-banner").classList.remove("hidden");
      el("mp-invite-banner-text").textContent = `已帶入房間代碼 ${roomParam}！填好暱稱後點擊「加入」即可進房。`;
      el("mp-create-block").classList.remove("accent-block");
      el("mp-join-block").classList.add("accent-block");
      el("btn-join-room").className = "btn btn-party";
    }

    const qMode = sp.get("mode");
    setSoloUiMode(qMode === "video" || qMode === "vocaloid" || qMode === "vgm" ? qMode : "audio");

    const qVpool = sp.get("vpool");
    if (["hot", "recent_hot", "classic_hot", "wide", "deep"].includes(qVpool)) el("vocaPool").value = qVpool;

    const qVgmPool = sp.get("vgmpool");
    if (["popular", "jrpg_acg", "all"].includes(qVgmPool) && el("vgmPool")) el("vgmPool").value = qVgmPool;

    const qApool = sp.get("apool");
    if (["random", "year_popular", "popular_top100", "popular_top300", "popular_top500", "top_rated", "seasonal"].includes(qApool)) {
      el("animePool").value = qApool;
    }

    const qRsrc = sp.get("rsrc");
    if ((qRsrc === "bangumi" || qRsrc === "annict") && el("rankingSource")) {
      el("rankingSource").value = qRsrc;
    }

    const qVplay = sp.get("vplay");
    if (qVplay === "random_seek" || qVplay === "clip10") el("videoPlayMode").value = qVplay;

    const qVaudio = sp.get("vaudio");
    if (qVaudio === "unmuted" || qVaudio === "muted") el("videoAudioMode").value = qVaudio;

    const qVpre = sp.get("vpre");
    if (qVpre !== null && /^(0|1|2|3|6|8)$/.test(qVpre)) {
      const sel = el("videoPreloadCount");
      if ([...sel.options].some(o => o.value === qVpre)) sel.value = qVpre;
      else if (qVpre === "2") sel.value = "3";
    }

    const qNc = sp.get("nc");
    if (qNc === "1" || qNc === "true") el("ncOnly").checked = true;
    else if (qNc === "0" || qNc === "false") el("ncOnly").checked = false;

    const qFrom = parseInt(sp.get("from"), 10);
    const qTo = parseInt(sp.get("to"), 10);
    if (Number.isFinite(qFrom) && qFrom >= 1963 && qFrom <= NOW_YEAR) el("yearFrom").value = String(qFrom);
    if (Number.isFinite(qTo) && qTo >= 1963 && qTo <= NOW_YEAR) el("yearTo").value = String(qTo);
    if (+el("yearFrom").value > +el("yearTo").value) {
      const tmp = el("yearFrom").value;
      el("yearFrom").value = el("yearTo").value;
      el("yearTo").value = tmp;
    }

    const diff = sp.get("diff");
    if (diff && Object.prototype.hasOwnProperty.call(CHOICES_BY_DIFF, diff)) el("difficulty").value = diff;

    const op = sp.get("op");
    if (op === "1" || op === "true") el("opOnly").checked = true;
    else if (op === "0" || op === "false") el("opOnly").checked = false;

    syncSoloYearLabels();
    syncSoloPoolYearState();
  } catch (_) {}
  return inviteRoomCode;
}

export async function refreshServerStatus() {
  const dot = el("mp-server-dot");
  const txt = el("mp-server-text");
  const info = getMultiplayerConfigInfo();

  dot.className = "status-dot";
  if (!info.baseUrl) {
    dot.classList.add("warn");
    txt.textContent = "尚未設定多人伺服器網址（點右側設定）";
    return false;
  }

  txt.textContent = "檢查對戰伺服器中…";
  const res = await roomClient.checkServerHealth();
  if (res.ok && res.hasMp) {
    dot.classList.add("ok");
    txt.textContent = `線上房間伺服器就緒（${info.source === "custom" ? "自訂" : "Cloudflare DO"}）`;
    return true;
  }
  if (res.ok && !res.hasMp) {
    dot.classList.add("warn");
    txt.textContent = "Worker 已連線，但尚未部署 Durable Objects 多人更新";
    return false;
  }
  dot.classList.add("bad");
  txt.textContent = `無法連上對戰伺服器（${res.reason}）`;
  return false;
}

function ensureProfileReady() {
  const nameInput = el("mp-nickname");
  let nick = (nameInput ? nameInput.value : roomStore.profile.nickname || "").trim();
  if (!nick) {
    nick = `玩家${Math.floor(100 + Math.random() * 900)}`;
    if (nameInput) nameInput.value = nick;
  }
  roomStore.setNickname(nick);
  return roomStore.profile;
}

export function initHomeView({ onEnterParty }) {
  // Populate Solo year selects
  const fromSel = el("yearFrom");
  const toSel = el("yearTo");
  for (let y = NOW_YEAR; y >= 1963; y--) {
    fromSel.add(new Option(y, y));
    toSel.add(new Option(y, y));
  }
  fromSel.value = String(Math.min(2010, NOW_YEAR));
  toSel.value = String(NOW_YEAR);
  fromSel.onchange = toSel.onchange = syncSoloYearLabels;

  for (const btn of document.querySelectorAll("#year-presets .chip")) {
    btn.onclick = () => {
      let pf = +btn.dataset.from;
      let pt = +btn.dataset.to;
      if (btn.dataset.preset === "recent5") {
        pf = Math.max(1963, NOW_YEAR - 4);
        pt = NOW_YEAR;
      } else if (btn.dataset.preset === "all") {
        pf = 1963;
        pt = NOW_YEAR;
      }
      fromSel.value = String(pf);
      toSel.value = String(pt);
      syncSoloYearLabels();
    };
  }

  el("mode-audio").onclick = () => setSoloUiMode("audio");
  el("mode-video").onclick = () => setSoloUiMode("video");
  el("mode-vocaloid").onclick = () => setSoloUiMode("vocaloid");
  if (el("mode-vgm")) el("mode-vgm").onclick = () => setSoloUiMode("vgm");
  el("animePool").onchange = () => syncSoloPoolYearState();
  if (el("rankingSource")) el("rankingSource").onchange = () => syncSoloPoolYearState();
  el("vocaPool").onchange = () => syncSoloPoolYearState();
  el("videoPreloadCount").onchange = e => soloEngine.updatePreloadCountLive(e.target.value);

  el("startbtn").onclick = () => soloEngine.startGame();
  el("howto").onclick = () => el("howbox").classList.toggle("hidden");
  el("sharebtn").onclick = async () => {
    const url = soloEngine.buildShareUrl();
    if (location.protocol !== "file:") {
      try { history.replaceState(null, "", "?" + url.split("?")[1]); } catch (_) {}
    }
    const ok = await copyText(url);
    showToast(ok ? "✅ 已複製單人題庫挑戰連結！" : "請直接複製瀏覽器網址列", ok ? "good" : "info");
  };

  // Profile & Party Entry (synced across Party Hub & YT Studio with custom image upload!)
  mountProfilePicker({
    nicknameInputId: "mp-nickname",
    avatarGridId: "mp-avatar-grid",
    previewElId: "mp-avatar-preview",
    uploadInputId: "mp-avatar-file",
    uploadBtnId: "btn-mp-upload-avatar",
    clearBtnId: "btn-mp-clear-avatar",
  });

  el("btn-create-room").onclick = async () => {
    soundFx.unlock();
    const prof = ensureProfileReady();
    const btn = el("btn-create-room");
    btn.disabled = true;
    btn.textContent = "⏳ 正在建立房間…";
    try {
      const mode = el("mp-quick-mode").value;
      const res = await roomClient.createRoom({ mode });
      onEnterParty();
      roomClient.connect({
        roomCode: res.roomCode,
        nickname: prof.nickname,
        avatarId: prof.avatarId,
        spectator: false,
      });
    } catch (err) {
      showToast(err && err.message ? err.message : "建立房間失敗", "bad", 4500);
      if (/尚未設定/.test(String(err))) openServerModal();
    } finally {
      btn.disabled = false;
      btn.textContent = "🚀 建立好友房間";
    }
  };

  const handleJoin = async () => {
    soundFx.unlock();
    const code = el("mp-join-code").value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (code.length < 4) {
      showToast("請輸入有效的 6 碼房間代碼", "warn");
      el("mp-join-code").focus();
      return;
    }
    const prof = ensureProfileReady();
    const btn = el("btn-join-room");
    btn.disabled = true;
    try {
      const info = await roomClient.inspectRoom(code);
      if (!info || !info.exists) {
        showToast("找不到該房間，請確認房號是否正確或房間已關閉", "bad", 3800);
        return;
      }
      onEnterParty();
      roomClient.connect({
        roomCode: code,
        nickname: prof.nickname,
        avatarId: prof.avatarId,
        spectator: el("mp-join-spectator").checked,
      });
    } catch (err) {
      showToast(err && err.message ? err.message : "加入房間失敗", "bad", 4500);
      if (/尚未設定/.test(String(err))) openServerModal();
    } finally {
      btn.disabled = false;
    }
  };

  el("btn-join-room").onclick = handleJoin;
  el("mp-join-code").addEventListener("keydown", e => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleJoin();
    }
  });

  // Server Config Modal
  const openServerModal = () => {
    el("input-server-url").value = getCustomMultiplayerUrl() || getMultiplayerConfigInfo().baseUrl || "";
    el("server-modal-backdrop").classList.remove("hidden");
  };
  const closeServerModal = () => el("server-modal-backdrop").classList.add("hidden");

  el("btn-server-config").onclick = openServerModal;
  el("btn-close-server-modal").onclick = closeServerModal;
  el("server-modal-backdrop").addEventListener("click", e => {
    if (e.target === el("server-modal-backdrop")) closeServerModal();
  });
  el("btn-reset-server-url").onclick = async () => {
    setCustomMultiplayerUrl("");
    el("input-server-url").value = getMultiplayerConfigInfo().baseUrl || "";
    const ok = await refreshServerStatus();
    showToast(ok ? "✅ 已恢復預設並連線成功" : "已清除自訂伺服器網址", ok ? "good" : "info");
    closeServerModal();
  };
  el("btn-save-server-url").onclick = async () => {
    const val = el("input-server-url").value.trim();
    setCustomMultiplayerUrl(val);
    const ok = await refreshServerStatus();
    showToast(ok ? "✅ 伺服器連線成功！" : "已儲存網址，但目前無法連上伺服器", ok ? "good" : "warn", 3500);
    if (ok) closeServerModal();
  };

  const inviteRoomCode = applyUrlQueryParams();
  refreshServerStatus();
  return { inviteRoomCode };
}
