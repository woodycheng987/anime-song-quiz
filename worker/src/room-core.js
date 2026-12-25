/**
 * QuizRoomCore — Authoritative Multiplayer Room State Machine
 *
 * Pure ES Module compatible with both Cloudflare Durable Objects (SQLite +
 * WebSocket Hibernation API + Alarm) and Node.js unit test / local dev harness.
 *
 * Security & Fairness Guarantees:
 * - Correct answers and track metadata are NEVER sent to clients until REVEAL.
 * - AnimeThemes media URLs are mapped to opaque per-room tokens (/m/:room/:token).
 * - All critical state is persisted synchronously in SQLite before broadcasting.
 */

import {
  MAX_PLAYERS,
  PREPARE_TIMEOUT_MS,
  BUZZ_LOCK_MS,
  HOST_DISCONNECT_GRACE_MS,
  ROOM_IDLE_TTL_MS,
  EMPTY_ROOM_TTL_MS,
  VALID_REACTIONS,
  CHOICES_BY_DIFF,
  createDefaultSettings,
  sanitizeNickname,
  sanitizeAvatar,
  sanitizeCustomAvatar,
  sanitizeChatText,
  sanitizeSettings,
  sanitizeCustomPlaylist,
  isClimaxRound,
  calcSpeedScoreBreakdown,
  calcBuzzerScoreBreakdown,
  calcBuzzerScore,
  sortStandings,
  computeAwards,
  secureRandomToken,
  timingSafeStringEqual,
} from "./protocol.js";
import { fetchMatchDeck, buildCustomYtDeck } from "./quiz-fetcher.js";

export class QuizRoomCore {
  constructor(ctx, env, deps = {}) {
    this.ctx = ctx;
    this.env = env || {};
    this.now = deps.now || (() => Date.now());
    this.fetchDeck = deps.fetchDeck || ((settings) => fetchMatchDeck(settings, fetch, this.env));
    this.createWebSocketPair = deps.createWebSocketPair || (() => new WebSocketPair());
    this.state = null;
    this._customPlaylistCache = undefined;
    this.chatCooldown = new Map();
    this.reactionCooldown = new Map();
    this.loadingMatch = false;
  }

  initSchema() {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS media_tokens (
        token TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
  }

  _loadState() {
    if (this.state) return this.state;
    const rows = this.ctx.storage.sql.exec("SELECT value FROM room_kv WHERE key = ?", "state").toArray();
    if (rows.length && rows[0] && rows[0].value) {
      try {
        this.state = JSON.parse(rows[0].value);
        return this.state;
      } catch (_) {}
    }
    return null;
  }

  _saveState() {
    if (!this.state) return;
    this.state.lastActivityAt = this.now();
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO room_kv (key, value) VALUES (?, ?)",
      "state",
      JSON.stringify(this.state)
    );
  }

  _loadCustomPlaylist() {
    if (this._customPlaylistCache !== undefined) return this._customPlaylistCache;
    const rows = this.ctx.storage.sql.exec("SELECT value FROM room_kv WHERE key = ?", "custom_playlist").toArray();
    if (rows.length && rows[0] && rows[0].value) {
      try {
        this._customPlaylistCache = JSON.parse(rows[0].value);
        return this._customPlaylistCache;
      } catch (_) {}
    }
    const legacy = this.state && this.state.customPlaylist ? this.state.customPlaylist : null;
    this._customPlaylistCache = legacy;
    return legacy;
  }

  _saveCustomPlaylist(clean) {
    this._customPlaylistCache = clean;
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO room_kv (key, value) VALUES (?, ?)",
      "custom_playlist",
      JSON.stringify(clean)
    );
  }

  _storeMediaTokens(questions) {
    const expiresAt = this.now() + 2 * 60 * 60 * 1000;
    for (const q of questions) {
      if (q && q.mediaToken && q.mediaUrl) {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO media_tokens (token, url, expires_at) VALUES (?, ?, ?)",
          q.mediaToken,
          q.mediaUrl,
          expiresAt
        );
      }
    }
  }

  resolveMediaToken(token) {
    if (!token || typeof token !== "string") return null;
    const rows = this.ctx.storage.sql.exec(
      "SELECT url, expires_at FROM media_tokens WHERE token = ?",
      token
    ).toArray();
    if (!rows.length) return null;
    if (rows[0].expires_at < this.now()) return null;
    return rows[0].url;
  }

  initRoom(roomCode, initialSettings = {}) {
    const existing = this._loadState();
    if (existing && existing.initialized) {
      return { ok: true, alreadyExists: true, roomCode: existing.roomCode };
    }
    const now = this.now();
    this.state = {
      initialized: true,
      roomCode,
      createdAt: now,
      lastActivityAt: now,
      phase: "LOBBY", // LOBBY | PREPARING | PLAYING | BUZZING | REVEAL | PODIUM
      hostId: null,
      hostDisconnectedAt: null,
      settings: sanitizeSettings(initialSettings, createDefaultSettings()),
      customPlaylistSummary: null,
      players: [],
      deck: [],
      vocaSpares: [],
      roundIndex: -1,
      round: null,
      roundRecaps: [],
      lastPodium: null,
      chatHistory: [],
    };
    this._customPlaylistCache = null;
    this._saveState();
    this._scheduleNextAlarm();
    return { ok: true, roomCode };
  }

  getSummary() {
    const s = this._loadState();
    if (!s || !s.initialized) {
      return { exists: false };
    }
    return {
      exists: true,
      roomCode: s.roomCode,
      phase: s.phase,
      playerCount: s.players.filter(p => p.connected).length,
      maxPlayers: MAX_PLAYERS,
      mode: s.settings.mode,
      rulePreset: s.settings.rulePreset,
    };
  }

  async handleWebSocketUpgrade(request) {
    const upgradeHeader = request.headers.get("Upgrade") || "";
    if (upgradeHeader.toLowerCase() !== "websocket") {
      return new Response("Expected Upgrade: websocket", { status: 426 });
    }

    const s = this._loadState();
    if (!s || !s.initialized) {
      return new Response(JSON.stringify({ error: "房間不存在或已關閉" }), {
        status: 404,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }

    const url = new URL(request.url);
    const nickname = sanitizeNickname(url.searchParams.get("name"));
    const avatarId = sanitizeAvatar(url.searchParams.get("avatar"));
    const wantsSpectator = url.searchParams.get("spectator") === "1";
    const reqPid = (url.searchParams.get("pid") || "").trim();
    const reqToken = (url.searchParams.get("token") || "").trim();

    let player = null;
    if (reqPid && reqToken) {
      const candidate = s.players.find(p => p.id === reqPid);
      if (candidate && timingSafeStringEqual(candidate.reconnectToken, reqToken)) {
        player = candidate;
        player.nickname = nickname;
        player.avatarId = avatarId;
        player.connected = true;
        player.disconnectedAt = null;
        if (player.id === s.hostId) s.hostDisconnectedAt = null;
        // Close any old socket bound to this playerId
        for (const oldWs of this.ctx.getWebSockets(player.id)) {
          try { oldWs.close(4009, "reconnected elsewhere"); } catch (_) {}
        }
      }
    }

    if (!player) {
      if (s.players.length >= MAX_PLAYERS) {
        // Evict long-disconnected players if room is full
        const evictIdx = s.players.findIndex(p => !p.connected);
        if (evictIdx !== -1 && s.phase === "LOBBY") {
          s.players.splice(evictIdx, 1);
        } else {
          return new Response(JSON.stringify({ error: "房間人數已滿（上限 12 人）" }), {
            status: 409,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          });
        }
      }

      const playerId = "p_" + secureRandomToken(10);
      const reconnectToken = secureRandomToken(24);
      const joinedMidMatch = s.phase !== "LOBBY" && s.phase !== "PODIUM";
      player = {
        id: playerId,
        reconnectToken,
        nickname,
        avatarId,
        customAvatar: null,
        spectator: wantsSpectator || joinedMidMatch,
        ready: false,
        connected: true,
        disconnectedAt: null,
        joinedAt: this.now(),
        score: 0,
        streak: 0,
        maxStreak: 0,
        correctCount: 0,
        firstCorrectCount: 0,
        totalAnswerMs: 0,
        soloCorrectCount: 0,
        lastDelta: 0,
        lastAnswerMs: null,
      };
      s.players.push(player);
      if (!s.hostId || !s.players.some(p => p.id === s.hostId && p.connected)) {
        s.hostId = player.id;
        s.hostDisconnectedAt = null;
      }
      this._appendSystemChat(`${player.nickname} 加入了房間${player.spectator ? "（觀戰席）" : ""}`);
    } else {
      this._appendSystemChat(`${player.nickname} 重新連線回房間`);
    }

    const pair = this.createWebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [player.id]);
    server.serializeAttachment({ playerId: player.id });

    this._saveState();
    this._scheduleNextAlarm();

    // Send welcome & full sync snapshot to this player
    this._sendTo(server, {
      type: "welcome",
      roomCode: s.roomCode,
      playerId: player.id,
      reconnectToken: player.reconnectToken,
      serverTime: this.now(),
    });
    this._sendTo(server, {
      type: "chat_history",
      messages: s.chatHistory.slice(-40),
    });

    // Broadcast updated room state to everyone
    this._broadcastRoomState();

    // Sync active match state if reconnecting or joining mid-game
    this._sendMidGameSync(server, player.id);

    return new Response(null, { status: 101, webSocket: client });
  }

  _sendMidGameSync(ws, playerId) {
    const s = this.state;
    if (!s) return;
    if (s.phase === "PODIUM" && s.lastPodium) {
      this._sendTo(ws, { type: "match_finished", ...s.lastPodium });
      return;
    }
    if (!s.round || s.roundIndex < 0) return;

    const q = s.deck[s.roundIndex];
    if (!q) return;

    if (s.phase === "PREPARING" || s.phase === "PLAYING" || s.phase === "BUZZING") {
      this._sendTo(ws, this._buildRoundPreparePayload(s.roundIndex, q));
      if (s.phase === "PLAYING" || s.phase === "BUZZING") {
        this._sendTo(ws, {
          type: "round_start",
          roundIndex: s.roundIndex,
          serverStartTime: s.round.startedAt,
          endsAt: s.round.endsAt,
          totalMs: s.settings.answerSeconds * 1000,
          resync: true,
        });
        // Resend any auto hints already revealed
        for (const h of (s.round.autoHintsSent || [])) {
          this._sendTo(ws, { type: "auto_hint", roundIndex: s.roundIndex, ...h });
        }
        // Resend personal hints for this player
        const pHints = (s.round.usedHintsByPlayer && s.round.usedHintsByPlayer[playerId]) || [];
        for (const ht of pHints) {
          this._sendTo(ws, {
            type: "personal_hint",
            roundIndex: s.roundIndex,
            hintType: ht,
            value: this._getHintValue(q, ht),
            hintsUsedCount: pHints.length,
          });
        }
        // Resend lock if already answered
        const prevAns = s.round.answers && s.round.answers[playerId];
        if (prevAns) {
          this._sendTo(ws, {
            type: "answer_locked",
            roundIndex: s.roundIndex,
            choiceId: prevAns.choiceId,
            elapsedMs: prevAns.elapsedMs,
          });
        }
        if (s.phase === "BUZZING" && s.round.activeBuzzer) {
          this._sendTo(ws, {
            type: "buzz_claimed",
            roundIndex: s.roundIndex,
            playerId: s.round.activeBuzzer.playerId,
            endsAt: s.round.activeBuzzer.endsAt,
            pausedRemainingMs: s.round.pausedRemainingMs,
          });
        }
      }
    } else if (s.phase === "REVEAL" && s.round.lastRevealPayload) {
      this._sendTo(ws, this._buildRoundPreparePayload(s.roundIndex, q));
      this._sendTo(ws, s.round.lastRevealPayload);
    }
  }

  async onMessage(ws, rawMessage) {
    const s = this._loadState();
    if (!s || !s.initialized) return;

    const att = ws.deserializeAttachment ? ws.deserializeAttachment() : null;
    const playerId = att && att.playerId;
    if (!playerId) return;

    let msg;
    try {
      msg = JSON.parse(typeof rawMessage === "string" ? rawMessage : new TextDecoder().decode(rawMessage));
    } catch (_) {
      return;
    }
    if (!msg || typeof msg.type !== "string") return;

    if (msg.type === "ping") {
      this._sendTo(ws, {
        type: "pong",
        clientTime: msg.clientTime || this.now(),
        serverTime: this.now(),
      });
      return;
    }

    const player = s.players.find(p => p.id === playerId);
    if (!player) return;

    switch (msg.type) {
      case "leave":
        this._handlePlayerLeave(playerId, true);
        try { ws.close(1000, "left"); } catch (_) {}
        return;

      case "update_settings":
        if (s.hostId !== playerId || s.phase !== "LOBBY") return;
        s.settings = sanitizeSettings(msg.settings, s.settings);
        this._saveState();
        this._broadcastRoomState();
        return;

      case "set_custom_playlist":
        if (s.hostId !== playerId || s.phase !== "LOBBY") return;
        {
          const clean = sanitizeCustomPlaylist(msg.playlist);
          if (!clean) {
            this._sendTo(ws, { type: "error", message: "歌單格式無效或沒有可用曲目" });
            return;
          }
          this._saveCustomPlaylist(clean);
          s.customPlaylistSummary = { title: clean.title, trackCount: clean.tracks.length };
          delete s.customPlaylist;
          if (msg.switchMode !== false) {
            s.settings = sanitizeSettings({ mode: "yt_playlist" }, s.settings);
          }
          this._appendSystemChat(`📺 房主已載入 YouTube 歌單「${clean.title}」（共 ${clean.tracks.length} 首）`);
          this._saveState();
          this._broadcastRoomState();
        }
        return;

      case "set_ready":
        if (s.phase !== "LOBBY" || player.spectator) return;
        player.ready = Boolean(msg.ready);
        this._saveState();
        this._broadcastRoomState();
        return;

      case "set_spectator":
        if (s.phase !== "LOBBY") return;
        player.spectator = Boolean(msg.spectator);
        if (player.spectator) player.ready = false;
        this._saveState();
        this._broadcastRoomState();
        return;

      case "set_profile":
        {
          let changed = false;
          if (msg.customAvatar !== undefined) {
            player.customAvatar = msg.customAvatar ? sanitizeCustomAvatar(msg.customAvatar) : null;
            changed = true;
          }
          if (msg.avatarId !== undefined) {
            player.avatarId = sanitizeAvatar(msg.avatarId);
            changed = true;
          }
          if (msg.nickname !== undefined && (s.phase === "LOBBY" || s.phase === "PODIUM")) {
            player.nickname = sanitizeNickname(msg.nickname);
            changed = true;
          }
          if (changed) {
            this._saveState();
            this._broadcastRoomState();
          }
        }
        return;

      case "kick_player":
        if (s.hostId !== playerId || !msg.targetId || msg.targetId === playerId) return;
        this._kickPlayer(msg.targetId);
        return;

      case "transfer_host":
        if (s.hostId !== playerId || !msg.targetId || msg.targetId === playerId) return;
        this._transferHost(msg.targetId);
        return;

      case "chat":
        this._handleChat(player, msg.text);
        return;

      case "reaction":
        this._handleReaction(player, msg.reactionId);
        return;

      case "start_match":
        if (s.hostId !== playerId) return;
        if (s.phase !== "LOBBY" && s.phase !== "PODIUM") return;
        await this._startMatch(ws);
        return;

      case "client_ready":
        this._handleClientReady(playerId, msg.roundIndex);
        return;

      case "submit_answer":
        this._handleSubmitAnswer(ws, player, msg.roundIndex, String(msg.choiceId || ""));
        return;

      case "buzz":
        this._handleBuzz(player, msg.roundIndex);
        return;

      case "use_hint":
        this._handleUseHint(ws, player, msg.roundIndex, msg.hintType);
        return;

      case "yt_error":
        this._handleYtError(player, msg.roundIndex, Number(msg.ytIdx), Number(msg.code));
        return;

      case "next_round":
        if (s.hostId !== playerId || s.phase !== "REVEAL") return;
        this._advanceAfterReveal();
        return;

      case "return_to_lobby":
        if (s.hostId !== playerId) return;
        if (s.phase !== "PODIUM" && s.phase !== "REVEAL" && s.phase !== "PLAYING") return;
        this._returnToLobby();
        return;
    }
  }

  onClose(ws) {
    const s = this._loadState();
    if (!s || !s.initialized) return;
    const att = ws.deserializeAttachment ? ws.deserializeAttachment() : null;
    const playerId = att && att.playerId;
    if (!playerId) return;
    // Only mark disconnected if no other active socket exists for this player
    const others = this.ctx.getWebSockets(playerId).filter(sock => sock !== ws);
    if (others.length > 0) return;
    this._handlePlayerLeave(playerId, false);
  }

  _handlePlayerLeave(playerId, explicitLeave) {
    const s = this.state;
    const idx = s.players.findIndex(p => p.id === playerId);
    if (idx === -1) return;
    const player = s.players[idx];

    if (explicitLeave && (s.phase === "LOBBY" || s.phase === "PODIUM")) {
      s.players.splice(idx, 1);
      this._appendSystemChat(`${player.nickname} 離開了房間`);
    } else {
      player.connected = false;
      player.disconnectedAt = this.now();
      this._appendSystemChat(`${player.nickname} 暫時斷線`);
    }

    if (s.hostId === playerId) {
      if (explicitLeave) {
        const nextHost = s.players.find(p => p.connected);
        s.hostId = nextHost ? nextHost.id : null;
        s.hostDisconnectedAt = null;
        if (nextHost) this._appendSystemChat(`👑 房主權限已移交給 ${nextHost.nickname}`);
      } else {
        s.hostDisconnectedAt = this.now();
      }
    }

    this._saveState();
    this._broadcastRoomState();

    // Check if disconnect unblocks Ready Barrier or all-answered reveal
    this._checkAutoAdvanceAfterStateChange();
    this._scheduleNextAlarm();
  }

  _kickPlayer(targetId) {
    const s = this.state;
    const idx = s.players.findIndex(p => p.id === targetId);
    if (idx === -1) return;
    const target = s.players[idx];
    for (const sock of this.ctx.getWebSockets(targetId)) {
      this._sendTo(sock, { type: "kicked", reason: "你已被房主移出房間" });
      try { sock.close(4001, "kicked"); } catch (_) {}
    }
    s.players.splice(idx, 1);
    this._appendSystemChat(`${target.nickname} 已被房主移出房間`);
    this._saveState();
    this._broadcastRoomState();
    this._checkAutoAdvanceAfterStateChange();
  }

  _transferHost(targetId) {
    const s = this.state;
    const target = s.players.find(p => p.id === targetId && p.connected);
    if (!target) return;
    s.hostId = target.id;
    s.hostDisconnectedAt = null;
    this._appendSystemChat(`👑 ${target.nickname} 成為新房主`);
    this._saveState();
    this._broadcastRoomState();
  }

  _handleChat(player, rawText) {
    const text = sanitizeChatText(rawText);
    if (!text) return;
    const now = this.now();
    const last = this.chatCooldown.get(player.id) || 0;
    if (now - last < 450) return;
    this.chatCooldown.set(player.id, now);

    const msg = {
      id: "c_" + secureRandomToken(8),
      kind: "player",
      playerId: player.id,
      nickname: player.nickname,
      avatarId: player.avatarId,
      text,
      ts: now,
    };
    this.state.chatHistory.push(msg);
    if (this.state.chatHistory.length > 60) this.state.chatHistory.shift();
    this._saveState();
    this._broadcast({ type: "chat_message", message: msg });
  }

  _appendSystemChat(text) {
    if (!this.state) return;
    const msg = {
      id: "s_" + secureRandomToken(8),
      kind: "system",
      text,
      ts: this.now(),
    };
    this.state.chatHistory.push(msg);
    if (this.state.chatHistory.length > 60) this.state.chatHistory.shift();
    this._broadcast({ type: "chat_message", message: msg });
  }

  _handleReaction(player, reactionId) {
    if (!VALID_REACTIONS.has(reactionId)) return;
    const now = this.now();
    const last = this.reactionCooldown.get(player.id) || 0;
    if (now - last < 500) return;
    this.reactionCooldown.set(player.id, now);
    this._broadcast({
      type: "reaction",
      playerId: player.id,
      nickname: player.nickname,
      avatarId: player.avatarId,
      customAvatar: player.customAvatar || null,
      reactionId,
    });
  }

  async _startMatch(hostWs) {
    const s = this.state;
    if (this.loadingMatch) return;
    const activePlayers = s.players.filter(p => p.connected && !p.spectator);
    if (activePlayers.length === 0) {
      this._sendTo(hostWs, { type: "error", message: "至少需要 1 位非觀戰玩家才能開始遊戲" });
      return;
    }

    this.loadingMatch = true;
    this._broadcast({
      type: "match_loading",
      message: s.settings.mode === "yt_playlist"
        ? "正在從自訂 YouTube 歌單隨機組題…"
        : "正在從曲庫即時抽取本局題目…",
    });

    try {
      let deck;
      let vocaSpares;
      if (s.settings.mode === "yt_playlist") {
        const minNeed = CHOICES_BY_DIFF[s.settings.difficulty] || 4;
        const customPlaylist = this._loadCustomPlaylist();
        if (!customPlaylist || !Array.isArray(customPlaylist.tracks) || customPlaylist.tracks.length < minNeed) {
          this._broadcast({
            type: "match_load_failed",
            message: `請房主先載入 YouTube 歌單（此難度至少需要 ${minNeed} 首有效曲目）。`,
          });
          return;
        }
        const built = buildCustomYtDeck(customPlaylist, s.settings);
        deck = built.deck;
        vocaSpares = built.vocaSpares;
      } else {
        const fetched = await this.fetchDeck(s.settings);
        deck = fetched.deck;
        vocaSpares = fetched.vocaSpares;
      }
      if (!deck || deck.length === 0) {
        this._broadcast({ type: "match_load_failed", message: "目前年份／篩選條件找不到可用題目，請放寬條件後再試。" });
        return;
      }

      // Reset players for fresh match
      for (const p of s.players) {
        p.score = 0;
        p.streak = 0;
        p.maxStreak = 0;
        p.correctCount = 0;
        p.firstCorrectCount = 0;
        p.totalAnswerMs = 0;
        p.soloCorrectCount = 0;
        p.lastDelta = 0;
        p.lastAnswerMs = null;
        p.ready = false;
      }

      s.deck = deck;
      s.vocaSpares = vocaSpares || [];
      s.roundRecaps = [];
      s.lastPodium = null;
      this._storeMediaTokens([...deck, ...(vocaSpares || [])]);

      this._startRoundPrepare(0);
    } catch (err) {
      this._broadcast({
        type: "match_load_failed",
        message: `抽題失敗：${err && err.message ? err.message : String(err)}`,
      });
    } finally {
      this.loadingMatch = false;
    }
  }

  _getConnectedActivePlayers() {
    return (this.state ? this.state.players : []).filter(p => p.connected && !p.spectator);
  }

  _buildRoundPreparePayload(roundIndex, q) {
    const s = this.state;
    return {
      type: "round_prepare",
      roundIndex,
      totalRounds: s.deck.length,
      mode: q.mode,
      choices: q.choices,
      mediaToken: q.mediaToken || null,
      videoNc: Boolean(q.videoNc),
      startRatio: q.startRatio || 0.4,
      ytIds: q.ytIds || [],
      ytIdx: q.ytIdx || 0,
      hasYear: Boolean(q.year),
      playMode: s.settings.videoPlayMode,
      audioMode: s.settings.videoAudioMode,
      startPoint: q.mode === "vocaloid"
        ? s.settings.vocaStartPoint
        : (q.mode === "yt_playlist" ? s.settings.ytStartPoint : s.settings.audioStartPoint),
      ytRandomStartSec: q.ytRandomStartSec || 0,
      answerSeconds: s.settings.answerSeconds,
      rulePreset: s.settings.rulePreset,
      hintsMode: s.settings.hintsMode,
      isClimax: isClimaxRound(roundIndex, s.deck.length),
      prepareDeadlineAt: s.round ? s.round.prepareDeadlineAt : this.now() + PREPARE_TIMEOUT_MS,
      readyIds: s.round ? s.round.readyIds : [],
      expectedReadyCount: this._getConnectedActivePlayers().length,
    };
  }

  _startRoundPrepare(roundIndex) {
    const s = this.state;
    if (roundIndex >= s.deck.length) {
      this._finishMatch();
      return;
    }
    const now = this.now();
    const q = s.deck[roundIndex];
    s.phase = "PREPARING";
    s.roundIndex = roundIndex;
    s.round = {
      prepareDeadlineAt: now + PREPARE_TIMEOUT_MS,
      startedAt: null,
      endsAt: null,
      pausedRemainingMs: null,
      activeBuzzer: null,
      buzzLockedOut: [],
      readyIds: [],
      answers: {},
      usedHintsByPlayer: {},
      autoHintsSent: [],
      hintSchedule: [],
      ytErrors: {},
      revealEndsAt: null,
      lastRevealPayload: null,
    };

    for (const p of s.players) {
      p.lastDelta = 0;
      p.lastAnswerMs = null;
    }

    this._saveState();
    this._scheduleNextAlarm();
    this._broadcastRoomState();
    this._broadcast(this._buildRoundPreparePayload(roundIndex, q));

    // Tell clients to prefetch next round's tokenized media quietly
    const nextQ = s.deck[roundIndex + 1];
    if (nextQ && nextQ.mediaToken) {
      this._broadcast({
        type: "round_prefetch",
        roundIndex: roundIndex + 1,
        mode: nextQ.mode,
        mediaToken: nextQ.mediaToken,
      });
    }
  }

  _handleClientReady(playerId, roundIndex) {
    const s = this.state;
    if (s.phase !== "PREPARING" || !s.round || roundIndex !== s.roundIndex) return;
    if (!s.round.readyIds.includes(playerId)) {
      s.round.readyIds.push(playerId);
      this._saveState();
      const active = this._getConnectedActivePlayers();
      this._broadcast({
        type: "ready_progress",
        roundIndex: s.roundIndex,
        readyIds: s.round.readyIds,
        expectedReadyCount: active.length,
      });
      if (active.length > 0 && active.every(p => s.round.readyIds.includes(p.id))) {
        this._startRoundPlaying();
      }
    }
  }

  _startRoundPlaying() {
    const s = this.state;
    if (!s.round || s.phase !== "PREPARING") return;
    const now = this.now();
    const totalMs = s.settings.answerSeconds * 1000;
    s.phase = "PLAYING";
    s.round.startedAt = now;
    s.round.endsAt = now + totalMs;

    // Schedule auto progressive hints at 50% and 25% remaining
    const q = s.deck[s.roundIndex];
    s.round.hintSchedule = [];
    if (s.settings.hintsMode === "auto" && q) {
      const firstType = q.year ? "year" : "song";
      const secondType = q.year ? "artist" : "artist";
      s.round.hintSchedule.push({ at: now + Math.round(totalMs * 0.5), hintType: firstType, sent: false });
      s.round.hintSchedule.push({ at: now + Math.round(totalMs * 0.75), hintType: secondType, sent: false });
    }

    this._saveState();
    this._scheduleNextAlarm();
    this._broadcastRoomState();
    this._broadcast({
      type: "round_start",
      roundIndex: s.roundIndex,
      serverStartTime: now,
      endsAt: s.round.endsAt,
      totalMs,
    });
  }

  _getHintValue(q, hintType) {
    if (!q) return "（無資料）";
    if (hintType === "year") return q.year ? String(q.year) : "（無年份）";
    if (hintType === "song") return q.songTitle || "（無資料）";
    if (hintType === "artist") return q.artists || "（無資料）";
    return "（無資料）";
  }

  _handleUseHint(ws, player, roundIndex, hintType) {
    const s = this.state;
    if (s.settings.hintsMode !== "penalty") return;
    if ((s.phase !== "PLAYING" && s.phase !== "BUZZING") || !s.round || roundIndex !== s.roundIndex) return;
    if (player.spectator) return;
    if (!["year", "song", "artist"].includes(hintType)) return;
    if (s.round.answers[player.id]) return;

    const q = s.deck[s.roundIndex];
    if (!q) return;
    if (!s.round.usedHintsByPlayer[player.id]) s.round.usedHintsByPlayer[player.id] = [];
    const list = s.round.usedHintsByPlayer[player.id];
    if (!list.includes(hintType)) {
      list.push(hintType);
      this._saveState();
    }
    this._sendTo(ws, {
      type: "personal_hint",
      roundIndex,
      hintType,
      value: this._getHintValue(q, hintType),
      hintsUsedCount: list.length,
    });
  }

  _handleBuzz(player, roundIndex) {
    const s = this.state;
    if (s.settings.rulePreset !== "buzzer") return;
    if (s.phase !== "PLAYING" || !s.round || roundIndex !== s.roundIndex) return;
    if (player.spectator) return;
    if (s.round.buzzLockedOut.includes(player.id)) return;

    const now = this.now();
    s.phase = "BUZZING";
    s.round.pausedRemainingMs = Math.max(1000, (s.round.endsAt || now) - now);
    s.round.activeBuzzer = {
      playerId: player.id,
      buzzedAt: now,
      endsAt: now + BUZZ_LOCK_MS,
    };

    this._saveState();
    this._scheduleNextAlarm();
    this._broadcastRoomState();
    this._broadcast({
      type: "buzz_claimed",
      roundIndex,
      playerId: player.id,
      nickname: player.nickname,
      avatarId: player.avatarId,
      customAvatar: player.customAvatar || null,
      endsAt: s.round.activeBuzzer.endsAt,
      pausedRemainingMs: s.round.pausedRemainingMs,
    });
  }

  _handleSubmitAnswer(ws, player, roundIndex, choiceId) {
    const s = this.state;
    if (!s.round || roundIndex !== s.roundIndex) return;
    if (player.spectator) return;

    const q = s.deck[s.roundIndex];
    if (!q || !q.choices.some(c => String(c.id) === choiceId)) return;

    const now = this.now();

    // ---- Buzzer Rule ----
    if (s.settings.rulePreset === "buzzer") {
      if (s.phase !== "BUZZING" || !s.round.activeBuzzer || s.round.activeBuzzer.playerId !== player.id) {
        return;
      }
      const correct = choiceId === String(q.correctId);
      const elapsedMs = Math.max(0, s.round.activeBuzzer.buzzedAt - (s.round.startedAt || now));
      const hintsUsed = (s.round.usedHintsByPlayer[player.id] || []).length;

      s.round.answers[player.id] = { choiceId, answeredAt: now, elapsedMs, correct };

      if (correct) {
        const activePlayers = s.players.filter(p => !p.spectator);
        const leaderScore = Math.max(0, ...activePlayers.map(p => p.score || 0));
        const climax = isClimaxRound(s.roundIndex, s.deck.length);
        player.streak++;
        if (player.streak > player.maxStreak) player.maxStreak = player.streak;
        const breakdown = calcBuzzerScoreBreakdown({
          correct: true,
          streakAfter: player.streak,
          hintsUsedCount: hintsUsed,
          leaderScore,
          playerScore: player.score || 0,
          roundIndex: s.roundIndex,
          isClimax: climax,
        });
        const delta = breakdown.total;
        player.score += delta;
        player.correctCount++;
        player.firstCorrectCount = (player.firstCorrectCount || 0) + 1;
        player.totalAnswerMs += elapsedMs;
        player.lastDelta = delta;
        player.lastAnswerMs = elapsedMs;
        s.round.buzzerWinnerId = player.id;
        s.round.buzzerBreakdown = breakdown;
        this._saveState();
        this._revealRound();
        return;
      }

      // Wrong buzzer pick -> penalty -50, lock out player, resume main timer
      this._releaseFailedBuzzer(player, "wrong");
      return;
    }

    // ---- Speed Race Rule ----
    if (s.phase !== "PLAYING") return;
    if (s.round.answers[player.id]) return;

    const elapsedMs = Math.max(0, now - (s.round.startedAt || now));
    const remainingMs = Math.max(0, (s.round.endsAt || now) - now);
    s.round.answers[player.id] = { choiceId, answeredAt: now, elapsedMs, remainingMs };

    this._saveState();
    this._sendTo(ws, { type: "answer_locked", roundIndex, choiceId, elapsedMs });

    const active = this._getConnectedActivePlayers();
    const answeredCount = active.filter(p => Boolean(s.round.answers[p.id])).length;
    this._broadcast({
      type: "player_answered",
      roundIndex,
      playerId: player.id,
      answeredCount,
      expectedCount: active.length,
    });

    if (active.length > 0 && answeredCount >= active.length) {
      this._revealRound();
    }
  }

  _releaseFailedBuzzer(player, reason) {
    const s = this.state;
    const now = this.now();
    const penalty = calcBuzzerScore({ correct: false });
    const actualDelta = Math.max(-player.score, penalty);
    player.score = Math.max(0, player.score + penalty);
    player.streak = 0;
    player.lastDelta = actualDelta;

    if (!s.round.buzzLockedOut.includes(player.id)) {
      s.round.buzzLockedOut.push(player.id);
    }
    s.round.activeBuzzer = null;

    const remainingEligible = this._getConnectedActivePlayers().filter(
      p => !s.round.buzzLockedOut.includes(p.id)
    );

    if (remainingEligible.length === 0 || (s.round.pausedRemainingMs || 0) <= 500) {
      this._saveState();
      this._revealRound();
      return;
    }

    s.phase = "PLAYING";
    s.round.endsAt = now + (s.round.pausedRemainingMs || 5000);
    s.round.pausedRemainingMs = null;

    // Shift unsent auto hints forward by buzz duration
    for (const hs of (s.round.hintSchedule || [])) {
      if (!hs.sent) hs.at += BUZZ_LOCK_MS;
    }

    this._saveState();
    this._scheduleNextAlarm();
    this._broadcastRoomState();
    this._broadcast({
      type: "buzz_released",
      roundIndex: s.roundIndex,
      playerId: player.id,
      nickname: player.nickname,
      reason,
      penalty: actualDelta,
      resumedEndsAt: s.round.endsAt,
      lockedOutIds: s.round.buzzLockedOut,
    });
  }

  _handleYtError(player, roundIndex, ytIdx, code) {
    const s = this.state;
    if (!s.round || roundIndex !== s.roundIndex) return;
    if (s.phase !== "PREPARING" && s.phase !== "PLAYING") return;
    const q = s.deck[s.roundIndex];
    if (!q || (q.mode !== "vocaloid" && q.mode !== "yt_playlist")) return;
    if (ytIdx !== (q.ytIdx || 0)) return;
    if (code === 153) return; // client embed origin issue, do not vote skip room

    const key = String(ytIdx);
    if (!s.round.ytErrors[key]) s.round.ytErrors[key] = [];
    if (!s.round.ytErrors[key].includes(player.id)) {
      s.round.ytErrors[key].push(player.id);
    }

    const activeCount = Math.max(1, this._getConnectedActivePlayers().length);
    const threshold = Math.max(1, Math.ceil(activeCount / 2));
    if (s.round.ytErrors[key].length < threshold) {
      this._saveState();
      return;
    }

    // Majority reported embed failure on current ytIdx
    if (ytIdx + 1 < (q.ytIds || []).length) {
      q.ytIdx = ytIdx + 1;
      this._saveState();
      const elapsedSec = s.round.startedAt ? Math.max(0, (this.now() - s.round.startedAt) / 1000) : 0;
      this._broadcast({
        type: "yt_switch_fallback",
        roundIndex: s.roundIndex,
        ytIdx: q.ytIdx,
        elapsedSec,
      });
      return;
    }

    // All YouTube versions unplayable -> replace round with spare VOCALOID question
    if (s.vocaSpares && s.vocaSpares.length > 0) {
      const replacement = s.vocaSpares.shift();
      s.deck[s.roundIndex] = replacement;
      this._broadcast({
        type: "round_void",
        roundIndex: s.roundIndex,
        message: "此 VOCALOID 曲目禁止嵌入播放，已自動更換新題（不計分）！",
      });
      this._startRoundPrepare(s.roundIndex);
    } else {
      this._broadcast({
        type: "round_void",
        roundIndex: s.roundIndex,
        message: "此 VOCALOID 曲目禁止嵌入播放，自動跳至下一題。",
      });
      this._advanceAfterReveal();
    }
  }

  _revealRound() {
    const s = this.state;
    if (!s.round || s.phase === "REVEAL" || s.phase === "PODIUM") return;
    const q = s.deck[s.roundIndex];
    if (!q) return;

    const now = this.now();
    const totalMs = s.settings.answerSeconds * 1000;
    const activePlayers = s.players.filter(p => !p.spectator);
    const roundResults = {};
    const voteMap = {};
    for (const c of q.choices) voteMap[String(c.id)] = [];

    const correctPlayerIds = [];
    const climax = isClimaxRound(s.roundIndex, s.deck.length);
    let firstCorrectIds = [];
    let firstCorrectNickname = null;

    if (s.settings.rulePreset === "speed") {
      // Snapshot pre-round leader score so underdog catch-up is evaluated fairly before adding points
      const leaderScore = Math.max(0, ...activePlayers.map(p => p.score || 0));

      // Identify fastest correct player(s) for First-Blood bonus when >= 2 active players compete
      let minCorrectMs = Infinity;
      for (const p of activePlayers) {
        const ans = s.round.answers[p.id];
        if (ans && ans.choiceId === String(q.correctId)) {
          if (ans.elapsedMs < minCorrectMs) minCorrectMs = ans.elapsedMs;
        }
      }
      if (activePlayers.length >= 2 && Number.isFinite(minCorrectMs)) {
        for (const p of activePlayers) {
          const ans = s.round.answers[p.id];
          if (ans && ans.choiceId === String(q.correctId) && ans.elapsedMs === minCorrectMs) {
            firstCorrectIds.push(p.id);
            if (!firstCorrectNickname) firstCorrectNickname = p.nickname;
          }
        }
      }

      for (const p of activePlayers) {
        const ans = s.round.answers[p.id];
        const hintsUsed = (s.round.usedHintsByPlayer[p.id] || []).length;
        if (ans) {
          if (voteMap[ans.choiceId]) voteMap[ans.choiceId].push(p.id);
          const correct = ans.choiceId === String(q.correctId);
          if (correct) {
            const preScore = p.score || 0;
            const isFirstCorrect = firstCorrectIds.includes(p.id);
            p.streak++;
            if (p.streak > p.maxStreak) p.maxStreak = p.streak;
            if (isFirstCorrect) p.firstCorrectCount = (p.firstCorrectCount || 0) + 1;
            const breakdown = calcSpeedScoreBreakdown({
              correct: true,
              remainingMs: ans.remainingMs,
              totalMs,
              streakAfter: p.streak,
              hintsUsedCount: hintsUsed,
              isFirstCorrect,
              leaderScore,
              playerScore: preScore,
              roundIndex: s.roundIndex,
              isClimax: climax,
            });
            const delta = breakdown.total;
            p.score += delta;
            p.correctCount++;
            p.totalAnswerMs += ans.elapsedMs;
            p.lastDelta = delta;
            p.lastAnswerMs = ans.elapsedMs;
            correctPlayerIds.push(p.id);
            roundResults[p.id] = {
              correct: true,
              delta,
              elapsedMs: ans.elapsedMs,
              choiceId: ans.choiceId,
              isFirstCorrect,
              breakdown,
            };
          } else {
            p.streak = 0;
            p.lastDelta = 0;
            p.lastAnswerMs = ans.elapsedMs;
            roundResults[p.id] = { correct: false, delta: 0, elapsedMs: ans.elapsedMs, choiceId: ans.choiceId };
          }
        } else {
          p.streak = 0;
          p.lastDelta = 0;
          p.lastAnswerMs = null;
          roundResults[p.id] = { correct: false, delta: 0, elapsedMs: null, choiceId: null };
        }
      }
    } else {
      // Buzzer rule: scores were already applied during buzz resolution
      for (const p of activePlayers) {
        const ans = s.round.answers[p.id];
        if (ans && voteMap[ans.choiceId]) voteMap[ans.choiceId].push(p.id);
        const isWinner = s.round.buzzerWinnerId === p.id;
        if (isWinner) {
          correctPlayerIds.push(p.id);
          firstCorrectIds = [p.id];
          firstCorrectNickname = p.nickname;
          roundResults[p.id] = {
            correct: true,
            delta: p.lastDelta,
            elapsedMs: p.lastAnswerMs,
            choiceId: ans ? ans.choiceId : String(q.correctId),
            isFirstCorrect: true,
            breakdown: s.round.buzzerBreakdown || null,
          };
        } else {
          if (!ans) p.streak = 0;
          roundResults[p.id] = {
            correct: false,
            delta: p.lastDelta || 0,
            elapsedMs: ans ? ans.elapsedMs : null,
            choiceId: ans ? ans.choiceId : null,
          };
        }
      }
    }

    if (activePlayers.length >= 2 && correctPlayerIds.length === 1) {
      const lone = s.players.find(p => p.id === correctPlayerIds[0]);
      if (lone) lone.soloCorrectCount = (lone.soloCorrectCount || 0) + 1;
    }

    s.roundRecaps.push({
      roundIndex: s.roundIndex,
      mode: q.mode,
      animeDisplay: q.animeDisplay,
      animeRomaji: q.animeRomaji,
      year: q.year,
      type: q.type,
      songTitle: q.songTitle,
      artists: q.artists,
      vocadbUrl: q.vocadbUrl || null,
      ytId: (q.ytIds && q.ytIds[q.ytIdx || 0]) || null,
      correctCount: correctPlayerIds.length,
      playerCount: activePlayers.length,
    });

    s.phase = "REVEAL";
    const isLastRound = s.roundIndex + 1 >= s.deck.length;
    const revealMs = (s.settings.revealSeconds || 0) * 1000;
    s.round.revealEndsAt = revealMs > 0 ? (now + revealMs) : null;

    const revealPayload = {
      type: "round_reveal",
      roundIndex: s.roundIndex,
      correctId: String(q.correctId),
      answer: {
        animeDisplay: q.animeDisplay,
        animeRomaji: q.animeRomaji,
        year: q.year,
        type: q.type,
        songTitle: q.songTitle,
        artists: q.artists,
        cover: q.cover,
        vocadbUrl: q.vocadbUrl || null,
        ytIds: q.ytIds || [],
        ytIdx: q.ytIdx || 0,
      },
      voteMap,
      roundResults,
      firstCorrectIds,
      firstCorrectNickname,
      isClimax: climax,
      revealEndsAt: s.round.revealEndsAt,
      isLastRound,
    };
    s.round.lastRevealPayload = revealPayload;

    this._saveState();
    this._scheduleNextAlarm();
    this._broadcastRoomState();
    this._broadcast(revealPayload);
  }

  _advanceAfterReveal() {
    const s = this.state;
    if (s.roundIndex + 1 >= s.deck.length) {
      this._finishMatch();
    } else {
      this._startRoundPrepare(s.roundIndex + 1);
    }
  }

  _finishMatch() {
    const s = this.state;
    s.phase = "PODIUM";
    const standings = sortStandings(s.players).map(p => this._publicPlayer(p));
    const awards = computeAwards(s.players, s.roundRecaps);
    const podium = {
      standings,
      awards,
      playlist: s.roundRecaps,
      settings: s.settings,
    };
    s.lastPodium = podium;
    this._saveState();
    this._scheduleNextAlarm();
    this._broadcastRoomState();
    this._broadcast({ type: "match_finished", ...podium });
  }

  _returnToLobby() {
    const s = this.state;
    s.phase = "LOBBY";
    s.roundIndex = -1;
    s.round = null;
    s.deck = [];
    s.vocaSpares = [];
    // Prune disconnected players when returning to lobby
    s.players = s.players.filter(p => p.connected);
    for (const p of s.players) {
      p.ready = false;
      p.score = 0;
      p.streak = 0;
      p.lastDelta = 0;
    }
    if (!s.players.some(p => p.id === s.hostId)) {
      s.hostId = s.players.length ? s.players[0].id : null;
    }
    this._saveState();
    this._scheduleNextAlarm();
    this._broadcastRoomState();
  }

  _checkAutoAdvanceAfterStateChange() {
    const s = this.state;
    if (!s || !s.round) return;
    const active = this._getConnectedActivePlayers();
    if (active.length === 0) return;

    if (s.phase === "PREPARING") {
      if (active.every(p => s.round.readyIds.includes(p.id))) {
        this._startRoundPlaying();
      }
    } else if (s.phase === "PLAYING" && s.settings.rulePreset === "speed") {
      if (active.every(p => Boolean(s.round.answers[p.id]))) {
        this._revealRound();
      }
    } else if (s.phase === "BUZZING" && s.round.activeBuzzer) {
      const buzzer = s.players.find(p => p.id === s.round.activeBuzzer.playerId);
      if (!buzzer || !buzzer.connected) {
        if (buzzer) this._releaseFailedBuzzer(buzzer, "disconnect");
      }
    }
  }

  async onAlarm() {
    const s = this._loadState();
    if (!s || !s.initialized) return;
    const now = this.now();

    // 1. Transfer host if disconnected past grace period
    if (s.hostDisconnectedAt && now >= s.hostDisconnectedAt + HOST_DISCONNECT_GRACE_MS) {
      const nextHost = s.players.find(p => p.connected && p.id !== s.hostId);
      if (nextHost) {
        s.hostId = nextHost.id;
        s.hostDisconnectedAt = null;
        this._appendSystemChat(`👑 原房主逾時未歸，房主已移交給 ${nextHost.nickname}`);
        this._saveState();
        this._broadcastRoomState();
      }
    }

    // 2. Active game phase deadlines
    if (s.phase === "PREPARING" && s.round && now >= s.round.prepareDeadlineAt) {
      this._startRoundPlaying();
      return;
    }

    if (s.phase === "PLAYING" && s.round) {
      // Check scheduled auto hints
      const q = s.deck[s.roundIndex];
      let hintsChanged = false;
      for (const hs of (s.round.hintSchedule || [])) {
        if (!hs.sent && now >= hs.at) {
          hs.sent = true;
          const hintObj = { hintType: hs.hintType, value: this._getHintValue(q, hs.hintType) };
          s.round.autoHintsSent.push(hintObj);
          this._broadcast({ type: "auto_hint", roundIndex: s.roundIndex, ...hintObj });
          hintsChanged = true;
        }
      }
      if (hintsChanged) this._saveState();

      if (s.round.endsAt && now >= s.round.endsAt) {
        this._revealRound();
        return;
      }
    }

    if (s.phase === "BUZZING" && s.round && s.round.activeBuzzer && now >= s.round.activeBuzzer.endsAt) {
      const buzzer = s.players.find(p => p.id === s.round.activeBuzzer.playerId);
      if (buzzer) {
        this._releaseFailedBuzzer(buzzer, "timeout");
      } else {
        this._revealRound();
      }
      return;
    }

    if (s.phase === "REVEAL" && s.round && s.round.revealEndsAt && now >= s.round.revealEndsAt) {
      this._advanceAfterReveal();
      return;
    }

    // 3. Idle / empty room garbage collection
    const connectedCount = s.players.filter(p => p.connected).length;
    const ttl = connectedCount === 0 ? EMPTY_ROOM_TTL_MS : ROOM_IDLE_TTL_MS;
    if (now - (s.lastActivityAt || s.createdAt) >= ttl) {
      for (const ws of this.ctx.getWebSockets()) {
        try { ws.close(4004, "room expired"); } catch (_) {}
      }
      this.ctx.storage.sql.exec("DELETE FROM room_kv");
      this.ctx.storage.sql.exec("DELETE FROM media_tokens");
      this.state = null;
      this._customPlaylistCache = undefined;
      return;
    }

    this._scheduleNextAlarm();
  }

  _scheduleNextAlarm() {
    const s = this.state;
    if (!s || !s.initialized) return;
    const now = this.now();
    const candidates = [];

    if (s.hostDisconnectedAt) {
      candidates.push(s.hostDisconnectedAt + HOST_DISCONNECT_GRACE_MS);
    }
    if (s.phase === "PREPARING" && s.round && s.round.prepareDeadlineAt) {
      candidates.push(s.round.prepareDeadlineAt);
    } else if (s.phase === "PLAYING" && s.round) {
      for (const hs of (s.round.hintSchedule || [])) {
        if (!hs.sent) candidates.push(hs.at);
      }
      if (s.round.endsAt) candidates.push(s.round.endsAt);
    } else if (s.phase === "BUZZING" && s.round && s.round.activeBuzzer) {
      candidates.push(s.round.activeBuzzer.endsAt);
    } else if (s.phase === "REVEAL" && s.round && s.round.revealEndsAt) {
      candidates.push(s.round.revealEndsAt);
    }

    const connectedCount = s.players.filter(p => p.connected).length;
    const idleAt = (s.lastActivityAt || now) + (connectedCount === 0 ? EMPTY_ROOM_TTL_MS : ROOM_IDLE_TTL_MS);
    candidates.push(idleAt);

    const nextAt = Math.min(...candidates.filter(t => Number.isFinite(t)));
    if (Number.isFinite(nextAt)) {
      this.ctx.storage.setAlarm(Math.max(now + 100, nextAt));
    }
  }

  _publicPlayer(p) {
    const s = this.state;
    let roundStatus = "idle";
    if (s && s.round && !p.spectator) {
      if (s.phase === "PREPARING") {
        roundStatus = s.round.readyIds.includes(p.id) ? "ready" : "loading";
      } else if (s.phase === "PLAYING" || s.phase === "BUZZING") {
        if (s.round.activeBuzzer && s.round.activeBuzzer.playerId === p.id) roundStatus = "buzzing";
        else if (s.round.buzzLockedOut && s.round.buzzLockedOut.includes(p.id)) roundStatus = "locked_out";
        else if (s.round.answers && s.round.answers[p.id]) roundStatus = "locked";
        else roundStatus = "thinking";
      } else if (s.phase === "REVEAL") {
        const res = s.round.lastRevealPayload && s.round.lastRevealPayload.roundResults && s.round.lastRevealPayload.roundResults[p.id];
        roundStatus = res && res.correct ? "correct" : "wrong";
      }
    }
    return {
      id: p.id,
      nickname: p.nickname,
      avatarId: p.avatarId,
      customAvatar: p.customAvatar || null,
      spectator: Boolean(p.spectator),
      ready: Boolean(p.ready),
      connected: Boolean(p.connected),
      score: p.score || 0,
      streak: p.streak || 0,
      maxStreak: p.maxStreak || 0,
      correctCount: p.correctCount || 0,
      lastDelta: p.lastDelta || 0,
      lastAnswerMs: p.lastAnswerMs,
      roundStatus,
    };
  }

  _buildPublicRoomState() {
    const s = this.state;
    return {
      type: "room_state",
      roomCode: s.roomCode,
      phase: s.phase,
      hostId: s.hostId,
      settings: s.settings,
      customPlaylistSummary: s.customPlaylistSummary
        || (s.customPlaylist
          ? { title: s.customPlaylist.title, trackCount: s.customPlaylist.tracks.length }
          : null),
      roundIndex: s.roundIndex,
      totalRounds: s.deck.length,
      players: s.players.map(p => this._publicPlayer(p)),
      serverTime: this.now(),
    };
  }

  _broadcastRoomState() {
    this._broadcast(this._buildPublicRoomState());
  }

  _sendTo(ws, obj) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (_) {}
  }

  _broadcast(obj) {
    const raw = JSON.stringify(obj);
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(raw); } catch (_) {}
    }
  }
}
