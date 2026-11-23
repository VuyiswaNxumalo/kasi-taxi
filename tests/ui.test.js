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
async function openPage(base) {
  let cookie = '';
  const dom = await JSDOM.fromURL(base + '/', {
    runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true,
    beforeParse(window) {
      window.fetch = async (url, opts = {}) => {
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
    await page.waitFor(() => page.all('.chip-button').length > 0, 'popular destinations');
    page.all('.chip-button').find((b) => b.textContent === 'Rosebank').click();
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
    await page.waitFor(() => page.all('.chip-button').length > 0, 'search page');
    page.all('.chip-button')[0].click();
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
    assert.strictEqual(admin.doc.querySelector('#view img'), null, 'no image element was created');
    assert.strictEqual(admin.window.__xss, undefined, 'script did not run');
    admin.button('Approve').click();
    await admin.waitFor(() => admin.text().includes('Nothing to review'), 'queue emptied');

    visitor.submit(visitor.doc.querySelector('#view form'));
    await visitor.waitFor(() => visitor.text().includes('Evil'), 'public after approval');
    assert.strictEqual(visitor.doc.querySelector('#view img'), null);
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
