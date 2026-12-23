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

let currentView = "home"; // "home" | "yt" | "lobby" | "stage" | "podium"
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

  el("view-home").classList.toggle("hidden", view !== "home");
  el("view-yt-studio").classList.toggle("hidden", view !== "yt");
  el("view-lobby").classList.toggle("hidden", view !== "lobby");
  el("view-stage").classList.toggle("hidden", view !== "stage");
  el("view-podium").classList.toggle("hidden", view !== "podium");

  const inSoloGame = view === "stage" && stageOwner === "solo";
  const inSoloYtGame = inSoloGame && S.cfg.mode === "yt_playlist";
  const inRoom = view === "lobby" || view === "podium" || (view === "stage" && stageOwner === "multi");

  el("solo-scoreboard").classList.toggle("hidden", !inSoloGame);
  el("btn-open-drawer").classList.toggle("hidden", !inSoloGame || inSoloYtGame);
  el("main-nav-tabs").classList.toggle("hidden", inRoom);
  el("topbar-room-pill").classList.toggle("hidden", !inRoom);

  if (!inRoom) {
    const isYtActive = view === "yt" || inSoloYtGame;
    el("nav-yt").classList.toggle("active", isYtActive);
    if (isYtActive) {
      el("nav-solo").classList.remove("active");
      el("nav-party").classList.remove("active");
    } else if (view !== "home") {
      el("nav-solo").classList.add("active");
      el("nav-party").classList.remove("active");
    }
  }
}

function goHome() {
  if (multiEngine.active) {
    if (!confirm("確定要離開目前的多人對戰房間嗎？")) return;
    multiEngine.leaveRoom();
    return;
  }
  soloEngine.stop();
  document.body.dataset.mode = S.uiMode || "audio";
  document.body.classList.toggle("mode-video", S.uiMode === "video");
  el("nav-solo").classList.add("active");
  el("nav-party").classList.remove("active");
  el("nav-yt").classList.remove("active");
  showView("home");
  refreshServerStatus();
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

function focusHomeSection(which) {
  if (currentView !== "home") {
    if (multiEngine.active) return;
    soloEngine.stop();
    document.body.dataset.mode = S.uiMode || "audio";
    document.body.classList.toggle("mode-video", S.uiMode === "video");
    showView("home");
  }
  el("nav-solo").classList.toggle("active", which === "solo");
  el("nav-party").classList.toggle("active", which === "party");
  el("nav-yt").classList.remove("active");
  const target = which === "party" ? el("home-party-card") : el("home-solo-card");
  if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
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

  // 2. Topbar nav
  el("brand-home-btn").onclick = goHome;
  el("nav-solo").onclick = () => focusHomeSection("solo");
  el("nav-party").onclick = () => focusHomeSection("party");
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
      showView("home");
      refreshServerStatus();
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
    focusHomeSection("party");
    showToast(`已帶入邀請房號 ${inviteRoomCode}，輸入暱稱後按「加入」即可進房！`, "info", 4500);
    setTimeout(() => el("mp-nickname").focus(), 150);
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
