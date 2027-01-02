import test from "node:test";
import assert from "node:assert/strict";

import {
  recentIdsSet,
  getQuestionWorkKey,
  isRecentQuestion,
  rememberPlayedQuestion,
} from "../src/state/solo-store.js";
import { enqueueCandidates, extractSongArtists, extractSingleTheme } from "../src/api/animethemes.js";
import {
  countAvailableDistractors,
  orderPlaylistFreshFirst,
  selectSoloChoices,
  withTimeout,
} from "../src/game/solo-choices.js";
import { YouTubeAudioAdapter } from "../src/media/youtube-adapter.js";

function makeSoloState(mode = "audio") {
  return {
    pool: [],
    queued: new Set(),
    seen: new Set(),
    seenWorks: new Set(),
    queuedWorks: new Set(),
    nameMap: new Map(),
    usedChoiceIds: new Set(),
    usedChoiceLabels: new Set(),
    usedChoiceOrder: [],
    cfg: { mode },
  };
}

test("Solo choices NEVER disappear across 60 hard rounds even in a bounded 40-title pool, and never repeat back-to-back", () => {
  const st = makeSoloState("audio");
  for (let i = 1; i <= 40; i++) {
    st.nameMap.set(`a_${i}`, `Anime Title ${i}`);
  }

  let prevChoiceIds = new Set();
  for (let round = 0; round < 60; round++) {
    const ansNum = (round % 40) + 1;
    const q = {
      id: `th_${round}`,
      animeId: `a_${ansNum}`,
      animeDisplay: `Anime Title ${ansNum}`,
    };

    assert.equal(countAvailableDistractors(st.nameMap, q), 39);
    const { options, hasFullChoices } = selectSoloChoices(st, q, 6);

    assert.equal(hasFullChoices, true);
    assert.equal(options.length, 6, `Round ${round + 1} must render 6 choices`);

    // Must include the exact correct answer
    assert.ok(options.some(o => String(o.id) === q.animeId), `Round ${round + 1} missing correct answer`);

    // Zero duplicate labels within the round
    const labels = new Set(options.map(o => o.label));
    assert.equal(labels.size, 6, `Round ${round + 1} has duplicate choice labels`);

    // Distractors should never repeat the exact previous round's choices in a 40-title pool
    const distractors = options.filter(o => String(o.id) !== q.animeId);
    for (const d of distractors) {
      assert.equal(
        prevChoiceIds.has(String(d.id)),
        false,
        `Round ${round + 1} repeated distractor ${d.id} from immediately preceding round`,
      );
    }

    prevChoiceIds = new Set(options.map(o => String(o.id)));
  }
});

test("Solo choices gracefully handle tiny 4-title pool without dropping choices or crashing", () => {
  const st = makeSoloState("yt_playlist");
  for (let i = 1; i <= 4; i++) {
    st.nameMap.set(`yt_${i}`, `Song ${i}`);
  }
  for (let r = 0; r < 12; r++) {
    const idx = (r % 4) + 1;
    const q = { id: `yt_${idx}`, animeId: `yt_${idx}`, animeDisplay: `Song ${idx}` };
    const { options } = selectSoloChoices(st, q, 4);
    assert.equal(options.length, 4);
    assert.ok(options.some(o => o.id === q.animeId));
    assert.equal(new Set(options.map(o => o.label)).size, 4);
  }
});

test("withTimeout resolves quickly when upstream hangs so choices can never stall indefinitely", async () => {
  const neverResolves = new Promise(() => {});
  const t0 = Date.now();
  const res = await withTimeout(neverResolves, 60);
  assert.equal(res.timedOut, true);
  assert.ok(Date.now() - t0 < 500);

  const fast = await withTimeout(Promise.resolve(42), 500);
  assert.equal(fast.timedOut, false);
  assert.equal(fast.value, 42);
});

test("enqueueCandidates enforces session-wide 1-song-per-anime dedup across refills (blocks long-running series spam)", () => {
  const st = makeSoloState("audio");

  // Batch 1: 10 themes from One Piece (animeId=1001) + 5 unique animes
  const batch1 = [
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `th_op_${i}`,
      mode: "audio",
      animeId: 1001,
      animeDisplay: "ONE PIECE",
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `th_uniq_a_${i}`,
      mode: "audio",
      animeId: 2000 + i,
      animeDisplay: `Unique Anime A${i}`,
    })),
  ];

  const added1 = enqueueCandidates(st, batch1, [], false, 14);
  assert.equal(added1, 6); // max 1 One Piece + 5 unique animes
  assert.equal(st.pool.filter(x => x.animeId === 1001).length, 1);

  // Simulate playing One Piece from batch 1
  const opIdx = st.pool.findIndex(x => x.animeId === 1001);
  const playedOp = st.pool.splice(opIdx, 1)[0];
  st.seen.add(playedOp.id);
  st.seenWorks.add(getQuestionWorkKey(playedOp));

  // Batch 2: More One Piece OP/EDs + 4 brand new animes
  const batch2 = [
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `th_op_more_${i}`,
      mode: "audio",
      animeId: 1001,
      animeDisplay: "ONE PIECE",
    })),
    ...Array.from({ length: 4 }, (_, i) => ({
      id: `th_uniq_b_${i}`,
      mode: "audio",
      animeId: 3000 + i,
      animeDisplay: `Unique Anime B${i}`,
    })),
  ];

  const added2 = enqueueCandidates(st, batch2, [], false, 14);
  assert.equal(added2, 4);
  // Zero additional One Piece tracks should enter while unseen animes exist!
  assert.equal(st.pool.filter(x => x.animeId === 1001).length, 0);
});

test("Cross-session rememberPlayedQuestion tracks BOTH track ID and work/game ID (fixes VGM + anime repeat bug)", () => {
  const prevSnapshot = new Set(recentIdsSet);
  try {
    // 1. VGM question records vgm_g_<igdbId> so src/api/vgm.js recentIdsSet.has(aid) actually matches!
    const vgmQ = {
      id: "vgm_999111_777",
      mode: "vgm",
      animeId: "vgm_g_999111",
      animeDisplay: "Persona 5 Royal",
    };
    rememberPlayedQuestion(vgmQ);
    assert.equal(recentIdsSet.has("vgm_999111_777"), true);
    assert.equal(recentIdsSet.has("vgm_g_999111"), true);
    assert.equal(isRecentQuestion({ id: "vgm_999111_888", mode: "vgm", animeId: "vgm_g_999111" }), true);

    // 2. Anime question records anime:<id> & mal:<malId> so another OP/ED of the same anime is recognized next session!
    const animeQ = {
      id: "th_888001",
      mode: "audio",
      animeId: 88800,
      malId: 55500,
      animeDisplay: "Frieren",
    };
    rememberPlayedQuestion(animeQ);
    assert.equal(recentIdsSet.has("th_888001"), true);
    assert.equal(recentIdsSet.has("anime:88800"), true);
    assert.equal(recentIdsSet.has("mal:55500"), true);
    assert.equal(isRecentQuestion({ id: "th_888002", mode: "audio", animeId: 88800 }), true);
  } finally {
    // Clean up test keys from in-memory recentIdsSet
    for (const k of [...recentIdsSet]) {
      if (!prevSnapshot.has(k)) recentIdsSet.delete(k);
    }
  }
});

test("orderPlaylistFreshFirst places unheard tracks at top of stack (popped first) across sessions", () => {
  const tracks = Array.from({ length: 20 }, (_, i) => ({
    id: `yt_track_${i}`,
    animeId: `yt_track_${i}`,
    animeDisplay: `Track ${i}`,
  }));
  // Pretend tracks 0..9 were played in an earlier session
  const recent = new Set(Array.from({ length: 10 }, (_, i) => `yt_track_${i}`));
  const pool = orderPlaylistFreshFirst(tracks, recent);

  assert.equal(pool.length, 20);
  // Popping the first 10 questions MUST yield ONLY tracks 10..19 (fresh unheard tracks)!
  const firstTen = [];
  for (let i = 0; i < 10; i++) firstTen.push(pool.pop());
  for (const q of firstTen) {
    assert.equal(recent.has(q.id), false, `Expected fresh track first, got recently played ${q.id}`);
  }
});

test("AnimeThemes GraphQL v2 extractor parses imagesV2, entries, and Performance-only song.staff cleanly", () => {
  const staff = [
    { role: "Composition", relevance: 3, artist: { name: { main: "Composer", native: "作曲家" } } },
    { role: "Performance", relevance: 2, artist: { name: { main: "Ashnikko", native: null } } },
    { role: "Lyrics", relevance: 2, artist: { name: { main: "Lyricist", native: "作詞家" } } },
    { role: "Performance", relevance: 1, artist: { name: { main: "Konomi Suzuki", native: "鈴木このみ" } } },
  ];
  assert.deepEqual(extractSongArtists({ staff }), ["鈴木このみ", "Ashnikko"]);

  const item = extractSingleTheme(
    {
      id: 9999,
      type: "OP",
      sequence: 1,
      song: { title: { native: "勇者", romaji: "Yuusha" }, staff },
      entries: [
        {
          nsfw: false,
          spoiler: false,
          videos: {
            nodes: [
              {
                link: "https://v.animethemes.moe/Frieren-OP1.webm",
                nc: true,
                lyrics: false,
                subbed: false,
                resolution: 720,
                audio: { link: "https://a.animethemes.moe/Frieren-OP1.ogg" },
              },
            ],
          },
        },
      ],
    },
    {
      id: 4136,
      year: 2023,
      title: { romaji: "Sousou no Frieren", native: "葬送のフリーレン" },
      imagesV2: [{ facet: "LARGE_COVER", link: "https://pub.animethemes.moe/frieren.jpg" }],
    },
    { mode: "audio", opOnly: false, ncOnly: false },
  );

  assert.ok(item);
  assert.equal(item.animeDisplay, "葬送のフリーレン");
  assert.equal(item.songTitle, "勇者");
  assert.equal(item.artists, "鈴木このみ × Ashnikko");
  assert.equal(item.cover, "https://pub.animethemes.moe/frieren.jpg");
  assert.equal(item.audio, "https://a.animethemes.moe/Frieren-OP1.ogg");
});

test("YouTubeAudioAdapter hard silent lock prevents ANY unmute, seekTo resume, or audio leak during multiplayer prepare", async () => {
  const adapter = new YouTubeAudioAdapter(null);
  const calls = [];
  let mutedState = false;
  let volState = 80;
  let playerState = 2;

  // Simulate an existing Round 2+ iframe player (currently UNMUTED at vol 80 from Round 1!)
  adapter._ready = true;
  adapter.player = {
    mute() { mutedState = true; calls.push("mute"); },
    unMute() { mutedState = false; calls.push("unMute"); },
    isMuted() { return mutedState; },
    setVolume(v) { volState = v; calls.push(`setVolume:${v}`); },
    getVolume() { return volState; },
    getPlayerState() { return playerState; },
    getCurrentTime() { return 35.4; },
    getDuration() { return 210; },
    getVideoData() { return { video_id: adapter.videoId }; },
    loadVideoById(opts) {
      // CRITICAL INVARIANT: player MUST already be muted & volume 0 BEFORE loadVideoById!
      assert.equal(mutedState, true, "loadVideoById called while unmuted!");
      assert.equal(volState, 0, "loadVideoById called with non-zero volume!");
      calls.push(`loadVideoById:${opts.videoId}@${opts.startSeconds}`);
      playerState = 1;
    },
    cueVideoById(opts) { calls.push(`cueVideoById:${opts.videoId}`); playerState = 5; },
    playVideo() { calls.push("playVideo"); playerState = 1; },
    pauseVideo() { calls.push("pauseVideo"); playerState = 2; },
    stopVideo() { calls.push("stopVideo"); playerState = 0; },
    seekTo(t) { calls.push(`seekTo:${t}`); },
  };

  let cuedCount = 0;
  adapter.addEventListener("cued", () => { cuedCount++; });

  try {
    adapter.setDesiredAudio(0.85, false);
    await adapter.loadVideoId("dQw4w9WgXcQ", { startSeconds: 35, autoplay: false, prebuffer: true });

    // Trying to change volume or unmute during prepare MUST NOT call unMute() or setVolume(>0)!
    adapter.volume = 0.9;
    adapter.muted = false;
    assert.equal(calls.includes("unMute"), false, "Must NEVER unMute during prebuffer!");
    assert.equal(volState, 0, "Volume must remain 0 during prebuffer!");

    // Simulate YouTube firing state=1 (PLAYING) once buffered: must pause cleanly WITHOUT seekTo()!
    adapter._onState(1);
    assert.equal(cuedCount, 1);
    assert.equal(adapter._prebufferState, "parked");
    assert.equal(calls.some(c => c.startsWith("seekTo:")), false, "Must NEVER seekTo while parking (triggers YouTube auto-resume!)");
    assert.equal(calls.includes("unMute"), false, "Must remain muted after parking!");

    // Stray state=1 while parked must be immediately paused & kept silent
    adapter._onState(1);
    assert.equal(calls.includes("unMute"), false);
    assert.equal(playerState, 2);

    // ONLY when synchronized GO calls play() should it restore volume, unMute, and play!
    await adapter.play(35);
    assert.equal(mutedState, false);
    assert.equal(volState, 90);
    assert.equal(playerState, 1);
    assert.ok(calls.includes("unMute"));
  } finally {
    adapter.stop();
  }
});

test("YouTubeAudioAdapter falls back to cueVideoById if iframe fails to confirm silence before prebuffer", async () => {
  const adapter = new YouTubeAudioAdapter(null);
  const calls = [];
  adapter._ready = true;
  adapter.player = {
    mute() { calls.push("mute"); },
    unMute() { calls.push("unMute"); },
    isMuted() { return false; }, // Stubbornly refuses to confirm mute!
    setVolume() {},
    getVolume() { return 80; },
    getPlayerState() { return 2; },
    loadVideoById() { calls.push("loadVideoById"); },
    cueVideoById(opts) { calls.push(`cueVideoById:${opts.videoId}`); },
    playVideo() { calls.push("playVideo"); },
    pauseVideo() { calls.push("pauseVideo"); },
    stopVideo() {},
  };

  try {
    await adapter.loadVideoId("dQw4w9WgXcQ", { startSeconds: 10, autoplay: false, prebuffer: true });
    assert.equal(calls.includes("loadVideoById"), false, "Must NEVER call loadVideoById if silence is unconfirmed!");
    assert.ok(calls.includes("cueVideoById:dQw4w9WgXcQ"), "Must safely fall back to cueVideoById!");
  } finally {
    adapter.stop();
  }
});
