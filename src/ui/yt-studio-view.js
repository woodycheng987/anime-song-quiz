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
  removeTrackFromPlaylists,
  mergeYoutubePlaylists,
  parseYoutubePlaylistId,
  fetchYoutubePlaylist,
} from "../api/youtube-playlist.js";
import { CHOICES_BY_DIFF } from "../state/solo-store.js";
import { roomStore } from "../state/room-store.js";
import { roomClient } from "../net/room-client.js";
import { soundFx } from "../net/sound-fx.js";
import { soloEngine } from "../game/solo-engine.js";

let playlists = [];
let selectedPlaylistIds = new Set();
let trackSearchQuery = "";
let importAbort = null;
let profilePicker = null;

function pruneSelection(autoPickFirst = false) {
  const validIds = new Set(playlists.map(p => p.id));
  for (const id of [...selectedPlaylistIds]) {
    if (!validIds.has(id)) selectedPlaylistIds.delete(id);
  }
  if (autoPickFirst && selectedPlaylistIds.size === 0 && playlists.length > 0) {
    selectedPlaylistIds.add(playlists[0].id);
  }
}

function getSelectedPlaylists() {
  return playlists.filter(p => selectedPlaylistIds.has(p.id));
}

function getActiveMergedPlaylist() {
  return mergeYoutubePlaylists(getSelectedPlaylists());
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

  pruneSelection(false);

  const countBadge = el("yt-saved-count");
  const selectAllBtn = el("btn-yt-select-all");
  const mixTip = el("yt-mix-tip");
  const selCount = selectedPlaylistIds.size;

  if (countBadge) {
    if (playlists.length >= 2) {
      countBadge.textContent = `已選 ${selCount} / ${playlists.length} 份`;
      countBadge.className = selCount >= 2 ? "badge good" : "badge neutral";
    } else {
      countBadge.textContent = `${playlists.length} 份`;
      countBadge.className = "badge neutral";
    }
  }
  if (selectAllBtn) {
    selectAllBtn.classList.toggle("hidden", playlists.length < 2);
    selectAllBtn.textContent = selCount === playlists.length ? "☑️ 只選第一份" : "🎲 全選混搭";
  }
  if (mixTip) {
    mixTip.classList.toggle("hidden", playlists.length < 2);
  }

  if (!playlists.length) {
    container.appendChild(h("div", {
      class: "yt-empty-box",
      text: "尚未匯入任何歌單。請先在上方填入 YouTube API 金鑰並貼上歌單連結！",
    }));
    return;
  }

  const togglePlaylist = plId => {
    if (selectedPlaylistIds.has(plId)) selectedPlaylistIds.delete(plId);
    else selectedPlaylistIds.add(plId);
    trackSearchQuery = "";
    const sInput = el("yt-track-search");
    if (sInput) sInput.value = "";
    soundFx.click();
    renderSavedPlaylists();
    renderSelectedPreview();
  };

  for (const pl of playlists) {
    const isSel = selectedPlaylistIds.has(pl.id);
    const cb = h("input", {
      type: "checkbox",
      class: "yt-pl-check",
      "aria-label": `勾選歌單 ${pl.title}`,
      onClick: e => {
        e.stopPropagation();
        togglePlaylist(pl.id);
      },
    });
    cb.checked = isSel;

    const row = h("div", {
      class: `yt-pl-item ${isSel ? "selected" : ""}`,
      onClick: () => togglePlaylist(pl.id),
    }, [
      cb,
      h("div", { class: "yt-pl-meta" }, [
        h("div", { class: "yt-pl-title", text: pl.title }),
        h("div", { class: "yt-pl-sub", text: `🎵 ${pl.tracks.length.toLocaleString()} 首有效曲目` }),
      ]),
      h("button", {
        type: "button",
        class: "mini-icon-btn danger",
        title: "刪除此本機歌單",
        text: "✕",
        onClick: e => {
          e.stopPropagation();
          playlists = deleteSavedPlaylist(pl.id);
          selectedPlaylistIds.delete(pl.id);
          pruneSelection(true);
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
  const picked = getSelectedPlaylists();
  const pl = mergeYoutubePlaylists(picked);
  const emptyEl = el("yt-preview-empty");
  const activeEl = el("yt-preview-active");
  const soloBtn = el("btn-yt-play-solo");
  const roomBtn = el("btn-yt-create-room");
  const mixBanner = el("yt-mix-banner");

  if (!pl) {
    emptyEl.classList.remove("hidden");
    emptyEl.textContent = playlists.length > 0
      ? "👈 請在左側至少勾選 1 份歌單（可同時勾選多份自動去重混搭出題！）。"
      : "👈 請先在左側匯入你的 YouTube 歌單，匯入後即可在這裡預覽／剔除非歌曲影片，並選擇單人練歌或開好友派對房！";
    activeEl.classList.add("hidden");
    soloBtn.disabled = true;
    roomBtn.disabled = true;
    soloBtn.textContent = "👤 單人用這份歌單開猜！";
    roomBtn.textContent = "👥 開好友派對房一起猜！（朋友免金鑰）";
    return;
  }

  emptyEl.classList.add("hidden");
  activeEl.classList.remove("hidden");

  const isMix = picked.length > 1;
  el("yt-selected-title").textContent = isMix ? `🎲 混搭：${pl.title}` : pl.title;
  el("yt-selected-count").textContent = `${pl.tracks.length.toLocaleString()} 首`;

  if (mixBanner) {
    const notes = [];
    if (isMix) notes.push(`🎲 已混搭 ${picked.length} 份歌單（${pl.sourceTitles.join(" ＋ ")}）`);
    if (pl.duplicateCount > 0) notes.push(`已自動合併 ${pl.duplicateCount} 首重複曲目`);
    if (pl.truncated) notes.push(`合計超過 ${MAX_PLAYLIST_TRACKS.toLocaleString()} 首上限，已依各歌單平均交錯納入前 ${MAX_PLAYLIST_TRACKS.toLocaleString()} 首`);
    if (notes.length) {
      mixBanner.textContent = notes.join(" · ");
      mixBanner.classList.remove("hidden");
    } else {
      mixBanner.classList.add("hidden");
    }
  }

  const diff = el("yt-difficulty").value;
  const minNeed = CHOICES_BY_DIFF[diff] || 4;
  const enough = pl.tracks.length >= minNeed;
  soloBtn.disabled = !enough;
  roomBtn.disabled = !enough;
  soloBtn.textContent = isMix
    ? `👤 單人用這 ${picked.length} 份混搭歌單開猜！（${pl.tracks.length.toLocaleString()} 首）`
    : "👤 單人用這份歌單開猜！";
  roomBtn.textContent = isMix
    ? `👥 開好友混搭派對房！（${picked.length} 份歌單 · 朋友免金鑰）`
    : "👥 開好友派對房一起猜！（朋友免金鑰）";

  const warnEl = el("yt-track-min-warn");
  if (warnEl) {
    if (!enough) {
      warnEl.textContent = `⚠️ 目前難度至少需要 ${minNeed} 首歌（目前剩 ${pl.tracks.length} 首），請改為「簡單（3選1）」或勾選更多歌單。`;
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
    ? pl.tracks.filter(t =>
      t.title.toLowerCase().includes(q)
      || (t.channel || "").toLowerCase().includes(q)
      || (t.source || "").toLowerCase().includes(q))
    : pl.tracks;

  if (!matched.length) {
    listEl.appendChild(h("div", { class: "yt-empty-box", text: "找不到符合關鍵字的曲目" }));
    return;
  }

  const pickedIds = picked.map(p => p.id);
  const visible = matched.slice(0, 120);
  visible.forEach((tr, idx) => {
    const subNodes = [];
    if (tr.source) {
      subNodes.push(h("span", { class: "yt-source-tag", title: tr.source, text: tr.source }));
    }
    subNodes.push(`${tr.channel || "YouTube"}${tr.year ? ` · ${tr.year}` : ""}`);

    listEl.appendChild(h("div", { class: "yt-track-row" }, [
      h("span", { class: "yt-track-num", text: String(idx + 1) }),
      h("div", { class: "yt-track-info" }, [
        h("div", { class: "yt-track-name", text: tr.title }),
        h("div", { class: "yt-track-sub" }, subNodes),
      ]),
      h("button", {
        type: "button",
        class: "mini-icon-btn danger",
        title: "從所選歌單移除這首（例如非歌曲或重複曲）",
        text: "✕",
        onClick: () => {
          playlists = removeTrackFromPlaylists(pickedIds, tr.ytId);
          pruneSelection(true);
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
      text: `僅顯示前 ${visible.length} 首（共 ${matched.length.toLocaleString()} 首，全部都會納入抽題！）`,
    }));
  }
}

export function refreshYtStudioView() {
  playlists = loadSavedPlaylists();
  pruneSelection(true);
  syncApiKeyUi();
  if (profilePicker) profilePicker.refresh();
  renderSavedPlaylists();
  renderSelectedPreview();
}

export function initYtStudioView({ onEnterParty, onOpenServerModal }) {
  playlists = loadSavedPlaylists();
  if (playlists[0]) selectedPlaylistIds.add(playlists[0].id);
  syncApiKeyUi();

  const selectAllBtn = el("btn-yt-select-all");
  if (selectAllBtn) {
    selectAllBtn.onclick = () => {
      if (playlists.length < 2) return;
      soundFx.click();
      if (selectedPlaylistIds.size === playlists.length) {
        selectedPlaylistIds = new Set([playlists[0].id]);
      } else {
        selectedPlaylistIds = new Set(playlists.map(p => p.id));
      }
      renderSavedPlaylists();
      renderSelectedPreview();
    };
  }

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
      if (selectedPlaylistIds.size >= 2) {
        selectedPlaylistIds.add(pl.id);
      } else {
        selectedPlaylistIds = new Set([pl.id]);
      }
      pruneSelection(true);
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
    const pl = getActiveMergedPlaylist();
    if (!pl) {
      showToast("請先在左側勾選至少 1 份 YouTube 歌單", "warn");
      return;
    }
    soundFx.unlock();
    soundFx.click();
    soloEngine.startCustomYtGame(pl, {
      difficulty: el("yt-difficulty").value,
      startPoint: el("yt-start-point").value,
    });
  };

  // Launch Multiplayer Room with selected/mixed Playlist(s) (friends need NO API key!)
  el("btn-yt-create-room").onclick = async () => {
    const pl = getActiveMergedPlaylist();
    if (!pl) {
      showToast("請先在左側勾選至少 1 份 YouTube 歌單", "warn");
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
      renderSelectedPreview();
    }
  };

  renderSavedPlaylists();
  renderSelectedPreview();
}
