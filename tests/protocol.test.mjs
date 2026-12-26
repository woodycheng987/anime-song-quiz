import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

import {
  MAX_CUSTOM_PLAYLIST_TRACKS,
  sanitizeSettings,
  sanitizeCustomPlaylist,
  sanitizeCustomAvatar,
  sanitizeNickname,
  sanitizeRoomCode,
  generateRoomCode,
  isClimaxRound,
  getFinalRoundMultiplier,
  calcStreakBonus,
  calcCatchUpBonus,
  calcSpeedScore,
  calcSpeedScoreBreakdown,
  calcBuzzerScore,
  planMixModeSequence,
  computeAwards,
  timingSafeStringEqual,
} from "../worker/src/protocol.js";
import { assignUniqueChoices, buildCustomYtDeck, fetchMatchDeck } from "../worker/src/quiz-fetcher.js";
import { extractAppleAlbumId, classifyVgmGame, parseVgmSnapshot, resetVgmSnapshotCache } from "../worker/src/vgm.js";
import {
  MAX_PLAYLIST_TRACKS,
  mergeYoutubePlaylists,
  playlistToSoloQuestions,
  parseYoutubePlaylistId,
  cleanYoutubeTrackTitle,
  buildTitleFirstCharHint,
} from "../src/api/youtube-playlist.js";

test("generateRoomCode produces 6 uppercase non-ambiguous chars", () => {
  for (let i = 0; i < 30; i++) {
    const code = generateRoomCode();
    assert.equal(code.length, 6);
    assert.match(code, /^[A-Z2-9]{6}$/);
    assert.doesNotMatch(code, /[01OIL]/);
  }
});

test("sanitizeSettings validates ranges, swaps inverted years, and rejects invalid rules", () => {
  const s = sanitizeSettings({
    mode: "mix",
    mixModes: ["video", "vocaloid", "invalid"],
    rulePreset: "survival", // removed by user request!
    rounds: 15,
    answerSeconds: 30,
    revealSeconds: 0,
    hintsMode: "penalty",
    from: 2024,
    to: 2012,
    difficulty: "hard",
    ncOnly: true,
    audioStartPoint: "chorus",
  });

  assert.equal(s.mode, "mix");
  assert.deepEqual(s.mixModes, ["video", "vocaloid"]);
  assert.equal(s.rulePreset, "speed"); // falls back to default "speed"
  assert.equal(s.rounds, 15);
  assert.equal(s.answerSeconds, 30);
  assert.equal(s.revealSeconds, 0);
  assert.equal(s.hintsMode, "penalty");
  assert.equal(s.from, 2012);
  assert.equal(s.to, 2024);
  assert.equal(s.difficulty, "hard");
  assert.equal(s.ncOnly, true);
  assert.equal(s.audioStartPoint, "chorus");
});

test("sanitizeNickname and sanitizeRoomCode clean inputs safely", () => {
  assert.equal(sanitizeNickname("  小華\x00\n  "), "小華");
  assert.equal(sanitizeNickname("   "), "玩家");
  assert.equal(sanitizeNickname("a".repeat(30)).length, 16);
  assert.equal(sanitizeRoomCode(" k7m-9p2 "), "K7M9P2");
  assert.equal(sanitizeRoomCode("ab"), "");
});

test("calcSpeedScore rewards speed, first-blood (+40), weakened streaks (+5 cap +25), catch-up & climax x1.5", () => {
  assert.equal(calcSpeedScore({ correct: false, remainingMs: 15000, totalMs: 20000 }), 0);

  const instant = calcSpeedScore({ correct: true, remainingMs: 20000, totalMs: 20000, streakAfter: 1 });
  assert.equal(instant, 200);

  // Weakened streak: 3-streak = (3-1)*5 = +10; 10-streak capped at +25!
  assert.equal(calcStreakBonus(1), 0);
  assert.equal(calcStreakBonus(3), 10);
  assert.equal(calcStreakBonus(10), 25);

  const halfTimeWithStreak = calcSpeedScore({ correct: true, remainingMs: 10000, totalMs: 20000, streakAfter: 3 });
  // 100 + 50 + 10 = 160
  assert.equal(halfTimeWithStreak, 160);

  // First-blood (+40) + Catch-up (+35 for 300 gap on roundIndex >= 1) + Climax x1.5
  const comebackFirst = calcSpeedScoreBreakdown({
    correct: true,
    remainingMs: 10000,
    totalMs: 20000,
    streakAfter: 2,
    isFirstCorrect: true,
    leaderScore: 500,
    playerScore: 200,
    roundIndex: 8,
    isClimax: true,
  });
  // base 100 + speed 50 + first 40 + streak 5 + catchUp 35 = 230 * 1.5 = 345
  assert.equal(comebackFirst.firstBonus, 40);
  assert.equal(comebackFirst.streakBonus, 5);
  assert.equal(comebackFirst.catchUpBonus, 35);
  assert.equal(comebackFirst.total, 345);

  // Catch-up disabled on round 0, tiered & capped at +75
  assert.equal(calcCatchUpBonus({ leaderScore: 800, playerScore: 0, roundIndex: 0 }), 0);
  assert.equal(calcCatchUpBonus({ leaderScore: 800, playerScore: 0, roundIndex: 3 }), 75);

  // Climax rounds detection
  assert.equal(isClimaxRound(7, 10), false);
  assert.equal(isClimaxRound(8, 10), true);
  assert.equal(isClimaxRound(9, 10), true);
  assert.equal(isClimaxRound(4, 5), true);

  // Custom final-round multiplier validation & scoring (1..20x, strictly last round!)
  assert.equal(sanitizeSettings({ finalRoundMultiplier: 5 }).finalRoundMultiplier, 5);
  assert.equal(sanitizeSettings({ finalRoundMultiplier: 2.5 }).finalRoundMultiplier, 2.5);
  assert.equal(sanitizeSettings({ finalRoundMultiplier: 0.2 }).finalRoundMultiplier, 1);
  assert.equal(sanitizeSettings({ finalRoundMultiplier: 99 }).finalRoundMultiplier, 20);
  assert.equal(getFinalRoundMultiplier(8, 10, 5), 1);
  assert.equal(getFinalRoundMultiplier(9, 10, 5), 5);
  assert.equal(getFinalRoundMultiplier(0, 1, 5), 1);

  const megaComeback = calcSpeedScoreBreakdown({
    correct: true,
    remainingMs: 10000,
    totalMs: 20000,
    streakAfter: 1,
    isFirstCorrect: true,
    leaderScore: 600,
    playerScore: 100,
    roundIndex: 9,
    roundMultiplier: 5,
  });
  // (100 + 50 + 40 + 0 + 55) * 5 = 1225
  assert.equal(megaComeback.climaxMult, 5);
  assert.equal(megaComeback.total, 1225);

  const withHint = calcSpeedScore({ correct: true, remainingMs: 20000, totalMs: 20000, streakAfter: 1, hintsUsedCount: 2 });
  // (100*0.6 + 100*0.6) = 120
  assert.equal(withHint, 120);
});

test("calcBuzzerScore awards 200+weakened streak+catchup on correct and -50 on wrong", () => {
  assert.equal(calcBuzzerScore({ correct: false }), -50);
  assert.equal(calcBuzzerScore({ correct: true, streakAfter: 1 }), 200);
  // 4-streak -> +15 (weakened from +45!)
  assert.equal(calcBuzzerScore({ correct: true, streakAfter: 4 }), 215);
  // Catch-up +55 on 450 gap + Climax x1.5: (200 + 55) * 1.5 = 383
  assert.equal(calcBuzzerScore({ correct: true, streakAfter: 1, leaderScore: 450, playerScore: 0, roundIndex: 9, isClimax: true }), 383);
});

test("sanitizeCustomAvatar allows safe compressed data URLs and blocks unsafe schemes", () => {
  const okUrl = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
  assert.equal(sanitizeCustomAvatar(okUrl), okUrl);
  assert.equal(sanitizeCustomAvatar("data:image/svg+xml;base64,PHN2Zz4="), null);
  assert.equal(sanitizeCustomAvatar("https://evil.example/a.png"), null);
  assert.equal(sanitizeCustomAvatar("data:image/png;base64," + "A".repeat(40000)), null);
});

test("planMixModeSequence balances modes across rounds", () => {
  const seq = planMixModeSequence(12, ["audio", "video", "vocaloid"]);
  assert.equal(seq.length, 12);
  const counts = { audio: 0, video: 0, vocaloid: 0 };
  for (const m of seq) counts[m]++;
  assert.equal(counts.audio, 4);
  assert.equal(counts.video, 4);
  assert.equal(counts.vocaloid, 4);
});

test("computeAwards identifies fastest, streak, lone wolf, and encyclopedia winners", () => {
  const players = [
    { id: "p1", nickname: "A", avatarId: "fox", spectator: false, score: 500, correctCount: 3, totalAnswerMs: 6000, maxStreak: 3, soloCorrectCount: 0 },
    { id: "p2", nickname: "B", avatarId: "cat", spectator: false, score: 350, correctCount: 2, totalAnswerMs: 2400, maxStreak: 1, soloCorrectCount: 2 },
  ];
  const awards = computeAwards(players, [{}, {}, {}, {}]);
  assert.equal(awards.find(a => a.id === "speed").playerId, "p2");
  assert.equal(awards.find(a => a.id === "streak").playerId, "p1");
  assert.equal(awards.find(a => a.id === "lone").playerId, "p2");
  assert.equal(awards.find(a => a.id === "accuracy").playerId, "p1");
});

test("timingSafeStringEqual checks exact equality", () => {
  assert.equal(timingSafeStringEqual("abc123", "abc123"), true);
  assert.equal(timingSafeStringEqual("abc123", "abc124"), false);
  assert.equal(timingSafeStringEqual("abc", "abcd"), false);
});

test("sanitizeSettings accepts 50 rounds, animePool, vocaPool, and 12 reactions", () => {
  const s = sanitizeSettings({
    rounds: 50,
    difficulty: "hard",
    animePool: "seasonal",
    rankingSource: "annict",
    vocaPool: "recent_hot",
  });
  assert.equal(s.rounds, 50);
  assert.equal(s.difficulty, "hard");
  assert.equal(s.animePool, "seasonal");
  assert.equal(s.rankingSource, "annict");
  assert.equal(s.vocaPool, "recent_hot");

  const s2 = sanitizeSettings({ animePool: "popular_top100", rankingSource: "bangumi", vocaPool: "classic_hot" });
  assert.equal(s2.animePool, "popular_top100");
  assert.equal(s2.rankingSource, "bangumi");
  assert.equal(s2.vocaPool, "classic_hot");

  const bad = sanitizeSettings({ animePool: "bogus", rankingSource: "anilist", vocaPool: "bogus" });
  assert.equal(bad.animePool, "random");
  assert.equal(bad.rankingSource, "bangumi");
  assert.equal(bad.vocaPool, "hot");
});

test("assignUniqueChoices guarantees zero repeated choices across 50 rounds x 6 choices", () => {
  const items = Array.from({ length: 50 }, (_, i) => ({
    id: `th${i}`,
    correctId: `ans_${i}`,
    animeDisplay: `Anime Answer ${i}`,
  }));
  const nameMap = new Map();
  for (const it of items) nameMap.set(it.correctId, it.animeDisplay);
  for (let d = 0; d < 280; d++) {
    nameMap.set(`dist_${d}`, `Distractor Title ${d}`);
  }

  const out = assignUniqueChoices(items, nameMap, 6);
  assert.equal(out.length, 50);

  const seenIds = new Set();
  const seenLabels = new Set();
  for (const round of out) {
    assert.equal(round.choices.length, 6);
    assert.ok(round.choices.some(c => c.id === round.correctId));
    for (const c of round.choices) {
      assert.equal(seenIds.has(c.id), false, `duplicate choice id: ${c.id}`);
      assert.equal(seenLabels.has(c.label.toLowerCase()), false, `duplicate choice label: ${c.label}`);
      seenIds.add(c.id);
      seenLabels.add(c.label.toLowerCase());
    }
  }
  assert.equal(seenIds.size, 300);
});

test("sanitizeCustomPlaylist validates tracks, deduplicates ytIds, and rejects empty", () => {
  assert.equal(sanitizeCustomPlaylist(null), null);
  assert.equal(sanitizeCustomPlaylist({ title: "Empty", tracks: [{ ytId: "bad", title: "x" }] }), null);

  const clean = sanitizeCustomPlaylist({
    title: "  我的動漫歌單 \n",
    tracks: [
      { ytId: "dQw4w9WgXcQ", title: "Never Gonna Give You Up", channel: "Rick Astley", year: 2009 },
      { ytId: "dQw4w9WgXcQ", title: "Duplicate Video", channel: "Dup", year: 2010 },
      { ytId: "short", title: "Invalid ID" },
      { ytId: "9bZkp7q19f0", title: "Gangnam Style", channel: "PSY", year: 2012 },
      { ytId: "kJQP7kiw5Fk", title: "Despacito", channel: "Luis Fonsi", year: 2017 },
    ],
  });
  assert.ok(clean);
  assert.equal(clean.title, "我的動漫歌單");
  assert.equal(clean.tracks.length, 3);
  assert.equal(clean.tracks[0].ytId, "dQw4w9WgXcQ");
  assert.equal(clean.tracks[0].year, 2009);
});

test("buildCustomYtDeck generates zero-repeat choices and reserves spares", () => {
  const tracks = Array.from({ length: 40 }, (_, i) => ({
    ytId: `vid${String(i).padStart(8, "0")}`,
    title: `Song Title ${i}`,
    channel: `Channel ${i}`,
    year: 2020,
  }));
  const { deck, vocaSpares } = buildCustomYtDeck(
    { title: "My Playlist", tracks },
    { rounds: 8, difficulty: "normal" }, // 8 * 4 = 32 <= 40
  );
  assert.equal(deck.length, 8);
  assert.equal(vocaSpares.length, 6);

  const seenChoiceIds = new Set();
  for (const q of deck) {
    assert.equal(q.mode, "yt_playlist");
    assert.equal(q.choices.length, 4);
    assert.ok(q.ytRandomStartSec >= 25 && q.ytRandomStartSec <= 74);
    assert.match(q.artists, /^共 \d+ 字$/);
    for (const c of q.choices) {
      assert.equal(seenChoiceIds.has(c.id), false);
      seenChoiceIds.add(c.id);
    }
  }
  assert.equal(seenChoiceIds.size, 32);
});

test("parseYoutubePlaylistId, cleanYoutubeTrackTitle, and buildTitleFirstCharHint work cleanly", () => {
  assert.equal(
    parseYoutubePlaylistId("https://www.youtube.com/playlist?list=PL1234567890abcdef"),
    "PL1234567890abcdef",
  );
  assert.equal(
    parseYoutubePlaylistId("https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=OLAK5uy_abc123456789"),
    "OLAK5uy_abc123456789",
  );
  assert.equal(parseYoutubePlaylistId("PLrawPlaylistId12345"), "PLrawPlaylistId12345");
  assert.equal(parseYoutubePlaylistId("dQw4w9WgXcQ"), ""); // 11-char single video ID is not a playlist ID

  assert.equal(cleanYoutubeTrackTitle("YOASOBI「アイドル」 [Official Music Video] (4K)"), "YOASOBI「アイドル」");
  assert.equal(cleanYoutubeTrackTitle("米津玄師 - Lemon 【公式MV】"), "米津玄師 - Lemon");
  assert.equal(buildTitleFirstCharHint("紅蓮華"), "共 3 字");
});

test("Custom YouTube playlist supports up to 2,000 tracks end-to-end (50 rounds x 6 unique choices)", () => {
  assert.equal(MAX_PLAYLIST_TRACKS, 2000);
  assert.equal(MAX_CUSTOM_PLAYLIST_TRACKS, 2000);

  const rawTracks = Array.from({ length: 2150 }, (_, i) => ({
    ytId: `yt${String(i).padStart(9, "0")}`,
    title: `Mega Track #${i + 1}`,
    channel: `Artist ${i % 50}`,
    year: 2015 + (i % 10),
  }));

  const clean = sanitizeCustomPlaylist({ title: "2000 首超級歌單", tracks: rawTracks });
  assert.ok(clean);
  assert.equal(clean.tracks.length, 2000);

  const { deck, vocaSpares } = buildCustomYtDeck(clean, { rounds: 50, difficulty: "hard" });
  assert.equal(deck.length, 50);
  assert.equal(vocaSpares.length, 6);

  const seenChoiceIds = new Set();
  for (const q of deck) {
    assert.equal(q.choices.length, 6);
    for (const c of q.choices) {
      assert.equal(seenChoiceIds.has(c.id), false);
      seenChoiceIds.add(c.id);
    }
  }
  assert.equal(seenChoiceIds.size, 300);
});

test("mergeYoutubePlaylists mixes multiple playlists with dedup, source tags, and fair 2,000 cap", () => {
  const plA = {
    id: "ytpl_A",
    title: "西洋",
    tracks: [
      { ytId: "aaaaaaaaaa1", title: "Pop 1", channel: "Ch A", year: 2020 },
      { ytId: "shared00001", title: "Shared Hit", channel: "Ch S", year: 2021 },
      { ytId: "aaaaaaaaaa2", title: "Pop 2", channel: "Ch A", year: 2022 },
    ],
  };
  const plB = {
    id: "ytpl_B",
    title: "宅宅歌單",
    tracks: [
      { ytId: "bbbbbbbbbb1", title: "Anime 1", channel: "Ch B", year: 2023 },
      { ytId: "shared00001", title: "Shared Hit Dup", channel: "Ch S", year: 2021 },
      { ytId: "bbbbbbbbbb2", title: "Anime 2", channel: "Ch B", year: 2024 },
    ],
  };

  const mixed = mergeYoutubePlaylists([plA, plB]);
  assert.ok(mixed);
  assert.equal(mixed.title, "西洋 ＋ 宅宅歌單");
  assert.equal(mixed.sourceCount, 2);
  assert.equal(mixed.duplicateCount, 1);
  assert.equal(mixed.truncated, false);
  assert.equal(mixed.tracks.length, 5);
  // Round-robin interleaved: A[0], B[0], A[1], B[1], A[2]
  assert.equal(mixed.tracks[0].source, "西洋");
  assert.equal(mixed.tracks[1].source, "宅宅歌單");

  // Solo questions and Worker deck preserve per-track source label
  const soloQs = playlistToSoloQuestions(mixed);
  assert.equal(soloQs[0].type, "YT 歌單 · 西洋");
  assert.equal(soloQs[1].type, "YT 歌單 · 宅宅歌單");

  const sanitized = sanitizeCustomPlaylist({ title: mixed.title, tracks: mixed.tracks });
  assert.equal(sanitized.tracks[0].source, "西洋");
  const { deck } = buildCustomYtDeck(sanitized, { rounds: 5, difficulty: "easy" });
  assert.ok(deck.some(q => q.type === "YT 歌單 · 西洋"));
  assert.ok(deck.some(q => q.type === "YT 歌單 · 宅宅歌單"));

  // Fair cap when combined tracks > 2,000: smaller playlist (500) is NOT starved by larger (1,800)
  const bigA = {
    id: "ytpl_bigA",
    title: "超大歌單A",
    tracks: Array.from({ length: 1800 }, (_, i) => ({
      ytId: `a${String(i).padStart(10, "0")}`,
      title: `Track A${i}`,
      channel: "ChA",
      year: 2020,
    })),
  };
  const midB = {
    id: "ytpl_midB",
    title: "歌單B",
    tracks: Array.from({ length: 500 }, (_, i) => ({
      ytId: `b${String(i).padStart(10, "0")}`,
      title: `Track B${i}`,
      channel: "ChB",
      year: 2021,
    })),
  };
  const capped = mergeYoutubePlaylists([bigA, midB]);
  assert.equal(capped.tracks.length, 2000);
  assert.equal(capped.truncated, true);
  const countB = capped.tracks.filter(t => t.source === "歌單B").length;
  const countA = capped.tracks.filter(t => t.source === "超大歌單A").length;
  assert.equal(countB, 500);
  assert.equal(countA, 1500);
});

test("VGM mode settings, OSTDB Apple Music ID parsing, classification, and mocked deck generation", async () => {
  const s = sanitizeSettings({ mode: "vgm", vgmPool: "jrpg_acg", mixModes: ["audio", "vgm"] });
  assert.equal(s.mode, "vgm");
  assert.equal(s.vgmPool, "jrpg_acg");
  assert.deepEqual(s.mixModes, ["audio", "vgm"]);
  assert.equal(sanitizeSettings({ vgmPool: "bogus" }).vgmPool, "popular");

  assert.equal(
    extractAppleAlbumId("https://music.apple.com/us/album/undertale-soundtrack/6813342945?uo=4"),
    "6813342945",
  );
  assert.equal(extractAppleAlbumId("https://open.spotify.com/album/123"), "");

  assert.equal(classifyVgmGame("Persona 5 Royal").isJrpg, true);
  assert.equal(classifyVgmGame("Hollow Knight: Silksong").isJrpg, true);
  assert.equal(classifyVgmGame("The Witcher 3: Wild Hunt").isPopular, true);
  assert.equal(classifyVgmGame("Obscure Indie Test 999").isPopular, false);

  resetVgmSnapshotCache();
  const mockSnapshot = {
    v: 1,
    audioPrefix: "https://audio-ssl.itunes.apple.com/itunes-assets/",
    coverPrefix: "https://is1-ssl.mzstatic.com/image/thumb/",
    games: Array.from({ length: 12 }, (_, i) => [
      5000 + i,
      `Final Fantasy Test ${i + 1}`,
      3, // popular | jrpg_acg
      2020,
      `FF Test ${i + 1} OST`,
      `Music/v4/test_${100000 + i}/500x500bb.jpg`,
      `ff-test-${i + 1}`,
      String(100000 + i),
      [[(100000 + i) * 10 + 1, `Battle Theme ${100000 + i}`, "Nobuo Uematsu", `AudioPreview/v4/test_${100000 + i}.m4a`]],
    ]),
  };

  const parsed = parseVgmSnapshot(mockSnapshot);
  assert.equal(parsed.all.length, 12);
  assert.equal(parsed.popular.length, 12);
  assert.equal(parsed.jrpg_acg.length, 12);

  const mockFetch = async url => {
    const u = String(url);
    if (u.includes("vgm-catalog.json")) {
      return { ok: true, status: 200, json: async () => mockSnapshot };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const { deck } = await fetchMatchDeck(
    sanitizeSettings({ mode: "vgm", vgmPool: "jrpg_acg", rounds: 5, difficulty: "normal" }),
    mockFetch,
  );
  assert.equal(deck.length, 5);
  for (const q of deck) {
    assert.equal(q.mode, "vgm");
    assert.equal(q.choices.length, 4);
    assert.ok(q.mediaToken && q.mediaToken.length >= 12);
    assert.match(q.mediaUrl, /^https:\/\/audio-ssl\.itunes\.apple\.com\//);
    assert.match(q.cover, /500x500bb\.jpg$/);
    assert.equal(q.artists, "Nobuo Uematsu");
    assert.equal(q.year, 2020);
  }
});

test("Bundled VGM catalog snapshot parses cleanly with rich pools and valid Apple audio URLs", () => {
  const snapPath = resolve(process.cwd(), "assets/data/vgm-catalog.json");
  assert.ok(existsSync(snapPath), "assets/data/vgm-catalog.json must exist");
  const raw = JSON.parse(readFileSync(snapPath, "utf8"));
  const parsed = parseVgmSnapshot(raw);
  assert.ok(parsed && parsed.all.length >= 700, `Expected >=700 games, got ${parsed && parsed.all.length}`);
  assert.ok(parsed.popular.length >= 450, `Expected >=450 popular games, got ${parsed.popular.length}`);
  assert.ok(parsed.jrpg_acg.length >= 150, `Expected >=150 JRPG/ACG games, got ${parsed.jrpg_acg.length}`);
  for (const sample of parsed.jrpg_acg.slice(0, 20)) {
    assert.ok(sample.tracks.length >= 1);
    assert.match(sample.tracks[0].audioUrl, /^https:\/\/audio-ssl\.itunes\.apple\.com\//);
    if (sample.cover) assert.match(sample.cover, /^https:\/\/is1-ssl\.mzstatic\.com\//);
  }
});
