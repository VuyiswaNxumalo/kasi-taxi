// Small input-validation helpers. Every value from the browser is untrusted.
const { toMin } = require('./plan');

// Trim, collapse whitespace, strip control characters; return null if length is out of range.
function cleanText(value, min, max) {
  if (typeof value !== 'string') return null;
  const t = value.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  return t.length >= min && t.length <= max ? t : null;
}

// Accepts 12, "12"; rejects 12.5, "abc", NaN. Returns null when invalid.
function toInt(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function intInRange(value, min, max) {
  const n = toInt(value);
  return n !== null && n >= min && n <= max ? n : null;
}

function numInRange(value, min, max) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max ? n : null;
}

const isTime = (s) => typeof s === 'string' && toMin(s) !== null;

// Validate an ordered list of stops. Each: { name, minutes_from_rank, note? }.
// Times must strictly increase (the taxi moves forward), and may not exceed the route's trip length when known.
function parseStops(input, maxMinutes = 600) {
  if (!Array.isArray(input)) return { error: 'Stops must be a list.' };
  if (input.length < 1 || input.length > 15) return { error: 'Add between 1 and 15 stops.' };
  const out = [];
  let prev = 0;
  for (let i = 0; i < input.length; i++) {
    const s = input[i] || {};
    const n = i + 1;
    const name = cleanText(s.name, 2, 60);
    if (!name) return { error: `Stop ${n}: the name must be 2 to 60 characters.` };
    const minutes = intInRange(s.minutes_from_rank, 1, maxMinutes);
    if (minutes === null) return { error: `Stop ${n} (${name}): minutes from the rank must be a whole number from 1 to ${maxMinutes}.` };
    if (minutes <= prev) return { error: `Stop ${n} (${name}): minutes must be more than the stop before it (${prev}).` };
    let note = null;
    if (s.note !== undefined && s.note !== null && String(s.note).trim() !== '') {
      note = cleanText(String(s.note), 2, 120);
      if (!note) return { error: `Stop ${n} (${name}): the note must be 2 to 120 characters.` };
    }
    prev = minutes;
    out.push({ position: n, name, minutes_from_rank: minutes, note });
  }
  return { value: out };
}

// Turn pasted text, one stop per line ("Name, minutes, note"), into stop objects. Used by the web form.
function linesToStops(text) {
  return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
    const parts = line.split(',').map((p) => p.trim());
    return { name: parts[0], minutes_from_rank: parts[1], note: parts.slice(2).join(', ') };
  });
}

// Validate a route payload. Returns { error } or { value }.
function parseRoute(body) {
  const destination = cleanText(body.destination, 2, 60);
  if (!destination) return { error: 'Destination must be 2 to 60 characters.' };

  const first = body.first_taxi, last = body.last_taxi;
  if (!isTime(first) || !isTime(last)) return { error: 'First and last taxi times must look like 05:30.' };
  if (toMin(first) >= toMin(last)) return { error: 'The last taxi must be later than the first taxi.' };

  const ride = intInRange(body.ride_minutes, 1, 600);
  if (ride === null) return { error: 'Trip length must be between 1 and 600 minutes.' };

  let fare = null;
  if (body.fare_rands !== undefined && body.fare_rands !== null && body.fare_rands !== '') {
    fare = intInRange(body.fare_rands, 0, 1000);
    if (fare === null) return { error: 'Fare must be a whole number of rands between 0 and 1000.' };
  }

  const hasPeak = [body.peak_start, body.peak_end, body.peak_wait_min].some((x) => x !== undefined && x !== null && x !== '');
  let peak_start = null, peak_end = null, peak_wait_min = null;
  if (hasPeak) {
    if (!isTime(body.peak_start) || !isTime(body.peak_end)) return { error: 'Busy window needs a start and end time like 06:00.' };
    if (toMin(body.peak_start) >= toMin(body.peak_end)) return { error: 'Busy window must end after it starts.' };
    peak_wait_min = intInRange(body.peak_wait_min, 0, 180);
    if (peak_wait_min === null) return { error: 'Typical wait must be between 0 and 180 minutes.' };
    peak_start = body.peak_start; peak_end = body.peak_end;
  }

  return { value: { destination, fare_rands: fare, first_taxi: first, last_taxi: last, ride_minutes: ride, peak_start, peak_end, peak_wait_min } };
}

module.exports = { cleanText, toInt, intInRange, numInRange, isTime, parseRoute, parseStops, linesToStops };
