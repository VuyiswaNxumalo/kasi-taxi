const test = require('node:test');
const assert = require('node:assert');
const { planTrip, toMin, fromMin } = require('../lib/plan');

const rosebank = {
  destination: 'Rosebank', first_taxi: '04:30', last_taxi: '20:00',
  ride_minutes: 55, peak_start: '05:30', peak_end: '07:30', peak_wait_min: 30,
};

test('time helpers round-trip and reject bad input', () => {
  assert.strictEqual(toMin('06:05'), 365);
  assert.strictEqual(fromMin(365), '06:05');
  assert.strictEqual(toMin('25:00'), null);
  assert.strictEqual(toMin('abc'), null);
});

test('busy window adds the typical queue wait', () => {
  // Arrive by 08:00 -> taxi must leave 06:55 (08:00 - 10 buffer - 55 ride), inside the busy window.
  const r = planTrip({ route: rosebank, arriveBy: toMin('08:00'), nowMin: toMin('21:00'), walkMin: 10 });
  assert.strictEqual(r.waitSource, 'busy_window');
  assert.strictEqual(r.waitMinutes, 30);
  assert.strictEqual(r.departTime, '06:55');
  assert.strictEqual(r.atRank, '06:25');
  assert.strictEqual(r.leaveHome, '06:15');
  assert.strictEqual(r.expectedArrival, '07:50');
  assert.strictEqual(r.feasible, true);
});

test('outside the busy window uses the small default wait', () => {
  const r = planTrip({ route: rosebank, arriveBy: toMin('13:00'), nowMin: toMin('21:00'), walkMin: 10 });
  assert.strictEqual(r.waitSource, 'default');
  assert.strictEqual(r.waitMinutes, 5);
});

test('a fresh live report beats the typical estimate when travelling soon', () => {
  const r = planTrip({
    route: rosebank, arriveBy: toMin('08:00'), nowMin: toMin('06:00'), walkMin: 10,
    live: { level: 'medium', ageMin: 4, count: 3 },
  });
  assert.strictEqual(r.waitSource, 'live');
  assert.strictEqual(r.waitMinutes, 15);
  assert.strictEqual(r.leaveHome, '06:30');
});

test('live reports are ignored when the trip is far in the future or for tomorrow', () => {
  const far = planTrip({ route: rosebank, arriveBy: toMin('18:00'), nowMin: toMin('06:00'), live: { level: 'long', ageMin: 2, count: 1 } });
  assert.notStrictEqual(far.waitSource, 'live');
  const tomorrow = planTrip({ route: rosebank, arriveBy: toMin('08:00'), nowMin: toMin('09:00'), live: { level: 'long', ageMin: 2, count: 1 } });
  assert.notStrictEqual(tomorrow.waitSource, 'live');
  assert.strictEqual(tomorrow.warnings.length, 0);
});

test('warns and is infeasible when the first taxi is too late', () => {
  const r = planTrip({ route: rosebank, arriveBy: toMin('05:00'), nowMin: toMin('21:00') });
  assert.strictEqual(r.feasible, false);
  assert.match(r.warnings[0], /first taxi/i);
});

test('warns when the last taxi leaves before the planned departure', () => {
  const r = planTrip({ route: rosebank, arriveBy: toMin('22:00'), nowMin: toMin('21:00') });
  assert.strictEqual(r.departTime, '20:00');
  assert.ok(r.warnings.some((w) => /last taxi/i.test(w)));
});

test('warns when the leave-home time has already passed today', () => {
  const r = planTrip({ route: rosebank, arriveBy: toMin('08:00'), nowMin: toMin('07:00') });
  assert.ok(r.warnings.some((w) => /already passed/i.test(w)));
});
