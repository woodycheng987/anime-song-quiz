/* =========================================================================
 * tanime · Main Application Entrypoint & View Router
 * ========================================================================= */

import { el, copyText, showToast } from "./ui/dom.js";
import { loadTheme, saveTheme } from "./state/solo-store.js";
import { roomStore } from "./state/room-store.js";
import { soundFx } from "./net/sound-fx.js";
import { mediaController } from "./media/media-controller.js";
import { soloEngine } from "./game/solo-engine.js";
import { multiEngine } from "./game/multi-engine.js";
import { initHomeView, refreshServerStatus } from "./ui/home-view.js";
import { initSettingsDrawer, closeSettingsDrawer } from "./ui/settings-drawer.js";
import { initLobbyView, renderLobby } from "./ui/lobby-view.js";
import { initPodiumView, renderPodium } from "./ui/podium-view.js";

let currentView = "home"; // "home" | "lobby" | "stage" | "podium"
let stageOwner = "solo";  // "solo" | "multi"

function applyTheme(theme) {
  const clean = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", clean);
  el("btn-theme-toggle").textContent = clean === "dark" ? "🌙" : "☀️";
  el("btn-theme-toggle").title = clean === "dark" ? "目前：深色舞台（點此切淺色）" : "目前：淺色櫻花（點此切深色）";
  saveTheme(clean);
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
  el("view-lobby").classList.toggle("hidden", view !== "lobby");
  el("view-stage").classList.toggle("hidden", view !== "stage");
  el("view-podium").classList.toggle("hidden", view !== "podium");

  const inSoloGame = view === "stage" && stageOwner === "solo";
  const inRoom = view === "lobby" || view === "podium" || (view === "stage" && stageOwner === "multi");

  el("solo-scoreboard").classList.toggle("hidden", !inSoloGame);
  el("btn-open-drawer").classList.toggle("hidden", !inSoloGame);
  el("main-nav-tabs").classList.toggle("hidden", inRoom);
  el("topbar-room-pill").classList.toggle("hidden", !inRoom);

  if (!inRoom) {
    el("nav-solo").classList.toggle("active", view !== "home" || !el("home-party-card").dataset.focused);
  }
}

function goHome() {
  if (multiEngine.active) {
    if (!confirm("確定要離開目前的多人對戰房間嗎？")) return;
    multiEngine.leaveRoom();
    return;
  }
  soloEngine.stop();
  showView("home");
  refreshServerStatus();
}

function focusHomeSection(which) {
  if (currentView !== "home") {
    if (multiEngine.active) return;
    soloEngine.stop();
    showView("home");
  }
  el("nav-solo").classList.toggle("active", which === "solo");
  el("nav-party").classList.toggle("active", which === "party");
  const target = which === "party" ? el("home-party-card") : el("home-solo-card");
  if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
}

function bootstrap() {
  // 1. Theme & SFX
  applyTheme(loadTheme());
  syncSfxButton();

  el("btn-theme-toggle").onclick = () => {
    const cur = document.documentElement.getAttribute("data-theme") || "dark";
    applyTheme(cur === "dark" ? "light" : "dark");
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
