import test from "node:test";
import assert from "node:assert/strict";

import { QuizRoomCore } from "../worker/src/room-core.js";
import { HOST_DISCONNECT_GRACE_MS, ROUND_START_LEAD_MS } from "../worker/src/protocol.js";

function createMockHarness(deckFactory) {
  let fakeNow = 1_700_000_000_000;
  let alarmAt = null;
  const kv = new Map();
  const tokens = new Map();
  const sockets = new Set();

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
        alarmAt = ts;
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

  function createPair() {
    const inbox = [];
    let attachment = null;
    const server = {
      _closed: false,
      _tags: [],
      send(raw) {
        if (!this._closed) inbox.push(JSON.parse(raw));
      },
      close(code, reason) {
        this._closed = true;
        sockets.delete(this);
        this._closeInfo = { code, reason };
      },
      serializeAttachment(data) {
        attachment = JSON.parse(JSON.stringify(data));
      },
      deserializeAttachment() {
        return attachment ? JSON.parse(JSON.stringify(attachment)) : null;
      },
      _inbox: inbox,
    };
    const client = { server, inbox };
    return { 0: client, 1: server };
  }

  const core = new QuizRoomCore(ctx, {}, {
    now: () => fakeNow,
    fetchDeck: deckFactory,
    createWebSocketPair: createPair,
  });
  core.initSchema();

  async function join(name, extraQuery = "") {
    const req = new Request(`https://example.test/ws/room/TEST01?name=${encodeURIComponent(name)}&avatar=fox${extraQuery}`, {
      headers: { Upgrade: "websocket" },
    });
    // Node's global Response does not accept status 101; inspect directly via pair capture
    let capturedServer = null;
    const origCreate = core.createWebSocketPair;
    core.createWebSocketPair = () => {
      const p = origCreate();
      capturedServer = p[1];
      return p;
    };
    try {
      await core.handleWebSocketUpgrade(req);
    } catch (err) {
      // Expected in Node because `new Response(null, { status: 101 })` throws RangeError in undici
      if (!(err instanceof RangeError)) throw err;
    } finally {
      core.createWebSocketPair = origCreate;
    }
    const welcome = capturedServer._inbox.find(m => m.type === "welcome");
    return {
      ws: capturedServer,
      inbox: capturedServer._inbox,
      playerId: welcome.playerId,
      reconnectToken: welcome.reconnectToken,
      send: (obj) => core.onMessage(capturedServer, JSON.stringify(obj)),
      clearInbox: () => { capturedServer._inbox.length = 0; },
      disconnect: () => {
        capturedServer._closed = true;
        sockets.delete(capturedServer);
        core.onClose(capturedServer);
      },
    };
  }

  return {
    core,
    join,
    advanceTime: async (ms) => {
      fakeNow += ms;
      if (alarmAt != null && fakeNow >= alarmAt) {
        alarmAt = null;
        await core.onAlarm();
      }
    },
    getAlarmAt: () => alarmAt,
    getNow: () => fakeNow,
  };
}

function sampleDeck() {
  return {
    deck: [
      {
        id: "th1",
        mode: "audio",
        correctId: "100",
        animeDisplay: "進撃の巨人",
        animeRomaji: "Shingeki no Kyojin",
        year: 2013,
        type: "OP 1",
        songTitle: "紅蓮の弓矢",
        artists: "Linked Horizon",
        cover: "https://example.test/c1.jpg",
        mediaUrl: "https://a.animethemes.moe/Shingeki-OP1.ogg",
        mediaToken: "tok_audio_1",
        videoNc: false,
        startRatio: 0.35,
        choices: [
          { id: "100", label: "進撃の巨人" },
          { id: "101", label: "鬼滅の刃" },
          { id: "102", label: "呪術廻戦" },
        ],
      },
      {
        id: "vdb2",
        mode: "vocaloid",
        correctId: "vdb2",
        animeDisplay: "千本桜",
        animeRomaji: "Senbonzakura",
        year: 2011,
        type: "VOCALOID",
        songTitle: "黒うさP",
        artists: "初音ミク",
        cover: null,
        ytIds: ["aaaaaaaaaaa", "bbbbbbbbbbb"],
        ytIdx: 0,
        vocadbUrl: "https://vocadb.net/S/2",
        mediaUrl: null,
        mediaToken: null,
        videoNc: false,
        startRatio: 0,
        choices: [
          { id: "vdb2", label: "千本桜" },
          { id: "vdb3", label: "メルト" },
          { id: "vdb4", label: "ワールドイズマイン" },
        ],
      },
    ],
    vocaSpares: [
      {
        id: "vdb99",
        mode: "vocaloid",
        correctId: "vdb99",
        animeDisplay: "メルト",
        animeRomaji: "Melt",
        year: 2007,
        type: "VOCALOID",
        songTitle: "ryo",
        artists: "初音ミク",
        cover: null,
        ytIds: ["ccccccccccc"],
        ytIdx: 0,
        vocadbUrl: "https://vocadb.net/S/99",
        choices: [
          { id: "vdb99", label: "メルト" },
          { id: "vdb3", label: "千本桜" },
        ],
      },
    ],
  };
}

test("Speed Race full match lifecycle, anti-cheat payload, hints, podium, and rematch", async () => {
  const h = createMockHarness(async () => sampleDeck());
  h.core.initRoom("TEST01", { mode: "mix", rounds: 2, answerSeconds: 20, revealSeconds: 5, hintsMode: "auto" });

  const alice = await h.join("Alice");
  const bob = await h.join("Bob");

  assert.equal(h.core.state.hostId, alice.playerId);

  // Non-host cannot modify settings
  await bob.send({ type: "update_settings", settings: { rounds: 30 } });
  assert.equal(h.core.state.settings.rounds, 10); // initRoom clamped 2 -> default 10, bob ignored

  // Host starts match
  alice.clearInbox();
  bob.clearInbox();
  await alice.send({ type: "start_match" });

  assert.equal(h.core.state.phase, "PREPARING");
  const prep = alice.inbox.find(m => m.type === "round_prepare");
  assert.ok(prep);
  // Anti-cheat: correct answer and raw AnimeThemes URL must NOT leak!
  assert.equal(prep.correctId, undefined);
  assert.equal(prep.animeDisplay, undefined);
  assert.equal(prep.mediaUrl, undefined);
  assert.equal(prep.mediaToken, "tok_audio_1");
  assert.equal(h.core.resolveMediaToken("tok_audio_1"), "https://a.animethemes.moe/Shingeki-OP1.ogg");

  // Ready Barrier: stays PREPARING until both Alice and Bob report ready
  await alice.send({ type: "client_ready", roundIndex: 0 });
  assert.equal(h.core.state.phase, "PREPARING");
  await bob.send({ type: "client_ready", roundIndex: 0 });
  assert.equal(h.core.state.phase, "PLAYING");

  // Synchronized 3-2-1-GO lead window: early click before GO! is rejected
  const rs0 = alice.inbox.find(m => m.type === "round_start");
  assert.ok(rs0);
  assert.equal(rs0.serverStartTime - rs0.serverNow, ROUND_START_LEAD_MS);
  await alice.send({ type: "submit_answer", roundIndex: 0, choiceId: "100" });
  assert.equal(h.core.state.round.answers[alice.playerId], undefined);

  // Advance past synchronized 1.5s countdown + 10s (50%) -> auto hint #1 fires
  alice.clearInbox();
  await h.advanceTime(ROUND_START_LEAD_MS + 10000);
  const autoHint = alice.inbox.find(m => m.type === "auto_hint");
  assert.ok(autoHint);
  assert.equal(autoHint.hintType, "year");
  assert.equal(autoHint.value, "2013");

  // Alice answers right, Bob answers wrong -> immediate reveal
  await alice.send({ type: "submit_answer", roundIndex: 0, choiceId: "100" });
  assert.equal(h.core.state.phase, "PLAYING");
  await bob.send({ type: "submit_answer", roundIndex: 0, choiceId: "101" });
  assert.equal(h.core.state.phase, "REVEAL");

  const rev = alice.inbox.find(m => m.type === "round_reveal");
  assert.equal(rev.correctId, "100");
  assert.equal(rev.roundResults[alice.playerId].correct, true);
  assert.ok(rev.roundResults[alice.playerId].delta > 100);
  assert.equal(rev.roundResults[bob.playerId].correct, false);
  assert.deepEqual(rev.voteMap["100"], [alice.playerId]);
  assert.deepEqual(rev.voteMap["101"], [bob.playerId]);

  // Auto-advance after reveal timer to Round 2 (VOCALOID)
  await h.advanceTime(6000);
  assert.equal(h.core.state.phase, "PREPARING");
  assert.equal(h.core.state.roundIndex, 1);

  await alice.send({ type: "client_ready", roundIndex: 1 });
  await bob.send({ type: "client_ready", roundIndex: 1 });
  assert.equal(h.core.state.phase, "PLAYING");
  await h.advanceTime(ROUND_START_LEAD_MS);

  // VOCALOID error voting: majority reports ytIdx=0 broken -> switches to fallback ytIdx=1
  alice.clearInbox();
  await alice.send({ type: "yt_error", roundIndex: 1, ytIdx: 0, code: 150 });
  const sw = alice.inbox.find(m => m.type === "yt_switch_fallback");
  assert.ok(sw);
  assert.equal(sw.ytIdx, 1);

  // Both answer Round 2 -> REVEAL -> PODIUM
  await alice.send({ type: "submit_answer", roundIndex: 1, choiceId: "vdb2" });
  await bob.send({ type: "submit_answer", roundIndex: 1, choiceId: "vdb2" });
  assert.equal(h.core.state.phase, "REVEAL");

  await h.advanceTime(6000);
  assert.equal(h.core.state.phase, "PODIUM");
  const finished = alice.inbox.find(m => m.type === "match_finished");
  assert.ok(finished);
  assert.equal(finished.standings[0].id, alice.playerId);
  assert.equal(finished.playlist.length, 2);
  assert.ok(finished.awards.length > 0);

  // Rematch returns cleanly to LOBBY keeping both players
  await alice.send({ type: "return_to_lobby" });
  assert.equal(h.core.state.phase, "LOBBY");
  assert.equal(h.core.state.players.length, 2);
});

test("Instant-Steal Buzzer rule (no bell): direct wrong pick locks out & deducts -50, second player steals directly", async () => {
  const h = createMockHarness(async () => ({ deck: [sampleDeck().deck[0]], vocaSpares: [] }));
  h.core.initRoom("TEST02", { rulePreset: "buzzer", answerSeconds: 20, revealSeconds: 5 });

  const alice = await h.join("Alice");
  const bob = await h.join("Bob");
  await alice.send({ type: "start_match" });
  await alice.send({ type: "client_ready", roundIndex: 0 });
  await bob.send({ type: "client_ready", roundIndex: 0 });
  assert.equal(h.core.state.phase, "PLAYING");

  // Early click before synchronized GO! is ignored
  await alice.send({ type: "submit_answer", roundIndex: 0, choiceId: "100" });
  assert.equal(h.core.state.phase, "PLAYING");

  // Wait for synchronized 3-2-1-GO launch
  await h.advanceTime(ROUND_START_LEAD_MS);

  // Alice directly clicks wrong choice -> locked out, floored at 0, game keeps playing smoothly!
  alice.clearInbox();
  bob.clearInbox();
  await alice.send({ type: "submit_answer", roundIndex: 0, choiceId: "101" });
  assert.equal(h.core.state.phase, "PLAYING");
  assert.equal(h.core.state.players.find(p => p.id === alice.playerId).score, 0);

  // Alice receives wrongChoiceId; Bob does NOT (no free elimination spoiler!)
  const aliceWrong = alice.inbox.find(m => m.type === "buzzer_wrong");
  const bobWrong = bob.inbox.find(m => m.type === "buzzer_wrong");
  assert.ok(aliceWrong && bobWrong);
  assert.equal(aliceWrong.wrongChoiceId, "101");
  assert.equal(bobWrong.wrongChoiceId, undefined);
  assert.equal(bobWrong.remainingCount, 1);

  // Alice cannot pick again this round
  await alice.send({ type: "submit_answer", roundIndex: 0, choiceId: "100" });
  assert.equal(h.core.state.phase, "PLAYING");

  // Bob directly clicks right answer and steals +200 immediately!
  await bob.send({ type: "submit_answer", roundIndex: 0, choiceId: "100" });
  assert.equal(h.core.state.phase, "REVEAL");
  assert.equal(h.core.state.players.find(p => p.id === bob.playerId).score, 200);
});

test("Instant-Steal Buzzer rule: when all players miss, round immediately reveals", async () => {
  const h = createMockHarness(async () => ({ deck: [sampleDeck().deck[0]], vocaSpares: [] }));
  h.core.initRoom("TEST02B", { rulePreset: "buzzer", answerSeconds: 20, revealSeconds: 5 });

  const alice = await h.join("Alice");
  const bob = await h.join("Bob");
  await alice.send({ type: "start_match" });
  await alice.send({ type: "client_ready", roundIndex: 0 });
  await bob.send({ type: "client_ready", roundIndex: 0 });
  await h.advanceTime(ROUND_START_LEAD_MS);

  await alice.send({ type: "submit_answer", roundIndex: 0, choiceId: "101" });
  assert.equal(h.core.state.phase, "PLAYING");
  await bob.send({ type: "submit_answer", roundIndex: 0, choiceId: "102" });
  assert.equal(h.core.state.phase, "REVEAL");
});

test("Host disconnect grace period transfers host & mid-match reconnect restores session", async () => {
  const h = createMockHarness(async () => ({ deck: [sampleDeck().deck[0]], vocaSpares: [] }));
  h.core.initRoom("TEST03", { rulePreset: "speed", answerSeconds: 30 });

  const alice = await h.join("Alice");
  const bob = await h.join("Bob");
  await alice.send({ type: "start_match" });
  await alice.send({ type: "client_ready", roundIndex: 0 });
  await bob.send({ type: "client_ready", roundIndex: 0 });
  assert.equal(h.core.state.phase, "PLAYING");

  // Alice disconnects
  alice.disconnect();
  assert.equal(h.core.state.hostId, alice.playerId);

  // After grace period -> Bob becomes host
  await h.advanceTime(HOST_DISCONNECT_GRACE_MS + 100);
  assert.equal(h.core.state.hostId, bob.playerId);

  // Alice reconnects with saved pid & reconnectToken -> gets mid-game sync!
  const aliceRe = await h.join("Alice", `&pid=${alice.playerId}&token=${alice.reconnectToken}`);
  assert.equal(aliceRe.playerId, alice.playerId);
  assert.ok(aliceRe.inbox.some(m => m.type === "round_prepare"));
  assert.ok(aliceRe.inbox.some(m => m.type === "round_start"));
});

test("Custom YouTube Playlist multiplayer room: anti-cheat summary, playback & embed-error replacement", async () => {
  let externalFetcherCalled = false;
  const h = createMockHarness(async () => {
    externalFetcherCalled = true;
    return sampleDeck();
  });
  h.core.initRoom("TESTYT", { mode: "yt_playlist", rounds: 5, difficulty: "easy", ytStartPoint: "random", answerSeconds: 20, revealSeconds: 5 });

  const host = await h.join("Host");
  const guest = await h.join("Guest");

  // Starting before uploading playlist fails gracefully
  host.clearInbox();
  await host.send({ type: "start_match" });
  assert.ok(host.inbox.some(m => m.type === "match_load_failed"));
  assert.equal(h.core.state.phase, "LOBBY");

  const tracks = Array.from({ length: 12 }, (_, i) => ({
    ytId: `yt${String(i).padStart(9, "0")}`,
    title: `自訂神曲 ${i + 1}`,
    channel: `頻道 ${i + 1}`,
    year: 2022,
  }));

  // Guest cannot upload playlist
  await guest.send({ type: "set_custom_playlist", playlist: { title: "Hack", tracks } });
  assert.equal(h.core.state.customPlaylistSummary, null);
  assert.equal(h.core._loadCustomPlaylist(), null);

  // Host uploads custom playlist
  guest.clearInbox();
  await host.send({ type: "set_custom_playlist", playlist: { title: "好友精選歌單", tracks }, switchMode: true });
  const roomState = guest.inbox.find(m => m.type === "room_state");
  assert.ok(roomState);
  // Anti-cheat: room_state exposes only summary, NEVER full track list!
  assert.deepEqual(roomState.customPlaylistSummary, { title: "好友精選歌單", trackCount: 12 });
  assert.equal(roomState.customPlaylist, undefined);
  assert.equal(h.core.state.customPlaylist, undefined);

  // Simulate Durable Object hibernation before start_match to prove separate SQLite playlist row reloads cleanly
  h.core.state = null;
  h.core._customPlaylistCache = undefined;

  // Host starts match — uses local playlist deck, never calls external fetcher!
  host.clearInbox();
  guest.clearInbox();
  await host.send({ type: "start_match" });
  assert.equal(externalFetcherCalled, false);
  assert.equal(h.core.state.phase, "PREPARING");

  const prep = guest.inbox.find(m => m.type === "round_prepare");
  assert.ok(prep);
  assert.equal(prep.mode, "yt_playlist");
  assert.equal(prep.startPoint, "random");
  assert.ok(prep.ytRandomStartSec >= 25 && prep.ytRandomStartSec <= 74);
  assert.equal(prep.choices.length, 3);
  assert.equal(prep.correctId, undefined);
  assert.equal(prep.animeDisplay, undefined);

  await host.send({ type: "client_ready", roundIndex: 0 });
  await guest.send({ type: "client_ready", roundIndex: 0 });
  assert.equal(h.core.state.phase, "PLAYING");

  // Majority YT embed error triggers automatic replacement from spares!
  const firstYtId = prep.ytIds[0];
  guest.clearInbox();
  await host.send({ type: "yt_error", roundIndex: 0, ytIdx: 0, code: 150 });
  assert.ok(guest.inbox.some(m => m.type === "round_void"));
  const prep2 = guest.inbox.find(m => m.type === "round_prepare");
  assert.ok(prep2);
  assert.notEqual(prep2.ytIds[0], firstYtId);
});

test("Speed Race first-blood bonus (+40), underdog catch-up, and custom avatar profile sync", async () => {
  const h = createMockHarness(async () => sampleDeck());
  h.core.initRoom("TESTSC", { mode: "mix", rounds: 5, answerSeconds: 20, revealSeconds: 5 });

  const alice = await h.join("Alice");
  const bob = await h.join("Bob");

  // Upload custom avatar via set_profile and verify broadcast to other players
  const safeAvatar = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
  bob.clearInbox();
  await alice.send({ type: "set_profile", customAvatar: safeAvatar });
  const stateMsg = bob.inbox.find(m => m.type === "room_state");
  assert.ok(stateMsg);
  assert.equal(stateMsg.players.find(p => p.id === alice.playerId).customAvatar, safeAvatar);

  // Start match -> Round 1: Alice gets it right first (+40 first-blood), Bob gets it wrong
  await alice.send({ type: "start_match" });
  await alice.send({ type: "client_ready", roundIndex: 0 });
  await bob.send({ type: "client_ready", roundIndex: 0 });

  alice.clearInbox();
  bob.clearInbox();
  await h.advanceTime(ROUND_START_LEAD_MS + 2000);
  await alice.send({ type: "submit_answer", roundIndex: 0, choiceId: "100" });
  await h.advanceTime(1000);
  await bob.send({ type: "submit_answer", roundIndex: 0, choiceId: "101" });

  const rev1 = alice.inbox.find(m => m.type === "round_reveal");
  assert.equal(rev1.firstCorrectNickname, "Alice");
  assert.equal(rev1.roundResults[alice.playerId].isFirstCorrect, true);
  assert.equal(rev1.roundResults[alice.playerId].breakdown.firstBonus, 40);
  // Alice now leads by 230 pts (100 + 90 + 40)

  // Round 2: Bob answers right first (trailing by 230 -> gets +40 first-blood AND +20 underdog catch-up!)
  await h.advanceTime(6000);
  await alice.send({ type: "client_ready", roundIndex: 1 });
  await bob.send({ type: "client_ready", roundIndex: 1 });

  bob.clearInbox();
  await h.advanceTime(ROUND_START_LEAD_MS + 2000);
  await bob.send({ type: "submit_answer", roundIndex: 1, choiceId: "vdb2" });
  await h.advanceTime(2000);
  await alice.send({ type: "submit_answer", roundIndex: 1, choiceId: "vdb2" });

  const rev2 = bob.inbox.find(m => m.type === "round_reveal");
  assert.equal(rev2.firstCorrectNickname, "Bob");
  assert.equal(rev2.roundMultiplier, 2); // default 2x on the final round (2 of 2)!
  assert.equal(rev2.roundResults[bob.playerId].breakdown.firstBonus, 40);
  assert.equal(rev2.roundResults[bob.playerId].breakdown.catchUpBonus, 20);
  assert.equal(rev2.roundResults[bob.playerId].breakdown.climaxMult, 2);
  assert.equal(rev2.roundResults[alice.playerId].breakdown.firstBonus, 0);
  assert.equal(rev2.roundResults[alice.playerId].breakdown.streakBonus, 5); // weakened streak!
});

test("Custom final-round multiplier (5x) allows trailing player to pull off last-question comeback", async () => {
  const h = createMockHarness(async () => sampleDeck());
  h.core.initRoom("TESTCB", { mode: "mix", rulePreset: "buzzer", rounds: 5, finalRoundMultiplier: 5, answerSeconds: 20, revealSeconds: 5 });

  const alice = await h.join("Alice");
  const bob = await h.join("Bob");

  // Round 1 (not final -> 1x): Alice wins +200
  await alice.send({ type: "start_match" });
  await alice.send({ type: "client_ready", roundIndex: 0 });
  await bob.send({ type: "client_ready", roundIndex: 0 });
  await h.advanceTime(ROUND_START_LEAD_MS + 500);
  await alice.send({ type: "submit_answer", roundIndex: 0, choiceId: "100" });
  assert.equal(h.core.state.players.find(p => p.id === alice.playerId).score, 200);

  // Round 2 (FINAL round of 2 -> 5x!): Bob steals right answer and overtakes Alice!
  await h.advanceTime(6000);
  bob.clearInbox();
  await alice.send({ type: "client_ready", roundIndex: 1 });
  await bob.send({ type: "client_ready", roundIndex: 1 });
  await h.advanceTime(ROUND_START_LEAD_MS + 500);
  await bob.send({ type: "submit_answer", roundIndex: 1, choiceId: "vdb2" });

  const rev = bob.inbox.find(m => m.type === "round_reveal");
  assert.equal(rev.roundMultiplier, 5);
  // Bob: (200 base + 20 catchUp for 200 gap) * 5 = 1100!
  const bobScore = h.core.state.players.find(p => p.id === bob.playerId).score;
  assert.equal(bobScore, 1100);
  assert.ok(bobScore > h.core.state.players.find(p => p.id === alice.playerId).score);
});
