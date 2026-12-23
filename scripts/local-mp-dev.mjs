#!/usr/bin/env node
/**
 * Zero-Dependency Local Multiplayer Dev Server
 * Runs the exact production QuizRoomCore + quiz-fetcher + tokenized media proxy
 * over native Node.js HTTP + minimal RFC 6455 WebSockets on http://localhost:8787.
 *
 * Usage: node scripts/local-mp-dev.mjs [port]
 */

import http from "node:http";
import crypto from "node:crypto";
import { QuizRoomCore } from "../worker/src/room-core.js";
import { generateRoomCode, sanitizeRoomCode } from "../worker/src/protocol.js";

const PORT = Number(process.argv[2]) || 8787;
const ALLOWED_MEDIA_HOSTS = new Set(["v.animethemes.moe", "a.animethemes.moe"]);
const UPSTREAM_UA = "tanime-local-mp/1.0 (+https://animethemes.moe)";

/* ---- Minimal RFC 6455 Server WebSocket Wrapper ---- */
class NodeWsWrapper {
  constructor(socket) {
    this.socket = socket;
    this._closed = false;
    this._attachment = null;
    this._buf = Buffer.alloc(0);
    this._onMessage = null;
    this._onClose = null;

    socket.on("data", chunk => this._onData(chunk));
    socket.on("close", () => this._emitClose());
    socket.on("error", () => this._emitClose());
  }

  serializeAttachment(data) {
    this._attachment = JSON.parse(JSON.stringify(data));
  }

  deserializeAttachment() {
    return this._attachment ? JSON.parse(JSON.stringify(this._attachment)) : null;
  }

  send(str) {
    if (this._closed || this.socket.destroyed) return;
    const payload = Buffer.from(String(str), "utf8");
    this._writeFrame(0x1, payload);
  }

  close(code = 1000, reason = "") {
    if (this._closed) return;
    this._closed = true;
    try {
      const rBuf = Buffer.from(String(reason).slice(0, 120), "utf8");
      const body = Buffer.alloc(2 + rBuf.length);
      body.writeUInt16BE(code, 0);
      rBuf.copy(body, 2);
      this._writeFrame(0x8, body);
      this.socket.end();
    } catch (_) {}
    this._emitClose();
  }

  _writeFrame(opcode, payload) {
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, payload]));
    } catch (_) {}
  }

  _emitClose() {
    if (!this._closed) this._closed = true;
    if (this._onClose) {
      const fn = this._onClose;
      this._onClose = null;
      fn();
    }
  }

  _onData(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);
    while (this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this._buf.length < 4) return;
        len = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this._buf.length < 10) return;
        len = Number(this._buf.readBigUInt64BE(2));
        offset = 10;
      }
      const need = offset + (masked ? 4 : 0) + len;
      if (this._buf.length < need) return;

      let maskKey = null;
      if (masked) {
        maskKey = this._buf.subarray(offset, offset + 4);
        offset += 4;
      }
      const data = Buffer.from(this._buf.subarray(offset, offset + len));
      this._buf = this._buf.subarray(need);

      if (masked && maskKey) {
        for (let i = 0; i < data.length; i++) data[i] ^= maskKey[i % 4];
      }

      if (opcode === 0x8) {
        this.close(1000, "peer closed");
        return;
      } else if (opcode === 0x9) {
        this._writeFrame(0xA, data); // pong
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (this._onMessage) this._onMessage(data.toString("utf8"));
      }
    }
  }
}

/* ---- Local In-Memory Durable Object Host ---- */
const rooms = new Map();
const mediaCache = new Map(); // url -> { buf, contentType }

function getOrCreateRoom(code) {
  if (rooms.has(code)) return rooms.get(code);
  const kv = new Map();
  const tokens = new Map();
  const sockets = new Set();
  let alarmTimer = null;

  const ctx = {
    storage: {
      sql: {
        exec(sql, ...params) {
          const s = sql.trim();
          if (s.startsWith("CREATE TABLE")) return { toArray: () => [] };
          if (s.startsWith("SELECT value FROM room_kv")) {
            const v = kv.get(params[0]);
            return { toArray: () => (v !== undefined ? [{ value: v }] : []) };
          }
          if (s.startsWith("INSERT OR REPLACE INTO room_kv")) {
            kv.set(params[0], params[1]);
            return { toArray: () => [] };
          }
          if (s.startsWith("DELETE FROM room_kv")) {
            kv.clear();
            return { toArray: () => [] };
          }
          if (s.startsWith("INSERT OR REPLACE INTO media_tokens")) {
            tokens.set(params[0], { url: params[1], expires_at: params[2] });
            return { toArray: () => [] };
          }
          if (s.startsWith("SELECT url, expires_at FROM media_tokens")) {
            const row = tokens.get(params[0]);
            return { toArray: () => (row ? [row] : []) };
          }
          if (s.startsWith("DELETE FROM media_tokens")) {
            tokens.clear();
            return { toArray: () => [] };
          }
          return { toArray: () => [] };
        },
      },
      setAlarm(ts) {
        if (alarmTimer) clearTimeout(alarmTimer);
        const delay = Math.max(50, Math.min(2_000_000_000, ts - Date.now()));
        alarmTimer = setTimeout(() => {
          alarmTimer = null;
          core.onAlarm().catch(err => console.error("[Alarm error]", err));
        }, delay);
      },
    },
    acceptWebSocket(ws, tags = []) {
      ws._tags = tags;
      sockets.add(ws);
    },
    getWebSockets(tag) {
      return [...sockets].filter(ws => !ws._closed && (!tag || (ws._tags || []).includes(tag)));
    },
  };

  let pendingWs = null;
  const core = new QuizRoomCore(ctx, {}, {
    createWebSocketPair: () => ({ 0: null, 1: pendingWs }),
  });
  core.initSchema();

  const entry = {
    core,
    attachUpgrade: async (req, socket, head) => {
      const key = req.headers["sec-websocket-key"];
      if (!key) {
        socket.destroy();
        return;
      }
      const accept = crypto
        .createHash("sha1")
        .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");

      const summary = core.getSummary();
      if (!summary.exists) {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }

      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );

      const ws = new NodeWsWrapper(socket);
      pendingWs = ws;
      ws._onMessage = raw => core.onMessage(ws, raw).catch(err => console.error("[WS msg err]", err));
      ws._onClose = () => {
        sockets.delete(ws);
        core.onClose(ws);
      };

      const fullUrl = `http://localhost:${PORT}${req.url}`;
      const fetchReq = new Request(fullUrl, { headers: { Upgrade: "websocket" } });
      try {
        await core.handleWebSocketUpgrade(fetchReq);
      } catch (err) {
        if (!(err instanceof RangeError)) {
          console.error("[WS upgrade err]", err);
          ws.close(1011, "upgrade error");
        }
      } finally {
        pendingWs = null;
      }
      if (head && head.length) ws._onData(head);
    },
  };

  rooms.set(code, entry);
  return entry;
}

function setCors(res, req) {
  const origin = req.headers.origin || "*";
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Range, Accept, Content-Type");
  res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Type, Retry-After, X-Proxy-Cache");
}

function sendJson(res, req, status, obj) {
  setCors(res, req);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

async function proxyMedia(targetUrl, res, req) {
  setCors(res, req);
  try {
    const u = new URL(targetUrl);
    if (u.protocol !== "https:" || !ALLOWED_MEDIA_HOSTS.has(u.hostname)) {
      res.writeHead(400);
      res.end("Target URL not allowed");
      return;
    }
  } catch (_) {
    res.writeHead(400);
    res.end("Invalid URL");
    return;
  }

  const cached = mediaCache.get(targetUrl);
  if (cached) {
    res.writeHead(200, {
      "Content-Type": cached.contentType,
      "Content-Length": String(cached.buf.length),
      "X-Proxy-Cache": "HIT",
    });
    res.end(cached.buf);
    return;
  }

  try {
    const up = await fetch(targetUrl, { headers: { "User-Agent": UPSTREAM_UA } });
    if (!up.ok) {
      res.writeHead(up.status, { "Retry-After": up.headers.get("Retry-After") || "15" });
      res.end("Upstream error");
      return;
    }
    const buf = Buffer.from(await up.arrayBuffer());
    const contentType = up.headers.get("Content-Type") || "application/octet-stream";
    if (mediaCache.size > 30) mediaCache.clear();
    mediaCache.set(targetUrl, { buf, contentType });
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": String(buf.length),
      "X-Proxy-Cache": "MISS",
    });
    res.end(buf);
  } catch (err) {
    res.writeHead(502);
    res.end(String(err));
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    setCors(res, req);
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = url.pathname;

  if (pathname === "/api/rooms" && req.method === "POST") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch (_) {}
    const code = generateRoomCode();
    const room = getOrCreateRoom(code);
    room.core.initRoom(code, body.settings || {});
    sendJson(res, req, 201, { ok: true, roomCode: code });
    return;
  }

  const inspectMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)$/);
  if (inspectMatch && req.method === "GET") {
    const code = sanitizeRoomCode(inspectMatch[1]);
    const room = code ? rooms.get(code) : null;
    if (!room) {
      sendJson(res, req, 404, { exists: false });
      return;
    }
    const sum = room.core.getSummary();
    sendJson(res, req, sum.exists ? 200 : 404, sum);
    return;
  }

  const tokenMatch = pathname.match(/^\/m\/([A-Za-z0-9]+)\/([A-Za-z0-9]+)$/);
  if (tokenMatch && req.method === "GET") {
    const code = sanitizeRoomCode(tokenMatch[1]);
    const room = code ? rooms.get(code) : null;
    const resolved = room ? room.core.resolveMediaToken(tokenMatch[2]) : null;
    if (!resolved) {
      setCors(res, req);
      res.writeHead(404);
      res.end("Token not found");
      return;
    }
    await proxyMedia(resolved, res, req);
    return;
  }

  const rawU = url.searchParams.get("u");
  if (pathname === "/" && rawU) {
    await proxyMedia(rawU, res, req);
    return;
  }

  if (pathname === "/") {
    sendJson(res, req, 200, {
      ok: true,
      service: "anime-song-quiz-local-dev",
      features: ["media-proxy", "multiplayer-do"],
    });
    return;
  }

  setCors(res, req);
  res.writeHead(404);
  res.end("Not Found");
});

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const match = url.pathname.match(/^\/ws\/room\/([A-Za-z0-9]+)$/);
  if (!match) {
    socket.destroy();
    return;
  }
  const code = sanitizeRoomCode(match[1]);
  const room = code ? rooms.get(code) : null;
  if (!room) {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  room.attachUpgrade(req, socket, head);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`tanime local multiplayer dev server listening on http://127.0.0.1:${PORT}`);
});
