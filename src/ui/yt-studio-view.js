/* =========================================================================
 * YouTube Custom Playlist Studio View
 * Dedicated 3rd topbar hub: BYOK API Key management (local-only), playlist
 * import with title cleanup, track preview/trimming, and 1-click Solo or
 * Multiplayer Room launch (friends join with ZERO API key required!).
 * ========================================================================= */

import { el, clear, h, showToast } from "./dom.js";
import { mountProfilePicker } from "./avatar-picker.js";
import {
  MAX_PLAYLIST_TRACKS,
  consumeLastStorageNotice,
  loadYtApiKey,
  saveYtApiKey,
  clearYtApiKey,
  loadSavedPlaylists,
  upsertSavedPlaylist,
  deleteSavedPlaylist,
  updateSavedPlaylistTracks,
  parseYoutubePlaylistId,
  fetchYoutubePlaylist,
} from "../api/youtube-playlist.js";
import { CHOICES_BY_DIFF } from "../state/solo-store.js";
import { roomStore } from "../state/room-store.js";
import { roomClient } from "../net/room-client.js";
import { soundFx } from "../net/sound-fx.js";
import { soloEngine } from "../game/solo-engine.js";

let playlists = [];
let selectedPlaylistId = null;
let trackSearchQuery = "";
let importAbort = null;
let profilePicker = null;

function getSelectedPlaylist() {
  if (!playlists.length) return null;
  return playlists.find(p => p.id === selectedPlaylistId) || playlists[0];
}

function syncApiKeyUi() {
  const key = loadYtApiKey();
  const input = el("yt-api-key-input");
  const badge = el("yt-key-status-badge");
  if (input && input.value !== key) input.value = key;
  if (badge) {
    if (key) {
      badge.textContent = "✅ 已儲存本機金鑰";
      badge.className = "badge good";
    } else {
      badge.textContent = "⚪ 尚未設定金鑰";
      badge.className = "badge neutral";
    }
  }
}

function renderSavedPlaylists() {
  const container = el("yt-saved-list");
  if (!container) return;
  clear(container);

  const countBadge = el("yt-saved-count");
  if (countBadge) countBadge.textContent = `${playlists.length} 份`;

  if (!playlists.length) {
    container.appendChild(h("div", {
      class: "yt-empty-box",
      text: "尚未匯入任何歌單。請先在上方填入 YouTube API 金鑰並貼上歌單連結！",
    }));
    return;
  }

  const sel = getSelectedPlaylist();
  selectedPlaylistId = sel ? sel.id : null;

  for (const pl of playlists) {
    const isSel = pl.id === selectedPlaylistId;
    const row = h("div", {
      class: `yt-pl-item ${isSel ? "selected" : ""}`,
      onClick: () => {
        selectedPlaylistId = pl.id;
        trackSearchQuery = "";
        const sInput = el("yt-track-search");
        if (sInput) sInput.value = "";
        renderSavedPlaylists();
        renderSelectedPreview();
      },
    }, [
      h("div", { class: "yt-pl-meta" }, [
        h("div", { class: "yt-pl-title", text: pl.title }),
        h("div", { class: "yt-pl-sub", text: `🎵 ${pl.tracks.length} 首有效曲目` }),
      ]),
      h("button", {
        type: "button",
        class: "mini-icon-btn danger",
        title: "刪除此本機歌單",
        text: "✕",
        onClick: e => {
          e.stopPropagation();
          playlists = deleteSavedPlaylist(pl.id);
          if (selectedPlaylistId === pl.id) {
            selectedPlaylistId = playlists[0] ? playlists[0].id : null;
          }
          renderSavedPlaylists();
          renderSelectedPreview();
          showToast(`已刪除本機歌單「${pl.title}」`, "info");
        },
      }),
    ]);
    container.appendChild(row);
  }
}

function renderSelectedPreview() {
  const pl = getSelectedPlaylist();
  const emptyEl = el("yt-preview-empty");
  const activeEl = el("yt-preview-active");
  const soloBtn = el("btn-yt-play-solo");
  const roomBtn = el("btn-yt-create-room");

  if (!pl) {
    emptyEl.classList.remove("hidden");
    activeEl.classList.add("hidden");
    soloBtn.disabled = true;
    roomBtn.disabled = true;
    return;
  }

  emptyEl.classList.add("hidden");
  activeEl.classList.remove("hidden");

  el("yt-selected-title").textContent = pl.title;
  el("yt-selected-count").textContent = `${pl.tracks.length} 首`;

  const diff = el("yt-difficulty").value;
  const minNeed = CHOICES_BY_DIFF[diff] || 4;
  const enough = pl.tracks.length >= minNeed;
  soloBtn.disabled = !enough;
  roomBtn.disabled = !enough;

  const warnEl = el("yt-track-min-warn");
  if (warnEl) {
    if (!enough) {
      warnEl.textContent = `⚠️ 目前難度至少需要 ${minNeed} 首歌（目前剩 ${pl.tracks.length} 首），請改為「簡單（3選1）」或重新匯入更多曲目。`;
      warnEl.classList.remove("hidden");
    } else {
      warnEl.classList.add("hidden");
    }
  }

  // Render filtered track preview list
  const listEl = el("yt-track-list");
  clear(listEl);
  const q = trackSearchQuery.trim().toLowerCase();
  const matched = q
    ? pl.tracks.filter(t => t.title.toLowerCase().includes(q) || (t.channel || "").toLowerCase().includes(q))
    : pl.tracks;

  if (!matched.length) {
    listEl.appendChild(h("div", { class: "yt-empty-box", text: "找不到符合關鍵字的曲目" }));
    return;
  }

  const visible = matched.slice(0, 120);
  visible.forEach((tr, idx) => {
    listEl.appendChild(h("div", { class: "yt-track-row" }, [
      h("span", { class: "yt-track-num", text: String(idx + 1) }),
      h("div", { class: "yt-track-info" }, [
        h("div", { class: "yt-track-name", text: tr.title }),
        h("div", { class: "yt-track-sub", text: `${tr.channel || "YouTube"}${tr.year ? ` · ${tr.year}` : ""}` }),
      ]),
      h("button", {
        type: "button",
        class: "mini-icon-btn danger",
        title: "從本歌單移除這首（例如非歌曲或重複曲）",
        text: "✕",
        onClick: () => {
          const nextTracks = pl.tracks.filter(x => x.ytId !== tr.ytId);
          playlists = updateSavedPlaylistTracks(pl.id, nextTracks);
          renderSavedPlaylists();
          renderSelectedPreview();
        },
      }),
    ]));
  });

  if (matched.length > visible.length) {
    listEl.appendChild(h("div", {
      class: "field-hint",
      style: { textAlign: "center", padding: "6px 0" },
      text: `僅顯示前 ${visible.length} 首（共 ${matched.length} 首，全部都會納入抽題！）`,
    }));
  }
}

export function refreshYtStudioView() {
  playlists = loadSavedPlaylists();
  syncApiKeyUi();
  if (profilePicker) profilePicker.refresh();
  renderSavedPlaylists();
  renderSelectedPreview();
}

export function initYtStudioView({ onEnterParty, onOpenServerModal }) {
  playlists = loadSavedPlaylists();
  selectedPlaylistId = playlists[0] ? playlists[0].id : null;
  syncApiKeyUi();

  // Toggle API Key visibility
  const keyInput = el("yt-api-key-input");
  const toggleBtn = el("btn-yt-toggle-key");
  toggleBtn.onclick = () => {
    const isPwd = keyInput.type === "password";
    keyInput.type = isPwd ? "text" : "password";
    toggleBtn.textContent = isPwd ? "🙈" : "👁️";
    toggleBtn.title = isPwd ? "隱藏金鑰" : "顯示金鑰";
  };

  el("btn-yt-save-key").onclick = () => {
    const val = keyInput.value.trim();
    if (!val) {
      showToast("請先貼上你的 YouTube Data API v3 金鑰", "warn");
      keyInput.focus();
      return;
    }
    saveYtApiKey(val);
    syncApiKeyUi();
    soundFx.click();
    showToast("✅ API 金鑰已安全儲存在本機瀏覽器！", "good");
  };

  el("btn-yt-clear-key").onclick = () => {
    clearYtApiKey();
    keyInput.value = "";
    syncApiKeyUi();
    showToast("已從本機瀏覽器移除 API 金鑰", "info");
  };

  // Import playlist
  const importBtn = el("btn-yt-import");
  const statusEl = el("yt-import-status");
  const doImport = async () => {
    const apiKey = keyInput.value.trim() || loadYtApiKey();
    if (!apiKey) {
      showToast("請先輸入你的 YouTube Data API v3 金鑰！", "warn", 3600);
      keyInput.focus();
      return;
    }
    saveYtApiKey(apiKey);
    syncApiKeyUi();

    const urlRaw = el("yt-playlist-url").value.trim();
    const pid = parseYoutubePlaylistId(urlRaw);
    if (!pid) {
      showToast("請貼上有效的 YouTube 歌單網址（需含 list=...）或歌單 ID", "warn", 3600);
      el("yt-playlist-url").focus();
      return;
    }

    if (importAbort) importAbort.abort();
    importAbort = new AbortController();
    importBtn.disabled = true;
    importBtn.textContent = "⏳ 正在匯入歌單…";
    statusEl.classList.remove("hidden");
    statusEl.textContent = "正在連線 YouTube Data API v3 讀取歌單資訊…";

    try {
      const cleanTitles = el("yt-clean-titles").checked;
      const pl = await fetchYoutubePlaylist({
        apiKey,
        playlistId: pid,
        cleanTitles,
        signal: importAbort.signal,
        onProgress: p => {
          if (p.stage === "items") {
            const totalNote = p.totalHint ? ` / 約 ${p.totalHint.toLocaleString()} 首` : "";
            statusEl.textContent = `📥 已讀取「${p.title}」第 ${p.page} 頁：${p.loaded.toLocaleString()} 首有效曲目${totalNote}${p.skipped ? `（略過 ${p.skipped} 首無效）` : ""}…`;
          }
        },
      });

      playlists = upsertSavedPlaylist(pl);
      const storageNotice = consumeLastStorageNotice();
      if (storageNotice) {
        showToast(storageNotice, "warn", 5200);
      }
      selectedPlaylistId = pl.id;
      trackSearchQuery = "";
      if (el("yt-track-search")) el("yt-track-search").value = "";
      renderSavedPlaylists();
      renderSelectedPreview();
      soundFx.correct();
      const capNote = pl.truncated ? `（已達 ${MAX_PLAYLIST_TRACKS.toLocaleString()} 首上限，略過後續曲目）` : "";
      const skipNote = pl.skippedCount ? `（已自動略過 ${pl.skippedCount} 首私人／已刪除影片）` : "";
      statusEl.textContent = `✅ 成功匯入「${pl.title}」！共 ${pl.tracks.length.toLocaleString()} 首曲目${skipNote}${capNote}。`;
      showToast(`✅ 成功匯入「${pl.title}」（${pl.tracks.length.toLocaleString()} 首）！`, "good", 3600);
    } catch (err) {
      if (err && err.name === "AbortError") return;
      const msg = err && err.message ? err.message : "匯入失敗，請檢查金鑰與歌單網址";
      statusEl.textContent = `❌ ${msg}`;
      showToast(msg, "bad", 4800);
    } finally {
      importBtn.disabled = false;
      importBtn.textContent = "📥 立即匯入歌單";
    }
  };

  importBtn.onclick = doImport;
  el("yt-playlist-url").addEventListener("keydown", e => {
    if (e.key === "Enter") {
      e.preventDefault();
      doImport();
    }
  });

  el("yt-track-search").addEventListener("input", e => {
    trackSearchQuery = e.target.value || "";
    renderSelectedPreview();
  });

  el("yt-difficulty").onchange = () => renderSelectedPreview();

  profilePicker = mountProfilePicker({
    nicknameInputId: "yt-mp-nickname",
    avatarGridId: "yt-avatar-grid",
    previewElId: "yt-avatar-preview",
    uploadInputId: "yt-avatar-file",
    uploadBtnId: "btn-yt-upload-avatar",
    clearBtnId: "btn-yt-clear-avatar",
  });

  // Launch Solo Custom YT Game
  el("btn-yt-play-solo").onclick = () => {
    const pl = getSelectedPlaylist();
    if (!pl) {
      showToast("請先匯入並選擇一份 YouTube 歌單", "warn");
      return;
    }
    soundFx.unlock();
    soundFx.click();
    soloEngine.startCustomYtGame(pl, {
      difficulty: el("yt-difficulty").value,
      startPoint: el("yt-start-point").value,
    });
  };

  // Launch Multiplayer Room with this Playlist (friends need NO API key!)
  el("btn-yt-create-room").onclick = async () => {
    const pl = getSelectedPlaylist();
    if (!pl) {
      showToast("請先匯入並選擇一份 YouTube 歌單", "warn");
      return;
    }
    soundFx.unlock();
    soundFx.click();

    const nickInput = el("yt-mp-nickname");
    let nick = (nickInput ? nickInput.value : "").trim() || roomStore.profile.nickname || "";
    if (!nick) {
      nick = `玩家${Math.floor(100 + Math.random() * 900)}`;
    }
    roomStore.setNickname(nick);

    const btn = el("btn-yt-create-room");
    btn.disabled = true;
    btn.textContent = "⏳ 正在建立 YT 歌單派對房…";
    try {
      const rounds = Number(el("yt-mp-rounds").value) || 10;
      const difficulty = el("yt-difficulty").value;
      const ytStartPoint = el("yt-start-point").value;
      const res = await roomClient.createRoom({
        mode: "yt_playlist",
        rounds,
        difficulty,
        ytStartPoint,
      });
      onEnterParty();
      roomClient.connect({
        roomCode: res.roomCode,
        nickname: roomStore.profile.nickname,
        avatarId: roomStore.profile.avatarId,
        spectator: false,
        pendingPlaylist: { title: pl.title, tracks: pl.tracks },
      });
    } catch (err) {
      showToast(err && err.message ? err.message : "建立房間失敗", "bad", 4500);
      if (/尚未設定/.test(String(err)) && onOpenServerModal) onOpenServerModal();
    } finally {
      btn.disabled = false;
      btn.textContent = "👥 開好友派對房一起猜！（朋友免金鑰）";
    }
  };

  renderSavedPlaylists();
  renderSelectedPreview();
}
