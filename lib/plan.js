// The "when should I leave?" calculation. Pure functions: no database, no clock,
// so they are easy to test and to explain.

const QUEUE_MINUTES = { none: 0, short: 5, medium: 15, long: 30 };
const DEFAULT_WAIT = 5;           // when we know nothing about the queue
const ARRIVAL_BUFFER = 10;        // minutes to be early, so you are not rushing in
const LIVE_WINDOW_MIN = 120;      // live reports only help if you travel within ~2 hours

function toMin(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || '');
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

function fromMin(total) {
  const t = ((Math.round(total) % 1440) + 1440) % 1440;
  return String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
}

/**
 * route:    { destination, first_taxi, last_taxi, ride_minutes, peak_start, peak_end, peak_wait_min }
 * arriveBy: minutes since midnight when the person must be at their destination
 * nowMin:   minutes since midnight right now
 * walkMin:  minutes to walk from home to the rank
 * live:     { level, ageMin, count } or null (the latest fresh queue report for the rank)
 */
function planTrip({ route, arriveBy, nowMin, walkMin = 10, live = null }) {
  const warnings = [];
  const ride = route.ride_minutes;
  const first = toMin(route.first_taxi);
  const last = toMin(route.last_taxi);

  // When must the taxi leave the rank so that you arrive with the buffer to spare?
  const targetDepart = arriveBy - ARRIVAL_BUFFER - ride;

  // Is the arrive-by time later today, or does it mean tomorrow?
  const isToday = arriveBy >= nowMin;

  // How long will the queue be?
  let wait = DEFAULT_WAIT;
  let waitSource = 'default';
  if (live && isToday && arriveBy - nowMin <= LIVE_WINDOW_MIN) {
    wait = QUEUE_MINUTES[live.level];
    waitSource = 'live';
  } else {
    const ps = toMin(route.peak_start), pe = toMin(route.peak_end);
    if (ps !== null && pe !== null && route.peak_wait_min != null && targetDepart - route.peak_wait_min <= pe && targetDepart >= ps - 15) {
      wait = route.peak_wait_min;
      waitSource = 'busy_window';
    }
  }

  let departTime = targetDepart;
  let feasible = true;

  if (departTime < first) {
    feasible = false;
    warnings.push(`The first taxi only leaves at ${fromMin(first)}, which is too late to arrive by ${fromMin(arriveBy)}.`);
    departTime = first;
  }
  if (departTime > last) {
    warnings.push(`The last taxi leaves at ${fromMin(last)}. You would need to travel earlier than you planned.`);
    departTime = last;
  }

  const atRank = departTime - wait;
  const leaveHome = atRank - walkMin;
  const expectedArrival = departTime + ride;

  if (isToday && leaveHome < nowMin) {
    warnings.push(`That time has already passed. Leave now and you would arrive around ${fromMin(nowMin + walkMin + wait + ride)}.`);
  }

  return {
    feasible,
    leaveHome: fromMin(leaveHome),
    atRank: fromMin(atRank),
    departTime: fromMin(departTime),
    expectedArrival: fromMin(expectedArrival),
    waitMinutes: wait,
    waitSource,
    warnings,
  };
}

module.exports = { planTrip, toMin, fromMin, QUEUE_MINUTES };
