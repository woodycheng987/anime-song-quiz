/* =========================================================================
 * Reusable Party Profile & Custom Avatar Picker
 * Supports 12 built-in icons + custom image upload (center-cropped &
 * compressed client-side to a tiny 128x128 WebP/JPEG data URL <= 24KB).
 * Stays live-synced across Party Hub and YT Studio via roomStore.
 * ========================================================================= */

import { el, clear, h, showToast, AVATARS, renderAvatarEl, isSafeAvatarDataUrl } from "./dom.js";
import { roomStore } from "../state/room-store.js";
import { soundFx } from "../net/sound-fx.js";

const MAX_AVATAR_DATA_URL_LEN = 30000;

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("無法讀取圖片檔案"));
    reader.readAsDataURL(file);
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("無法解析圖片格式，請改選 JPG / PNG / WebP 圖片"));
    img.src = src;
  });
}

/**
 * Center-crops any local image file to a square and compresses it below 24 KB
 * so it can sync smoothly over WebSocket to everyone in the room.
 */
export async function processAvatarFile(file) {
  if (!file) throw new Error("未選擇圖片");
  if (file.type && !file.type.startsWith("image/")) {
    throw new Error("請選擇圖片檔案（JPG / PNG / WebP / GIF）");
  }
  if (file.size > 12 * 1024 * 1024) {
    throw new Error("原始圖片超過 12 MB，請選擇較小的圖片");
  }

  const rawUrl = await readFileAsDataUrl(file);
  const img = await loadImage(rawUrl);

  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  if (!srcW || !srcH) throw new Error("圖片尺寸無效");

  const side = Math.min(srcW, srcH);
  const sx = Math.floor((srcW - side) / 2);
  const sy = Math.floor((srcH - side) / 2);

  const attempts = [
    [128, "image/webp", 0.82],
    [128, "image/webp", 0.68],
    [112, "image/jpeg", 0.78],
    [96, "image/jpeg", 0.72],
    [80, "image/jpeg", 0.65],
  ];

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");

  for (const [size, mime, quality] of attempts) {
    canvas.width = size;
    canvas.height = size;
    ctx.clearRect(0, 0, size, size);
    ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
    const out = canvas.toDataURL(mime, quality);
    if (isSafeAvatarDataUrl(out) && out.length <= MAX_AVATAR_DATA_URL_LEN) {
      return out;
    }
  }

  throw new Error("圖片壓縮後仍過大，請換一張較簡單的圖片");
}

/**
 * Mounts a synced Party Profile & Avatar Picker widget onto a set of DOM IDs.
 */
export function mountProfilePicker({
  nicknameInputId,
  avatarGridId,
  previewElId,
  uploadInputId,
  uploadBtnId,
  clearBtnId,
}) {
  const nickInput = el(nicknameInputId);
  const grid = el(avatarGridId);
  const preview = el(previewElId);
  const fileInput = el(uploadInputId);
  const uploadBtn = el(uploadBtnId);
  const clearBtn = el(clearBtnId);

  const render = () => {
    const prof = roomStore.profile;
    const activeCustom = roomStore.getActiveCustomAvatar();

    if (nickInput && document.activeElement !== nickInput && nickInput.value !== prof.nickname) {
      nickInput.value = prof.nickname || "";
    }

    if (preview) {
      clear(preview);
      preview.appendChild(renderAvatarEl(prof.avatarId, "lg", activeCustom));
    }

    if (clearBtn) {
      clearBtn.classList.toggle("hidden", !prof.savedCustomAvatar);
    }

    if (!grid) return;
    clear(grid);

    // Optional uploaded custom avatar slot right at the start of the grid!
    if (prof.savedCustomAvatar) {
      grid.appendChild(h("button", {
        type: "button",
        class: `avatar-opt custom-slot ${prof.useCustomAvatar ? "selected" : ""}`,
        title: "使用已上傳的自訂頭像",
        onClick: () => {
          soundFx.click();
          roomStore.setCustomAvatar(prof.savedCustomAvatar);
        },
      }, [renderAvatarEl(prof.avatarId, "", prof.savedCustomAvatar)]));
    }

    for (const av of AVATARS) {
      const selected = !prof.useCustomAvatar && prof.avatarId === av.id;
      grid.appendChild(h("button", {
        type: "button",
        class: `avatar-opt ${av.group === "anime" ? "is-anime" : ""} ${selected ? "selected" : ""}`.trim(),
        title: av.label || av.id,
        onClick: () => {
          soundFx.click();
          roomStore.selectPresetAvatar(av.id);
        },
      }, [renderAvatarEl(av.id)]));
    }
  };

  if (nickInput) {
    nickInput.value = roomStore.profile.nickname || "";
    nickInput.addEventListener("input", () => {
      roomStore.setNickname(nickInput.value);
    });
  }

  if (uploadBtn && fileInput) {
    uploadBtn.onclick = () => fileInput.click();
    fileInput.onchange = async () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = "";
      if (!file) return;
      uploadBtn.disabled = true;
      const origText = uploadBtn.textContent;
      uploadBtn.textContent = "⏳ 處理圖片中…";
      try {
        const dataUrl = await processAvatarFile(file);
        roomStore.setCustomAvatar(dataUrl);
        soundFx.correct();
        showToast("✅ 已設定自訂頭像！進房後所有朋友都會看到你的頭像", "good");
      } catch (err) {
        showToast(err && err.message ? err.message : "頭像上傳失敗", "bad", 3600);
      } finally {
        uploadBtn.disabled = false;
        uploadBtn.textContent = origText;
      }
    };
  }

  if (clearBtn) {
    clearBtn.onclick = () => {
      soundFx.click();
      roomStore.clearCustomAvatar();
      showToast("已移除自訂圖片頭像", "info");
    };
  }

  roomStore.subscribe(ev => {
    if (ev === "profile") render();
  });

  render();
  return { refresh: render };
}
