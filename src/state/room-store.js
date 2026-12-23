/* =========================================================================
 * Multiplayer Room Reactive Store & Player Profile Persistence
 * ========================================================================= */

import { AVATARS } from "../ui/dom.js";

const PROFILE_KEY = "tanime_profile_v1";
const SESSION_KEY_PREFIX = "tanime_room_session_";

function loadProfile() {
  try {
    const raw = JSON.parse(localStorage.getItem(PROFILE_KEY) || "{}");
    const nickname = typeof raw.nickname === "string" ? raw.nickname.trim().slice(0, 16) : "";
    const avatarId = AVATARS.some(a => a.id === raw.avatarId) ? raw.avatarId : AVATARS[0].id;
    return { nickname, avatarId };
  } catch (_) {
    return { nickname: "", avatarId: AVATARS[0].id };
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
    this.myAnswerMs = null;
    this.myUsedHints = new Set();
    this.myHintData = {};
    this.emit("reset");
  }

  saveProfile(nickname, avatarId) {
    const cleanName = String(nickname || "").trim().slice(0, 16);
    const cleanAv = AVATARS.some(a => a.id === avatarId) ? avatarId : this.profile.avatarId;
    this.profile = { nickname: cleanName, avatarId: cleanAv };
    try {
      localStorage.setItem(PROFILE_KEY, JSON.stringify(this.profile));
    } catch (_) {}
    this.emit("profile");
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
