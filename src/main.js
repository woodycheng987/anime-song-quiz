/* =========================================================================
 * tanime · Main Application Entrypoint & View Router
 * ========================================================================= */

import { el, copyText, showToast } from "./ui/dom.js";
import { loadTheme, saveTheme, SoloState as S } from "./state/solo-store.js";
import { roomStore } from "./state/room-store.js";
import { soundFx } from "./net/sound-fx.js";
import { mediaController } from "./media/media-controller.js";
import { soloEngine } from "./game/solo-engine.js";
import { multiEngine } from "./game/multi-engine.js";
import { initHomeView, refreshServerStatus } from "./ui/home-view.js";
import { initYtStudioView, refreshYtStudioView } from "./ui/yt-studio-view.js";
import { initSettingsDrawer, closeSettingsDrawer } from "./ui/settings-drawer.js";
import { initLobbyView, renderLobby } from "./ui/lobby-view.js";
import { initPodiumView, renderPodium } from "./ui/podium-view.js";

let currentView = "solo"; // "solo" | "party" | "yt" | "lobby" | "stage" | "podium"
let stageOwner = "solo";  // "solo" | "multi"
let themePref = "auto";   // "auto" | "light" | "dark"
const colorSchemeMq = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

function applyTheme(pref) {
  themePref = (pref === "light" || pref === "dark") ? pref : "auto";
  const resolved = themePref === "auto"
    ? (colorSchemeMq && colorSchemeMq.matches ? "dark" : "light")
    : themePref;
  document.documentElement.setAttribute("data-theme", resolved);

  const btn = el("btn-theme-toggle");
  if (themePref === "auto") {
    btn.textContent = resolved === "dark" ? "🌗 自動(深)" : "🌗 自動(淺)";
    btn.title = "目前：跟隨系統深淺模式（點擊切換淺色／深色）";
  } else if (themePref === "light") {
    btn.textContent = "☀️ 淺色";
    btn.title = "目前：固定淺色模式（點擊切換深色）";
  } else {
    btn.textContent = "🌙 深色";
    btn.title = "目前：固定深色模式（點擊恢復跟隨系統）";
  }
  saveTheme(themePref);
}

function syncSfxButton() {
  el("btn-sfx-toggle").textContent = soundFx.enabled ? "🔔" : "🔕";
  el("btn-sfx-toggle").title = soundFx.enabled ? "遊戲音效：開啟" : "遊戲音效：靜音";
}

function showView(view, owner = stageOwner) {
  currentView = view;
  if (view === "stage") stageOwner = owner;
  if (view !== "stage" || owner !== "solo") closeSettingsDrawer();

  el("view-solo-hub").classList.toggle("hidden", view !== "solo");
  el("view-party-hub").classList.toggle("hidden", view !== "party");
  el("view-yt-studio").classList.toggle("hidden", view !== "yt");
  el("view-lobby").classList.toggle("hidden", view !== "lobby");
  el("view-stage").classList.toggle("hidden", view !== "stage");
  el("view-podium").classList.toggle("hidden", view !== "podium");

  document.body.classList.toggle("in-stage", view === "stage");

  const inSoloGame = view === "stage" && stageOwner === "solo";
  const inSoloYtGame = inSoloGame && S.cfg.mode === "yt_playlist";
  const inRoom = view === "lobby" || view === "podium" || (view === "stage" && stageOwner === "multi");

  el("solo-scoreboard").classList.toggle("hidden", !inSoloGame);
  el("btn-open-drawer").classList.toggle("hidden", !inSoloGame || inSoloYtGame);
  el("main-nav-tabs").classList.toggle("hidden", inRoom);
  el("topbar-room-pill").classList.toggle("hidden", !inRoom);

  if (!inRoom) {
    const isYtActive = view === "yt" || inSoloYtGame;
    const isPartyActive = view === "party";
    const isSoloActive = !isYtActive && !isPartyActive;
    el("nav-solo").classList.toggle("active", isSoloActive);
    el("nav-party").classList.toggle("active", isPartyActive);
    el("nav-yt").classList.toggle("active", isYtActive);
  }
}

function goHome() {
  if (multiEngine.active) {
    if (!confirm("確定要離開目前的多人對戰房間嗎？")) return;
    multiEngine.leaveRoom();
    return;
  }
  openSoloHub();
}

function openSoloHub() {
  if (multiEngine.active) return;
  soloEngine.stop();
  document.body.dataset.mode = S.uiMode || "audio";
  document.body.classList.toggle("mode-video", S.uiMode === "video");
  showView("solo");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function openPartyHub() {
  if (multiEngine.active) return;
  soloEngine.stop();
  document.body.dataset.mode = "mix";
  document.body.classList.remove("mode-video");
  showView("party");
  refreshServerStatus();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function openYtStudio() {
  if (multiEngine.active) return;
  soloEngine.stop();
  document.body.dataset.mode = "yt_playlist";
  document.body.classList.remove("mode-video");
  showView("yt");
  refreshYtStudioView();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function bootstrap() {
  // 1. Theme & SFX (defaults to following OS prefers-color-scheme)
  applyTheme(loadTheme());
  if (colorSchemeMq) {
    const onSystemThemeChange = () => {
      if (themePref === "auto") applyTheme("auto");
    };
    if (colorSchemeMq.addEventListener) colorSchemeMq.addEventListener("change", onSystemThemeChange);
    else if (colorSchemeMq.addListener) colorSchemeMq.addListener(onSystemThemeChange);
  }
  syncSfxButton();

  el("btn-theme-toggle").onclick = () => {
    const next = themePref === "auto" ? "light" : (themePref === "light" ? "dark" : "auto");
    applyTheme(next);
    soundFx.click();
  };
  el("btn-sfx-toggle").onclick = () => {
    soundFx.toggle();
    syncSfxButton();
    if (soundFx.enabled) soundFx.click();
  };

  // 2. Topbar nav (3 distinct top-level entry hubs)
  el("brand-home-btn").onclick = goHome;
  el("nav-solo").onclick = openSoloHub;
  el("nav-party").onclick = openPartyHub;
  el("nav-yt").onclick = openYtStudio;
  el("topbar-room-pill").onclick = async () => {
    if (!roomStore.roomCode) return;
    const ok = await copyText(roomStore.roomCode);
    showToast(ok ? `✅ 已複製房間代碼：${roomStore.roomCode}` : roomStore.roomCode, "good");
  };

  // 3. Init Media & Engines
  mediaController.init();

  soloEngine.init({
    onNavigateStage: () => showView("stage", "solo"),
  });

  multiEngine.init({
    onViewChange: v => showView(v, "multi"),
    onRenderLobby: () => renderLobby(),
    onRenderPodium: data => renderPodium(data),
    onLeftRoom: () => {
      openPartyHub();
    },
  });

  // 4. Init Views
  initSettingsDrawer({ onReturnHome: goHome });
  initLobbyView({ onLeave: () => multiEngine.leaveRoom() });
  initPodiumView({ onLeave: () => multiEngine.leaveRoom() });

  const { inviteRoomCode } = initHomeView({
    onEnterParty: () => {
      soloEngine.stop();
      showView("lobby", "multi");
    },
  });

  initYtStudioView({
    onEnterParty: () => {
      soloEngine.stop();
      showView("lobby", "multi");
    },
    onOpenServerModal: () => el("btn-server-config").click(),
  });

  if (inviteRoomCode) {
    openPartyHub();
    showToast(`已帶入邀請房號 ${inviteRoomCode}，確認暱稱與頭像後按「加入」即可進房！`, "info", 4500);
    setTimeout(() => el("mp-nickname").focus(), 150);
  } else {
    showView("solo");
  }

  // 5. Global keyboard shortcuts
  window.addEventListener("keydown", e => {
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const tag = (e.target && e.target.tagName) || "";
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
    if (currentView !== "stage") return;

    if (stageOwner === "multi") multiEngine.handleKeydown(e);
    else soloEngine.handleKeydown(e);
  });
}

bootstrap();
