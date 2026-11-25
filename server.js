// Kasi Taxi: find taxi ranks, routes, times and live queues in your area.
const express = require('express');
const path = require('node:path');
const { openDb } = require('./db');
const { seedIfEmpty } = require('./seed');
const auth = require('./auth');
const { planTrip, toMin, fromMin } = require('./lib/plan');
const { summarizeReports } = require('./lib/queue');
const { rateLimit } = require('./lib/ratelimit');
const { nowSAST } = require('./lib/time');
const v = require('./lib/validate');
const AREAS = require('./data/gauteng-areas.json');

const QUEUE_REPORT_TTL_MIN = 45;   // a report stops counting after this long
const REPORT_COOLDOWN_MIN = 5;     // same user, same rank: one report per 5 minutes
const REPORTS_PER_HOUR = 12;       // per user, across all ranks
const ROLE_LEVEL = { commuter: 1, contributor: 2, admin: 3 };
const LEVELS = ['none', 'short', 'medium', 'long'];

function createApp(db, options = {}) {
  const { loginMax = 20, registerMax = 10 } = options;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // hosts like Render sit behind a proxy

  // ---------- security headers ----------
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
    });
    next();
  });

  app.use(express.json({ limit: '10kb' }));

  // Who is calling? Reads the session cookie.
  app.use((req, res, next) => {
    const token = auth.parseCookies(req.headers.cookie).sid;
    req.token = token || null;
    req.user = auth.userFromToken(db, token);
    next();
  });

  // Writes must be JSON. A cross-site HTML form cannot send JSON, which blocks basic CSRF.
  app.use('/api', (req, res, next) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !req.is('application/json')) {
      return res.status(415).json({ error: 'Send JSON.' });
    }
    next();
  });

  const requireRole = (min) => (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Please log in first.' });
    if (ROLE_LEVEL[req.user.role] < ROLE_LEVEL[min]) return res.status(403).json({ error: 'Your account cannot do that.' });
    next();
  };

  const tx = (fn) => {
    db.exec('BEGIN');
    try { const out = fn(); db.exec('COMMIT'); return out; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  };

  // ---------- shared queries ----------
  const ROUTE_SELECT = `
    SELECT r.id, r.rank_id, k.name AS rank_name, k.area, k.lat, k.lng,
           r.destination, r.fare_rands, r.first_taxi, r.last_taxi, r.ride_minutes,
           r.peak_start, r.peak_end, r.peak_wait_min, r.is_sample, r.status,
           (SELECT COUNT(DISTINCT user_id) FROM confirmations c WHERE c.route_id = r.id AND c.day >= date('now','-30 day')) AS confirmations_30d,
           (SELECT MAX(day) FROM confirmations c WHERE c.route_id = r.id) AS last_confirmed
    FROM routes r JOIN ranks k ON k.id = r.rank_id`;

  function liveByRank() {
    const rows = db.prepare(`
      SELECT qr.rank_id, qr.level,
             CAST((strftime('%s','now') - strftime('%s', qr.created_at)) / 60 AS INTEGER) AS age_min
      FROM queue_reports qr
      WHERE qr.created_at >= datetime('now', ?)
        AND qr.id = (SELECT MAX(id) FROM queue_reports q2 WHERE q2.rank_id = qr.rank_id AND q2.user_id = qr.user_id)
    `).all(`-${QUEUE_REPORT_TTL_MIN} minutes`);
    const grouped = new Map();
    for (const r of rows) {
      if (!grouped.has(r.rank_id)) grouped.set(r.rank_id, []);
      grouped.get(r.rank_id).push(r);
    }
    const out = new Map();
    for (const [rankId, list] of grouped) out.set(rankId, summarizeReports(list));
    return out;
  }

  function distanceKm(lat1, lng1, lat2, lng2) {
    if ([lat1, lng1, lat2, lng2].some((x) => typeof x !== 'number')) return null;
    const rad = (d) => (d * Math.PI) / 180;
    const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 +
      Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
    return Math.round(12742 * Math.asin(Math.sqrt(a)) * 10) / 10;
  }

  function userLocation(req) {
    const lat = v.numInRange(req.query.lat, -90, 90), lng = v.numInRange(req.query.lng, -180, 180);
    return lat !== null && lng !== null ? { lat, lng } : null;
  }

  // Ordered stops for a set of routes, as Map(route_id -> [stops]).
  function stopsFor(routeIds) {
    const map = new Map();
    if (routeIds.length === 0) return map;
    const marks = routeIds.map(() => '?').join(',');
    const rows = db.prepare(`SELECT id, route_id, position, name, minutes_from_rank, note, is_sample
                             FROM route_stops WHERE route_id IN (${marks}) ORDER BY route_id, position`).all(...routeIds);
    for (const r of rows) {
      if (!map.has(r.route_id)) map.set(r.route_id, []);
      map.get(r.route_id).push(r);
    }
    return map;
  }

  function shapeRoute(row, live, loc, stops) {
    const { lat, lng, status, ...rest } = row;
    return {
      ...rest,
      stops: stops.get(row.id) || [],
      live: live.get(row.rank_id) || null,
      distance_km: loc ? distanceKm(loc.lat, loc.lng, lat, lng) : null,
    };
  }

  // Replace a route's live stop list (used for admins and for approved proposals).
  function replaceStops(routeId, stops) {
    db.prepare('DELETE FROM route_stops WHERE route_id = ?').run(routeId);
    const ins = db.prepare('INSERT INTO route_stops (route_id, position, name, minutes_from_rank, note, is_sample) VALUES (?, ?, ?, ?, ?, 0)');
    for (const st of stops) ins.run(routeId, st.position, st.name, st.minutes_from_rank, st.note);
  }

  // ---------- health ----------
  app.get('/api/health', (req, res) => res.json({ ok: true, time: fromMin(nowSAST().minutes) }));

  // ---------- accounts ----------
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, max: loginMax,
    keyFn: (req) => `${req.ip}|${String(req.body?.username || '').toLowerCase()}`,
    message: 'Too many login attempts. Wait a few minutes and try again.',
  });
  const registerLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, max: registerMax, keyFn: (req) => req.ip,
    message: 'Too many sign-ups from this connection. Try again later.',
  });

  function startSession(req, res, userId) {
    const { token, maxAgeMs } = auth.createSession(db, userId);
    const secure = req.secure ? '; Secure' : '';
    res.set('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure}`);
  }

  app.post('/api/register', registerLimiter, (req, res) => {
    const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
    if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: 'Username: 3 to 20 letters, numbers or underscores.' });
    const password = req.body.password;
    if (typeof password !== 'string' || password.length < 8 || password.length > 72) return res.status(400).json({ error: 'Password must be 8 to 72 characters.' });
    const displayName = v.cleanText(req.body.display_name ?? username, 2, 30);
    if (!displayName) return res.status(400).json({ error: 'Nickname must be 2 to 30 characters.' });

    const { hash, salt } = auth.hashPassword(password);
    try {
      const id = Number(db.prepare(`INSERT INTO users (username, display_name, role, password_hash, salt) VALUES (?, ?, 'commuter', ?, ?)`)
        .run(username, displayName, hash, salt).lastInsertRowid);
      startSession(req, res, id);
      res.status(201).json({ user: { id, username, display_name: displayName, role: 'commuter' } });
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) return res.status(409).json({ error: 'That username is taken.' });
      throw e;
    }
  });

  app.post('/api/login', loginLimiter, (req, res) => {
    const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    // Same message whether the username or the password is wrong.
    if (!row || !auth.verifyPassword(password, row.salt, row.password_hash)) {
      return res.status(401).json({ error: 'Wrong username or password.' });
    }
    startSession(req, res, row.id);
    res.json({ user: { id: row.id, username: row.username, display_name: row.display_name, role: row.role } });
  });

  app.post('/api/logout', (req, res) => {
    auth.destroySession(db, req.token);
    res.set('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    res.json({ ok: true });
  });

  app.get('/api/me', (req, res) => res.json({ user: req.user }));

  // ---------- public: browse and search ----------
  app.get('/api/destinations', (req, res) => {
    const q = v.cleanText(String(req.query.q ?? ''), 1, 60);
    const rows = q
      ? db.prepare(`SELECT name FROM (
                      SELECT r.destination AS name FROM routes r JOIN ranks k ON k.id = r.rank_id
                        WHERE r.status = 'approved' AND k.status = 'approved' AND instr(lower(r.destination), lower(?)) > 0
                      UNION
                      SELECT s.name AS name FROM route_stops s JOIN routes r ON r.id = s.route_id JOIN ranks k ON k.id = r.rank_id
                        WHERE r.status = 'approved' AND k.status = 'approved' AND instr(lower(s.name), lower(?)) > 0
                    ) ORDER BY name LIMIT 8`).all(q, q)
      : db.prepare(`SELECT r.destination AS name, COUNT(*) AS n FROM routes r JOIN ranks k ON k.id = r.rank_id
                    WHERE r.status = 'approved' AND k.status = 'approved'
                    GROUP BY r.destination ORDER BY n DESC, r.destination LIMIT 8`).all();
    res.json({ destinations: rows.map((r) => r.name) });
  });

  app.get('/api/ranks', (req, res) => {
    const q = (v.cleanText(String(req.query.q ?? ''), 1, 60) || '').toLowerCase();
    const loc = userLocation(req);
    const live = liveByRank();
    let ranks = db.prepare(`SELECT id, name, area, lat, lng, is_sample FROM ranks WHERE status = 'approved'`).all();
    if (q) ranks = ranks.filter((r) => `${r.name} ${r.area}`.toLowerCase().includes(q));
    const routes = db.prepare(`SELECT r.rank_id, r.destination FROM routes r WHERE r.status = 'approved' ORDER BY r.destination`).all();
    const dests = new Map();
    for (const r of routes) {
      if (!dests.has(r.rank_id)) dests.set(r.rank_id, []);
      dests.get(r.rank_id).push(r.destination);
    }
    const out = ranks.map(({ lat, lng, ...r }) => ({
      ...r,
      destinations: dests.get(r.id) || [],
      live: live.get(r.id) || null,
      distance_km: loc ? distanceKm(loc.lat, loc.lng, lat, lng) : null,
    }));
    out.sort((a, b) => (a.distance_km ?? 1e9) - (b.distance_km ?? 1e9) || a.area.localeCompare(b.area) || a.name.localeCompare(b.name));
    res.json({ ranks: out });
  });

  app.get('/api/ranks/:id', (req, res) => {
    const id = v.toInt(req.params.id);
    const rank = id && db.prepare(`SELECT id, name, area, is_sample FROM ranks WHERE id = ? AND status = 'approved'`).get(id);
    if (!rank) return res.status(404).json({ error: 'Rank not found.' });
    const live = liveByRank();
    const rows = db.prepare(`${ROUTE_SELECT} WHERE r.rank_id = ? AND r.status = 'approved' ORDER BY r.destination`).all(id);
    const stops = stopsFor(rows.map((r) => r.id));
    const routes = rows.map((row) => shapeRoute(row, live, null, stops));
    res.json({ rank: { ...rank, live: live.get(id) || null }, routes });
  });

  app.get('/api/search', (req, res) => {
    const q = v.cleanText(String(req.query.destination ?? ''), 1, 60);
    if (!q) return res.status(400).json({ error: 'Type where you are going.' });
    const loc = userLocation(req);
    const live = liveByRank();
    // A route matches if its final destination OR any stop on the way matches what was typed.
    const rows = db.prepare(`${ROUTE_SELECT}
      WHERE r.status = 'approved' AND k.status = 'approved'
        AND (instr(lower(r.destination), lower(?)) > 0
             OR EXISTS (SELECT 1 FROM route_stops s WHERE s.route_id = r.id AND instr(lower(s.name), lower(?)) > 0))`).all(q, q);
    const stops = stopsFor(rows.map((r) => r.id));
    const needle = q.toLowerCase();
    const results = rows.map((row) => {
      const shaped = shapeRoute(row, live, loc, stops);
      const byDestination = row.destination.toLowerCase().includes(needle);
      const hit = shaped.stops.find((st) => st.name.toLowerCase().includes(needle));
      return { ...shaped, match: byDestination ? 'destination' : 'stop', matched_stop: hit ? hit.id : null };
    });
    results.sort((a, b) =>
      (a.match === 'destination' ? 0 : 1) - (b.match === 'destination' ? 0 : 1) ||
      (a.distance_km ?? 1e9) - (b.distance_km ?? 1e9) || b.confirmations_30d - a.confirmations_30d);
    res.json({ results });
  });

  // ---------- public: areas of Gauteng, with how many ranks we know in each ----------
  app.get('/api/areas', (req, res) => {
    const known = db.prepare(`SELECT area FROM ranks WHERE status = 'approved'`).all().map((r) => r.area.toLowerCase());
    res.json({
      regions: AREAS.regions.map((g) => ({
        name: g.name,
        areas: g.areas.map((a) => ({ name: a, ranks: known.filter((k) => k.includes(a.toLowerCase())).length })),
      })),
    });
  });

  // ---------- public: when should I leave? ----------
  app.get('/api/plan', (req, res) => {
    const routeId = v.toInt(req.query.route_id);
    const arriveBy = toMin(String(req.query.arrive_by ?? ''));
    const walk = req.query.walk === undefined ? 10 : v.intInRange(req.query.walk, 0, 120);
    if (!routeId) return res.status(400).json({ error: 'Choose a route.' });
    if (arriveBy === null) return res.status(400).json({ error: 'Enter the time you must arrive, like 08:00.' });
    if (walk === null) return res.status(400).json({ error: 'Walking time must be 0 to 120 minutes.' });

    const route = db.prepare(`${ROUTE_SELECT} WHERE r.id = ? AND r.status = 'approved' AND k.status = 'approved'`).get(routeId);
    if (!route) return res.status(404).json({ error: 'Route not found.' });

    // Optional: the stop where the person will get off. The ride then lasts only until that stop.
    let getOff = null;
    if (req.query.stop_id !== undefined && req.query.stop_id !== '') {
      const stopId = v.toInt(req.query.stop_id);
      const all = db.prepare('SELECT id, position, name, minutes_from_rank, note FROM route_stops WHERE route_id = ? ORDER BY position').all(routeId);
      const stop = stopId && all.find((x) => x.id === stopId);
      if (!stop) return res.status(400).json({ error: 'That stop is not on this route.' });
      getOff = { ...stop, total_stops: all.length, say: `Please drop me at ${stop.name}.` };
    }

    const now = nowSAST();
    const live = liveByRank().get(route.rank_id) || null;
    const plannedRoute = getOff ? { ...route, ride_minutes: getOff.minutes_from_rank } : route;
    const plan = planTrip({ route: plannedRoute, arriveBy, nowMin: now.minutes, walkMin: walk, live });
    res.json({
      route: { id: route.id, rank_name: route.rank_name, area: route.area, destination: route.destination, is_sample: route.is_sample },
      now: fromMin(now.minutes),
      live,
      get_off: getOff,
      plan,
    });
  });

  // ---------- logged-in: live queue report and "still true" confirmations ----------
  app.post('/api/ranks/:id/queue-report', requireRole('commuter'), (req, res) => {
    const rankId = v.toInt(req.params.id);
    const level = req.body.level;
    if (!LEVELS.includes(level)) return res.status(400).json({ error: 'Choose none, short, medium or long.' });
    const rank = rankId && db.prepare(`SELECT id FROM ranks WHERE id = ? AND status = 'approved'`).get(rankId);
    if (!rank) return res.status(404).json({ error: 'Rank not found.' });

    const recent = db.prepare(`SELECT COUNT(*) AS n FROM queue_reports WHERE user_id = ? AND rank_id = ? AND created_at >= datetime('now', ?)`)
      .get(req.user.id, rankId, `-${REPORT_COOLDOWN_MIN} minutes`).n;
    if (recent > 0) return res.status(429).json({ error: `You already reported this rank. You can update it after ${REPORT_COOLDOWN_MIN} minutes.` });
    const hourly = db.prepare(`SELECT COUNT(*) AS n FROM queue_reports WHERE user_id = ? AND created_at >= datetime('now', '-60 minutes')`).get(req.user.id).n;
    if (hourly >= REPORTS_PER_HOUR) return res.status(429).json({ error: 'You have sent a lot of reports this hour. Thank you. Try again later.' });

    db.prepare('INSERT INTO queue_reports (rank_id, user_id, level) VALUES (?, ?, ?)').run(rankId, req.user.id, level);
    res.status(201).json({ live: liveByRank().get(rankId) || null });
  });

  app.post('/api/routes/:id/confirm', requireRole('commuter'), (req, res) => {
    const routeId = v.toInt(req.params.id);
    const route = routeId && db.prepare(`SELECT r.id FROM routes r JOIN ranks k ON k.id = r.rank_id WHERE r.id = ? AND r.status = 'approved' AND k.status = 'approved'`).get(routeId);
    if (!route) return res.status(404).json({ error: 'Route not found.' });
    const info = db.prepare('INSERT OR IGNORE INTO confirmations (route_id, user_id, day) VALUES (?, ?, ?)').run(routeId, req.user.id, nowSAST().day);
    const n = db.prepare(`SELECT COUNT(DISTINCT user_id) AS n FROM confirmations WHERE route_id = ? AND day >= date('now','-30 day')`).get(routeId).n;
    res.json({ already_confirmed_today: info.changes === 0, confirmations_30d: n });
  });

  // ---------- contributors: add ranks and routes (admins are published straight away) ----------
  const statusFor = (user) => (user.role === 'admin' ? 'approved' : 'pending');

  // Pull optional stops out of a request body and check them against the route's trip length.
  function readStops(body, rideMinutes) {
    if (body.stops === undefined || body.stops === null || (Array.isArray(body.stops) && body.stops.length === 0)) return { value: null };
    return v.parseStops(body.stops, rideMinutes);
  }

  function insertRoute(rankId, parsed, user, stops = null) {
    const id = insertRouteRow(rankId, parsed, user);
    // The route itself is moderated, so its stops stay hidden until the route is approved.
    if (stops) replaceStops(id, stops);
    return id;
  }

  function insertRouteRow(rankId, parsed, user) {
    return Number(db.prepare(`INSERT INTO routes
      (rank_id, destination, fare_rands, first_taxi, last_taxi, ride_minutes, peak_start, peak_end, peak_wait_min, status, is_sample, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`)
      .run(rankId, parsed.destination, parsed.fare_rands, parsed.first_taxi, parsed.last_taxi, parsed.ride_minutes,
        parsed.peak_start, parsed.peak_end, parsed.peak_wait_min, statusFor(user), user.id).lastInsertRowid);
  }

  app.post('/api/ranks', requireRole('contributor'), (req, res) => {
    const name = v.cleanText(req.body.name, 3, 60);
    const area = v.cleanText(req.body.area, 2, 60);
    if (!name || !area) return res.status(400).json({ error: 'Rank name (3 to 60) and area (2 to 60) are required.' });
    const lat = req.body.lat === undefined || req.body.lat === '' ? null : v.numInRange(req.body.lat, -35, -22);
    const lng = req.body.lng === undefined || req.body.lng === '' ? null : v.numInRange(req.body.lng, 16, 33);
    if ((req.body.lat ?? '') !== '' && lat === null) return res.status(400).json({ error: 'Latitude looks wrong for South Africa.' });
    if ((req.body.lng ?? '') !== '' && lng === null) return res.status(400).json({ error: 'Longitude looks wrong for South Africa.' });

    let parsedRoute = null, parsedStops = null;
    if (req.body.route) {
      const p = v.parseRoute(req.body.route);
      if (p.error) return res.status(400).json({ error: p.error });
      parsedRoute = p.value;
      const st = readStops(req.body.route, parsedRoute.ride_minutes);
      if (st.error) return res.status(400).json({ error: st.error });
      parsedStops = st.value;
    }

    const result = tx(() => {
      const rankId = Number(db.prepare(`INSERT INTO ranks (name, area, lat, lng, status, is_sample, created_by) VALUES (?, ?, ?, ?, ?, 0, ?)`)
        .run(name, area, lat, lng, statusFor(req.user), req.user.id).lastInsertRowid);
      const routeId = parsedRoute ? insertRoute(rankId, parsedRoute, req.user, parsedStops) : null;
      return { rankId, routeId };
    });
    res.status(201).json({ rank_id: result.rankId, route_id: result.routeId, status: statusFor(req.user) });
  });

  app.post('/api/ranks/:id/routes', requireRole('contributor'), (req, res) => {
    const rankId = v.toInt(req.params.id);
    const rank = rankId && db.prepare('SELECT id, status, created_by FROM ranks WHERE id = ?').get(rankId);
    const allowed = rank && (rank.status === 'approved' || req.user.role === 'admin' || (rank.status === 'pending' && rank.created_by === req.user.id));
    if (!allowed) return res.status(404).json({ error: 'Rank not found.' });

    const p = v.parseRoute(req.body);
    if (p.error) return res.status(400).json({ error: p.error });
    const dup = db.prepare(`SELECT id FROM routes WHERE rank_id = ? AND status IN ('approved','pending') AND lower(destination) = lower(?)`).get(rankId, p.value.destination);
    if (dup) return res.status(409).json({ error: 'That route already exists at this rank. Use "Still true" to confirm it instead.' });

    const st = readStops(req.body, p.value.ride_minutes);
    if (st.error) return res.status(400).json({ error: st.error });
    const routeId = tx(() => insertRoute(rankId, p.value, req.user, st.value));
    res.status(201).json({ route_id: routeId, status: statusFor(req.user) });
  });

  // Propose (or, for admins, publish) the stop list of an existing public route.
  app.post('/api/routes/:id/stops', requireRole('contributor'), (req, res) => {
    const routeId = v.toInt(req.params.id);
    const route = routeId && db.prepare(`SELECT r.id, r.ride_minutes FROM routes r JOIN ranks k ON k.id = r.rank_id WHERE r.id = ? AND r.status = 'approved' AND k.status = 'approved'`).get(routeId);
    if (!route) return res.status(404).json({ error: 'Route not found.' });
    const p = v.parseStops(req.body.stops, route.ride_minutes);
    if (p.error) return res.status(400).json({ error: p.error });

    if (req.user.role === 'admin') {
      tx(() => replaceStops(routeId, p.value));
      return res.status(201).json({ status: 'approved' });
    }
    tx(() => {
      // One open proposal per person per route: a new one replaces their old one.
      db.prepare(`DELETE FROM stop_proposals WHERE route_id = ? AND created_by = ? AND status = 'pending'`).run(routeId, req.user.id);
      db.prepare('INSERT INTO stop_proposals (route_id, stops_json, created_by) VALUES (?, ?, ?)').run(routeId, JSON.stringify(p.value), req.user.id);
    });
    res.status(201).json({ status: 'pending' });
  });

  app.get('/api/my-submissions', requireRole('contributor'), (req, res) => {
    const ranks = db.prepare('SELECT id, name, area, status FROM ranks WHERE created_by = ? ORDER BY id DESC').all(req.user.id);
    const routes = db.prepare(`SELECT r.id, k.name AS rank_name, r.destination, r.status FROM routes r JOIN ranks k ON k.id = r.rank_id WHERE r.created_by = ? ORDER BY r.id DESC`).all(req.user.id);
    const stopLists = db.prepare(`SELECT p.id, k.name AS rank_name, r.destination, p.status FROM stop_proposals p
      JOIN routes r ON r.id = p.route_id JOIN ranks k ON k.id = r.rank_id WHERE p.created_by = ? ORDER BY p.id DESC`).all(req.user.id);
    res.json({ ranks, routes, stop_lists: stopLists });
  });

  // ---------- admin: review submissions ----------
  app.get('/api/admin/pending', requireRole('admin'), (req, res) => {
    const ranks = db.prepare(`SELECT k.id, k.name, k.area, u.username AS submitted_by FROM ranks k LEFT JOIN users u ON u.id = k.created_by WHERE k.status = 'pending' ORDER BY k.id`).all();
    const routeRows = db.prepare(`${ROUTE_SELECT} WHERE r.status = 'pending' ORDER BY r.id`).all();
    const byRank = new Map();
    for (const rt of routeRows) {
      if (!byRank.has(rt.rank_id)) byRank.set(rt.rank_id, []);
      byRank.get(rt.rank_id).push(rt);
    }
    const pendingRankIds = new Set(ranks.map((r) => r.id));
    const stopMap = stopsFor(routeRows.map((r) => r.id));
    const withStops = ({ lat, lng, ...x }) => ({ ...x, stops: stopMap.get(x.id) || [] });
    const proposalRows = db.prepare(`SELECT p.id, p.route_id, p.stops_json, u.username AS submitted_by, k.name AS rank_name, r.destination
      FROM stop_proposals p JOIN routes r ON r.id = p.route_id JOIN ranks k ON k.id = r.rank_id LEFT JOIN users u ON u.id = p.created_by
      WHERE p.status = 'pending' ORDER BY p.id`).all();
    const current = stopsFor(proposalRows.map((p) => p.route_id));
    res.json({
      ranks: ranks.map((r) => ({ ...r, routes: (byRank.get(r.id) || []).map(withStops) })),
      routes: routeRows.filter((r) => !pendingRankIds.has(r.rank_id)).map(withStops),
      stop_proposals: proposalRows.map(({ stops_json, ...p }) => ({ ...p, proposed: JSON.parse(stops_json), current: current.get(p.route_id) || [] })),
    });
  });

  function review(table) {
    return (req, res) => {
      const id = v.toInt(req.params.id);
      const decision = req.body.decision;
      if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'Decision must be approve or reject.' });
      const status = decision === 'approve' ? 'approved' : 'rejected';
      const found = id && db.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(id);
      if (!found) return res.status(404).json({ error: 'Not found.' });
      tx(() => {
        db.prepare(`UPDATE ${table} SET status = ? WHERE id = ?`).run(status, id);
        // Reviewing a rank also settles its still-pending routes, so they are decided together.
        if (table === 'ranks') db.prepare(`UPDATE routes SET status = ? WHERE rank_id = ? AND status = 'pending'`).run(status, id);
      });
      res.json({ id, status });
    };
  }
  app.post('/api/admin/stop-proposals/:id/review', requireRole('admin'), (req, res) => {
    const id = v.toInt(req.params.id);
    const decision = req.body.decision;
    if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'Decision must be approve or reject.' });
    const prop = id && db.prepare(`SELECT id, route_id, stops_json FROM stop_proposals WHERE id = ? AND status = 'pending'`).get(id);
    if (!prop) return res.status(404).json({ error: 'Not found.' });
    tx(() => {
      if (decision === 'approve') replaceStops(prop.route_id, JSON.parse(prop.stops_json));
      db.prepare('UPDATE stop_proposals SET status = ? WHERE id = ?').run(decision === 'approve' ? 'approved' : 'rejected', id);
    });
    res.json({ id, status: decision === 'approve' ? 'approved' : 'rejected' });
  });
  app.post('/api/admin/ranks/:id/review', requireRole('admin'), review('ranks'));
  app.post('/api/admin/routes/:id/review', requireRole('admin'), review('routes'));

  // ---------- static front end ----------
  app.use(express.static(path.join(__dirname, 'public'), { maxAge: '5m' }));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large.' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on our side.' });
  });

  return app;
}

if (require.main === module) {
  const db = openDb();
  seedIfEmpty(db);
  const port = process.env.PORT || 3000;
  createApp(db).listen(port, () => console.log(`Kasi Taxi running on http://localhost:${port}`));
}

module.exports = { createApp };
