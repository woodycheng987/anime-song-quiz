/* =========================================================================
 * Unified Stage View Renderer (Shared by Solo & Multiplayer)
 * Handles mode layout adaptation, choices + vote bubbles, reveal box,
 * live leaderboard, floating reactions, and chat feed.
 * ========================================================================= */

import { el, clear, h, safeHttpUrl, renderAvatarEl, MODE_META, REACTION_ITEMS } from "./dom.js";
import { YT_ID_RE } from "../api/vocadb.js";

export function applyStageModeLayout(mode, { isMultiplayer = false, rulePreset = "speed" } = {}) {
  const isVideo = mode === "video";
  const isVoca = mode === "vocaloid";

  document.body.dataset.mode = mode;
  document.body.classList.toggle("mode-video", isVideo);

  el("video-stage").classList.toggle("hidden", !isVideo);
  el("yt-stage").classList.toggle("hidden", !isVoca);
  el("cover").classList.toggle("hidden", isVideo || isVoca);
  const coverWrap = el("cover-wrap");
  if (coverWrap) coverWrap.classList.toggle("hidden", isVideo || isVoca);
  el("play-area").classList.toggle("compact", isVideo || isVoca);
  el("fl-song").textContent = isVoca ? "P主" : "歌名";
  el("fl-artist").textContent = isVoca ? "歌手" : "演唱";

  const actionBtn = el("chorusbtn");
  if (isVideo) {
    actionBtn.textContent = "🎲 隨機換片段";
    actionBtn.title = "重新隨機跳轉至影片其他片段 (R)";
  } else if (isVoca) {
    actionBtn.textContent = "🔥 跳至副歌";
    actionBtn.title = "跳到副歌附近（完整版約 1:00）(C)";
  } else {
    actionBtn.textContent = "🔥 跳至副歌";
    actionBtn.title = "跳至副歌精華 0:45 (C)";
  }

  const kbdBar = el("kbd-bar");
  clear(kbdBar);
  let items;
  if (isMultiplayer) {
    items = rulePreset === "buzzer"
      ? [["Space", " 搶答 · "], ["1~6", " 搶到後選答案 · "], ["M", " 靜音 · "], ...(isVideo ? [["F", " 全螢幕 · "]] : []), ["H", " 提示"]]
      : [["1~6", " 快速選答案 · "], ["M", " 靜音 · "], ...(isVideo ? [["F", " 全螢幕 · "]] : []), ["H", " 提示"]];
  } else {
    items = isVideo
      ? [["1~6", " 選答案 · "], ["Space", " 播放/暫停 · "], ["R", " 隨機換片段 · "], ["F", " 全螢幕 · "], ["M", " 靜音 · "], ["←→", " ±10秒 · "], ["H", " 提示 · "], ["N", " 下一題/略過"]]
      : [["1~6", " 選答案 · "], ["Space", " 播放/暫停 · "], ["←→", " ±10秒 · "], ["C", " 跳副歌 · "], ["H", " 提示 · "], ["N", " 下一題/略過"]];
  }
  kbdBar.appendChild(document.createTextNode("快捷鍵："));
  for (const [k, desc] of items) {
    kbdBar.append(h("kbd", { text: k }), document.createTextNode(desc));
  }
}

export function setStageKind(isMultiplayer) {
  el("match-hud").classList.toggle("hidden", !isMultiplayer);
  el("mp-sidebar").classList.toggle("hidden", !isMultiplayer);
  el("reaction-dock").classList.toggle("hidden", !isMultiplayer);
  el("stage-layout").classList.toggle("is-multi", isMultiplayer);
  el("stage-layout").classList.toggle("is-solo", !isMultiplayer);

  if (isMultiplayer) {
    el("history-card").classList.add("hidden");
    el("skipbtn").classList.add("hidden");
    el("nextbtn").classList.add("hidden");
    el("retrybtn").classList.add("hidden");
  } else {
    el("sync-overlay").classList.add("hidden");
    el("autoplay-overlay").classList.add("hidden");
    el("buzzer-panel").classList.add("hidden");
    el("mp-host-next-btn").classList.add("hidden");
    el("mp-host-lobby-btn").classList.add("hidden");
  }
}

export function showStageError(titleText, detailLines) {
  el("loading").classList.add("hidden");
  el("question").classList.add("hidden");
  el("sync-overlay").classList.add("hidden");
  const e = el("error");
  e.classList.remove("hidden");
  clear(e);
  const box = h("div", { class: "errbox" }, [
    h("b", { text: titleText }),
    ...detailLines.map(line => h("div", { text: line })),
  ]);
  e.appendChild(box);
}

export function resetCoverPlaceholder(allowHintClick = true) {
  const cov = el("cover");
  cov.classList.remove("revealed");
  clear(cov);
  const eq = h("div", { class: "eq-bars", id: "cover-eq", "aria-hidden": "true" }, [
    h("span"), h("span"), h("span"), h("span"),
  ]);
  const qMark = h("div", { class: "q", text: "?" });
  const cap = h("div", { class: "cap", text: allowHintClick ? "封面（提示）" : "聽歌猜動畫" });
  cov.append(eq, qMark, cap);
}

export function showCoverImage(coverUrl, altText) {
  const cov = el("cover");
  cov.classList.add("revealed");
  clear(cov);
  const safe = safeHttpUrl(coverUrl);
  if (safe) {
    const img = document.createElement("img");
    img.src = safe;
    img.alt = altText || "cover";
    img.referrerPolicy = "no-referrer";
    img.onerror = () => {
      clear(cov);
      cov.append(h("div", { class: "q", text: "🎬" }), h("div", { class: "cap", text: "無封面" }));
    };
    cov.appendChild(img);
  } else {
    cov.append(h("div", { class: "q", text: "🎬" }), h("div", { class: "cap", text: "無封面" }));
  }
}

export function renderChoices(choices, onSelect, { disabled = false } = {}) {
  const box = el("choices");
  clear(box);
  choices.forEach((o, idx) => {
    const b = h("button", {
      type: "button",
      class: "choice",
      disabled,
      dataset: { aid: String(o.id) },
      onClick: () => onSelect(b, String(o.id)),
    }, [
      h("span", { class: "kbd", text: String(idx + 1) }),
      h("span", { class: "choice-label", text: o.label }),
      h("span", { class: "vote-bubbles" }),
    ]);
    box.appendChild(b);
  });
}

export function renderRevealDetails(answer, mode, activeYtId = null) {
  el("qtype").textContent = answer.year ? `${answer.type} · ${answer.year}` : answer.type;
  el("qtitle").textContent = answer.animeDisplay;
  if (answer.year) el("f-year").textContent = String(answer.year);
  el("f-song").textContent = answer.songTitle || "（無資料）";
  el("f-artist").textContent = answer.artists || "（無資料）";

  el("r-title").textContent = answer.animeDisplay;
  const meta = el("r-meta");
  clear(meta);

  const headerLine = h("div", {}, [h("b", { text: answer.type })]);
  if (answer.year) {
    headerLine.append(document.createTextNode(" · "), h("b", { text: String(answer.year) }));
  }
  meta.appendChild(headerLine);

  if (answer.animeRomaji && answer.animeRomaji !== answer.animeDisplay) {
    meta.appendChild(h("div", {
      text: `${mode === "vocaloid" ? "原曲名" : "羅馬拼音"}：${answer.animeRomaji}`,
    }));
  }
  if (mode === "vocaloid") {
    meta.appendChild(h("div", { text: `P主：${answer.songTitle || "（無資料）"}` }));
    meta.appendChild(h("div", { text: `歌手：${answer.artists || "（無資料）"}` }));
    const links = [];
    const vdb = safeHttpUrl(answer.vocadbUrl);
    if (vdb) links.push(["在 VocaDB 查看", vdb]);
    const ytId = activeYtId || (answer.ytIds && answer.ytIds[answer.ytIdx || 0]);
    if (ytId && YT_ID_RE.test(ytId)) {
      links.push(["在 YouTube 觀看", `https://www.youtube.com/watch?v=${ytId}`]);
    }
    if (links.length) {
      const linkLine = h("div");
      links.forEach(([txt, href], i) => {
        if (i > 0) linkLine.appendChild(document.createTextNode(" · "));
        linkLine.appendChild(h("a", { href, target: "_blank", rel: "noopener noreferrer", text: txt }));
      });
      meta.appendChild(linkLine);
    }
  } else {
    meta.appendChild(h("div", { text: `歌名：${answer.songTitle || "（無資料）"}` }));
    meta.appendChild(h("div", { text: `演唱：${answer.artists || "（無資料）"}` }));
  }

  el("reveal").classList.add("show");
}

export function renderLeaderboard(container, players, myPlayerId, { showDelta = true } = {}) {
  clear(container);
  const sorted = [...(players || [])].sort((a, b) => {
    if (a.spectator !== b.spectator) return a.spectator ? 1 : -1;
    if (b.score !== a.score) return b.score - a.score;
    return (b.correctCount || 0) - (a.correctCount || 0);
  });

  let rankNum = 0;
  for (const p of sorted) {
    if (!p.spectator) rankNum++;
    const rankLabel = p.spectator
      ? "👀"
      : (rankNum === 1 ? "🥇" : rankNum === 2 ? "🥈" : rankNum === 3 ? "🥉" : String(rankNum));

    let stateIcon = "";
    if (p.spectator) stateIcon = "👀";
    else if (!p.connected) stateIcon = "📡";
    else if (p.roundStatus === "ready") stateIcon = "⚡";
    else if (p.roundStatus === "loading") stateIcon = "⏳";
    else if (p.roundStatus === "buzzing") stateIcon = "🔔";
    else if (p.roundStatus === "locked_out") stateIcon = "🚫";
    else if (p.roundStatus === "locked") stateIcon = "🔒";
    else if (p.roundStatus === "correct") stateIcon = "✅";
    else if (p.roundStatus === "wrong") stateIcon = "❌";
    else if (p.roundStatus === "thinking") stateIcon = "🤔";

    const subBits = [];
    if (p.spectator) subBits.push("觀戰席");
    else {
      if (p.streak >= 2) subBits.push(`🔥 ${p.streak}連對`);
      if (p.lastAnswerMs != null) subBits.push(`${(p.lastAnswerMs / 1000).toFixed(1)}s`);
      if (!subBits.length) subBits.push(`答對 ${p.correctCount || 0} 題`);
    }

    const rowCls = [
      "lb-row",
      p.id === myPlayerId ? "is-me" : "",
      !p.spectator && rankNum <= 3 ? `rank-${rankNum}` : "",
      !p.connected ? "disconnected" : "",
    ].filter(Boolean).join(" ");

    const scoreColChildren = [
      h("div", { class: "lb-score", text: p.spectator ? "—" : String(p.score || 0) }),
    ];
    if (showDelta && p.lastDelta) {
      scoreColChildren.push(h("div", {
        class: `lb-delta ${p.lastDelta < 0 ? "neg" : ""}`.trim(),
        text: p.lastDelta > 0 ? `+${p.lastDelta}` : String(p.lastDelta),
      }));
    }

    container.appendChild(h("div", { class: rowCls }, [
      h("div", { class: "lb-rank", text: rankLabel }),
      renderAvatarEl(p.avatarId, "sm"),
      h("div", { class: "lb-info" }, [
        h("div", { class: "lb-name", text: p.nickname + (p.id === myPlayerId ? "（你）" : "") }),
        h("div", { class: "lb-sub", text: subBits.join(" · ") }),
      ]),
      h("div", { class: "lb-score-col" }, scoreColChildren),
      h("div", { class: "lb-state", text: stateIcon }),
    ]));
  }
}

export function appendChatMessage(feedEl, msg) {
  if (!feedEl || !msg) return;
  const node = msg.kind === "system"
    ? h("div", { class: "chat-msg system", text: `• ${msg.text}` })
    : h("div", { class: "chat-msg" }, [
        h("span", { class: "cm-author", text: `${msg.nickname}:` }),
        document.createTextNode(msg.text),
      ]);
  feedEl.appendChild(node);
  while (feedEl.children.length > 80) feedEl.removeChild(feedEl.firstChild);
  feedEl.scrollTop = feedEl.scrollHeight;
}

export function spawnFloatingReaction({ nickname, reactionId }) {
  const layer = el("reaction-layer");
  if (!layer) return;
  const meta = REACTION_ITEMS.find(r => r.id === reactionId);
  if (!meta) return;
  const pill = h("div", {
    class: "float-react",
    style: { right: `${6 + Math.floor(Math.random() * 28)}px` },
    text: `${meta.emoji} ${nickname} ${meta.label}`,
  });
  layer.appendChild(pill);
  setTimeout(() => pill.remove(), 2700);
}

export function initReactionDock(onSend) {
  const dock = el("reaction-dock");
  clear(dock);
  dock.appendChild(h("span", {
    style: { fontSize: "12px", color: "var(--ink-muted)", fontWeight: "700" },
    text: "快捷反應：",
  }));
  for (const item of REACTION_ITEMS) {
    dock.appendChild(h("button", {
      type: "button",
      class: "react-btn",
      text: `${item.emoji} ${item.label}`,
      onClick: () => onSend(item.id),
    }));
  }
}

export function getModeBadgeText(mode) {
  const m = MODE_META[mode] || MODE_META.audio;
  return `${m.icon} ${m.label}`;
}
