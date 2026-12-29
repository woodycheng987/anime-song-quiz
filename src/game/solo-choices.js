/* =========================================================================
 * Pure Solo Choice Builder & Playlist Ordering Helpers
 * Zero DOM dependencies — guarantees choices NEVER disappear, NEVER stall
 * on network top-ups when titles exist, and recycle LRU oldest choices
 * gracefully once a bounded pool wraps around.
 * ========================================================================= */

export function normalizeChoiceLabel(label) {
  return String(label || "").trim().toLowerCase();
}

function localShuffle(arr, randFn = Math.random) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(randFn() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Counts how many distinct distractor labels (excluding the current answer)
 * currently exist in `nameMap`.
 */
export function countAvailableDistractors(nameMap, currentQuestion) {
  if (!nameMap || !currentQuestion) return 0;
  const curId = String(currentQuestion.animeId);
  const curNorm = normalizeChoiceLabel(currentQuestion.animeDisplay);
  const seenNorms = new Set(curNorm ? [curNorm] : []);
  let count = 0;
  for (const [id, disp] of nameMap.entries()) {
    const sid = String(id);
    const norm = normalizeChoiceLabel(disp);
    if (!norm || sid === curId || seenNorms.has(norm)) continue;
    seenNorms.add(norm);
    count++;
  }
  return count;
}

/**
 * Races a promise against a bounded timeout so an unresponsive upstream API
 * can NEVER leave the player staring at empty choices.
 */
export function withTimeout(promise, ms = 2500) {
  let timer = null;
  const timeoutPromise = new Promise(resolve => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms);
  });
  return Promise.race([
    Promise.resolve(promise).then(value => ({ timedOut: false, value })),
    timeoutPromise,
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Orders a custom playlist for Solo `S.pool.pop()` execution (end of array is played FIRST):
 * recently played tracks go to the bottom (beginning of array), and fresh unheard tracks
 * sit at the top (end of array), each independently shuffled.
 */
export function orderPlaylistFreshFirst(questions, recentSet, randFn = Math.random) {
  const list = Array.isArray(questions) ? questions : [];
  const recent = [];
  const fresh = [];
  for (const q of list) {
    if (!q) continue;
    if (recentSet && recentSet.has(String(q.id))) recent.push(q);
    else fresh.push(q);
  }
  localShuffle(recent, randFn);
  localShuffle(fresh, randFn);
  return [...recent, ...fresh];
}

function recordUsedChoice(state, id, label) {
  const sid = String(id);
  const norm = normalizeChoiceLabel(label);
  if (!state.usedChoiceOrder) state.usedChoiceOrder = [];

  // Move existing entry to the newest end so LRU eviction is strictly accurate
  const existingIdx = state.usedChoiceOrder.findIndex(
    e => e.id === sid || (norm && e.norm === norm),
  );
  if (existingIdx !== -1) state.usedChoiceOrder.splice(existingIdx, 1);

  state.usedChoiceOrder.push({ id: sid, norm });
  state.usedChoiceIds.add(sid);
  if (norm) state.usedChoiceLabels.add(norm);
}

function recycleOldestUsedChoices(state, keepRecentCount) {
  if (!Array.isArray(state.usedChoiceOrder) || state.usedChoiceOrder.length <= keepRecentCount) {
    return false;
  }
  const keep = Math.max(0, keepRecentCount);
  const kept = keep > 0 ? state.usedChoiceOrder.slice(-keep) : [];
  state.usedChoiceOrder = kept;
  state.usedChoiceIds.clear();
  state.usedChoiceLabels.clear();
  for (const item of kept) {
    state.usedChoiceIds.add(item.id);
    if (item.norm) state.usedChoiceLabels.add(item.norm);
  }
  return true;
}

/**
 * Synchronously builds `choiceCount` options (1 correct + `choiceCount - 1` unique distractors)
 * from `state.nameMap`. Guarantees:
 * 1. Correct answer is ALWAYS included.
 * 2. Zero duplicate labels within a round.
 * 3. Strictly avoids repeating choices across rounds while fresh titles exist.
 * 4. Smoothly recycles ONLY the oldest used choices (LRU) once a bounded pool wraps around,
 *    protecting recent rounds from back-to-back repeats without starving or blocking the UI.
 */
export function selectSoloChoices(state, q, choiceCount = 4, randFn = Math.random) {
  const n = Math.max(2, Number(choiceCount) || 4);
  const need = n - 1;
  const curId = String(q.animeId);
  const curNorm = normalizeChoiceLabel(q.animeDisplay);

  if (!state.usedChoiceOrder) state.usedChoiceOrder = [];

  const upcomingPool = state.cfg && state.cfg.mode === "yt_playlist"
    ? (state.pool || []).slice(-20)
    : (state.pool || []);
  const upcomingIds = new Set(upcomingPool.map(item => String(item.animeId)));
  const upcomingLabels = new Set(
    upcomingPool.map(item => normalizeChoiceLabel(item.animeDisplay)).filter(Boolean),
  );

  const collectFresh = () => {
    const fresh = [];
    const seenNorms = new Set(curNorm ? [curNorm] : []);
    for (const [id, disp] of state.nameMap.entries()) {
      const sid = String(id);
      const norm = normalizeChoiceLabel(disp);
      if (!norm || sid === curId || seenNorms.has(norm)) continue;
      if (state.usedChoiceIds.has(sid) || state.usedChoiceLabels.has(norm)) continue;
      if (upcomingIds.has(sid) || upcomingLabels.has(norm)) continue;
      seenNorms.add(norm);
      fresh.push({ id, label: disp, norm });
    }
    return fresh;
  };

  let fresh = collectFresh();
  const initialFreshCount = fresh.length;
  const totalAvailable = countAvailableDistractors(state.nameMap, q);

  // If fresh ran dry simply because older rounds consumed the pool, evict ONLY the oldest used
  // entries (keeping the most recent ~6 rounds locked out!) so options stay fresh & instant.
  if (fresh.length < need && totalAvailable >= need && state.usedChoiceOrder.length > 0) {
    const keepRecent = Math.min(Math.floor(totalAvailable * 0.45), n * 6);
    if (recycleOldestUsedChoices(state, keepRecent)) {
      fresh = collectFresh();
    }
  }

  localShuffle(fresh, randFn);
  const roundUsedIds = new Set([curId]);
  const roundUsedLabels = new Set(curNorm ? [curNorm] : []);
  const picks = [];

  // Tier 1: Strictly unused + not queued soon
  for (const c of fresh) {
    if (picks.length >= need) break;
    roundUsedIds.add(String(c.id));
    roundUsedLabels.add(c.norm);
    picks.push({ id: c.id, label: c.label });
  }

  // Tier 2: Unused across session (even if queued in upcoming pool for small playlists)
  if (picks.length < need) {
    const unusedOthers = localShuffle([...state.nameMap.entries()], randFn);
    for (const [id, disp] of unusedOthers) {
      if (picks.length >= need) break;
      const sid = String(id);
      const norm = normalizeChoiceLabel(disp);
      if (!norm || roundUsedIds.has(sid) || roundUsedLabels.has(norm)) continue;
      if (state.usedChoiceIds.has(sid) || state.usedChoiceLabels.has(norm)) continue;
      roundUsedIds.add(sid);
      roundUsedLabels.add(norm);
      picks.push({ id, label: disp });
    }
  }

  // Tier 3 (small pool last resort): Least-recently-used first, NEVER repeating last round if avoidable
  if (picks.length < need) {
    const recencyRank = new Map();
    state.usedChoiceOrder.forEach((entry, idx) => {
      recencyRank.set(entry.id, idx);
      if (entry.norm) recencyRank.set(`n:${entry.norm}`, idx);
    });
    const candidates = localShuffle([...state.nameMap.entries()], randFn).sort((a, b) => {
      const rankA = Math.max(
        recencyRank.get(String(a[0])) ?? -1,
        recencyRank.get(`n:${normalizeChoiceLabel(a[1])}`) ?? -1,
      );
      const rankB = Math.max(
        recencyRank.get(String(b[0])) ?? -1,
        recencyRank.get(`n:${normalizeChoiceLabel(b[1])}`) ?? -1,
      );
      return rankA - rankB;
    });
    for (const [id, disp] of candidates) {
      if (picks.length >= need) break;
      const sid = String(id);
      const norm = normalizeChoiceLabel(disp);
      if (!norm || roundUsedIds.has(sid) || roundUsedLabels.has(norm)) continue;
      roundUsedIds.add(sid);
      roundUsedLabels.add(norm);
      picks.push({ id, label: disp });
    }
  }

  // Record every displayed choice in LRU recency order
  recordUsedChoice(state, q.animeId, q.animeDisplay);
  for (const p of picks) {
    recordUsedChoice(state, p.id, p.label);
  }

  const options = localShuffle([{ id: q.animeId, label: q.animeDisplay }, ...picks], randFn);
  return {
    options,
    needsBackgroundTopUp: initialFreshCount < need * 3,
    hasFullChoices: picks.length >= need,
  };
}
