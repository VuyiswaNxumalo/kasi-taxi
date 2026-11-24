// Database layer. Uses Node's built-in SQLite (no native build needed).
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'kasi-taxi.db');

function openDb(file = DB_PATH) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name  TEXT NOT NULL,
      role          TEXT NOT NULL CHECK (role IN ('commuter','contributor','admin')),
      password_hash TEXT NOT NULL,
      salt          TEXT NOT NULL,
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token      TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL
    );

    -- A taxi rank. Only 'approved' rows are shown to everyone.
    CREATE TABLE IF NOT EXISTS ranks (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      area       TEXT NOT NULL,
      lat        REAL,
      lng        REAL,
      status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      is_sample  INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- A route = one destination served from one rank. This is the core unit of data.
    CREATE TABLE IF NOT EXISTS routes (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      rank_id       INTEGER NOT NULL REFERENCES ranks(id) ON DELETE CASCADE,
      destination   TEXT NOT NULL,
      fare_rands    INTEGER,
      first_taxi    TEXT NOT NULL,      -- 'HH:MM' 24h
      last_taxi     TEXT NOT NULL,      -- 'HH:MM' 24h
      ride_minutes  INTEGER NOT NULL,   -- typical trip length
      peak_start    TEXT,               -- busy window, 'HH:MM'
      peak_end      TEXT,
      peak_wait_min INTEGER,            -- typical queue wait in the busy window
      status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      is_sample     INTEGER NOT NULL DEFAULT 0,
      created_by    INTEGER REFERENCES users(id),
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- "Still true" confirmations. One per user per route per day.
    CREATE TABLE IF NOT EXISTS confirmations (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      route_id   INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      day        TEXT NOT NULL,         -- 'YYYY-MM-DD'
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (route_id, user_id, day)
    );

    -- One-tap live queue reports. They expire (see QUEUE_REPORT_TTL_MIN in server.js).
    CREATE TABLE IF NOT EXISTS queue_reports (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      rank_id    INTEGER NOT NULL REFERENCES ranks(id) ON DELETE CASCADE,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      level      TEXT NOT NULL CHECK (level IN ('none','short','medium','long')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- The ordered stops a route passes, so people know where to get off.
    -- name = a landmark people recognise; note = what to do after getting off.
    CREATE TABLE IF NOT EXISTS route_stops (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      route_id          INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
      position          INTEGER NOT NULL,
      name              TEXT NOT NULL,
      minutes_from_rank INTEGER NOT NULL,
      note              TEXT,
      is_sample         INTEGER NOT NULL DEFAULT 0,
      UNIQUE (route_id, position)
    );

    -- A contributor's proposed stop list for a route. An admin approves it before it replaces the live list.
    CREATE TABLE IF NOT EXISTS stop_proposals (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      route_id   INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
      stops_json TEXT NOT NULL,
      status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      created_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_routes_rank ON routes(rank_id);
    CREATE INDEX IF NOT EXISTS idx_stops_route ON route_stops(route_id, position);
    CREATE INDEX IF NOT EXISTS idx_reports_rank_time ON queue_reports(rank_id, created_at);
  `);
  return db;
}

module.exports = { openDb, DB_PATH };
