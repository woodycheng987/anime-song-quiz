/* =========================================================================
 * Multiplayer Room WebSocket Client
 * Handles room creation/lookup REST API, WebSocket lifecycle, heartbeat
 * clock-offset sync, and automatic reconnection with session token.
 * ========================================================================= */

import { getMultiplayerHttpBase, getMultiplayerWsUrl } from "../config.js";
import { roomStore } from "../state/room-store.js";

export class RoomClient {
  constructor() {
    this.ws = null;
    this.handlers = new Map();
    this.pingTimer = null;
    this.calibTimers = [];
    this.bestRttMs = Infinity;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.manualLeave = false;
    this.connectParams = null;
    this.pendingPlaylist = null;
  }

  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type).add(fn);
    return () => this.handlers.get(type).delete(fn);
  }

  _dispatch(type, payload) {
    const set = this.handlers.get(type);
    if (set) {
      for (const fn of set) {
        try { fn(payload); } catch (err) { console.error("[RoomClient handler]", type, err); }
      }
    }
  }

  async checkServerHealth() {
    const base = getMultiplayerHttpBase();
    if (!base) return { ok: false, reason: "not_configured" };
    try {
      const ctrl = new AbortController();
      const tid = setTimeout(() => ctrl.abort(), 6000);
      const res = await fetch(`${base}/`, { signal: ctrl.signal });
      clearTimeout(tid);
      if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
      const json = await res.json().catch(() => ({}));
      const hasMp = Array.isArray(json.features) && json.features.includes("multiplayer-do");
      return { ok: true, hasMp, base, info: json };
    } catch (err) {
      return { ok: false, reason: err && err.message ? err.message : "連線失敗", base };
    }
  }

  async createRoom(initialSettings = {}) {
    const base = getMultiplayerHttpBase();
    if (!base) throw new Error("尚未設定多人對戰伺服器網址");
    const res = await fetch(`${base}/api/rooms`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ settings: initialSettings }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.roomCode) {
      throw new Error(data.error || `建立房間失敗 (HTTP ${res.status})`);
    }
    return data;
  }

  async inspectRoom(roomCode) {
    const base = getMultiplayerHttpBase();
    if (!base) throw new Error("尚未設定多人對戰伺服器網址");
    const code = String(roomCode || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (code.length < 4) throw new Error("房間代碼格式不正確");
    const res = await fetch(`${base}/api/rooms/${encodeURIComponent(code)}`, {
      headers: { Accept: "application/json" },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `無法查詢房間 (HTTP ${res.status})`);
    return data;
  }

  connect({ roomCode, nickname, avatarId, spectator = false, pendingPlaylist = null }) {
    this.disconnect(false);
    this.manualLeave = false;
    this.reconnectAttempts = 0;
    this.pendingPlaylist = pendingPlaylist || null;
    const cleanCode = String(roomCode || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    const savedSession = roomStore.loadRoomSession(cleanCode);

    this.connectParams = {
      roomCode: cleanCode,
      nickname: String(nickname || "玩家").trim().slice(0, 16) || "玩家",
      avatarId: avatarId || "fox",
      spectator: Boolean(spectator),
      playerId: savedSession ? savedSession.playerId : "",
      reconnectToken: savedSession ? savedSession.reconnectToken : "",
    };

    roomStore.roomCode = cleanCode;
    this._openSocket();
  }

  _openSocket() {
    if (!this.connectParams) return;
    const p = this.connectParams;
    const wsUrl = getMultiplayerWsUrl(p.roomCode, {
      name: p.nickname,
      avatar: p.avatarId,
      spectator: p.spectator ? "1" : "0",
      pid: p.playerId,
      token: p.reconnectToken,
    });
    if (!wsUrl) {
      this._dispatch("error", { message: "尚未設定多人對戰伺服器網址" });
      return;
    }

    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.reconnectAttempts = 0;
      this.bestRttMs = Infinity;
      roomStore.connected = true;
      roomStore.reconnecting = false;
      roomStore.emit("connection");
      this._startPing();
      // Rapid 3-sample NTP calibration burst so every player locks onto minimum-RTT clock offset
      this._sendPing();
      this._clearCalibTimers();
      this.calibTimers.push(setTimeout(() => this._sendPing(), 350));
      this.calibTimers.push(setTimeout(() => this._sendPing(), 750));
      this._dispatch("connected", {});
    };

    ws.onmessage = ev => {
      if (this.ws !== ws) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (!msg || typeof msg.type !== "string") return;

      if (msg.type === "pong") {
        const now = Date.now();
        const rtt = Math.max(0, now - (msg.clientTime || now));
        roomStore.latencyMs = Math.round(rtt / 2);
        if (Number.isFinite(msg.serverTime)) {
          const sampleOffset = msg.serverTime - (now - rtt / 2);
          if (this.bestRttMs === Infinity) {
            this.bestRttMs = rtt;
            roomStore.clockOffsetMs = Math.round(sampleOffset);
          } else if (rtt <= this.bestRttMs + 20) {
            this.bestRttMs = Math.min(this.bestRttMs, rtt);
            roomStore.clockOffsetMs = Math.round(roomStore.clockOffsetMs * 0.4 + sampleOffset * 0.6);
          } else if (rtt <= this.bestRttMs + 80) {
            roomStore.clockOffsetMs = Math.round(roomStore.clockOffsetMs * 0.8 + sampleOffset * 0.2);
          }
          // Ignore high-jitter outlier pings so synchronized 3-2-1-GO stays razor-accurate
        }
        roomStore.emit("latency");
        return;
      }

      if (msg.type === "welcome") {
        roomStore.myPlayerId = msg.playerId;
        roomStore.reconnectToken = msg.reconnectToken;
        roomStore.roomCode = msg.roomCode;
        if (this.connectParams) {
          this.connectParams.playerId = msg.playerId;
          this.connectParams.reconnectToken = msg.reconnectToken;
        }
        roomStore.saveRoomSession(msg.roomCode, msg.playerId, msg.reconnectToken);
        if (Number.isFinite(msg.serverTime)) {
          roomStore.clockOffsetMs = Math.round(msg.serverTime - Date.now());
        }
        const activeCustomAvatar = roomStore.getActiveCustomAvatar();
        if (activeCustomAvatar) {
          this.setProfile({ customAvatar: activeCustomAvatar });
        }
        if (this.pendingPlaylist) {
          const pl = this.pendingPlaylist;
          this.pendingPlaylist = null;
          this.setCustomPlaylist(pl, true);
        }
      }

      this._dispatch(msg.type, msg);
    };

    ws.onclose = ev => {
      if (this.ws !== ws) return;
      this.ws = null;
      this._stopPing();
      roomStore.connected = false;

      // Custom permanent close codes (4001=kicked, 4002=room_full, 4003=invalid_room)
      if (this.manualLeave || (ev && ev.code >= 4000 && ev.code < 4100)) {
        roomStore.reconnecting = false;
        roomStore.emit("connection");
        this._dispatch("closed", { code: ev.code, reason: ev.reason || "" });
        return;
      }

      if (this.reconnectAttempts < 5) {
        this.reconnectAttempts++;
        roomStore.reconnecting = true;
        roomStore.emit("connection");
        const delay = Math.min(8000, 900 * Math.pow(1.6, this.reconnectAttempts - 1));
        this.reconnectTimer = setTimeout(() => this._openSocket(), delay);
      } else {
        roomStore.reconnecting = false;
        roomStore.emit("connection");
        this._dispatch("closed", { code: 1006, reason: "與房間連線中斷" });
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };
  }

  _startPing() {
    this._stopPing();
    this.pingTimer = setInterval(() => this._sendPing(), 12000);
  }

  _clearCalibTimers() {
    for (const t of this.calibTimers) clearTimeout(t);
    this.calibTimers = [];
  }

  _stopPing() {
    this._clearCalibTimers();
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  _sendPing() {
    this.send("ping", { clientTime: Date.now() });
  }

  send(type, payload = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify({ type, ...payload }));
      return true;
    } catch (_) {
      return false;
    }
  }

  disconnect(clearSession = true) {
    this.manualLeave = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._stopPing();
    if (clearSession && roomStore.roomCode) {
      roomStore.clearRoomSession(roomStore.roomCode);
    }
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: "leave" }));
        }
        this.ws.close(1000, "client leave");
      } catch (_) {}
      this.ws = null;
    }
    this.connectParams = null;
    this.pendingPlaylist = null;
    roomStore.connected = false;
    roomStore.reconnecting = false;
  }

  // ---- Typed Action Helpers ----
  updateSettings(settings) { return this.send("update_settings", { settings }); }
  setCustomPlaylist(playlist, switchMode = true) { return this.send("set_custom_playlist", { playlist, switchMode }); }
  setProfile(profile) { return this.send("set_profile", profile); }
  setReady(ready) { return this.send("set_ready", { ready: Boolean(ready) }); }
  setSpectator(spectator) { return this.send("set_spectator", { spectator: Boolean(spectator) }); }
  startMatch() { return this.send("start_match"); }
  sendClientReady(roundIndex) { return this.send("client_ready", { roundIndex }); }
  submitAnswer(roundIndex, choiceId) { return this.send("submit_answer", { roundIndex, choiceId }); }
  sendBuzz(roundIndex) { return this.send("buzz", { roundIndex }); }
  requestHint(roundIndex, hintType) { return this.send("use_hint", { roundIndex, hintType }); }
  reportYtError(roundIndex, ytIdx, code) { return this.send("yt_error", { roundIndex, ytIdx, code }); }
  nextRound() { return this.send("next_round"); }
  returnToLobby() { return this.send("return_to_lobby"); }
  sendChat(text) { return this.send("chat", { text }); }
  sendReaction(reactionId) { return this.send("reaction", { reactionId }); }
  kickPlayer(targetId) { return this.send("kick_player", { targetId }); }
  transferHost(targetId) { return this.send("transfer_host", { targetId }); }
}

export const roomClient = new RoomClient();
