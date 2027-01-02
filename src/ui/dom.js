/* =========================================================================
 * Safe DOM Helpers, Formatting, Avatars & Toasts
 * Strict textContent policy — never injects untrusted HTML.
 * ========================================================================= */

export const el = id => document.getElementById(id);
export const qs = (sel, root = document) => root.querySelector(sel);
export const qsa = (sel, root = document) => [...root.querySelectorAll(sel)];

export function clear(node) {
  if (node) node.textContent = "";
}

export function h(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = String(v);
    else if (k === "style" && typeof v === "object") Object.assign(node.style, v);
    else if (k === "dataset" && typeof v === "object") {
      for (const [dk, dv] of Object.entries(v)) {
        if (dv != null) node.dataset[dk] = String(dv);
      }
    } else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (k === "disabled" || k === "checked" || k === "selected") {
      node[k] = Boolean(v);
    } else {
      node.setAttribute(k, String(v));
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child == null || child === false) continue;
    if (typeof child === "string" || typeof child === "number") {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

export function safeHttpUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const base = typeof location !== "undefined" ? location.href : undefined;
    const u = base ? new URL(raw, base) : new URL(raw);
    return (u.protocol === "https:" || u.protocol === "http:") ? u.href : null;
  } catch (_) {
    return null;
  }
}

export function fmtTime(t) {
  if (!Number.isFinite(t) || t < 0) return "00:00";
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (__) {
      return false;
    }
  }
}

export function showToast(message, tone = "info", durationMs = 2800) {
  const stack = el("toast-stack");
  if (!stack) return;
  const toast = h("div", { class: `toast ${tone}`, text: message });
  stack.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = "0";
    toast.style.transform = "translateY(8px)";
    toast.style.transition = "opacity 0.2s, transform 0.2s";
    setTimeout(() => toast.remove(), 220);
  }, durationMs);
}

export const AVATARS = [
  // 16 Original Anime / 二次元 Character Portraits
  { id: "anime_singer", label: "虛擬歌姬", group: "anime", img: "assets/avatars/anime_singer.svg", emoji: "🎤", bg: "linear-gradient(135deg, #22d3ee, #38bdf8)" },
  { id: "anime_guitar", label: "搖滾吉他手", group: "anime", img: "assets/avatars/anime_guitar.svg", emoji: "🎸", bg: "linear-gradient(135deg, #f472b6, #fb7185)" },
  { id: "anime_idol", label: "閃耀偶像", group: "anime", img: "assets/avatars/anime_idol.svg", emoji: "🌟", bg: "linear-gradient(135deg, #fb923c, #f43f5e)" },
  { id: "anime_dj", label: "街頭 DJ", group: "anime", img: "assets/avatars/anime_dj.svg", emoji: "🎧", bg: "linear-gradient(135deg, #3b82f6, #6366f1)" },
  { id: "anime_elf", label: "精靈法師", group: "anime", img: "assets/avatars/anime_elf.svg", emoji: "✨", bg: "linear-gradient(135deg, #a78bfa, #38bdf8)" },
  { id: "anime_hero", label: "熱血劍士", group: "anime", img: "assets/avatars/anime_hero.svg", emoji: "🔥", bg: "linear-gradient(135deg, #ef4444, #f59e0b)" },
  { id: "anime_witch", label: "星辰魔女", group: "anime", img: "assets/avatars/anime_witch.svg", emoji: "🔮", bg: "linear-gradient(135deg, #8b5cf6, #ec4899)" },
  { id: "anime_samurai", label: "櫻花武士", group: "anime", img: "assets/avatars/anime_samurai.svg", emoji: "🌸", bg: "linear-gradient(135deg, #0ea5e9, #3b82f6)" },
  { id: "anime_neko", label: "貓耳少女", group: "anime", img: "assets/avatars/anime_neko.svg", emoji: "🐱", bg: "linear-gradient(135deg, #fda4af, #f472b6)" },
  { id: "anime_kitsune", label: "狐耳巫女", group: "anime", img: "assets/avatars/anime_kitsune.svg", emoji: "🦊", bg: "linear-gradient(135deg, #f87171, #fb923c)" },
  { id: "anime_bunny", label: "兔耳玩家", group: "anime", img: "assets/avatars/anime_bunny.svg", emoji: "🐰", bg: "linear-gradient(135deg, #34d399, #fde047)" },
  { id: "anime_glasses", label: "眼鏡學霸", group: "anime", img: "assets/avatars/anime_glasses.svg", emoji: "📘", bg: "linear-gradient(135deg, #60a5fa, #818cf8)" },
  { id: "anime_cyber", label: "賽博少女", group: "anime", img: "assets/avatars/anime_cyber.svg", emoji: "⚡", bg: "linear-gradient(135deg, #06b6d4, #a855f7)" },
  { id: "anime_goth", label: "哥德雙丸子", group: "anime", img: "assets/avatars/anime_goth.svg", emoji: "🦇", bg: "linear-gradient(135deg, #e11d48, #9333ea)" },
  { id: "anime_slime", label: "王冠史萊姆", group: "anime", img: "assets/avatars/anime_slime.svg", emoji: "👑", bg: "linear-gradient(135deg, #38bdf8, #2dd4bf)" },
  { id: "anime_shiba", label: "耳機柴犬", group: "anime", img: "assets/avatars/anime_shiba.svg", emoji: "🐕", bg: "linear-gradient(135deg, #fbbf24, #f97316)" },
  // 12 Classic Party Icons
  { id: "fox", label: "狐狸", group: "classic", emoji: "🦊", bg: "linear-gradient(135deg, #ff7e5f, #feb47b)" },
  { id: "cat", label: "貓咪", group: "classic", emoji: "🐱", bg: "linear-gradient(135deg, #f472b6, #fb7185)" },
  { id: "headphones", label: "耳機", group: "classic", emoji: "🎧", bg: "linear-gradient(135deg, #6366f1, #a855f7)" },
  { id: "mic", label: "麥克風", group: "classic", emoji: "🎤", bg: "linear-gradient(135deg, #14b8a6, #38bdf8)" },
  { id: "clapper", label: "場記板", group: "classic", emoji: "🎬", bg: "linear-gradient(135deg, #f59e0b, #ef4444)" },
  { id: "sakura", label: "櫻花", group: "classic", emoji: "🌸", bg: "linear-gradient(135deg, #fb7185, #f9a8d4)" },
  { id: "bolt", label: "閃電", group: "classic", emoji: "⚡", bg: "linear-gradient(135deg, #eab308, #f97316)" },
  { id: "dango", label: "糰子", group: "classic", emoji: "🍡", bg: "linear-gradient(135deg, #34d399, #10b981)" },
  { id: "star", label: "星星", group: "classic", emoji: "🌟", bg: "linear-gradient(135deg, #3b82f6, #06b6d4)" },
  { id: "ramen", label: "拉麵", group: "classic", emoji: "🍜", bg: "linear-gradient(135deg, #f97316, #dc2626)" },
  { id: "ghost", label: "幽靈", group: "classic", emoji: "👻", bg: "linear-gradient(135deg, #8b5cf6, #ec4899)" },
  { id: "crown", label: "像素怪", group: "classic", emoji: "👾", bg: "linear-gradient(135deg, #0ea5e9, #6366f1)" },
];

export const CUSTOM_AVATAR_RE = /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/;

export function isSafeAvatarDataUrl(raw) {
  return typeof raw === "string" && raw.length <= 32000 && CUSTOM_AVATAR_RE.test(raw);
}

export function getAvatar(id) {
  return AVATARS.find(a => a.id === id) || AVATARS[0];
}

export function renderAvatarEl(avatarId, sizeClass = "", customAvatar = null) {
  if (isSafeAvatarDataUrl(customAvatar)) {
    const img = document.createElement("img");
    img.src = customAvatar;
    img.alt = "";
    img.decoding = "async";
    return h("span", {
      class: `avatar has-img ${sizeClass}`.trim(),
      "aria-hidden": "true",
    }, [img]);
  }
  const av = getAvatar(avatarId);
  if (av.img) {
    const img = document.createElement("img");
    img.src = av.img;
    img.alt = av.label || "";
    img.decoding = "async";
    img.loading = "lazy";
    return h("span", {
      class: `avatar has-img ${sizeClass}`.trim(),
      style: { background: av.bg },
      "aria-hidden": "true",
    }, [img]);
  }
  return h("span", {
    class: `avatar ${sizeClass}`.trim(),
    style: { background: av.bg },
    text: av.emoji,
    "aria-hidden": "true",
  });
}

export const MODE_META = {
  audio: {
    icon: "🎵",
    label: "聽歌猜動畫",
    short: "聽歌",
    desc: "聽動漫 OP/ED 音訊猜作品",
  },
  video: {
    icon: "🎬",
    label: "看影片猜動畫",
    short: "看影片",
    desc: "隨機片段看 OP/ED 畫面猜作品",
  },
  vocaloid: {
    icon: "🎤",
    label: "VOCALOID 猜歌",
    short: "VOCALOID",
    desc: "只聽聲音猜 VocaDB 原創名曲",
  },
  vgm: {
    icon: "🎮",
    label: "遊戲音樂猜歌",
    short: "遊戲音樂",
    desc: "OSTDB 遊戲原聲帶 · 30 秒零廣告直連",
  },
  mix: {
    icon: "🎲",
    label: "派對混搭",
    short: "派對混搭",
    desc: "每題隨機切換聽歌 / 看影片 / VOCALOID",
  },
  yt_playlist: {
    icon: "📺",
    label: "YT 自訂歌單",
    short: "YT 歌單",
    desc: "匯入自己的 YouTube 歌單盲聽猜歌",
  },
};

export const REACTION_ITEMS = [
  { id: "heard", emoji: "😱", label: "聽過！" },
  { id: "fire", emoji: "🔥", label: "神曲！" },
  { id: "flash", emoji: "⚡", label: "秒殺！" },
  { id: "party", emoji: "🎉", label: "穩了！" },
  { id: "vibe", emoji: "🎵", label: "好好聽" },
  { id: "cry", emoji: "😭", label: "淚目了" },
  { id: "eyes", emoji: "👀", label: "好眼熟" },
  { id: "think", emoji: "🤔", label: "蛤？" },
  { id: "skull", emoji: "💀", label: "完蛋" },
  { id: "clown", emoji: "🤡", label: "猜錯了" },
  { id: "clap", emoji: "👏", label: "太強了" },
  { id: "hundred", emoji: "💯", label: "神作" },
];
