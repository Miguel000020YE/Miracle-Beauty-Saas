'use strict';
// Couche base de données unique pour deux moteurs :
//  - Postgres (production sur Vercel) quand DATABASE_URL / POSTGRES_URL est défini
//  - SQLite (essais en local) sinon
// Le SQL du projet utilise des "?" ; ils sont convertis en $1, $2... pour Postgres.

const path = require('node:path');
const fs = require('node:fs');

const PG_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL || '';

function pgAdapter(url) {
  const { Pool, types } = require('pg');
  types.setTypeParser(20, (v) => parseInt(v, 10)); // BIGINT et COUNT(*) en nombres JS
  const pool = new Pool({ connectionString: url, max: 3, idleTimeoutMillis: 10000, connectionTimeoutMillis: 8000 });
  const conv = (sql) => { let i = 0; return sql.replace(/\?/g, () => '$' + (++i)); };
  const wrap = (q, client) => ({
    async get(sql, ...p) { return (await q.query(conv(sql), p)).rows[0]; },
    async all(sql, ...p) { return (await q.query(conv(sql), p)).rows; },
    async run(sql, ...p) { const r = await q.query(conv(sql), p); return { changes: r.rowCount }; },
    async insert(sql, ...p) { return (await q.query(conv(sql) + ' RETURNING id', p)).rows[0].id; },
    async lock(key) { if (client) await q.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]); },
  });
  return {
    kind: 'pg',
    ...wrap(pool, null),
    async exec(sql) { await pool.query(sql); },
    async tx(fn) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const out = await fn(wrap(c, c));
        await c.query('COMMIT');
        return out;
      } catch (e) {
        try { await c.query('ROLLBACK'); } catch { /* connexion déjà fermée */ }
        throw e;
      } finally { c.release(); }
    },
  };
}

function sqliteAdapter(file) {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = new DatabaseSync(file);
  d.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  const api = {
    kind: 'sqlite',
    async get(sql, ...p) { return d.prepare(sql).get(...p); },
    async all(sql, ...p) { return d.prepare(sql).all(...p); },
    async run(sql, ...p) { return { changes: d.prepare(sql).run(...p).changes }; },
    async insert(sql, ...p) { return Number(d.prepare(sql).run(...p).lastInsertRowid); },
    async lock() { /* SQLite : un seul écrivain à la fois */ },
    async exec(sql) { d.exec(sql); },
    async tx(fn) {
      d.exec('BEGIN');
      try { const out = await fn(api); d.exec('COMMIT'); return out; }
      catch (e) { d.exec('ROLLBACK'); throw e; }
    },
  };
  return api;
}

const db = PG_URL
  ? pgAdapter(PG_URL)
  : sqliteAdapter(process.env.DB_PATH || path.join(__dirname, '..', 'data', 'miracle.db'));

function schema() {
  const id = db.kind === 'pg' ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  return `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS services (
  id ${id}, category TEXT NOT NULL, name TEXT NOT NULL, price INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS days (date TEXT PRIMARY KEY, capacity INTEGER, closed INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS bookings (
  id ${id}, ref TEXT NOT NULL UNIQUE, name TEXT NOT NULL, phone TEXT NOT NULL,
  date TEXT NOT NULL, time TEXT NOT NULL, notes TEXT, total INTEGER NOT NULL,
  status TEXT NOT NULL,
  expires_at BIGINT, created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bookings_date ON bookings(date, status);
CREATE TABLE IF NOT EXISTS booking_items (
  booking_id BIGINT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  service_id INTEGER, name TEXT NOT NULL, price INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS payments (
  id ${id}, booking_id BIGINT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  provider TEXT NOT NULL, provider_tx TEXT, amount INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS notifications (
  id ${id}, phone TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL,
  error TEXT, created_at BIGINT NOT NULL
);`;
}

module.exports = { db, schema };
