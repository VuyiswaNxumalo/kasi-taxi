// End-to-end UI test: loads the real page and the real app.js in a simulated browser (jsdom)
// and clicks through the app the way a person would.
const test = require('node:test');
const assert = require('node:assert');
const { JSDOM } = require('jsdom');
const { openDb } = require('../db');
const { seedIfEmpty } = require('../seed');
const { createApp } = require('../server');

async function startServer() {
  const db = openDb(':memory:');
  seedIfEmpty(db);
  const app = createApp(db, { loginMax: 1000, registerMax: 1000 });
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

// A browser tab with its own cookie jar.
async function openPage(base, { slow = [] } = {}) {
  let cookie = '';
  const dom = await JSDOM.fromURL(base + '/', {
    runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true,
    beforeParse(window) {
      window.fetch = async (url, opts = {}) => {
        const delay = slow.find(([part]) => String(url).includes(part));
        if (delay) await new Promise((r) => setTimeout(r, delay[1]));
        const res = await fetch(new URL(url, base), { ...opts, headers: { ...(opts.headers || {}), ...(cookie ? { cookie } : {}) } });
        const set = res.headers.get('set-cookie');
        if (set) { const c = set.split(';')[0]; cookie = c === 'sid=' ? '' : c; }
        return res;
      };
      window.scrollTo = () => {};
    },
  });
  const { window } = dom;
  const doc = window.document;
  const page = {
    window, doc,
    text: () => doc.getElementById('view').textContent,
    all: (sel) => [...doc.querySelectorAll(sel)],
    button: (label) => [...doc.querySelectorAll('button')].find((b) => b.textContent.trim() === label),
    async waitFor(fn, what = 'condition', ms = 4000) {
      const start = Date.now();
      for (;;) {
        let v; try { v = fn(); } catch { v = null; }
        if (v) return v;
        if (Date.now() - start > ms) throw new Error(`Timed out waiting for: ${what}\nPage text: ${doc.getElementById('view').textContent.slice(0, 400)}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    },
    submit(form) { form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); },
    set(sel, value) { const el = doc.querySelector(sel); el.value = value; el.dispatchEvent(new window.Event('input', { bubbles: true })); },
    async login(username, password) {
      await page.waitFor(() => page.button('Log in'), 'Log in tab');
      page.button('Log in').click();
      await page.waitFor(() => doc.querySelector('#u'), 'login form');
      page.set('#u', username); page.set('#p', password);
      page.submit(doc.querySelector('#view form'));
      await page.waitFor(() => page.button('Account'), `login as ${username}`);
    },
    close: () => window.close(),
  };
  await page.waitFor(() => page.text().includes('Where are you going?'), 'home screen');
  return page;
}

test('visitor: search, see sample warning, plan a trip, and is sent to log in to confirm', async () => {
  const { base, close } = await startServer();
  const page = await openPage(base);
  try {
    await page.waitFor(() => page.all('.hero .chip-button').length > 0, 'popular destinations');
    page.all('.hero .chip-button').find((b) => b.textContent === 'Rosebank').click();
    await page.waitFor(() => page.all('article.card').length > 0, 'result cards');
    assert.match(page.text(), /Sample Rank A/);
    assert.ok(page.all('.badge').some((b) => b.textContent === 'SAMPLE'), 'sample badge shown');
    assert.match(page.text(), /SAMPLE entries/);
    assert.match(page.text(), /Not confirmed by anyone yet/);

    page.button('When should I leave?').click();
    await page.waitFor(() => page.doc.querySelector('.plan input[type=time]'), 'plan form');
    page.doc.querySelector('.plan input[type=time]').value = '08:00';
    page.submit(page.doc.querySelector('.plan'));
    await page.waitFor(() => page.doc.querySelector('.plan-big'), 'plan result');
    assert.match(page.doc.querySelector('.plan-big').textContent, /^Leave home at \d\d:\d\d$/);
    assert.match(page.text(), /Your taxi leaves around/);

    page.button('Still true ✓').click();
    await page.waitFor(() => page.text().includes('You do not need an account to search'), 'sent to log in');
  } finally { page.close(); await close(); }
});

test('search with no match explains the gap instead of failing', async () => {
  const { base, close } = await startServer();
  const page = await openPage(base);
  try {
    page.set('#dest', 'Atlantis');
    page.submit(page.doc.querySelector('#view form'));
    await page.waitFor(() => page.text().includes('No taxis to "Atlantis"'), 'empty state');
  } finally { page.close(); await close(); }
});

test('commuter: logs in through the UI, reports a queue, sees it on the rank, and confirms a route', async () => {
  const { base, close } = await startServer();
  const page = await openPage(base);
  try {
    await page.login('commuter1', 'Commuter#2026');
    assert.ok(!page.button('Add') && !page.button('Review'), 'commuter sees no Add or Review tabs');

    page.button('Ranks').click();
    await page.waitFor(() => page.all('.report-bar').length > 0, 'ranks list');
    page.all('.report-bar')[0].querySelectorAll('button')[3].click(); // "Long"
    await page.waitFor(() => /Long queue · 1 person/.test(page.text()), 'live chip after reporting');

    page.button('Search').click();
    await page.waitFor(() => page.all('.hero .chip-button').length > 0, 'search page');
    page.all('.hero .chip-button')[0].click();
    await page.waitFor(() => page.all('article.card').length > 0, 'results');
    page.button('Still true ✓').click();
    await page.waitFor(() => /Confirmed by 1 person/.test(page.text()), 'confirmation counted');
  } finally { page.close(); await close(); }
});

test('contributor submits, admin reviews, public sees it; hostile text is shown as text and never runs', async () => {
  const { base, close } = await startServer();
  const contributor = await openPage(base);
  const admin = await openPage(base);
  const visitor = await openPage(base);
  const evil = '<img src=x onerror="window.__xss=1">Evil';
  try {
    await contributor.login('contributor1', 'Contrib#2026');
    contributor.button('Add').click();
    await contributor.waitFor(() => contributor.doc.querySelector('#rname'), 'add form');
    contributor.set('#rname', evil); contributor.set('#rarea', 'Test Area');
    contributor.set('#rdest', 'Xss Town'); contributor.set('#rfare', '20'); contributor.set('#rride', '30');
    contributor.set('#rfirst', '05:00'); contributor.set('#rlast', '18:00');
    contributor.set('#rps', '06:00'); contributor.set('#rpe', '08:00'); contributor.set('#rpw', '15');
    contributor.submit(contributor.doc.querySelector('#view form'));
    await contributor.waitFor(() => /An admin will check this/.test(contributor.text()), 'pending message');

    // Not public yet.
    visitor.set('#dest', 'xss town'); visitor.submit(visitor.doc.querySelector('#view form'));
    await visitor.waitFor(() => visitor.text().includes('No taxis to "xss town"'), 'not public while pending');

    await admin.login('admin1', 'Admin#2026');
    admin.button('Review').click();
    await admin.waitFor(() => admin.text().includes('New rank:'), 'pending card');
    assert.ok(admin.text().includes('<img src=x'), 'hostile text is displayed literally');
    assert.strictEqual(admin.doc.querySelector('#view article img, #view img[src="x"]'), null, 'no image element was created');
    assert.strictEqual(admin.window.__xss, undefined, 'script did not run');
    admin.button('Approve').click();
    await admin.waitFor(() => admin.text().includes('Nothing to review'), 'queue emptied');

    visitor.submit(visitor.doc.querySelector('#view form'));
    await visitor.waitFor(() => visitor.text().includes('Evil'), 'public after approval');
    assert.strictEqual(visitor.doc.querySelector('#view article img, #view img[src="x"]'), null);
    assert.strictEqual(visitor.window.__xss, undefined);
  } finally { contributor.close(); admin.close(); visitor.close(); await close(); }
});

test('wrong password shows an error; sign-up creates a commuter', async () => {
  const { base, close } = await startServer();
  const page = await openPage(base);
  try {
    page.button('Log in').click();
    await page.waitFor(() => page.doc.querySelector('#u'), 'login form');
    page.set('#u', 'commuter1'); page.set('#p', 'wrong-password');
    page.submit(page.doc.querySelector('#view form'));
    await page.waitFor(() => /Wrong username or password/.test(page.text()), 'error shown');

    page.button('New here? Create an account').click();
    await page.waitFor(() => page.doc.querySelector('#n'), 'sign-up form');
    page.set('#u', 'brand_new'); page.set('#n', 'Newcomer'); page.set('#p', 'longenough1');
    page.submit(page.doc.querySelector('#view form'));
    await page.waitFor(() => page.button('Account'), 'signed up and logged in');
    page.button('Account').click();
    await page.waitFor(() => /Hi, Newcomer/.test(page.text()) && /commuter/.test(page.text()), 'account page');
  } finally { page.close(); await close(); }
});

test('newcomer searches a landmark, sees the stops, and is told where to get off and what to say', async () => {
  const { base, close } = await startServer();
  const page = await openPage(base);
  try {
    page.set('#dest', 'Rosebank Mall');
    page.submit(page.doc.querySelector('#view form'));
    await page.waitFor(() => page.all('article.card').length > 0, 'results for a stop name');
    assert.match(page.text(), /This taxi passes Rosebank Mall: stop 4 of 4, about 55 min/);
    assert.ok(page.all('.stops li').length >= 4, 'stops listed in order');
    assert.ok(page.doc.querySelector('.stop-hit').textContent.includes('Rosebank Mall'), 'matching stop highlighted');
    const names = page.all('.stops .stop-name').map((e) => e.textContent);
    assert.deepStrictEqual(names.slice(0, 2), ['Tembisa Hospital', 'Midrand Gautrain Station']);

    // Searching a stop in the MIDDLE of the route still finds the taxi, and the picker pre-selects it.
    page.set('#dest', 'Midrand Gautrain');
    page.submit(page.doc.querySelector('#view form'));
    await page.waitFor(() => /passes Midrand Gautrain Station: stop 2 of 4/.test(page.text()), 'mid-route match');
    page.button('When should I leave?').click();
    await page.waitFor(() => page.doc.querySelector('.plan select'), 'get-off picker');
    const select = page.doc.querySelector('.plan select');
    assert.strictEqual(select.options[select.selectedIndex].textContent, 'Midrand Gautrain Station (30 min)');
    page.doc.querySelector('.plan input[type=time]').value = '08:00';
    page.submit(page.doc.querySelector('.plan'));
    await page.waitFor(() => page.doc.querySelector('.getoff'), 'get-off box');
    const box = page.doc.querySelector('.getoff').textContent;
    assert.match(box, /Get off at Midrand Gautrain Station/);
    assert.match(box, /Stop 2 of 4/);
    assert.match(box, /Please drop me at Midrand Gautrain Station\./);
    assert.match(box, /After you get off: Change here for the train to Rosebank/);
    assert.match(page.text(), /You arrive at Midrand Gautrain Station around/);
  } finally { page.close(); await close(); }
});

test('a route with no stops says so honestly instead of inventing any', async () => {
  const { base, close } = await startServer();
  const page = await openPage(base);
  try {
    page.set('#dest', 'Randburg');
    page.submit(page.doc.querySelector('#view form'));
    await page.waitFor(() => page.all('article.card').length > 0, 'results');
    // The taxi that ENDS in Randburg has no stops listed; the CBD taxi that merely passes it does.
    const endsHere = page.all('article.card').find((c) => c.textContent.includes('To Randburg'));
    assert.ok(endsHere, 'card for the route that ends in Randburg');
    assert.match(endsHere.textContent, /Stops on the way have not been added yet/);
    assert.strictEqual(endsHere.querySelectorAll('.stops li').length, 0);
    const passesHere = page.all('article.card').find((c) => c.textContent.includes('To Johannesburg CBD'));
    assert.ok(passesHere && passesHere.querySelectorAll('.stops li').length === 3, 'CBD taxi shows its stops');
    assert.ok(!page.button('Add the stops'), 'visitors cannot add stops');
  } finally { page.close(); await close(); }
});

test('contributor adds stops, admin approves, newcomer sees them; hostile stop text stays text', async () => {
  const { base, close } = await startServer();
  const contributor = await openPage(base);
  const admin = await openPage(base);
  const visitor = await openPage(base);
  try {
    await contributor.login('contributor1', 'Contrib#2026');
    contributor.set('#dest', 'Randburg');
    contributor.submit(contributor.doc.querySelector('#view form'));
    await contributor.waitFor(() => contributor.button('Add the stops'), 'add stops button');
    contributor.button('Add the stops').click();
    await contributor.waitFor(() => contributor.doc.querySelector('textarea[id^=stops-]'), 'stops editor');

    // Bad input is explained, in plain words.
    contributor.set('textarea[id^=stops-]', 'Clinic, 20\nShops, 10');
    contributor.submit(contributor.doc.querySelector('form.plan'));
    await contributor.waitFor(() => /more than the stop before it/.test(contributor.text()), 'order error shown');

    const evil = '<img src=x onerror="window.__xss=1">Shop';
    contributor.set('textarea[id^=stops-]', `Randburg Clinic, 8, Clinic is behind the garage\n${evil}, 15, Walk to the mall\nRandburg Square, 22`);
    contributor.submit(contributor.doc.querySelector('form.plan'));
    await contributor.waitFor(() => /An admin will check the stops/.test(contributor.doc.getElementById('toast').textContent), 'submitted for review');

    // Still hidden from the public while pending.
    visitor.set('#dest', 'Randburg Clinic');
    visitor.submit(visitor.doc.querySelector('#view form'));
    await visitor.waitFor(() => visitor.text().includes('No taxis to "Randburg Clinic"'), 'hidden while pending');

    await admin.login('admin1', 'Admin#2026');
    admin.button('Review').click();
    await admin.waitFor(() => admin.text().includes('New stops:'), 'stop proposal visible to admin');
    assert.match(admin.text(), /1\. Randburg Clinic, 8 min, Clinic is behind the garage/);
    assert.match(admin.text(), /No stops listed yet/);
    assert.ok(admin.text().includes('<img src=x'), 'hostile text shown literally');
    assert.strictEqual(admin.doc.querySelector('#view article img, #view img[src="x"]'), null);
    assert.strictEqual(admin.window.__xss, undefined);
    admin.button('Approve').click();
    await admin.waitFor(() => admin.text().includes('Nothing to review'), 'approved');

    visitor.submit(visitor.doc.querySelector('#view form'));
    await visitor.waitFor(() => /passes Randburg Clinic: stop 1 of 3/.test(visitor.text()), 'public after approval');
    assert.strictEqual(visitor.doc.querySelector('#view article img, #view img[src="x"]'), null);
    assert.strictEqual(visitor.window.__xss, undefined);
  } finally { contributor.close(); admin.close(); visitor.close(); await close(); }
});

test('front page: hero, how it works, areas of Gauteng; area chips open the ranks list', async () => {
  const { base, close } = await startServer();
  const page = await openPage(base);
  try {
    assert.ok(page.doc.querySelector('.hero img.hero-img'), 'hero picture');
    assert.ok(page.doc.querySelector('.hero-img').getAttribute('alt').length > 10, 'picture has a real description');
    assert.match(page.text(), /How it works/);
    assert.strictEqual(page.all('.step').length, 3);
    assert.match(page.text(), /Why Kasi Taxi exists/);
    await page.waitFor(() => page.all('details.region').length === 5, 'five regions');
    const summary = page.all('details.region summary').map((e) => e.textContent).join(' | ');
    assert.match(summary, /Soweto and Johannesburg/);
    assert.match(summary, /Tembisa and Ekurhuleni/);

    // Sample Ivory Park ranks make "Ivory Park" show a count; an area nobody has added is grey.
    const chips = page.all('.chip-row .chip');
    const ivory = chips.find((c) => c.textContent.startsWith('Ivory Park'));
    assert.match(ivory.textContent, /Ivory Park · 2/);
    assert.ok(ivory.classList.contains('chip-has'));
    const katlehong = chips.find((c) => c.textContent === 'Katlehong');
    assert.ok(katlehong.classList.contains('chip-empty'));

    ivory.click();
    await page.waitFor(() => page.doc.querySelector('#rq') && page.all('article.card').length === 2, 'ranks filtered to the area');
    assert.strictEqual(page.doc.querySelector('#rq').value, 'Ivory Park');

    // An area with no ranks explains itself.
    page.button('Search').click();
    await page.waitFor(() => page.all('.chip-row .chip').length > 0, 'home again');
    page.all('.chip-row .chip').find((c) => c.textContent === 'Katlehong').click();
    await page.waitFor(() => /No ranks are listed in "Katlehong" yet/.test(page.text()), 'empty area message');
  } finally { page.close(); await close(); }
});

test('add form suggests Gauteng areas so names stay consistent', async () => {
  const { base, close } = await startServer();
  const page = await openPage(base);
  try {
    await page.login('contributor1', 'Contrib#2026');
    page.button('Add').click();
    await page.waitFor(() => page.doc.querySelector('#area-list'), 'area list');
    const options = page.all('#area-list option').map((o) => o.getAttribute('value'));
    assert.ok(options.includes('Soweto') && options.includes('Mamelodi') && options.includes('Sebokeng'));
    assert.ok(options.length > 90);
    assert.strictEqual(page.doc.querySelector('#rarea').getAttribute('list'), 'area-list');
  } finally { page.close(); await close(); }
});

test('on a slow connection, searching before the popular places load does not wipe what you are doing', async () => {
  const { base, close } = await startServer();
  const page = await openPage(base, { slow: [['/api/destinations', 700]] });
  try {
    page.set('#dest', 'Randburg');
    page.submit(page.doc.querySelector('#view form'));
    await page.waitFor(() => page.all('article.card').length > 0, 'results');
    page.button('When should I leave?').click();
    await page.waitFor(() => page.doc.querySelector('.plan'), 'plan form open');
    await new Promise((r) => setTimeout(r, 1200)); // let the slow request finish
    assert.ok(page.doc.querySelector('.plan'), 'the open plan form is still there');
    assert.ok(page.all('.hero .chip-button').length > 0, 'popular places still load');
  } finally { page.close(); await close(); }
});
