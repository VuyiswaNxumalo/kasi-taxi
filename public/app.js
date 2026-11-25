'use strict';

// ---------- tiny helpers ----------
const root = document.getElementById('view');
const tabsEl = document.getElementById('tabs');
const toastEl = document.getElementById('toast');

// Build elements without innerHTML: anything from the server is inserted as TEXT, so it can never run as code.
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

// Fill a container, skipping null/false and flattening lists (replaceChildren alone would print "null").
function fill(parent, ...kids) {
  parent.replaceChildren(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));
}

async function api(method, path, body) {
  const opts = { method, credentials: 'same-origin', headers: {} };
  if (method !== 'GET') { opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify(body ?? {}); }
  const res = await fetch('/api' + path, opts);
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) throw Object.assign(new Error((data && data.error) || 'Something went wrong. Please try again.'), { status: res.status });
  return data;
}

let toastTimer;
function toast(message, isError = false) {
  toastEl.textContent = message;
  toastEl.className = 'toast show' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.className = 'toast'; }, 4500);
}

const store = {
  get(key, fallback) { try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* private mode etc. */ } },
};

const state = { user: null, loc: null, view: 'search', rankId: null, prefill: '', query: '' };
const ROLE_LEVEL = { commuter: 1, contributor: 2, admin: 3 };
const atLeast = (role) => state.user && ROLE_LEVEL[state.user.role] >= ROLE_LEVEL[role];

const LEVEL_LABEL = { none: 'No queue', short: 'Short queue', medium: 'Medium queue', long: 'Long queue' };

function ago(min) { return min <= 0 ? 'just now' : min === 1 ? '1 min ago' : `${min} min ago`; }

function daysAgoText(day) {
  if (!day) return null;
  const diff = Math.floor((Date.now() - new Date(day + 'T00:00:00').getTime()) / 86400000);
  return diff <= 0 ? 'today' : diff === 1 ? 'yesterday' : `${diff} days ago`;
}

function locQuery() {
  return state.loc ? `&lat=${state.loc.lat}&lng=${state.loc.lng}` : '';
}

function askLocation(afterwards) {
  if (!navigator.geolocation) return toast('Your phone or browser cannot share its location.', true);
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      // Rounded to about 100 m. Used only to sort results; it is never stored.
      state.loc = { lat: Math.round(pos.coords.latitude * 1000) / 1000, lng: Math.round(pos.coords.longitude * 1000) / 1000 };
      toast('Sorted by distance from you.');
      if (afterwards) afterwards();
    },
    () => toast('Could not get your location. You can still search by name.', true),
    { timeout: 8000, maximumAge: 300000 }
  );
}

// ---------- navigation ----------
function renderTabs() {
  const items = [['search', 'Search'], ['ranks', 'Ranks']];
  if (atLeast('contributor')) items.push(['add', 'Add']);
  if (atLeast('admin')) items.push(['review', 'Review']);
  items.push(['account', state.user ? 'Account' : 'Log in']);
  tabsEl.replaceChildren(...items.map(([id, label]) =>
    h('button', { type: 'button', 'aria-current': state.view === id || (id === 'ranks' && state.view === 'rank') ? 'page' : false, onclick: () => go(id) }, label)));
}

function go(view, extra = {}) {
  Object.assign(state, { view, ...extra });
  renderTabs();
  const views = { search: viewSearch, ranks: viewRanks, rank: viewRank, add: viewAdd, review: viewReview, account: viewAccount };
  root.replaceChildren(h('p', { class: 'muted' }, 'Loading...'));
  Promise.resolve(views[view]()).catch((e) => root.replaceChildren(h('p', { class: 'notice error' }, e.message)));
  root.focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

const refresh = () => go(state.view);

// ---------- shared pieces ----------
function liveChip(live) {
  if (!live) return h('span', { class: 'chip chip-muted' }, 'No recent queue report');
  const who = live.count === 1 ? '1 person' : `${live.count} people`;
  const agree = live.agree < live.count ? `, ${live.agree} agree` : '';
  return h('span', { class: `chip chip-${live.level}` }, `${LEVEL_LABEL[live.level]} · ${who}${agree} · ${ago(live.ageMin)}`);
}

function reportBar(rankId) {
  const send = async (level) => {
    if (!state.user) { toast('Log in to report the queue. It takes a few seconds.', true); return go('account'); }
    try {
      await api('POST', `/ranks/${rankId}/queue-report`, { level });
      toast('Thank you! Your report helps the next person.');
      refresh();
    } catch (e) { toast(e.message, true); }
  };
  return h('div', {},
    h('p', { class: 'report-title' }, 'Standing here now? Tap the queue:'),
    h('div', { class: 'report-bar' },
      ['none', 'short', 'medium', 'long'].map((level) =>
        h('button', { type: 'button', class: 'btn', onclick: () => send(level) }, LEVEL_LABEL[level].replace(' queue', '')))),
    h('p', { class: 'muted' }, 'Reports count for 45 minutes. Short ≈ 5 min wait, Medium ≈ 15, Long ≈ 30 or more.'));
}

// One stop per line: "Name, minutes from the rank, what to do after getting off". Server re-checks everything.
function linesToStops(text) {
  return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
    const parts = line.split(',').map((x) => x.trim());
    return { name: parts[0], minutes_from_rank: parts[1], note: parts.slice(2).join(', ') };
  });
}
const stopsToLines = (stops) => stops.map((s) => [s.name, s.minutes_from_rank, s.note].filter((x) => x !== null && x !== '').join(', ')).join('\n');

function stopsBlock(r) {
  const n = r.stops.length;
  if (n === 0) {
    return h('div', { class: 'stops-empty' },
      h('p', { class: 'muted' }, 'Stops on the way have not been added yet. Ask the marshal or the driver where to get off for your place.'));
  }
  const hit = r.matched_stop ? r.stops.find((x) => x.id === r.matched_stop) : null;
  return h('div', {},
    hit ? h('p', { class: 'notice' }, `This taxi passes ${hit.name}: stop ${hit.position} of ${n}, about ${hit.minutes_from_rank} min after leaving the rank.`) : null,
    h('p', { class: 'report-title' }, 'Stops on the way'),
    h('ol', { class: 'stops' }, r.stops.map((st) =>
      h('li', { class: st.id === r.matched_stop ? 'stop-hit' : '' },
        h('span', { class: 'stop-name' }, st.name),
        h('span', { class: 'muted' }, ` · ${st.minutes_from_rank} min`),
        st.note ? h('span', { class: 'stop-note' }, st.note) : null))));
}

function stopsEditor(r, onDone) {
  const ta = h('textarea', { id: `stops-${r.id}`, rows: 6, maxlength: 2000, placeholder: 'Tembisa Hospital, 12, Hospital is across the road\nMidrand Gautrain Station, 30, Change here for the train' }, stopsToLines(r.stops));
  const msg = h('p', { class: 'notice', hidden: true, role: 'status' });
  return h('form', { class: 'plan', novalidate: true, onsubmit: async (ev) => {
    ev.preventDefault();
    try {
      const res = await api('POST', `/routes/${r.id}/stops`, { stops: linesToStops(ta.value) });
      toast(res.status === 'approved' ? 'Stops published. Thank you!' : 'Thank you! An admin will check the stops and publish them.');
      onDone();
    } catch (e) { msg.textContent = e.message; msg.className = 'notice error'; msg.hidden = false; }
  } },
    h('div', { class: 'field' },
      h('label', { for: ta.id }, 'Stops in the order the taxi passes them'),
      ta,
      h('p', { class: 'hint' }, 'One stop per line: name, minutes after leaving the rank, and (optional) what to do after getting off. Use landmarks people know. No commas inside a name. Only add stops you have used yourself.')),
    msg,
    h('button', { type: 'submit', class: 'btn btn-primary btn-wide' }, 'Submit stops'));
}

function fact(label, value) {
  return h('div', { class: 'fact' }, h('dt', {}, label), h('dd', {}, value));
}

function routeCard(r, { showRank = true } = {}) {
  const panel = h('div');
  const confirmedText = r.confirmations_30d > 0
    ? `Confirmed by ${r.confirmations_30d} ${r.confirmations_30d === 1 ? 'person' : 'people'} in the last 30 days (latest ${daysAgoText(r.last_confirmed)})`
    : r.last_confirmed ? `Not confirmed recently (last ${daysAgoText(r.last_confirmed)})` : 'Not confirmed by anyone yet';

  const confirmBtn = h('button', { type: 'button', class: 'btn btn-ok', onclick: async () => {
    if (!state.user) { toast('Log in to confirm. It only takes a moment.', true); return go('account'); }
    try {
      const res = await api('POST', `/routes/${r.id}/confirm`);
      toast(res.already_confirmed_today ? 'You already confirmed this today. Thank you!' : 'Thanks for confirming!');
      refresh();
    } catch (e) { toast(e.message, true); }
  } }, 'Still true ✓');

  const editPanel = h('div');
  const editBtn = atLeast('contributor')
    ? h('button', { type: 'button', class: 'btn', onclick: () => {
      if (editPanel.firstChild) return editPanel.replaceChildren();
      editPanel.replaceChildren(stopsEditor(r, () => { editPanel.replaceChildren(); refresh(); }));
    } }, r.stops.length ? 'Fix the stops' : 'Add the stops')
    : null;

  const planBtn = h('button', { type: 'button', class: 'btn btn-primary', onclick: () => {
    if (panel.firstChild) return panel.replaceChildren();
    panel.replaceChildren(planForm(r));
    const input = panel.querySelector('input');
    if (input) input.focus();
  } }, 'When should I leave?');

  return h('article', { class: 'card' },
    h('div', { class: 'card-head' },
      showRank ? h('div', {}, h('h3', {}, r.rank_name), h('p', { class: 'muted' }, `${r.area}${r.distance_km != null ? ` · ${r.distance_km} km away` : ''}`)) : h('div'),
      r.is_sample ? h('span', { class: 'badge', title: 'Example data, not verified' }, 'SAMPLE') : null),
    h('p', { class: 'dest' }, `To ${r.destination}`),
    h('dl', { class: 'facts' },
      fact('Fare', r.fare_rands != null ? `R${r.fare_rands}` : 'Not known'),
      fact('First taxi', r.first_taxi),
      fact('Last taxi', r.last_taxi),
      fact('Trip', `${r.ride_minutes} min`)),
    r.peak_start ? h('p', { class: 'muted' }, `Busy ${r.peak_start} to ${r.peak_end}: queues are usually about ${r.peak_wait_min} min.`) : null,
    stopsBlock(r),
    liveChip(r.live),
    h('p', { class: 'muted' }, confirmedText),
    h('div', { class: 'actions' }, planBtn, confirmBtn, editBtn),
    editPanel,
    panel);
}

function planForm(r) {
  const out = h('div');
  const arrive = h('input', { id: `arrive-${r.id}`, type: 'time', required: true, value: store.get('arriveBy', '08:00') });
  const walk = h('input', { id: `walk-${r.id}`, type: 'number', min: 0, max: 120, inputmode: 'numeric', value: store.get('walkMin', '10') });
  const getOff = r.stops.length
    ? h('select', { id: `off-${r.id}` },
      h('option', { value: '' }, `The last stop (${r.destination})`),
      r.stops.map((st) => h('option', { value: st.id, selected: st.id === r.matched_stop }, `${st.name} (${st.minutes_from_rank} min)`)))
    : null;
  const form = h('form', { class: 'plan', novalidate: true, onsubmit: async (ev) => {
    ev.preventDefault();
    store.set('arriveBy', arrive.value); store.set('walkMin', walk.value);
    try {
      const stopPart = getOff && getOff.value ? `&stop_id=${encodeURIComponent(getOff.value)}` : '';
      const res = await api('GET', `/plan?route_id=${r.id}&arrive_by=${encodeURIComponent(arrive.value)}&walk=${encodeURIComponent(walk.value || '10')}${stopPart}`);
      out.replaceChildren(planResult(res, arrive.value));
    } catch (e) { out.replaceChildren(h('p', { class: 'notice error' }, e.message)); }
  } },
    h('div', { class: 'row' },
      h('div', { class: 'field' }, h('label', { for: arrive.id }, 'I must arrive by'), arrive),
      h('div', { class: 'field' }, h('label', { for: walk.id }, 'Walk to rank (min)'), walk)),
    getOff ? h('div', { class: 'field' }, h('label', { for: getOff.id }, 'Where will you get off?'), getOff) : null,
    h('button', { type: 'submit', class: 'btn btn-primary btn-wide' }, 'Work it out'),
    out);
  return form;
}

function planResult(res, arriveBy) {
  const p = res.plan;
  const reason = {
    live: res.live ? `a live report: ${LEVEL_LABEL[res.live.level].toLowerCase()} from ${res.live.count} ${res.live.count === 1 ? 'person' : 'people'}, ${ago(res.live.ageMin)}` : 'a live report',
    busy_window: 'the usual queue for that busy time',
    default: 'a small default wait, because nobody has reported a queue for that time',
  }[p.waitSource];
  const bad = !p.feasible;
  return h('div', {},
    h('p', { class: 'muted' }, `To get to ${res.get_off ? res.get_off.name : res.route.destination} by ${arriveBy}:`),
    h('p', { class: 'plan-big' }, `Leave home at ${p.leaveHome}`),
    h('ol', { class: 'plan-steps' },
      h('li', {}, `Be at ${res.route.rank_name} by ${p.atRank}`),
      h('li', {}, `Your taxi leaves around ${p.departTime}`),
      h('li', {}, `You arrive${res.get_off ? ` at ${res.get_off.name}` : ''} around ${p.expectedArrival}`)),
    res.get_off ? h('div', { class: 'getoff' },
      h('p', { class: 'getoff-title' }, `Get off at ${res.get_off.name}`),
      h('p', {}, `Stop ${res.get_off.position} of ${res.get_off.total_stops}. Tell the driver or the person next to you: "${res.get_off.say}"`),
      res.get_off.note ? h('p', {}, `After you get off: ${res.get_off.note}`) : null) : null,
    h('p', { class: 'muted' }, `Includes about ${p.waitMinutes} min in the queue, based on ${reason}, plus 10 min to spare.`),
    ...p.warnings.map((w) => h('p', { class: 'warn' + (bad ? ' bad' : '') }, w)),
    res.route.is_sample ? h('p', { class: 'muted' }, 'This route is sample data. Real times may differ.') : null);
}

// ---------- front page pieces ----------
function howItWorks() {
  const step = (icon, title, text) => h('li', { class: 'step' },
    h('img', { src: `img/${icon}.svg`, alt: '', width: 48, height: 48 }),
    h('div', {}, h('h3', {}, title), h('p', { class: 'muted' }, text)));
  return h('section', { class: 'section' },
    h('h2', {}, 'How it works'),
    h('ol', { class: 'steps' },
      step('step-search', 'Search where you are going', 'Type a town, suburb or landmark. You see the ranks and taxis that go there, or pass it on the way.'),
      step('step-stops', 'See the stops', 'Know where to get off and what to say to the driver, so you do not end up in the wrong place.'),
      step('step-clock', 'Know when to leave', 'Tell us when you must arrive. We count the queue, the ride and your walk, and tell you when to leave home.')));
}

async function loadAreas(box) {
  try {
    const { regions } = await api('GET', '/areas');
    box.replaceChildren(...regions.map((g) => {
      const listed = g.areas.filter((a) => a.ranks > 0).length;
      return h('details', { class: 'region' },
        h('summary', {}, h('div', {}, h('span', { class: 'region-name' }, g.name), h('span', { class: 'region-count muted' }, `${listed} of ${g.areas.length} areas have ranks listed`))),
        h('div', { class: 'chip-row' }, g.areas.map((a) =>
          h('button', { type: 'button', class: 'chip chip-button' + (a.ranks ? ' chip-has' : ' chip-empty'), onclick: () => go('ranks', { rankQuery: a.name }) },
            a.ranks ? `${a.name} · ${a.ranks}` : a.name))));
    }));
  } catch { box.replaceChildren(); /* the areas list is a bonus */ }
}

// ---------- views ----------
async function viewSearch() {
  const input = h('input', { id: 'dest', type: 'search', list: 'dest-list', autocomplete: 'off', placeholder: 'e.g. Rosebank', value: state.query || '', enterkeyhint: 'search' });
  const datalist = h('datalist', { id: 'dest-list' });
  const results = h('div', { 'aria-live': 'polite' });
  const chips = h('div');

  async function run(q) {
    q = (q ?? input.value).trim();
    if (!q) return toast('Type where you are going.', true);
    state.query = q;
    results.replaceChildren(h('p', { class: 'muted' }, 'Searching...'));
    try {
      const { results: list } = await api('GET', `/search?destination=${encodeURIComponent(q)}${locQuery()}`);
      if (list.length === 0) {
        results.replaceChildren(h('div', { class: 'empty' },
          h('p', {}, `No taxis to "${q}" are listed yet.`),
          h('p', { class: 'muted' }, 'Taxi information here is built by locals. If you know this route, a contributor can add it.'),
          atLeast('contributor') ? h('button', { type: 'button', class: 'btn btn-primary', onclick: () => go('add', { prefill: q }) }, 'Add this route') : null));
        return;
      }
      const anySample = list.some((r) => r.is_sample);
      fill(results,
        anySample ? h('p', { class: 'notice' }, 'These are SAMPLE entries so you can try the app. Times and fares are examples, not verified facts.') : null,
        h('p', { class: 'muted' }, `${list.length} ${list.length === 1 ? 'route' : 'routes'} to places matching "${q}"${state.loc ? ', nearest first' : ''}:`),
        ...list.map((r) => routeCard(r)));
    } catch (e) { results.replaceChildren(h('p', { class: 'notice error' }, e.message)); }
  }

  let timer;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const q = input.value.trim();
      if (!q) return;
      try { const { destinations } = await api('GET', `/destinations?q=${encodeURIComponent(q)}`); datalist.replaceChildren(...destinations.map((d) => h('option', { value: d }))); } catch { /* suggestions are optional */ }
    }, 250);
  });

  const areasBox = h('div');
  root.replaceChildren(
    h('section', { class: 'hero' },
      h('img', { class: 'hero-img', src: 'img/hero.svg', alt: 'A minibus taxi waiting at a rank at sunrise, with people queuing beside it', width: 640, height: 340 }),
      h('div', { class: 'hero-text' },
        h('p', { class: 'eyebrow' }, 'New to the area?'),
        h('h2', { class: 'hero-title' }, 'Where are you going?'),
        h('p', { class: 'hero-sub' }, 'Find the right taxi rank, the stop to get off at, and when to leave home, before your first trip.'),
        h('form', { onsubmit: (ev) => { ev.preventDefault(); run(); } },
          h('div', { class: 'field' }, h('label', { for: 'dest' }, 'Destination (town, suburb or place)'), input, datalist),
          h('button', { type: 'submit', class: 'btn btn-primary btn-wide' }, 'Find taxis')),
        h('p', { class: 'muted' }, 'Popular:'),
        chips,
        h('p', {}, h('button', { type: 'button', class: 'link', onclick: () => askLocation(() => { if (input.value.trim()) run(); }) }, state.loc ? 'Location on: nearest ranks first' : 'Use my location to show the nearest ranks first'),
          h('span', { class: 'muted' }, ' Your location is only used to sort results. It is not saved.')))),
    results,
    howItWorks(),
    h('section', { class: 'section' },
      h('h2', {}, 'Find your area'),
      h('p', { class: 'muted' }, 'Tap your township or town to see the ranks listed there. A number means ranks are listed. Grey areas are waiting for someone who knows them to add one.'),
      areasBox),
    h('section', { class: 'section story' },
      h('h2', {}, 'Why Kasi Taxi exists'),
      h('p', {}, 'It started with newcomers in Ivory Park, Siyabuswa and Cosmo City who all said the same thing: nobody could tell them which rank to use, where to get off, or how long the queue would be.'),
      h('p', { class: 'muted' }, 'Rank and route details are added by people who use them and checked by an admin. Entries marked SAMPLE are examples, not verified facts.')));

  loadAreas(areasBox);
  // Show the last search straight away. Doing this after the popular-places request would re-draw
  // the results later and wipe anything the person had already opened on a slow connection.
  if (input.value.trim()) run();

  try {
    const { destinations } = await api('GET', '/destinations');
    chips.replaceChildren(...destinations.map((d) => h('button', { type: 'button', class: 'chip chip-button', onclick: () => { input.value = d; run(d); } }, d)));
  } catch { /* optional */ }
}

async function viewRanks() {
  const q = h('input', { id: 'rq', type: 'search', placeholder: 'Search by area or rank name', autocomplete: 'off', value: state.rankQuery || '' });
  state.rankQuery = '';
  const list = h('div', { 'aria-live': 'polite' });

  async function load() {
    const { ranks } = await api('GET', `/ranks?q=${encodeURIComponent(q.value.trim())}${locQuery()}`);
    if (ranks.length === 0) {
      const term = q.value.trim();
      return list.replaceChildren(h('div', { class: 'empty' },
        h('p', {}, term ? `No ranks are listed in "${term}" yet.` : 'No ranks found.'),
        h('p', { class: 'muted' }, 'Taxi information here is added by people who know their area. If you know a rank here, you can add it.'),
        atLeast('contributor') ? h('button', { type: 'button', class: 'btn btn-primary', onclick: () => go('add') }, 'Add a rank') : null));
    }
    list.replaceChildren(...ranks.map((r) => h('article', { class: 'card' },
      h('div', { class: 'card-head' },
        h('div', {}, h('h3', {}, r.name), h('p', { class: 'muted' }, `${r.area}${r.distance_km != null ? ` · ${r.distance_km} km away` : ''}`)),
        r.is_sample ? h('span', { class: 'badge', title: 'Example data, not verified' }, 'SAMPLE') : null),
      h('p', {}, r.destinations.length ? `Taxis to: ${r.destinations.join(', ')}` : 'No routes listed yet.'),
      liveChip(r.live),
      reportBar(r.id),
      h('button', { type: 'button', class: 'btn btn-wide', onclick: () => go('rank', { rankId: r.id }) }, 'See all routes and times'))));
  }

  let timer;
  q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => load().catch((e) => toast(e.message, true)), 250); });
  root.replaceChildren(
    h('h2', {}, 'Taxi ranks near you'),
    h('div', { class: 'field' }, h('label', { for: 'rq' }, 'Find your area'), q),
    h('p', {}, h('button', { type: 'button', class: 'link', onclick: () => askLocation(load) }, state.loc ? 'Location on: nearest first' : 'Use my location to sort by distance')),
    list);
  await load();
}

async function viewRank() {
  const { rank, routes } = await api('GET', `/ranks/${state.rankId}`);
  fill(root,
    h('button', { type: 'button', class: 'link', onclick: () => go('ranks') }, '← All ranks'),
    h('h2', {}, rank.name),
    h('p', { class: 'muted' }, rank.area),
    rank.is_sample ? h('p', { class: 'notice' }, 'SAMPLE rank: example data, not verified.') : null,
    liveChip(rank.live),
    reportBar(rank.id),
    h('h2', {}, 'Routes from here'),
    routes.length ? routes.map((r) => routeCard(r, { showRank: false })) : h('p', { class: 'empty' }, 'No routes listed yet.'));
}

function viewAccount() {
  if (state.user) {
    const meaning = {
      commuter: 'You can search, report queues and confirm routes.',
      contributor: 'You can also add ranks and routes. An admin checks them before they go public.',
      admin: 'You can also review and publish what contributors submit.',
    }[state.user.role];
    root.replaceChildren(
      h('h2', {}, `Hi, ${state.user.display_name}`),
      h('p', {}, h('span', { class: 'role-badge' }, state.user.role)),
      h('p', {}, meaning),
      h('button', { type: 'button', class: 'btn btn-wide', onclick: async () => { await api('POST', '/logout'); state.user = null; toast('Logged out.'); go('search'); } }, 'Log out'));
    return;
  }

  let mode = 'login';
  const box = h('div');
  function draw() {
    const user = h('input', { id: 'u', autocomplete: 'username', autocapitalize: 'none', required: true, maxlength: 20 });
    const pass = h('input', { id: 'p', type: 'password', autocomplete: mode === 'login' ? 'current-password' : 'new-password', required: true, maxlength: 72 });
    const nick = mode === 'signup' ? h('input', { id: 'n', maxlength: 30, placeholder: 'e.g. Thabo from Ivory Park' }) : null;
    const err = h('p', { class: 'notice error', hidden: true, role: 'alert' });
    const form = h('form', { onsubmit: async (ev) => {
      ev.preventDefault();
      try {
        const body = { username: user.value, password: pass.value };
        if (mode === 'signup') body.display_name = nick.value || user.value;
        const res = await api('POST', mode === 'login' ? '/login' : '/register', body);
        state.user = res.user; toast(`Welcome, ${res.user.display_name}!`); go('search');
      } catch (e) { err.textContent = e.message; err.hidden = false; }
    } },
      h('div', { class: 'field' }, h('label', { for: 'u' }, 'Username'), user, mode === 'signup' ? h('p', { class: 'hint' }, '3 to 20 letters, numbers or underscores.') : null),
      nick ? h('div', { class: 'field' }, h('label', { for: 'n' }, 'Nickname (shown to others)'), nick, h('p', { class: 'hint' }, 'Use a nickname. We never ask for your real name, phone number or ID.')) : null,
      h('div', { class: 'field' }, h('label', { for: 'p' }, 'Password'), pass, mode === 'signup' ? h('p', { class: 'hint' }, 'At least 8 characters.') : null),
      err,
      h('button', { type: 'submit', class: 'btn btn-primary btn-wide' }, mode === 'login' ? 'Log in' : 'Create account'));
    box.replaceChildren(
      form,
      h('p', {}, h('button', { type: 'button', class: 'link', onclick: () => { mode = mode === 'login' ? 'signup' : 'login'; draw(); } },
        mode === 'login' ? 'New here? Create an account' : 'Already have an account? Log in')));
  }
  draw();
  root.replaceChildren(h('h2', {}, 'Log in'), h('p', { class: 'muted' }, 'You do not need an account to search. You need one to report queues and confirm routes.'), box);
}

// ---------- contributors ----------
function numberField(id, label, props = {}, hint) {
  return h('div', { class: 'field' }, h('label', { for: id }, label), h('input', { id, type: 'number', inputmode: 'numeric', ...props }), hint ? h('p', { class: 'hint' }, hint) : null);
}
function timeField(id, label, props = {}) {
  return h('div', { class: 'field' }, h('label', { for: id }, label), h('input', { id, type: 'time', ...props }));
}

async function viewAdd() {
  const { ranks } = await api('GET', '/ranks');
  const { regions } = await api('GET', '/areas').catch(() => ({ regions: [] }));
  const areaList = h('datalist', { id: 'area-list' }, regions.flatMap((g) => g.areas.map((a) => h('option', { value: a.name }))));
  const pick = h('select', { id: 'rankpick' }, h('option', { value: 'new' }, '+ A rank that is not listed yet'), ranks.map((r) => h('option', { value: r.id }, `${r.name} (${r.area})`)));
  const newRank = h('fieldset', {},
    h('legend', {}, 'New rank'),
    h('div', { class: 'field' }, h('label', { for: 'rname' }, 'Rank name'), h('input', { id: 'rname', maxlength: 60, placeholder: 'e.g. Main rank next to the clinic' })),
    h('div', { class: 'field' }, h('label', { for: 'rarea' }, 'Area'), h('input', { id: 'rarea', maxlength: 60, list: 'area-list', placeholder: 'e.g. Ivory Park' }), areaList, h('p', { class: 'hint' }, 'Pick from the list so people can find it, or type your own.')),
    h('div', { class: 'row' },
      h('div', { class: 'field' }, h('label', { for: 'rlat' }, 'Latitude (optional)'), h('input', { id: 'rlat', inputmode: 'decimal' })),
      h('div', { class: 'field' }, h('label', { for: 'rlng' }, 'Longitude (optional)'), h('input', { id: 'rlng', inputmode: 'decimal' }))),
    h('p', {}, h('button', { type: 'button', class: 'link', onclick: () => askLocation(() => { document.getElementById('rlat').value = state.loc.lat; document.getElementById('rlng').value = state.loc.lng; }) }, 'I am at the rank now: fill in my location')));

  const msg = h('p', { class: 'notice', hidden: true, role: 'status' });
  const form = h('form', { novalidate: true, onsubmit: async (ev) => {
    ev.preventDefault();
    const val = (id) => document.getElementById(id).value;
    const route = {
      destination: val('rdest'), fare_rands: val('rfare'), first_taxi: val('rfirst'), last_taxi: val('rlast'),
      ride_minutes: val('rride'), peak_start: val('rps'), peak_end: val('rpe'), peak_wait_min: val('rpw'),
    };
    const stopLines = linesToStops(val('rstops'));
    if (stopLines.length) route.stops = stopLines;
    try {
      let res;
      if (pick.value === 'new') {
        res = await api('POST', '/ranks', { name: val('rname'), area: val('rarea'), lat: val('rlat'), lng: val('rlng'), route });
      } else {
        res = await api('POST', `/ranks/${pick.value}/routes`, route);
      }
      msg.className = 'notice'; msg.hidden = false;
      msg.textContent = res.status === 'approved' ? 'Published. Thank you!' : 'Thank you! An admin will check this and publish it.';
      toast(msg.textContent);
      form.reset(); newRank.hidden = pick.value !== 'new';
    } catch (e) { msg.className = 'notice error'; msg.hidden = false; msg.textContent = e.message; }
  } },
    h('div', { class: 'field' }, h('label', { for: 'rankpick' }, 'Which rank?'), pick),
    newRank,
    h('fieldset', {},
      h('legend', {}, 'Route'),
      h('div', { class: 'field' }, h('label', { for: 'rdest' }, 'Destination'), h('input', { id: 'rdest', maxlength: 60, value: state.prefill || '', placeholder: 'e.g. Rosebank' })),
      h('div', { class: 'row' }, numberField('rfare', 'Fare (R, optional)', { min: 0, max: 1000 }), numberField('rride', 'Trip length (min)', { min: 1, max: 600 })),
      h('div', { class: 'row' }, timeField('rfirst', 'First taxi'), timeField('rlast', 'Last taxi')),
      h('p', { class: 'muted' }, 'Busy time (optional, but this is what helps people plan):'),
      h('div', { class: 'row-3' }, timeField('rps', 'Busy from'), timeField('rpe', 'Busy until'), numberField('rpw', 'Wait (min)', { min: 0, max: 180 })),
      h('div', { class: 'field' },
        h('label', { for: 'rstops' }, 'Stops on the way (optional, this stops people getting off in the wrong place)'),
        h('textarea', { id: 'rstops', rows: 5, maxlength: 2000, placeholder: 'Tembisa Hospital, 12, Hospital is across the road\nMidrand Gautrain Station, 30, Change here for the train' }),
        h('p', { class: 'hint' }, 'One stop per line: name, minutes after leaving the rank, what to do after getting off (optional). Use landmarks people know.'))),
    msg,
    h('button', { type: 'submit', class: 'btn btn-primary btn-wide' }, 'Submit'));
  pick.addEventListener('change', () => { newRank.hidden = pick.value !== 'new'; });
  state.prefill = '';

  const mine = await api('GET', '/my-submissions');
  const statusText = { pending: 'waiting for review', approved: 'published', rejected: 'not accepted' };
  root.replaceChildren(
    h('h2', {}, 'Add what you know'),
    h('p', { class: 'muted' }, state.user.role === 'admin' ? 'As an admin, what you add is published straight away.' : 'An admin checks each submission before it goes public. Only add what you have seen yourself.'),
    form,
    h('h2', {}, 'Your submissions'),
    mine.ranks.length + mine.routes.length + mine.stop_lists.length === 0 ? h('p', { class: 'muted' }, 'Nothing yet.') : h('div', {},
      mine.ranks.map((r) => h('p', {}, `Rank: ${r.name} (${r.area}): ${statusText[r.status]}`)),
      mine.routes.map((r) => h('p', {}, `Route: ${r.rank_name} to ${r.destination}: ${statusText[r.status]}`)),
      mine.stop_lists.map((r) => h('p', {}, `Stops: ${r.rank_name} to ${r.destination}: ${statusText[r.status]}`))));
}

// ---------- admin ----------
async function viewReview() {
  const data = await api('GET', '/admin/pending');
  const decide = async (kind, id, decision) => {
    try { await api('POST', `/admin/${kind}/${id}/review`, { decision }); toast(decision === 'approve' ? 'Published.' : 'Rejected.'); refresh(); }
    catch (e) { toast(e.message, true); }
  };
  const buttons = (kind, id) => h('div', { class: 'actions' },
    h('button', { type: 'button', class: 'btn btn-ok', onclick: () => decide(kind, id, 'approve') }, 'Approve'),
    h('button', { type: 'button', class: 'btn btn-danger', onclick: () => decide(kind, id, 'reject') }, 'Reject'));
  const stopLine = (st) => `${st.position}. ${st.name}, ${st.minutes_from_rank} min${st.note ? `, ${st.note}` : ''}`;
  const routeLine = (r) => h('div', {},
    h('p', { class: 'muted' }, `To ${r.destination}: ${r.first_taxi} to ${r.last_taxi}, ${r.ride_minutes} min${r.fare_rands != null ? `, R${r.fare_rands}` : ''}${r.peak_start ? `, busy ${r.peak_start}-${r.peak_end} (~${r.peak_wait_min} min wait)` : ''}`),
    r.stops && r.stops.length ? h('ol', { class: 'stops' }, r.stops.map((st) => h('li', {}, stopLine(st)))) : null);

  fill(root,
    h('h2', {}, 'Waiting for review'),
    data.ranks.length + data.routes.length + data.stop_proposals.length === 0 ? h('div', { class: 'empty' }, 'Nothing to review. All caught up.') : null,
    data.stop_proposals.map((p) => h('article', { class: 'card' },
      h('h3', {}, `New stops: ${p.rank_name} to ${p.destination}`),
      h('p', { class: 'muted' }, `from ${p.submitted_by || 'unknown'}`),
      h('p', { class: 'report-title' }, 'Proposed'),
      h('ol', { class: 'stops' }, p.proposed.map((st) => h('li', {}, stopLine(st)))),
      h('p', { class: 'report-title' }, 'Live now'),
      p.current.length ? h('ol', { class: 'stops' }, p.current.map((st) => h('li', {}, stopLine(st)))) : h('p', { class: 'muted' }, 'No stops listed yet.'),
      p.current.length ? h('p', { class: 'muted' }, 'Approving replaces the live list.') : null,
      buttons('stop-proposals', p.id))),
    data.ranks.map((k) => h('article', { class: 'card' },
      h('h3', {}, `New rank: ${k.name}`), h('p', { class: 'muted' }, `${k.area} · from ${k.submitted_by || 'unknown'}`),
      k.routes.map(routeLine),
      h('p', { class: 'muted' }, 'Approving the rank also publishes the routes listed above.'),
      buttons('ranks', k.id))),
    data.routes.map((r) => h('article', { class: 'card' },
      h('h3', {}, `New route at ${r.rank_name}`), routeLine(r), buttons('routes', r.id))));
}

// ---------- start ----------
(async function init() {
  try { state.user = (await api('GET', '/me')).user; } catch { state.user = null; }
  go('search');
})();
