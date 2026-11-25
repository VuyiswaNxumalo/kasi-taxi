const test = require('node:test');
const assert = require('node:assert');
const { openDb } = require('../db');
const { seedIfEmpty } = require('../seed');
const { createApp } = require('../server');

async function start() {
  const db = openDb(':memory:');
  seedIfEmpty(db);
  const app = createApp(db, { loginMax: 1000, registerMax: 1000 });
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { db, base, close: () => new Promise((r) => server.close(r)) };
}

// A tiny browser: remembers the session cookie between calls.
function client(base) {
  let cookie = '';
  return async function call(method, path, body, headers = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0].startsWith('sid=') && set.split(';')[0] !== 'sid=' ? set.split(';')[0] : '';
    let json = null;
    try { json = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, json };
  };
}

const route = {
  destination: 'Test Town', fare_rands: 20, first_taxi: '05:00', last_taxi: '18:00',
  ride_minutes: 30, peak_start: '06:00', peak_end: '08:00', peak_wait_min: 15,
};

test('public can search without logging in; results are flagged as sample data', async () => {
  const { base, close } = await start();
  try {
    const call = client(base);
    const r = await call('GET', '/api/search?destination=rosebank');
    assert.strictEqual(r.status, 200);
    assert.ok(r.json.results.length >= 1);
    assert.strictEqual(r.json.results[0].is_sample, 1);
    // partial, case-insensitive match
    const r2 = await call('GET', '/api/search?destination=ROSE');
    assert.ok(r2.json.results.length >= 1);
  } finally { await close(); }
});

test('hostile search text is treated as plain text, not code', async () => {
  const { base, close } = await start();
  try {
    const call = client(base);
    const r = await call('GET', '/api/search?destination=' + encodeURIComponent("'; DROP TABLE routes; --"));
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.json.results, []);
    const again = await call('GET', '/api/search?destination=rosebank');
    assert.ok(again.json.results.length >= 1); // table still there
  } finally { await close(); }
});

test('login: right password works, wrong password and unknown user give the same error', async () => {
  const { base, close } = await start();
  try {
    const call = client(base);
    const bad = await call('POST', '/api/login', { username: 'commuter1', password: 'nope' });
    const unknown = await call('POST', '/api/login', { username: 'ghost', password: 'nope' });
    assert.strictEqual(bad.status, 401);
    assert.strictEqual(unknown.status, 401);
    assert.strictEqual(bad.json.error, unknown.json.error);
    const ok = await call('POST', '/api/login', { username: 'commuter1', password: 'Commuter#2026' });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.json.user.role, 'commuter');
    const me = await call('GET', '/api/me');
    assert.strictEqual(me.json.user.username, 'commuter1');
    await call('POST', '/api/logout', {});
    assert.strictEqual((await call('GET', '/api/me')).json.user, null);
  } finally { await close(); }
});

test('registration validates input, creates commuters only, rejects duplicates', async () => {
  const { base, close } = await start();
  try {
    const call = client(base);
    assert.strictEqual((await call('POST', '/api/register', { username: 'ab', password: 'longenough1' })).status, 400);
    assert.strictEqual((await call('POST', '/api/register', { username: 'newperson', password: 'short' })).status, 400);
    const ok = await call('POST', '/api/register', { username: 'newperson', password: 'longenough1', role: 'admin' });
    assert.strictEqual(ok.status, 201);
    assert.strictEqual(ok.json.user.role, 'commuter'); // cannot self-assign a role
    const dup = await call('POST', '/api/register', { username: 'NEWPERSON', password: 'longenough1' });
    assert.strictEqual(dup.status, 409);
  } finally { await close(); }
});

test('queue reports need login, are rate limited, and summarise across different people', async () => {
  const { base, close } = await start();
  try {
    const anon = client(base);
    assert.strictEqual((await anon('POST', '/api/ranks/1/queue-report', { level: 'long' })).status, 401);

    const a = client(base), b = client(base);
    await a('POST', '/api/login', { username: 'commuter1', password: 'Commuter#2026' });
    await b('POST', '/api/register', { username: 'second_user', password: 'longenough1' });

    assert.strictEqual((await a('POST', '/api/ranks/1/queue-report', { level: 'banana' })).status, 400);
    const first = await a('POST', '/api/ranks/1/queue-report', { level: 'long' });
    assert.strictEqual(first.status, 201);
    assert.strictEqual(first.json.live.level, 'long');
    assert.strictEqual((await a('POST', '/api/ranks/1/queue-report', { level: 'short' })).status, 429); // cooldown

    const second = await b('POST', '/api/ranks/1/queue-report', { level: 'long' });
    assert.strictEqual(second.json.live.count, 2);
    assert.strictEqual(second.json.live.agree, 2);

    const rank = await anon('GET', '/api/ranks/1');
    assert.strictEqual(rank.json.rank.live.level, 'long');
    assert.strictEqual(rank.json.routes[0].live.level, 'long');
  } finally { await close(); }
});

test('"still true" confirmations count once per person per day', async () => {
  const { base, close } = await start();
  try {
    const a = client(base);
    await a('POST', '/api/login', { username: 'commuter1', password: 'Commuter#2026' });
    const first = await a('POST', '/api/routes/1/confirm', {});
    assert.strictEqual(first.json.already_confirmed_today, false);
    assert.strictEqual(first.json.confirmations_30d, 1);
    const again = await a('POST', '/api/routes/1/confirm', {});
    assert.strictEqual(again.json.already_confirmed_today, true);
    assert.strictEqual(again.json.confirmations_30d, 1);
  } finally { await close(); }
});

test('roles: commuter cannot contribute, contributor cannot approve, admin can', async () => {
  const { base, close } = await start();
  try {
    const commuter = client(base), contributor = client(base), admin = client(base), anon = client(base);
    await commuter('POST', '/api/login', { username: 'commuter1', password: 'Commuter#2026' });
    await contributor('POST', '/api/login', { username: 'contributor1', password: 'Contrib#2026' });
    await admin('POST', '/api/login', { username: 'admin1', password: 'Admin#2026' });

    assert.strictEqual((await commuter('POST', '/api/ranks', { name: 'Hack Rank', area: 'Nowhere' })).status, 403);
    assert.strictEqual((await anon('POST', '/api/ranks', { name: 'Hack Rank', area: 'Nowhere' })).status, 401);

    const made = await contributor('POST', '/api/ranks', { name: 'Test Rank Z', area: 'Test Area', route });
    assert.strictEqual(made.status, 201);
    assert.strictEqual(made.json.status, 'pending');

    // Pending items are invisible to the public.
    assert.strictEqual((await anon('GET', '/api/search?destination=test%20town')).json.results.length, 0);
    assert.ok(!(await anon('GET', '/api/ranks')).json.ranks.some((r) => r.name === 'Test Rank Z'));
    assert.strictEqual((await anon('GET', `/api/ranks/${made.json.rank_id}`)).status, 404);

    // Contributors cannot see the admin queue or approve.
    assert.strictEqual((await contributor('GET', '/api/admin/pending')).status, 403);
    assert.strictEqual((await contributor('POST', `/api/admin/ranks/${made.json.rank_id}/review`, { decision: 'approve' })).status, 403);

    const pending = await admin('GET', '/api/admin/pending');
    assert.strictEqual(pending.json.ranks.length, 1);
    assert.strictEqual(pending.json.ranks[0].routes.length, 1);

    assert.strictEqual((await admin('POST', `/api/admin/ranks/${made.json.rank_id}/review`, { decision: 'maybe' })).status, 400);
    const ok = await admin('POST', `/api/admin/ranks/${made.json.rank_id}/review`, { decision: 'approve' });
    assert.strictEqual(ok.json.status, 'approved');

    // Now it is public, including its route.
    assert.strictEqual((await anon('GET', '/api/search?destination=test%20town')).json.results.length, 1);

    const mine = await contributor('GET', '/api/my-submissions');
    assert.strictEqual(mine.json.ranks[0].status, 'approved');
  } finally { await close(); }
});

test('contributor adds a route to an existing rank; duplicates and bad times are rejected; rejection hides it', async () => {
  const { base, close } = await start();
  try {
    const contributor = client(base), admin = client(base), anon = client(base);
    await contributor('POST', '/api/login', { username: 'contributor1', password: 'Contrib#2026' });
    await admin('POST', '/api/login', { username: 'admin1', password: 'Admin#2026' });

    assert.strictEqual((await contributor('POST', '/api/ranks/1/routes', { ...route, first_taxi: '19:00', last_taxi: '05:00' })).status, 400);
    assert.strictEqual((await contributor('POST', '/api/ranks/1/routes', { ...route, ride_minutes: 'abc' })).status, 400);
    const added = await contributor('POST', '/api/ranks/1/routes', route);
    assert.strictEqual(added.status, 201);
    assert.strictEqual((await contributor('POST', '/api/ranks/1/routes', route)).status, 409);

    await admin('POST', `/api/admin/routes/${added.json.route_id}/review`, { decision: 'reject' });
    assert.strictEqual((await anon('GET', '/api/search?destination=test%20town')).json.results.length, 0);
  } finally { await close(); }
});

test('plan endpoint returns a leave-home time and validates input', async () => {
  const { base, close } = await start();
  try {
    const call = client(base);
    const search = await call('GET', '/api/search?destination=rosebank');
    const id = search.json.results[0].id;
    const ok = await call('GET', `/api/plan?route_id=${id}&arrive_by=08:00&walk=10`);
    assert.strictEqual(ok.status, 200);
    assert.match(ok.json.plan.leaveHome, /^\d\d:\d\d$/);
    assert.ok(['live', 'busy_window', 'default'].includes(ok.json.plan.waitSource));
    assert.strictEqual((await call('GET', `/api/plan?route_id=${id}&arrive_by=banana`)).status, 400);
    assert.strictEqual((await call('GET', `/api/plan?route_id=${id}&arrive_by=08:00&walk=9999`)).status, 400);
    assert.strictEqual((await call('GET', '/api/plan?route_id=99999&arrive_by=08:00')).status, 404);
  } finally { await close(); }
});

test('writes must be JSON, and nothing sensitive leaks from the API', async () => {
  const { base, close } = await start();
  try {
    const res = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' });
    assert.strictEqual(res.status, 415);
    const call = client(base);
    await call('POST', '/api/login', { username: 'admin1', password: 'Admin#2026' });
    const me = JSON.stringify((await call('GET', '/api/me')).json);
    assert.ok(!/password|salt|hash/i.test(me));
    const health = await fetch(base + '/api/health');
    assert.ok(health.headers.get('content-security-policy'));
    assert.strictEqual(health.headers.get('x-powered-by'), null);
  } finally { await close(); }
});

// ---------- stops: where to get off ----------
const stops = [
  { name: 'Test Clinic', minutes_from_rank: 10, note: 'Opposite the taxi rank' },
  { name: 'Test Mall', minutes_from_rank: 20, note: 'Walk 3 min to the station' },
  { name: 'Test Town Rank', minutes_from_rank: 30 },
];

test('sample routes carry stops, and searching a stop name finds the route that passes it', async () => {
  const { base, close } = await start();
  try {
    const call = client(base);
    const byStop = await call('GET', '/api/search?destination=' + encodeURIComponent('rosebank mall'));
    assert.strictEqual(byStop.status, 200);
    assert.ok(byStop.json.results.length >= 1);
    const hit = byStop.json.results[0];
    assert.ok(hit.stops.length >= 2);
    assert.deepStrictEqual(hit.stops.map((s) => s.position), hit.stops.map((_, i) => i + 1));
    assert.ok(hit.stops.some((s) => s.name === 'Rosebank Mall'));
    assert.ok(hit.matched_stop);
    // Searching a mid-route stop finds routes that PASS it, not only routes that end there.
    const mid = await call('GET', '/api/search?destination=' + encodeURIComponent('Midrand Gautrain'));
    assert.ok(mid.json.results.some((r) => r.destination === 'Rosebank' && r.match === 'stop'));
    // Suggestions include stop names.
    const sug = await call('GET', '/api/destinations?q=gautrain');
    assert.ok(sug.json.destinations.some((d) => /Gautrain/.test(d)));
  } finally { await close(); }
});

test('plan with a stop: the ride ends at that stop, and the response says what to tell the driver', async () => {
  const { base, close } = await start();
  try {
    const call = client(base);
    const r = (await call('GET', '/api/search?destination=rosebank')).json.results.find((x) => x.rank_name.includes('Ivory Park') && x.destination === 'Rosebank');
    const sandton = r.stops.find((s) => s.name === 'Sandton City'); // 42 min from the rank in the sample data
    const full = await call('GET', `/api/plan?route_id=${r.id}&arrive_by=13:00&walk=10`);
    const partial = await call('GET', `/api/plan?route_id=${r.id}&arrive_by=13:00&walk=10&stop_id=${sandton.id}`);
    assert.strictEqual(partial.status, 200);
    assert.strictEqual(partial.json.get_off.name, 'Sandton City');
    assert.strictEqual(partial.json.get_off.say, 'Please drop me at Sandton City.');
    assert.strictEqual(partial.json.get_off.total_stops, r.stops.length);
    // Riding 42 min instead of 55 means the taxi must leave 13 minutes later.
    const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
    assert.strictEqual(toMin(partial.json.plan.departTime) - toMin(full.json.plan.departTime), 13);
    // A stop from a different route is refused.
    const other = (await call('GET', '/api/search?destination=marble')).json.results[0].stops[0];
    assert.strictEqual((await call('GET', `/api/plan?route_id=${r.id}&arrive_by=13:00&stop_id=${other.id}`)).status, 400);
    assert.strictEqual((await call('GET', `/api/plan?route_id=${r.id}&arrive_by=13:00&stop_id=abc`)).status, 400);
  } finally { await close(); }
});

test('stop validation: order, size, minutes and note length', async () => {
  const { base, close } = await start();
  try {
    const admin = client(base);
    await admin('POST', '/api/login', { username: 'admin1', password: 'Admin#2026' });
    const id = 1; // ride_minutes = 55
    const post = (s) => admin('POST', `/api/routes/${id}/stops`, { stops: s });
    assert.strictEqual((await post('nope')).status, 400);
    assert.strictEqual((await post([])).status, 400);
    assert.strictEqual((await post(Array.from({ length: 16 }, (_, i) => ({ name: 'Stop ' + i, minutes_from_rank: i + 1 })))).status, 400);
    assert.match((await post([{ name: 'A stop', minutes_from_rank: 20 }, { name: 'B stop', minutes_from_rank: 20 }])).json.error, /more than the stop before/);
    assert.match((await post([{ name: 'A stop', minutes_from_rank: 99 }])).json.error, /1 to 55/); // cannot exceed the trip length
    assert.strictEqual((await post([{ name: 'A', minutes_from_rank: 5 }])).status, 400);           // name too short
    assert.strictEqual((await post([{ name: 'A stop', minutes_from_rank: 5, note: 'x'.repeat(121) }])).status, 400);
    assert.strictEqual((await post([{ name: 'A stop', minutes_from_rank: 5.5 }])).status, 400);
  } finally { await close(); }
});

test('contributor proposes stops, admin approves, public sees them; rejection changes nothing', async () => {
  const { base, close } = await start();
  try {
    const commuter = client(base), contributor = client(base), admin = client(base), anon = client(base);
    await commuter('POST', '/api/login', { username: 'commuter1', password: 'Commuter#2026' });
    await contributor('POST', '/api/login', { username: 'contributor1', password: 'Contrib#2026' });
    await admin('POST', '/api/login', { username: 'admin1', password: 'Admin#2026' });

    // Sandton from the Cosmo City sample rank: a 30 minute trip with no sample stops.
    const midrand = (await anon('GET', '/api/search?destination=sandton')).json.results.find((r) => r.rank_name.includes('Cosmo'));
    assert.deepStrictEqual(midrand.stops, []);

    assert.strictEqual((await commuter('POST', `/api/routes/${midrand.id}/stops`, { stops })).status, 403);
    assert.strictEqual((await anon('POST', `/api/routes/${midrand.id}/stops`, { stops })).status, 401);

    const first = await contributor('POST', `/api/routes/${midrand.id}/stops`, { stops: stops.map((s) => ({ ...s, minutes_from_rank: s.minutes_from_rank - 5 + 1 })) });
    assert.strictEqual(first.json.status, 'pending');
    const second = await contributor('POST', `/api/routes/${midrand.id}/stops`, { stops }); // replaces their first proposal
    assert.strictEqual(second.json.status, 'pending');

    // Nothing is public yet.
    assert.deepStrictEqual((await anon('GET', `/api/search?destination=sandton`)).json.results.find((r) => r.id === midrand.id).stops, []);

    assert.strictEqual((await contributor('GET', '/api/admin/pending')).status, 403);
    assert.strictEqual((await contributor('POST', '/api/admin/stop-proposals/1/review', { decision: 'approve' })).status, 403);

    const pending = (await admin('GET', '/api/admin/pending')).json;
    assert.strictEqual(pending.stop_proposals.length, 1); // the first was replaced, so only one is open
    assert.strictEqual(pending.stop_proposals[0].proposed.length, 3);
    assert.strictEqual(pending.stop_proposals[0].current.length, 0);

    const mine = (await contributor('GET', '/api/my-submissions')).json;
    assert.ok(mine.stop_lists.some((s) => s.status === 'pending'));

    const pid = pending.stop_proposals[0].id;
    assert.strictEqual((await admin('POST', `/api/admin/stop-proposals/${pid}/review`, { decision: 'maybe' })).status, 400);
    assert.strictEqual((await admin('POST', `/api/admin/stop-proposals/${pid}/review`, { decision: 'approve' })).json.status, 'approved');
    assert.strictEqual((await admin('POST', `/api/admin/stop-proposals/${pid}/review`, { decision: 'approve' })).status, 404); // already decided

    const after = (await anon('GET', '/api/search?destination=sandton')).json.results.find((r) => r.id === midrand.id);
    assert.deepStrictEqual(after.stops.map((s) => s.name), ['Test Clinic', 'Test Mall', 'Test Town Rank']);
    assert.strictEqual(after.stops[0].note, 'Opposite the taxi rank');

    // A rejected proposal leaves the live list untouched.
    await contributor('POST', `/api/routes/${midrand.id}/stops`, { stops: [{ name: 'Bad Idea', minutes_from_rank: 5 }] });
    const bad = (await admin('GET', '/api/admin/pending')).json.stop_proposals[0];
    assert.strictEqual(bad.current.length, 3);
    await admin('POST', `/api/admin/stop-proposals/${bad.id}/review`, { decision: 'reject' });
    const still = (await anon('GET', '/api/search?destination=sandton')).json.results.find((r) => r.id === midrand.id);
    assert.strictEqual(still.stops.length, 3);
  } finally { await close(); }
});

test('admin publishes stops straight away; new routes can carry stops that stay hidden until approved', async () => {
  const { base, close } = await start();
  try {
    const contributor = client(base), admin = client(base), anon = client(base);
    await contributor('POST', '/api/login', { username: 'contributor1', password: 'Contrib#2026' });
    await admin('POST', '/api/login', { username: 'admin1', password: 'Admin#2026' });

    const direct = await admin('POST', '/api/routes/4/stops', { stops: [{ name: 'Admin Stop', minutes_from_rank: 10 }] });
    assert.strictEqual(direct.json.status, 'approved');
    assert.ok((await anon('GET', '/api/search?destination=admin%20stop')).json.results.length === 1);

    const made = await contributor('POST', '/api/ranks/1/routes', { ...route, destination: 'Stops Town', ride_minutes: 30, stops });
    assert.strictEqual(made.status, 201);
    assert.strictEqual((await anon('GET', '/api/search?destination=test%20mall')).json.results.length, 0); // route still pending
    await admin('POST', `/api/admin/routes/${made.json.route_id}/review`, { decision: 'approve' });
    const found = (await anon('GET', '/api/search?destination=test%20mall')).json.results;
    assert.strictEqual(found.length, 1);
    assert.strictEqual(found[0].stops.length, 3);

    // Stops longer than the trip are rejected when creating too.
    const bad = await contributor('POST', '/api/ranks/1/routes', { ...route, destination: 'Other Town', ride_minutes: 15, stops });
    assert.strictEqual(bad.status, 400);
  } finally { await close(); }
});

// ---------- areas and the real-data file ----------
test('areas endpoint lists Gauteng regions and counts ranks per area; no duplicates', async () => {
  const { base, close } = await start();
  try {
    const call = client(base);
    const { status, json } = await call('GET', '/api/areas');
    assert.strictEqual(status, 200);
    assert.strictEqual(json.regions.length, 5);
    const all = json.regions.flatMap((g) => g.areas);
    assert.ok(all.length > 90);
    assert.strictEqual(new Set(all.map((a) => a.name.toLowerCase())).size, all.length);
    assert.strictEqual(all.find((a) => a.name === 'Ivory Park').ranks, 2); // two sample ranks
    assert.strictEqual(all.find((a) => a.name === 'Katlehong').ranks, 0);
    // Pending ranks must not inflate the count.
    const contributor = client(base);
    await contributor('POST', '/api/login', { username: 'contributor1', password: 'Contrib#2026' });
    await contributor('POST', '/api/ranks', { name: 'Pending Katlehong Rank', area: 'Katlehong' });
    assert.strictEqual((await call('GET', '/api/areas')).json.regions.flatMap((g) => g.areas).find((a) => a.name === 'Katlehong').ranks, 0);
  } finally { await close(); }
});

test('data file loader: adds valid entries as real (not sample) data, skips bad ones with reasons, runs twice safely', async () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { loadRanksFile } = require('../lib/importer');
  const db = openDb(':memory:');
  seedIfEmpty(db);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kasi-')), 'ranks.json');
  fs.writeFileSync(file, JSON.stringify([
    { name: 'Loader Rank', area: 'Katlehong', routes: [{
      destination: 'Loader Town', fare_rands: 22, first_taxi: '05:00', last_taxi: '19:00', ride_minutes: 40,
      peak_start: '06:00', peak_end: '08:00', peak_wait_min: 20,
      stops: [{ name: 'Loader Clinic', minutes_from_rank: 15, note: 'Opposite the clinic' }, { name: 'Loader Town Rank', minutes_from_rank: 40 }],
    }] },
    { name: 'No Area Rank' },
    { name: 'Bad Times Rank', area: 'Soweto', routes: [{ destination: 'Nowhere', first_taxi: '19:00', last_taxi: '05:00', ride_minutes: 30 }] },
    { name: 'Bad Stops Rank', area: 'Soweto', routes: [{ destination: 'Short Trip', first_taxi: '05:00', last_taxi: '19:00', ride_minutes: 10, stops: [{ name: 'Too Far Away', minutes_from_rank: 30 }] }] },
  ]));
  const first = loadRanksFile(db, file);
  assert.strictEqual(first.ranksAdded, 1);
  assert.strictEqual(first.routesAdded, 1);
  assert.strictEqual(first.skipped, 3);
  assert.strictEqual(first.errors.length, 3);
  assert.match(first.errors.join('\n'), /needs a name/);
  assert.match(first.errors.join('\n'), /last taxi must be later/);
  assert.match(first.errors.join('\n'), /1 to 10/);

  const rank = db.prepare(`SELECT * FROM ranks WHERE name = 'Loader Rank'`).get();
  assert.strictEqual(rank.status, 'approved');
  assert.strictEqual(rank.is_sample, 0);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM ranks WHERE name IN (?, ?)').get('Bad Times Rank', 'Bad Stops Rank').n, 0); // nothing half-written
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM route_stops WHERE is_sample = 0').get().n, 2);

  const second = loadRanksFile(db, file);
  assert.strictEqual(second.ranksAdded, 0);
  assert.strictEqual(second.routesAdded, 0);
  assert.strictEqual(db.prepare(`SELECT COUNT(*) AS n FROM ranks WHERE name = 'Loader Rank'`).get().n, 1);

  // A missing or broken file never crashes the server.
  assert.deepStrictEqual(loadRanksFile(db, path.join(os.tmpdir(), 'does-not-exist.json')).errors, []);
  fs.writeFileSync(file, '{ not json');
  assert.match(loadRanksFile(db, file).errors[0], /Could not read/);
  fs.writeFileSync(file, '{"a":1}');
  assert.match(loadRanksFile(db, file).errors[0], /must contain a list/);
});
