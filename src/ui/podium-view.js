/* =========================================================================
 * Post-Game Podium, Party Awards & Playlist Recap View
 * ========================================================================= */

import { el, clear, h, copyText, showToast, safeHttpUrl, renderAvatarEl, MODE_META } from "./dom.js";
import { roomStore } from "../state/room-store.js";
import { roomClient } from "../net/room-client.js";
import { renderLeaderboard } from "./stage-view.js";

let lastPlaylist = [];

export function initPodiumView({ onLeave }) {
  el("btn-podium-lobby").onclick = () => roomClient.returnToLobby();
  el("btn-podium-leave").onclick = () => onLeave();
  el("btn-copy-playlist").onclick = async () => {
    if (!lastPlaylist.length) return;
    const lines = lastPlaylist.map((r, i) => {
      const m = MODE_META[r.mode] || MODE_META.audio;
      const meta = r.mode === "vocaloid"
        ? `P主：${r.songTitle} / 歌手：${r.artists}${r.ytId ? ` (https://youtu.be/${r.ytId})` : ""}`
        : (r.mode === "yt_playlist"
            ? `頻道：${r.songTitle}${r.year ? ` (${r.year})` : ""}${r.ytId ? ` (https://youtu.be/${r.ytId})` : ""}`
            : `${r.type}${r.year ? ` (${r.year})` : ""} · ${r.songTitle} — ${r.artists}`);
      return `${i + 1}. ${m.icon} ${r.animeDisplay} | ${meta} [答對 ${r.correctCount}/${r.playerCount}]`;
    });
    const ok = await copyText(`🎵 tanime 派對歌單回顧\n` + lines.join("\n"));
    showToast(ok ? "✅ 已複製本局完整歌單！" : "複製失敗", ok ? "good" : "warn");
  };
}

export function renderPodium(data) {
  if (!data) return;
  const standings = data.standings || [];
  const awards = data.awards || [];
  const playlist = data.playlist || [];
  lastPlaylist = playlist;

  const isHost = roomStore.isHost();
  el("btn-podium-lobby").classList.toggle("hidden", !isHost);
  el("podium-wait-host").classList.toggle("hidden", isHost);

  const winner = standings[0];
  el("podium-subtitle").textContent = winner
    ? `恭喜 ${winner.nickname} 以 ${winner.score} 分拿下本場冠軍！（共 ${playlist.length} 題）`
    : `本場共完成 ${playlist.length} 題！`;

  // Render Top 3 Podium in [2nd, 1st, 3rd] visual order
  const stage = el("podium-stage");
  clear(stage);
  const top3 = standings.slice(0, 3);
  const order = top3.length >= 3
    ? [{ place: 2, p: top3[1] }, { place: 1, p: top3[0] }, { place: 3, p: top3[2] }]
    : top3.length === 2
      ? [{ place: 2, p: top3[1] }, { place: 1, p: top3[0] }]
      : top3.length === 1
        ? [{ place: 1, p: top3[0] }]
        : [];

  for (const slot of order) {
    const { place, p } = slot;
    const crown = place === 1 ? "👑" : (place === 2 ? "🥈" : "🥉");
    stage.appendChild(h("div", { class: `podium-slot place-${place}` }, [
      h("div", { class: "podium-crown", text: crown }),
      renderAvatarEl(p.avatarId, place === 1 ? "xl" : "lg", p.customAvatar),
      h("div", { class: "podium-pname", text: p.nickname }),
      h("div", { class: "podium-pscore", text: `${p.score} 分 · 答對 ${p.correctCount} 題` }),
      h("div", { class: "podium-pedestal" }, [
        document.createTextNode(String(place)),
        h("span", { text: place === 1 ? "CHAMPION" : (place === 2 ? "2ND" : "3RD") }),
      ]),
    ]));
  }

  // Render Fun Party Awards
  const awardsSec = el("podium-awards-section");
  const awardsGrid = el("podium-awards");
  clear(awardsGrid);
  awardsSec.classList.toggle("hidden", awards.length === 0);
  for (const a of awards) {
    awardsGrid.appendChild(h("div", { class: "award-card" }, [
      h("div", { class: "award-ico", text: a.icon }),
      h("div", {}, [
        h("div", { class: "award-title", text: a.title }),
        h("div", { class: "award-winner", text: a.nickname }),
        h("div", { class: "award-detail", text: a.detail }),
      ]),
    ]));
  }

  // Render Full Standings
  renderLeaderboard(el("podium-standings"), standings, roomStore.myPlayerId, { showDelta: false });

  // Render Playlist Recap
  const recap = el("podium-recap");
  clear(recap);
  playlist.forEach((item, idx) => {
    const m = MODE_META[item.mode] || MODE_META.audio;
    const links = [];
    const vdb = safeHttpUrl(item.vocadbUrl);
    if (vdb) links.push(h("a", { href: vdb, target: "_blank", rel: "noopener noreferrer", text: "VocaDB" }));
    const ostUrl = safeHttpUrl(item.ostdbUrl);
    if (ostUrl) links.push(h("a", { href: ostUrl, target: "_blank", rel: "noopener noreferrer", text: "OSTDB" }));
    const amUrl = safeHttpUrl(item.appleMusicUrl);
    if (amUrl) links.push(h("a", { href: amUrl, target: "_blank", rel: "noopener noreferrer", text: "Apple Music" }));
    if (item.ytId) {
      links.push(h("a", {
        href: `https://www.youtube.com/watch?v=${encodeURIComponent(item.ytId)}`,
        target: "_blank",
        rel: "noopener noreferrer",
        text: "YouTube",
      }));
    }

    const subtitle = item.mode === "vocaloid"
      ? `P主：${item.songTitle} · 歌手：${item.artists}`
      : (item.mode === "yt_playlist"
          ? `頻道：${item.songTitle}${item.year ? ` · ${item.year}` : ""}`
          : `${item.type}${item.year ? ` · ${item.year}` : ""} · ${item.songTitle} — ${item.artists}`);

    recap.appendChild(h("div", { class: "recap-row" }, [
      h("div", { class: "row", style: { gap: "10px", flex: "1", minWidth: "220px" } }, [
        h("div", { class: "recap-num", text: String(idx + 1) }),
        h("div", { style: { minWidth: "0" } }, [
          h("div", { style: { fontWeight: "800", fontSize: "14px" }, text: `${m.icon} ${item.animeDisplay}` }),
          h("div", { style: { fontSize: "12px", color: "var(--ink-soft)" }, text: subtitle }),
        ]),
      ]),
      h("div", { class: "row", style: { gap: "8px" } }, [
        ...links,
        h("span", {
          class: `badge ${item.correctCount > 0 ? "good" : "neutral"}`,
          text: `答對 ${item.correctCount}/${item.playerCount}`,
        }),
      ]),
    ]));
  });
}
