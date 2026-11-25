// Sample data so the app is usable on first run.
// EVERYTHING here is made up for demonstration. Ranks, fares and times are NOT verified facts.
// Real data is meant to come from commuters and local contributors using the app.
const path = require('node:path');
const { hashPassword } = require('./auth');
const { loadRanksFile } = require('./lib/importer');

const TEST_USERS = [
  { username: 'commuter1',    display_name: 'Test Commuter',    role: 'commuter',    password: process.env.SEED_COMMUTER_PW    || 'Commuter#2026' },
  { username: 'contributor1', display_name: 'Test Contributor', role: 'contributor', password: process.env.SEED_CONTRIBUTOR_PW || 'Contrib#2026' },
  { username: 'admin1',       display_name: 'Test Admin',       role: 'admin',       password: process.env.SEED_ADMIN_PW       || 'Admin#2026' },
];

// [rank name, area, lat, lng, [ [destination, fare, first, last, ride, peakStart, peakEnd, peakWait], ... ]]
const SAMPLE_RANKS = [
  ['Sample Rank A (Ivory Park)', 'Ivory Park, Tembisa', -25.9005, 28.2090, [
    ['Rosebank',        28, '04:30', '20:00', 55, '05:30', '07:30', 30],
    ['Sandton',         26, '04:30', '20:30', 45, '05:30', '07:30', 30],
    ['Johannesburg CBD',30, '04:00', '21:00', 60, '05:00', '07:30', 25],
  ]],
  ['Sample Rank B (Ivory Park)', 'Ivory Park, Tembisa', -25.8960, 28.2150, [
    ['Midrand',         18, '05:00', '19:30', 25, '06:00', '08:00', 15],
    ['Tembisa Hospital',12, '05:00', '20:00', 15, '06:30', '08:00', 10],
  ]],
  ['Sample Rank C (Cosmo City)', 'Cosmo City', -26.0050, 27.9330, [
    ['Johannesburg CBD',32, '04:30', '20:00', 50, '05:30', '07:30', 30],
    ['Randburg',        20, '05:00', '20:00', 25, '06:00', '08:00', 20],
    ['Sandton',         22, '05:00', '20:00', 30, '06:00', '08:00', 25],
  ]],
  ['Sample Rank D (Siyabuswa)', 'Siyabuswa', -25.1100, 29.0450, [
    ['Marble Hall',     35, '05:00', '17:00', 60, '06:00', '08:00', 20],
    ['Groblersdal',     30, '05:00', '17:30', 45, '06:00', '08:00', 15],
    ['Pretoria',        70, '03:30', '15:00', 150,'04:00', '06:00', 30],
  ]],
];

// Sample stops, keyed by "rank name|destination". Also made up: landmarks and minutes are examples only.
// [stop name, minutes from the rank, what to do after getting off]
const SAMPLE_STOPS = {
  'Sample Rank A (Ivory Park)|Rosebank': [
    ['Tembisa Hospital', 12, 'Hospital is across the road'],
    ['Midrand Gautrain Station', 30, 'Change here for the train to Rosebank'],
    ['Sandton City', 42, 'Ask the marshal for the Rosebank taxi'],
    ['Rosebank Mall', 55, 'Last stop. Walk 3 min to the Gautrain station'],
  ],
  'Sample Rank A (Ivory Park)|Sandton': [
    ['Midrand Gautrain Station', 25, null],
    ['Sandton City', 45, 'Last stop. The mall entrance is next to the rank'],
  ],
  'Sample Rank D (Siyabuswa)|Marble Hall': [
    ['Groblersdal Rank', 40, 'Many people change taxis here'],
    ['Marble Hall Spar', 55, 'Say "Spar" so the driver knows where to stop'],
    ['Marble Hall Taxi Rank', 60, 'Last stop'],
  ],
  'Sample Rank C (Cosmo City)|Johannesburg CBD': [
    ['Randburg Rank', 25, 'Change here for taxis to Sandton'],
    ['Maponya Corner', 40, 'Close to the Park Station walkway'],
    ['Noord Street Rank', 50, 'Last stop. Park Station is a 5 min walk'],
  ],
};

function seedStops(db) {
  if (db.prepare('SELECT COUNT(*) AS n FROM route_stops').get().n > 0) return;
  const find = db.prepare(`SELECT r.id FROM routes r JOIN ranks k ON k.id = r.rank_id WHERE k.name = ? AND r.destination = ? AND r.is_sample = 1`);
  const ins = db.prepare('INSERT INTO route_stops (route_id, position, name, minutes_from_rank, note, is_sample) VALUES (?, ?, ?, ?, ?, 1)');
  for (const [key, stops] of Object.entries(SAMPLE_STOPS)) {
    const [rank, dest] = key.split('|');
    const row = find.get(rank, dest);
    if (!row) continue;
    stops.forEach(([name, minutes, note], i) => ins.run(row.id, i + 1, name, minutes, note));
  }
}

function seedIfEmpty(db) {
  const hasUsers = db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0;
  if (!hasUsers) {
    const ins = db.prepare('INSERT INTO users (username, display_name, role, password_hash, salt) VALUES (?, ?, ?, ?, ?)');
    for (const u of TEST_USERS) {
      const { hash, salt } = hashPassword(u.password);
      ins.run(u.username, u.display_name, u.role, hash, salt);
    }
  }
  const hasRanks = db.prepare('SELECT COUNT(*) AS n FROM ranks').get().n > 0;
  if (!hasRanks) {
    const insRank = db.prepare(`INSERT INTO ranks (name, area, lat, lng, status, is_sample) VALUES (?, ?, ?, ?, 'approved', 1)`);
    const insRoute = db.prepare(`INSERT INTO routes
      (rank_id, destination, fare_rands, first_taxi, last_taxi, ride_minutes, peak_start, peak_end, peak_wait_min, status, is_sample)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', 1)`);
    for (const [name, area, lat, lng, routes] of SAMPLE_RANKS) {
      const rankId = Number(insRank.run(name, area, lat, lng).lastInsertRowid);
      for (const r of routes) insRoute.run(rankId, ...r);
    }
  }
  seedStops(db);

  // Real entries you collected yourself live in data/ranks.json and are loaded on every start.
  const file = process.env.RANKS_FILE || path.join(__dirname, 'data', 'ranks.json');
  const report = loadRanksFile(db, file);
  if (report.ranksAdded || report.routesAdded) console.log(`Loaded ${report.ranksAdded} ranks and ${report.routesAdded} routes from ${path.basename(file)}`);
  for (const e of report.errors) console.warn(`data/ranks.json: ${e}`);
  return report;
}

module.exports = { seedIfEmpty, TEST_USERS };
