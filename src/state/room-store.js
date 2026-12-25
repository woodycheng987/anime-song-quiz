/* =========================================================================
 * Multiplayer Room Reactive Store & Player Profile Persistence
 * ========================================================================= */

import { AVATARS, isSafeAvatarDataUrl } from "../ui/dom.js";

const PROFILE_KEY = "tanime_profile_v1";
const SESSION_KEY_PREFIX = "tanime_room_session_";

function loadProfile() {
  try {
    const raw = JSON.parse(localStorage.getItem(PROFILE_KEY) || "{}");
    const nickname = typeof raw.nickname === "string" ? raw.nickname.trim().slice(0, 16) : "";
    const avatarId = AVATARS.some(a => a.id === raw.avatarId) ? raw.avatarId : AVATARS[0].id;
    const savedCustomAvatar = isSafeAvatarDataUrl(raw.savedCustomAvatar) ? raw.savedCustomAvatar : null;
    const useCustomAvatar = Boolean(raw.useCustomAvatar && savedCustomAvatar);
    return { nickname, avatarId, savedCustomAvatar, useCustomAvatar };
  } catch (_) {
    return { nickname: "", avatarId: AVATARS[0].id, savedCustomAvatar: null, useCustomAvatar: false };
  }
}

class RoomStore {
  constructor() {
    this.profile = loadProfile();
    this.listeners = new Set();
    this.reset();
  }

  reset() {
    this.connected = false;
    this.reconnecting = false;
    this.latencyMs = null;
    this.clockOffsetMs = 0; // serverNow - clientNow
    this.roomCode = "";
    this.myPlayerId = "";
    this.reconnectToken = "";
    this.room = null;
    this.round = null;
    this.reveal = null;
    this.podium = null;
    this.chat = [];
    this.mySelectedChoiceId = null;
    this.myBuzzerLockedOut = false;
    this.myAnswerMs = null;
    this.myUsedHints = new Set();
    this.myHintData = {};
    this.emit("reset");
  }

  _persistProfile() {
    try {
      localStorage.setItem(PROFILE_KEY, JSON.stringify(this.profile));
    } catch (_) {}
    this.emit("profile");
  }

  getActiveCustomAvatar() {
    return (this.profile.useCustomAvatar && isSafeAvatarDataUrl(this.profile.savedCustomAvatar))
      ? this.profile.savedCustomAvatar
      : null;
  }

  setNickname(nickname) {
    const cleanName = String(nickname || "").slice(0, 16);
    if (this.profile.nickname === cleanName) return;
    this.profile = { ...this.profile, nickname: cleanName };
    this._persistProfile();
  }

  selectPresetAvatar(avatarId) {
    const cleanAv = AVATARS.some(a => a.id === avatarId) ? avatarId : this.profile.avatarId;
    this.profile = { ...this.profile, avatarId: cleanAv, useCustomAvatar: false };
    this._persistProfile();
  }

  setCustomAvatar(dataUrl) {
    if (!isSafeAvatarDataUrl(dataUrl)) return;
    this.profile = { ...this.profile, savedCustomAvatar: dataUrl, useCustomAvatar: true };
    this._persistProfile();
  }

  clearCustomAvatar() {
    this.profile = { ...this.profile, savedCustomAvatar: null, useCustomAvatar: false };
    this._persistProfile();
  }

  saveProfile(nickname, avatarId) {
    const cleanName = String(nickname || "").trim().slice(0, 16);
    const cleanAv = AVATARS.some(a => a.id === avatarId) ? avatarId : this.profile.avatarId;
    this.profile = { ...this.profile, nickname: cleanName, avatarId: cleanAv };
    this._persistProfile();
  }

  saveRoomSession(roomCode, playerId, reconnectToken) {
    if (!roomCode || !playerId || !reconnectToken) return;
    try {
      sessionStorage.setItem(
        SESSION_KEY_PREFIX + roomCode.toUpperCase(),
        JSON.stringify({ playerId, reconnectToken })
      );
    } catch (_) {}
  }

  loadRoomSession(roomCode) {
    if (!roomCode) return null;
    try {
      const raw = JSON.parse(sessionStorage.getItem(SESSION_KEY_PREFIX + roomCode.toUpperCase()) || "null");
      if (raw && raw.playerId && raw.reconnectToken) return raw;
    } catch (_) {}
    return null;
  }

  clearRoomSession(roomCode) {
    if (!roomCode) return;
    try {
      sessionStorage.removeItem(SESSION_KEY_PREFIX + roomCode.toUpperCase());
    } catch (_) {}
  }

  getMyPlayer() {
    if (!this.room || !Array.isArray(this.room.players)) return null;
    return this.room.players.find(p => p.id === this.myPlayerId) || null;
  }

  isHost() {
    return Boolean(this.room && this.myPlayerId && this.room.hostId === this.myPlayerId);
  }

  getServerNow() {
    return Date.now() + this.clockOffsetMs;
  }

  pushChat(msg) {
    this.chat.push(msg);
    if (this.chat.length > 80) this.chat.shift();
    this.emit("chat", msg);
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(event, payload) {
    for (const fn of this.listeners) {
      try {
        fn(event, payload);
      } catch (err) {
        console.error("[RoomStore listener error]", err);
      }
    }
  }
}

export const roomStore = new RoomStore();
