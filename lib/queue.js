// Turn recent queue reports into one honest summary for a rank.
// Input rows are ONE report per user (their latest), already limited to the freshness window.
// We use the most common answer (the mode). On a tie, the more recent answer wins.
// One person tapping many times can never outweigh several different people.

function summarizeReports(rows) {
  if (!rows || rows.length === 0) return null;
  const tally = new Map();
  for (const r of rows) {
    const t = tally.get(r.level) || { count: 0, newest: Infinity };
    t.count += 1;
    t.newest = Math.min(t.newest, r.age_min); // smaller age = more recent
    tally.set(r.level, t);
  }
  let best = null;
  for (const [level, t] of tally) {
    if (!best || t.count > best.count || (t.count === best.count && t.newest < best.newest)) {
      best = { level, count: t.count, newest: t.newest };
    }
  }
  const newestAge = Math.min(...rows.map((r) => r.age_min));
  return { level: best.level, count: rows.length, agree: best.count, ageMin: newestAge };
}

module.exports = { summarizeReports };
