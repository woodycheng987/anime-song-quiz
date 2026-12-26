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
  const isYtPl = mode === "yt_playlist";
  const isVgm = mode === "vgm";
  const isYt = isVoca || isYtPl;

  document.body.dataset.mode = mode;
  document.body.classList.toggle("mode-video", isVideo);

  el("video-stage").classList.toggle("hidden", !isVideo);
  el("yt-stage").classList.toggle("hidden", !isYt);
  el("cover").classList.toggle("hidden", isVideo || isYt);
  const coverWrap = el("cover-wrap");
  if (coverWrap) coverWrap.classList.toggle("hidden", isVideo || isYt);
  el("play-area").classList.toggle("compact", isVideo || isYt);

  const flYear = el("fl-year");
  if (flYear) flYear.textContent = isYtPl ? "上傳年份" : (isVgm ? "發行年份" : "播出年份");
  el("fl-song").textContent = isYtPl ? "頻道名稱" : (isVoca ? "P主名稱" : (isVgm ? "曲目名稱" : "歌曲名稱"));
  el("fl-artist").textContent = isYtPl ? "歌名字數" : (isVoca ? "VOCALOID 歌手" : (isVgm ? "作曲 / 演唱" : "演唱歌手"));

  const ytBadge = el("yt-badge");
  if (ytBadge) {
    ytBadge.textContent = isYtPl ? "📺 YT 自訂歌單 · 只聽聲音猜歌名" : "🎤 VOCALOID · 只聽聲音猜曲名";
  }
  const ytNote = el("yt-note-ico");
  if (ytNote) ytNote.textContent = isYtPl ? "📺" : "🎤";

  const actionBtn = el("chorusbtn");
  if (isVideo) {
    actionBtn.textContent = "🎲 隨機換片段";
    actionBtn.title = "重新隨機跳轉至影片其他片段 (R)";
  } else if (isVgm) {
    actionBtn.textContent = "⚡ 跳至中段";
    actionBtn.title = "跳到 30 秒預覽精華中段 (C)";
  } else if (isYtPl) {
    actionBtn.textContent = "🔥 跳至副歌";
    actionBtn.title = "跳到歌曲中段副歌附近（約 0:55）(C)";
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
      ? [["1~6", " 直接搶選答案 · "], ["M", " 靜音 · "], ...(isVideo ? [["F", " 全螢幕 · "]] : []), ["H", " 提示"]]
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

export function resetCoverPlaceholder(allowHintClick = true, fallbackLabel = "聽歌猜動畫") {
  const cov = el("cover");
  cov.classList.remove("revealed");
  clear(cov);
  const eq = h("div", { class: "eq-bars", id: "cover-eq", "aria-hidden": "true" }, [
    h("span"), h("span"), h("span"), h("span"),
  ]);
  const qMark = h("div", { class: "q", text: "?" });
  const cap = h("div", { class: "cap", text: allowHintClick ? "封面（提示）" : fallbackLabel });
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
    const aid = String(o.id);
    let lastMouseDownAt = 0;

    const b = h("button", {
      type: "button",
      class: "choice",
      disabled,
      dataset: { aid },
      onPointerdown: e => {
        // Trigger immediately on primary mouse/trackpad press so fast clicks or slight cursor
        // drift during mouseup can NEVER cancel selection; touch/pen still uses click to avoid scroll misfires.
        if (b.disabled) return;
        if (e.pointerType === "mouse" && e.button === 0) {
          lastMouseDownAt = Date.now();
          onSelect(b, aid);
        }
      },
      onClick: e => {
        if (b.disabled) return;
        // Skip the trailing synthetic click from a mouse pointerdown we just handled
        if (e.detail > 0 && Date.now() - lastMouseDownAt < 500) return;
        onSelect(b, aid);
      },
    }, [
      h("span", { class: "kbd", text: String(idx + 1) }),
      h("span", { class: "choice-label", text: o.label }),
      h("span", { class: "vote-bubbles" }),
    ]);
    box.appendChild(b);
  });
}

export function renderRevealDetails(answer, mode, activeYtId = null, extraMeta = null) {
  el("qtype").textContent = answer.year ? `${answer.type} · ${answer.year}` : answer.type;
  el("qtitle").textContent = answer.animeDisplay;
  if (answer.year) el("f-year").textContent = String(answer.year);
  el("f-song").textContent = answer.songTitle || "（無資料）";
  el("f-artist").textContent = answer.artists || "（無資料）";
  for (const id of ["fact-year", "fact-song", "fact-artist"]) {
    const card = el(id);
    if (!card) continue;
    card.classList.remove("can-click");
    card.classList.add("revealed");
  }
  for (const id of ["tip-year", "tip-song", "tip-artist"]) {
    const tip = el(id);
    if (tip) tip.classList.add("hidden");
  }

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
      text: `${mode === "vocaloid" ? "原曲名" : (mode === "vgm" ? "原聲帶專輯" : "羅馬拼音")}：${answer.animeRomaji}`,
    }));
  }
  if (mode === "vgm") {
    meta.appendChild(h("div", { text: `曲目：${answer.songTitle || "（無資料）"}` }));
    meta.appendChild(h("div", { text: `作曲 / 演唱：${answer.artists || "（無資料）"}` }));
    const links = [];
    const ostUrl = safeHttpUrl(answer.ostdbUrl);
    if (ostUrl) links.push(["在 OSTDB 查看", ostUrl]);
    const amUrl = safeHttpUrl(answer.appleMusicUrl);
    if (amUrl) links.push(["在 Apple Music 聆聽完整版", amUrl]);
    if (links.length) {
      const linkLine = h("div");
      links.forEach(([txt, href], i) => {
        if (i > 0) linkLine.appendChild(document.createTextNode(" · "));
        linkLine.appendChild(h("a", { href, target: "_blank", rel: "noopener noreferrer", text: txt }));
      });
      meta.appendChild(linkLine);
    }
  } else if (mode === "yt_playlist") {
    meta.appendChild(h("div", { text: `頻道：${answer.songTitle || "（無資料）"}` }));
    const ytId = activeYtId || (answer.ytIds && answer.ytIds[answer.ytIdx || 0]);
    if (ytId && YT_ID_RE.test(ytId)) {
      const linkLine = h("div", {}, [
        h("a", {
          href: `https://www.youtube.com/watch?v=${ytId}`,
          target: "_blank",
          rel: "noopener noreferrer",
          text: "在 YouTube 觀看完整影片",
        }),
      ]);
      meta.appendChild(linkLine);
    }
  } else if (mode === "vocaloid") {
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

  if (extraMeta && (extraMeta.firstCorrectNickname || (extraMeta.roundMultiplier > 1) || extraMeta.isClimax)) {
    const badges = [];
    if (extraMeta.firstCorrectNickname) {
      badges.push(h("span", { class: "badge good", text: `⚡ 首殺：${extraMeta.firstCorrectNickname}` }));
    }
    const rMult = Number(extraMeta.roundMultiplier) || (extraMeta.isClimax ? 1.5 : 1);
    if (rMult > 1) {
      badges.push(h("span", { class: "badge warn", text: `🔥 最終翻盤題 ×${rMult}` }));
    }
    meta.appendChild(h("div", { class: "row", style: { marginTop: "6px", gap: "6px" } }, badges));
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
      renderAvatarEl(p.avatarId, "sm", p.customAvatar),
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

export function resetHintCards({ isMultiplayer = false, hintsMode = "auto", canClick = false, hasYear = true } = {}) {
  const showBar = !isMultiplayer || hintsMode !== "none";
  el("hints-bar").classList.toggle("hidden", !showBar);
  el("fact-year").classList.toggle("hidden", !hasYear);

  const specs = [
    ["fact-year", "f-year", "tip-year", "50%公開"],
    ["fact-song", "f-song", "tip-song", "揭曉公開"],
    ["fact-artist", "f-artist", "tip-artist", "25%公開"],
  ];

  for (const [cardId, valId, tipId, autoText] of specs) {
    const card = el(cardId);
    const val = el(valId);
    const tip = el(tipId);
    if (!card || !val || !tip) continue;

    card.classList.remove("revealed", "can-click");
    val.textContent = "？？？";
    tip.classList.remove("hidden", "spent", "auto-wait");

    if (!isMultiplayer) {
      card.classList.add("can-click");
      tip.textContent = "💡 點擊提示";
      tip.disabled = false;
    } else if (hintsMode === "penalty") {
      if (canClick) {
        card.classList.add("can-click");
        tip.textContent = "💡 提示 (-20%)";
        tip.disabled = false;
      } else {
        tip.textContent = "💡 提示 (-20%)";
        tip.disabled = true;
      }
    } else if (hintsMode === "auto") {
      tip.classList.add("auto-wait");
      tip.textContent = `⏱️ ${autoText}`;
      tip.disabled = true;
    } else {
      tip.classList.add("hidden");
    }
  }
}

export function revealHintCard(hintType, value, badgeLabel = "✨ 已揭示") {
  const map = {
    year: ["fact-year", "f-year", "tip-year"],
    song: ["fact-song", "f-song", "tip-song"],
    artist: ["fact-artist", "f-artist", "tip-artist"],
  };
  const spec = map[hintType];
  if (!spec) return;
  const [cardId, valId, tipId] = spec;
  const card = el(cardId);
  const val = el(valId);
  const tip = el(tipId);
  if (val) val.textContent = value || "（無資料）";
  if (card) {
    card.classList.remove("can-click", "revealed");
    void card.offsetWidth; // trigger pop animation cleanly
    card.classList.add("revealed");
  }
  if (tip) {
    tip.classList.remove("auto-wait", "hidden");
    tip.classList.add("spent");
    tip.textContent = badgeLabel;
    tip.disabled = true;
  }
}

export function spawnFloatingReaction({ nickname, avatarId, customAvatar, reactionId }) {
  const layer = el("reaction-layer");
  if (!layer) return;
  const meta = REACTION_ITEMS.find(r => r.id === reactionId);
  if (!meta) return;

  // Spread across horizontal lanes directly inside the main media canvas!
  const leftPct = 6 + Math.floor(Math.random() * 58);
  const children = [];
  if (avatarId || customAvatar) children.push(renderAvatarEl(avatarId, "sm", customAvatar));
  children.push(h("span", { class: "fr-emoji", text: meta.emoji }));
  children.push(h("span", { text: meta.label }));
  if (nickname) children.push(h("span", { class: "fr-name", text: nickname }));

  const pill = h("div", {
    class: "float-react",
    style: { left: `${leftPct}%` },
  }, children);
  layer.appendChild(pill);
  setTimeout(() => pill.remove(), 3200);
}

export function initReactionDock(onSend) {
  const dock = el("reaction-dock");
  clear(dock);
  dock.appendChild(h("span", {
    style: { fontSize: "11.5px", color: "var(--ink-soft)", fontWeight: "900", width: "100%", marginBottom: "1px" },
    text: "🎉 快速反應（飄在主畫面上，不擋選項）",
  }));
  for (const item of REACTION_ITEMS) {
    dock.appendChild(h("button", {
      type: "button",
      class: "react-btn",
      onClick: () => onSend(item.id),
    }, [
      h("span", { class: "rb-ico", text: item.emoji }),
      h("span", { text: item.label }),
    ]));
  }
}

export function getModeBadgeText(mode) {
  const m = MODE_META[mode] || MODE_META.audio;
  return `${m.icon} ${m.label}`;
}
