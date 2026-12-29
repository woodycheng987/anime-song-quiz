/* =========================================================================
 * Solo Settings Slide-Over Drawer
 * Reparents the actual Solo setting blocks seamlessly between Home card
 * and Drawer so there are zero duplicate IDs or desync bugs.
 * ========================================================================= */

import { el } from "./dom.js";
import { soloEngine } from "../game/solo-engine.js";

const MOVABLE_IDS = [
  "video-settings-block",
  "voca-settings-block",
  "vgm-settings-block",
  "anime-pool-block",
];

let isOpen = false;
let homeAnchor = null;
let modeRowEl = null;
let yearBlockEl = null;
let diffRowEl = null;

export function initSettingsDrawer({ onReturnHome }) {
  const soloCard = el("home-solo-card");
  modeRowEl = soloCard.querySelector(".mode-cards-row");
  yearBlockEl = el("yearFrom").closest(".sub-block");
  diffRowEl = el("difficulty").closest(".two-col");
  homeAnchor = el("startbtn");

  const close = () => closeSettingsDrawer();

  el("btn-open-drawer").onclick = () => openSettingsDrawer();
  el("btn-close-drawer").onclick = close;
  el("drawer-backdrop").onclick = close;

  el("btn-drawer-apply").onclick = () => {
    closeSettingsDrawer();
    soloEngine.startGame();
  };

  el("btn-drawer-home").onclick = () => {
    closeSettingsDrawer();
    onReturnHome();
  };
}

export function openSettingsDrawer() {
  if (isOpen) return;
  isOpen = true;
  const body = el("drawer-body");
  if (modeRowEl) body.appendChild(modeRowEl);
  for (const id of MOVABLE_IDS) {
    const node = el(id);
    if (node) body.appendChild(node);
  }
  if (yearBlockEl) body.appendChild(yearBlockEl);
  if (diffRowEl) body.appendChild(diffRowEl);

  el("drawer-backdrop").classList.remove("hidden");
  el("settings-drawer").classList.remove("hidden");
}

export function closeSettingsDrawer() {
  if (!isOpen) return;
  isOpen = false;
  const soloCard = el("home-solo-card");
  if (soloCard && homeAnchor) {
    if (modeRowEl) soloCard.insertBefore(modeRowEl, homeAnchor);
    for (const id of MOVABLE_IDS) {
      const node = el(id);
      if (node) soloCard.insertBefore(node, homeAnchor);
    }
    if (yearBlockEl) soloCard.insertBefore(yearBlockEl, homeAnchor);
    if (diffRowEl) soloCard.insertBefore(diffRowEl, homeAnchor);
  }
  el("drawer-backdrop").classList.add("hidden");
  el("settings-drawer").classList.add("hidden");
}
