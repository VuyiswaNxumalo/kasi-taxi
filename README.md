# Kasi Taxi

**Moving to a new kasi and don't know the taxi situation? Search where you're going and see which rank to use, what the fare is, when the first and last taxis run, how long the queue usually is, and what people standing in the queue right now say.**

## The problem

People who move into a new township, or start a new job in the city, have no way to learn the taxi network before they need it. The information lives in neighbours' heads, and neighbours often know only part of it ("there are two ranks, but I don't know if either goes to Rosebank"). Three newcomers described the same pattern in three places:

| Place | What went wrong |
|---|---|
| Ivory Park, Tembisa | Didn't know which rank served Rosebank or when taxis stop; anxious before a first day at a new job |
| Siyabuswa | Walked from rank to rank asking whether a taxi to Marble Hall existed, while still settling in |
| Cosmo City | Didn't know taxis fill up and people queue, so arrived late for work |

## The solution

- **Destination-first search.** Type where you are going, get ranks that serve it, nearest first if you share your location.
- **"When should I leave?"** Enter the time you must arrive. The app works backwards: trip length, queue time, walking time and a 10-minute buffer, and tells you when to leave home. It warns you if the first taxi is too late or the last taxi is too early.
- **Where to get off.** Each route lists the stops the taxi passes, in order, using landmarks people know. Search a landmark ("Midrand Gautrain") and you find every taxi that *passes* it, not only those that end there. The trip planner then tells you which stop to get off at, how long that takes, what to say ("Please drop me at...") and what to do after getting off. Where nobody has added stops yet, the app says so instead of guessing.
- **Live queue reports.** People waiting in the queue tap one button (*No queue / Short / Medium / Long*). Reports expire after 45 minutes, one person counts once per rank, and the app shows how many people reported and how recently.
- **Honest data.** Every route shows how many people confirmed it ("Still true ✓") in the last 30 days. Nothing pretends to be more certain than it is.
- **Community-built, moderated.** Contributors add ranks and routes; an admin approves them before they go public.

## Test access (every role)

Open the live site, tap **Log in**, and use:

| Role | Username | Password | What it can do |
|---|---|---|---|
| Visitor (no login) | none | none | Search, browse ranks, use "When should I leave?" |
| Commuter | `commuter1` | `Commuter#2026` | Everything above + report queues + confirm routes |
| Contributor | `contributor1` | `Contrib#2026` | Everything above + add ranks and routes (pending review) |
| Admin | `admin1` | `Admin#2026` | Everything above + approve or reject submissions, publishes instantly |

You can also create your own commuter account with **Log in → New here? Create an account**. Use any nickname; no real name, phone number or email is asked for.

### A 3-minute tour that touches every feature

1. **Visitor:** Search `Rosebank`. Note the SAMPLE badge. Tap **When should I leave?**, enter `08:00`, tap **Work it out**.
2. **Commuter:** Log in as `commuter1`. Open **Ranks**, tap **Long** on a rank. The rank now shows "Long queue · 1 person · just now". Search again and tap **Still true ✓** on a route.
3. **Contributor:** Log out, log in as `contributor1`. Open **Add**, choose *A rank that is not listed yet*, fill in a rank and a route, and submit. It says it is waiting for review and does not appear in public search.
4. **Admin:** Log out, log in as `admin1`. Open **Review**, approve the submission. Search for its destination: it is now public.

5. **Where to get off:** Search `Rosebank Mall` or `Midrand Gautrain`. The matching stop is highlighted in the list of stops. Tap **When should I leave?**, enter `08:00`, and note that *Where will you get off?* is already set. The result says which stop, what to tell the driver, and what to do after.
6. **Add stops (Contributor):** Search `Randburg`. The taxi that ends there has no stops listed. As `contributor1` tap **Add the stops** and enter lines like `Randburg Clinic, 8, Clinic is behind the garage`. As `admin1`, open **Review** and approve. The stops are now public.

### Important: all data in this demo is made up

The four ranks and their routes are **sample data** (marked `SAMPLE` in the app) written for demonstration. They are not verified facts about real taxi ranks. Real data is meant to come from commuters and local contributors. The app contains no real personal data.

## Run it on your computer

Needs Node.js 22.13 or newer.

```bash
npm install
npm start          # http://localhost:3000
npm test           # 35 tests: planner logic, API and permissions, the data loader, and the screens
```

The database is a single SQLite file (`kasi-taxi.db`), created and seeded on first start.

Optional environment variables: `PORT`, `DB_PATH`, and `SEED_COMMUTER_PW`, `SEED_CONTRIBUTOR_PW`, `SEED_ADMIN_PW` to change the seeded passwords.

## Adding your own real taxi data

The ranks you see in the demo are made up and marked SAMPLE. Real ones come from people who have been there. You have two ways to add them:

1. **In the app.** Log in as a contributor or admin, open **Add**, and fill in the form. Contributor entries wait for an admin to approve them.
2. **In a file (best for entering many at once).** Copy the shape in `data/ranks.example.json` into `data/ranks.json` and fill in what you saw yourself. The server checks every entry with the same rules as the Add form and loads them as real, approved data every time it starts. Bad entries are skipped and the reason is printed in the terminal, so one typo never stops the app. Because the file lives in git, your data survives free-host restarts.

```bash
nano data/ranks.json     # add entries, save
npm start                # watch the terminal: "Loaded 2 ranks and 5 routes from ranks.json"
```

Only enter what you have seen or confirmed yourself. A route with no stops is fine; leave `stops` out and the app will say that stops have not been added yet.

The list of Gauteng townships and towns used on the front page and in the Add form is `data/gauteng-areas.json`. It lists places, not taxi ranks, and was written from general knowledge, so fix any spelling or grouping that is wrong for your area.

## Deploy for free (Render)

1. Push this repo to GitHub (keep it private).
2. On render.com: **New → Web Service**, connect the repo.
3. Build command: `npm install --omit=dev`. Start command: `npm start`. Instance type: Free.
4. If the build complains about the Node version, add the environment variable `NODE_VERSION` = `22.13.0`.
5. Open the `https://....onrender.com` URL in a private window and run the tour above.

Free-tier trade-offs to know about: the service sleeps when idle, so the first visit can take up to a minute to wake it, and the disk is wiped on restart. Sample data and the three test accounts are recreated automatically at every start, but anything added by testers (extra accounts, reports) is lost. Check the host's current free-tier terms before relying on this.

## How it is built

```
server.js        Express app: all API routes, permission checks, security headers
db.js            SQLite schema (users, sessions, ranks, routes, route_stops, stop_proposals, confirmations, queue_reports)
auth.js          Password hashing (scrypt) and sessions
seed.js          Sample ranks and the three test accounts
lib/plan.js      The "when should I leave?" calculation (pure functions)
lib/queue.js     Turns recent reports into one summary (mode of one-report-per-person)
lib/importer.js  Loads and checks real ranks from data/ranks.json on every start
data/            gauteng-areas.json (places), ranks.json (your real data), ranks.example.json (template)
lib/validate.js  Input checks for everything that comes from the browser (including stop lists)
lib/ratelimit.js Simple in-memory limiter for logins and sign-ups
public/          The mobile-first front end: plain HTML, CSS and JavaScript, plus public/img (original SVG illustration and icons)
tests/           Planner, API and browser-style UI tests
```

### Decisions worth explaining

- **A route is the unit of data** (rank + destination + fare + first/last taxi + busy window), because the questions people ask are about getting somewhere, not about ranks in the abstract.
- **Live reports are a bonus layer, not the foundation.** A rank with no reports still gives a useful answer from the confirmed route data. The app says plainly when nobody has reported.
- **Reports are hard to game:** one person counts once per rank, the most common answer wins, a 5-minute cooldown per rank, a 12-per-hour cap, and everything expires after 45 minutes.
- **Stops are landmarks in order, not a drawn line.** There is no official data on informal taxi routes and drivers sometimes change them, so the first version stores an ordered list of landmarks with minutes from the rank. It answers "where do I get off?" without pretending to know exact paths. Stop lists are validated (minutes must strictly increase and cannot exceed the trip length), proposed by contributors and approved by an admin before replacing the live list.
- **Moderation before publishing.** New ranks and routes from contributors are invisible until an admin approves them. Rejecting hides them again.
- **Plain HTML, CSS and JavaScript, no framework**, so it loads fast on weak mobile data and every line can be explained.

### Security basics

Passwords are salted and hashed with scrypt; sessions are random tokens in `HttpOnly` cookies; every database query is parameterised; all user text is rendered as text, never HTML (tested with an injection attempt); a Content-Security-Policy and other headers are set; write requests must be JSON (basic CSRF protection); login, sign-up and report endpoints are rate-limited; roles are checked on the server for every protected route, and sign-up can only ever create a commuter. No real personal data is collected or stored.

## Known limits and what comes next

- No map yet. Stops are a list of landmarks. A next step is tracing the route on an OpenStreetMap map once there are enough confirmed stops, and letting commuters confirm individual stops, not just whole routes.
- Stops share the route's "Still true" confirmation. Confirming single stops would show which ones people trust.
- Queue levels describe how long the line is; they do not yet cover "no taxis at all at the rank".
- Only contributors can propose new routes. A next step is letting any user suggest a change and have others vote on it.
- Free hosting wipes the database on restart; a persistent free database (for example Postgres) is the next step for real use.
- Overnight routes (last taxi after midnight) are not supported.
- The app is English only; isiZulu, Sepedi and Setswana are the obvious additions.
