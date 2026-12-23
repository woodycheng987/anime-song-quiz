/**
 * Cloudflare Durable Object Wrapper for QuizRoomCore
 * Uses SQLite storage + WebSocket Hibernation API + Alarms.
 */

import { DurableObject } from "cloudflare:workers";
import { QuizRoomCore } from "./room-core.js";

export class QuizRoomDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.core = new QuizRoomCore(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.core.initSchema();
    });
  }

  // ---- RPC Methods (invoked by Worker router) ----
  async initRoom(roomCode, initialSettings) {
    return this.core.initRoom(roomCode, initialSettings);
  }

  async getSummary() {
    return this.core.getSummary();
  }

  async resolveMediaToken(token) {
    return this.core.resolveMediaToken(token);
  }

  // ---- WebSocket Upgrade Endpoint ----
  async fetch(request) {
    return this.core.handleWebSocketUpgrade(request);
  }

  // ---- WebSocket Hibernation Handlers ----
  async webSocketMessage(ws, message) {
    await this.core.onMessage(ws, message);
  }

  async webSocketClose(ws) {
    this.core.onClose(ws);
  }

  async webSocketError(ws) {
    this.core.onClose(ws);
  }

  // ---- Alarm Handler ----
  async alarm() {
    await this.core.onAlarm();
  }
}
