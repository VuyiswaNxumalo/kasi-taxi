// Loads ranks, routes and stops from a JSON file you maintain by hand (data/ranks.json).
// Every entry is checked with the same rules as the Add form. Bad entries are skipped and reported,
// never crash the server. Safe to run on every start: anything already loaded is left alone.
const fs = require('node:fs');
const v = require('./validate');

function loadRanksFile(db, file) {
  const report = { ranksAdded: 0, routesAdded: 0, skipped: 0, errors: [] };
  if (!file || !fs.existsSync(file)) return report;

  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { report.errors.push(`Could not read ${file}: ${e.message}`); return report; }
  if (!Array.isArray(data)) { report.errors.push('The file must contain a list of ranks: [ { ... }, { ... } ]'); return report; }

  const admin = db.prepare(`SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1`).get();
  const findRank = db.prepare('SELECT id FROM ranks WHERE lower(name) = lower(?) AND lower(area) = lower(?) AND is_sample = 0');
  const insRank = db.prepare(`INSERT INTO ranks (name, area, lat, lng, status, is_sample, created_by) VALUES (?, ?, ?, ?, 'approved', 0, ?)`);
  const findRoute = db.prepare('SELECT id FROM routes WHERE rank_id = ? AND lower(destination) = lower(?)');
  const insRoute = db.prepare(`INSERT INTO routes
    (rank_id, destination, fare_rands, first_taxi, last_taxi, ride_minutes, peak_start, peak_end, peak_wait_min, status, is_sample, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', 0, ?)`);
  const insStop = db.prepare('INSERT INTO route_stops (route_id, position, name, minutes_from_rank, note, is_sample) VALUES (?, ?, ?, ?, ?, 0)');

  data.forEach((entry, i) => {
    const label = `Entry ${i + 1}${entry && entry.name ? ` (${entry.name})` : ''}`;
    const fail = (msg) => { report.errors.push(`${label}: ${msg}`); report.skipped += 1; };
    if (!entry || typeof entry !== 'object') return fail('must be an object.');

    const name = v.cleanText(entry.name, 3, 60);
    const area = v.cleanText(entry.area, 2, 60);
    if (!name || !area) return fail('needs a name (3 to 60 characters) and an area (2 to 60).');
    const lat = entry.lat == null ? null : v.numInRange(entry.lat, -35, -22);
    const lng = entry.lng == null ? null : v.numInRange(entry.lng, 16, 33);
    if ((entry.lat != null && lat === null) || (entry.lng != null && lng === null)) return fail('latitude or longitude looks wrong for South Africa.');

    // Check every route BEFORE writing anything, so a rank is added completely or not at all.
    const routes = [];
    for (const [j, raw] of (Array.isArray(entry.routes) ? entry.routes : []).entries()) {
      const p = v.parseRoute(raw || {});
      if (p.error) return fail(`route ${j + 1}: ${p.error}`);
      let stops = null;
      if (raw.stops != null && !(Array.isArray(raw.stops) && raw.stops.length === 0)) {
        const st = v.parseStops(raw.stops, p.value.ride_minutes);
        if (st.error) return fail(`route ${j + 1} (${p.value.destination}): ${st.error}`);
        stops = st.value;
      }
      routes.push({ ...p.value, stops });
    }

    db.exec('BEGIN');
    try {
      let rank = findRank.get(name, area);
      if (!rank) {
        rank = { id: Number(insRank.run(name, area, lat, lng, admin ? admin.id : null).lastInsertRowid) };
        report.ranksAdded += 1;
      }
      for (const r of routes) {
        if (findRoute.get(rank.id, r.destination)) continue;
        const routeId = Number(insRoute.run(rank.id, r.destination, r.fare_rands, r.first_taxi, r.last_taxi, r.ride_minutes,
          r.peak_start, r.peak_end, r.peak_wait_min, admin ? admin.id : null).lastInsertRowid);
        if (r.stops) for (const st of r.stops) insStop.run(routeId, st.position, st.name, st.minutes_from_rank, st.note);
        report.routesAdded += 1;
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); fail(e.message); }
  });
  return report;
}

module.exports = { loadRanksFile };
