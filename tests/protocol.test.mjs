import test from "node:test";
import assert from "node:assert/strict";

import {
  sanitizeSettings,
  sanitizeNickname,
  sanitizeRoomCode,
  generateRoomCode,
  calcSpeedScore,
  calcBuzzerScore,
  planMixModeSequence,
  computeAwards,
  timingSafeStringEqual,
} from "../worker/src/protocol.js";
import { assignUniqueChoices } from "../worker/src/quiz-fetcher.js";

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

test("calcSpeedScore rewards speed, streaks, and applies hint penalty", () => {
  assert.equal(calcSpeedScore({ correct: false, remainingMs: 15000, totalMs: 20000 }), 0);

  const instant = calcSpeedScore({ correct: true, remainingMs: 20000, totalMs: 20000, streakAfter: 1 });
  assert.equal(instant, 200);

  const halfTimeWithStreak = calcSpeedScore({ correct: true, remainingMs: 10000, totalMs: 20000, streakAfter: 3 });
  // 100 + 50 + 30 (2 * 15) = 180
  assert.equal(halfTimeWithStreak, 180);

  const withHint = calcSpeedScore({ correct: true, remainingMs: 20000, totalMs: 20000, streakAfter: 1, hintsUsedCount: 2 });
  // (200 * 0.6) = 120
  assert.equal(withHint, 120);
});

test("calcBuzzerScore awards 200+streak on correct and -50 on wrong", () => {
  assert.equal(calcBuzzerScore({ correct: false }), -50);
  assert.equal(calcBuzzerScore({ correct: true, streakAfter: 1 }), 200);
  assert.equal(calcBuzzerScore({ correct: true, streakAfter: 4 }), 245);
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
    vocaPool: "recent_hot",
  });
  assert.equal(s.rounds, 50);
  assert.equal(s.difficulty, "hard");
  assert.equal(s.animePool, "seasonal");
  assert.equal(s.vocaPool, "recent_hot");

  const s2 = sanitizeSettings({ animePool: "popular_top100", vocaPool: "classic_hot" });
  assert.equal(s2.animePool, "popular_top100");
  assert.equal(s2.vocaPool, "classic_hot");

  const bad = sanitizeSettings({ animePool: "bogus", vocaPool: "bogus" });
  assert.equal(bad.animePool, "random");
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
