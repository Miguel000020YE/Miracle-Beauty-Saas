'use strict';
require('./lib/env');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const payments = require('./lib/payments');
const wa = require('./lib/whatsapp');

// ---------------------------------------------------------------- configuration
const PORT = +process.env.PORT || 3000;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'changeme';
const DEPOSIT = Math.min(100, Math.max(1, +process.env.DEPOSIT_PERCENT || 100));
const DEFAULT_CAP = +process.env.DEFAULT_CAPACITY || 30;
const ADMIN_WHATSAPP = (process.env.ADMIN_WHATSAPP || '').replace(/\D/g, '');
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'miracle.db');
const PUBLIC_DIR = path.join(__dirname, 'public');
const HOLD_MIN = 30;          // minutes pour payer une place proposée tout de suite
const APPROVED_HOLD_H = 24;   // heures pour payer après approbation depuis la liste d'attente

// ---------------------------------------------------------------- base de données
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL, name TEXT NOT NULL, price INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS days (date TEXT PRIMARY KEY, capacity INTEGER, closed INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL UNIQUE, name TEXT NOT NULL, phone TEXT NOT NULL,
  date TEXT NOT NULL, time TEXT NOT NULL, notes TEXT,
  total INTEGER NOT NULL,
  status TEXT NOT NULL,   -- waitlist | awaiting_payment | confirmed | done | cancelled | expired
  expires_at INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bookings_date ON bookings(date, status);
CREATE TABLE IF NOT EXISTS booking_items (
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  service_id INTEGER, name TEXT NOT NULL, price INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  provider TEXT NOT NULL, provider_tx TEXT, amount INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL,
  error TEXT, created_at INTEGER NOT NULL
);
`);

const getSetting = (k, d) => {
  const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k);
  return r ? r.value : d;
};
const setSetting = (k, v) =>
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));

let SECRET = getSetting('secret');
if (!SECRET) { SECRET = crypto.randomBytes(32).toString('hex'); setSetting('secret', SECRET); }

if (db.prepare('SELECT COUNT(*) c FROM services').get().c === 0) {
  const seed = [
    ['Manucure', 'Manucure simple', 5000], ['Manucure', 'Manucure + vernis semi-permanent', 8000],
    ['Manucure', 'Pose de gel', 12000], ['Manucure', 'Pose de capsules / résine', 15000],
    ['Manucure', 'Dépose', 3000], ['Manucure', 'Nail art (supplément)', 2000],
    ['Pédicure', 'Pédicure simple', 6000], ['Pédicure', 'Pédicure + semi-permanent', 9000],
    ['Pédicure', 'Pédicure spa', 12000],
    ['Soin du visage', 'Nettoyage de peau', 10000], ['Soin du visage', 'Soin hydratant éclat', 15000],
    ['Soin du visage', 'Gommage + masque', 12000],
    ['Soins du corps', 'Gommage corps', 15000], ['Soins du corps', 'Massage relaxant', 20000],
    ['Soins du corps', 'Enveloppement détox', 18000],
    ['Extras', 'Épilation sourcils', 2500], ['Extras', 'Soin paraffine des mains', 4000],
  ];
  const ins = db.prepare('INSERT INTO services(category,name,price,sort) VALUES (?,?,?,?)');
  seed.forEach((s, i) => ins.run(s[0], s[1], s[2], i));
}

// ---------------------------------------------------------------- utilitaires
const TZ = 'Africa/Porto-Novo';
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const fmtDate = (d) =>
  new Date(d + 'T12:00:00Z').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
const fcfa = (n) => new Intl.NumberFormat('fr-FR').format(n).replace(/\u202f|\u00a0/g, ' ') + ' FCFA';
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));

class HttpError extends Error {
  constructor(code, msg) { super(msg); this.code = code; }
}

function normPhone(raw) {
  const s = String(raw || '').trim();
  let d = s.replace(/\D/g, '');
  if (!d) return null;
  if (!s.startsWith('+')) {
    if (d.startsWith('00')) d = d.slice(2);
    else if (d.length === 8) d = '22901' + d;                       // ancien format béninois
    else if (d.length === 10 && d.startsWith('01')) d = '229' + d;  // format béninois actuel
    else if (d.length <= 10) d = '229' + d;
  }
  return d.length >= 9 && d.length <= 15 ? d : null;
}

const REF_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newRef() {
  for (;;) {
    let r = 'MB-';
    for (let i = 0; i < 6; i++) r += REF_ALPHABET[crypto.randomInt(REF_ALPHABET.length)];
    if (!db.prepare('SELECT 1 FROM bookings WHERE ref=?').get(r)) return r;
  }
}

function expireStale() {
  db.prepare("UPDATE bookings SET status='expired' WHERE status='awaiting_payment' AND expires_at IS NOT NULL AND expires_at < ?").run(Date.now());
}

function dayInfo(date) {
  const row = db.prepare('SELECT capacity, closed FROM days WHERE date=?').get(date);
  const capacity = row && row.capacity != null ? row.capacity : +getSetting('capacity', DEFAULT_CAP);
  const closed = !!(row && row.closed);
  const approved = db.prepare("SELECT COUNT(*) c FROM bookings WHERE date=? AND status IN ('awaiting_payment','confirmed','done')").get(date).c;
  const waitlist = db.prepare("SELECT COUNT(*) c FROM bookings WHERE date=? AND status='waitlist'").get(date).c;
  const full = approved >= capacity;
  return { date, capacity, closed, approved, waitlist, full, open: !closed && !full };
}

const publicState = (i) => (i.closed ? 'closed' : i.full ? 'full' : 'open');

function bookingView(b) {
  const items = db.prepare('SELECT name, price FROM booking_items WHERE booking_id=?').all(b.id);
  const di = dayInfo(b.date);
  return {
    ref: b.ref, name: b.name, date: b.date, time: b.time, status: b.status, total: b.total,
    amount: Math.round((b.total * DEPOSIT) / 100), expiresAt: b.expires_at, items,
    day: { state: publicState(di), open: di.open },
  };
}

const notify = (phone, text) => wa.send(db, phone, text).catch((e) => console.error('notify', e.message));

function itemsLine(id) {
  return db.prepare('SELECT name FROM booking_items WHERE booking_id=?').all(id).map((r) => r.name).join(', ');
}

// ---------------------------------------------------------------- paiement
async function startPayment(b) {
  const amount = Math.round((b.total * DEPOSIT) / 100);
  const provider = payments.provider();
  const { lastInsertRowid } = db.prepare('INSERT INTO payments(booking_id,provider,amount,created_at) VALUES (?,?,?,?)')
    .run(b.id, provider, amount, Date.now());
  const res = await payments.init({ booking: b, amount, baseUrl: BASE_URL, localTx: lastInsertRowid });
  db.prepare('UPDATE payments SET provider_tx=? WHERE id=?').run(res.providerTx, lastInsertRowid);
  return res.url;
}

function markPaid(paymentId) {
  const p = db.prepare('SELECT * FROM payments WHERE id=?').get(paymentId);
  if (!p || p.status === 'paid') return p ? db.prepare('SELECT * FROM bookings WHERE id=?').get(p.booking_id) : null;
  db.prepare("UPDATE payments SET status='paid' WHERE id=?").run(p.id);
  const b = db.prepare('SELECT * FROM bookings WHERE id=?').get(p.booking_id);
  if (b.status === 'awaiting_payment' || b.status === 'expired') {
    // un paiement reçu après expiration est honoré : l'argent a été encaissé
    db.prepare("UPDATE bookings SET status='confirmed', expires_at=NULL WHERE id=?").run(b.id);
    notify(b.phone,
      `✨ Miracle Beauty ✨\nVotre réservation ${b.ref} est confirmée !\n📅 ${fmtDate(b.date)} à ${b.time}\n💆 ${itemsLine(b.id)}\nMontant réglé : ${fcfa(p.amount)}\nÀ très vite !`);
    if (ADMIN_WHATSAPP) {
      notify(ADMIN_WHATSAPP,
        `✅ Réservation payée ${b.ref}\n${b.name} (+${b.phone})\n${fmtDate(b.date)} à ${b.time}\n${itemsLine(b.id)}\nTotal ${fcfa(b.total)}`);
    }
  }
  return db.prepare('SELECT * FROM bookings WHERE id=?').get(b.id);
}

// ---------------------------------------------------------------- API cliente
async function createBooking(body) {
  const name = String(body.name || '').trim().slice(0, 80);
  const phone = normPhone(body.phone);
  const date = String(body.date || '');
  const time = /^\d{2}:\d{2}$/.test(body.time || '') ? body.time : null;
  const notes = String(body.notes || '').trim().slice(0, 300);
  if (name.length < 2) throw new HttpError(400, 'Indiquez votre nom.');
  if (!phone) throw new HttpError(400, 'Numéro WhatsApp invalide.');
  if (!isDate(date) || date < today() || date > addDays(today(), 60)) throw new HttpError(400, 'Date invalide.');
  if (!time) throw new HttpError(400, 'Choisissez une heure.');
  const ids = [...new Set((Array.isArray(body.services) ? body.services : []).map(Number))].filter(Number.isInteger);
  if (!ids.length || ids.length > 15) throw new HttpError(400, 'Choisissez au moins un soin.');
  const svc = db.prepare(`SELECT id,name,price FROM services WHERE active=1 AND id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  if (svc.length !== ids.length) throw new HttpError(400, 'Un des soins choisis n\'est plus disponible.');
  const total = svc.reduce((s, x) => s + x.price, 0);

  expireStale();
  const info = dayInfo(date);
  const status = info.open ? 'awaiting_payment' : 'waitlist';
  const ref = newRef();
  const expires = status === 'awaiting_payment' ? Date.now() + HOLD_MIN * 60000 : null;

  db.exec('BEGIN');
  let id;
  try {
    id = db.prepare('INSERT INTO bookings(ref,name,phone,date,time,notes,total,status,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(ref, name, phone, date, time, notes, total, status, expires, Date.now()).lastInsertRowid;
    const ins = db.prepare('INSERT INTO booking_items(booking_id,service_id,name,price) VALUES (?,?,?,?)');
    svc.forEach((s) => ins.run(id, s.id, s.name, s.price));
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }

  const b = db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
  const out = { booking: bookingView(b), payUrl: null, payError: null };

  if (status === 'awaiting_payment') {
    try { out.payUrl = await startPayment(b); }
    catch (e) { console.error('payment init', e.message); out.payError = 'Le paiement n\'a pas pu démarrer. Réessayez depuis votre suivi.'; }
  } else {
    notify(phone,
      `✨ Miracle Beauty ✨\nMerci ${name} ! Votre demande ${ref} pour le ${fmtDate(date)} est en liste d'attente. Aucun paiement n'a été débité.\nNous vous prévenons dès qu'une place est validée.\nSuivi : ${BASE_URL}/suivi?ref=${ref}`);
    if (ADMIN_WHATSAPP) notify(ADMIN_WHATSAPP, `🕒 Nouvelle demande en liste d'attente ${ref}\n${name} (+${phone})\n${fmtDate(date)} à ${time}\n${itemsLine(id)}`);
  }
  return out;
}

function findOwned(ref, phoneRaw) {
  const phone = normPhone(phoneRaw);
  const b = db.prepare('SELECT * FROM bookings WHERE ref=?').get(String(ref || '').toUpperCase());
  if (!b || !phone || b.phone !== phone) throw new HttpError(404, 'Réservation introuvable. Vérifiez la référence et le numéro.');
  return b;
}

// ---------------------------------------------------------------- API admin
function approveBooking(b, force) {
  if (b.status !== 'waitlist') throw new HttpError(409, 'Cette réservation n\'est pas en liste d\'attente.');
  const info = dayInfo(b.date);
  if (info.full && !force) throw new HttpError(409, `Le jour est complet (${info.approved}/${info.capacity}). Augmentez la capacité ou forcez.`);
  db.prepare("UPDATE bookings SET status='awaiting_payment', expires_at=? WHERE id=?").run(Date.now() + APPROVED_HOLD_H * 3600e3, b.id);
  notify(b.phone,
    `✨ Miracle Beauty ✨\nBonne nouvelle ${b.name} ! Votre réservation ${b.ref} du ${fmtDate(b.date)} à ${b.time} est approuvée.\nPour la confirmer, réglez ${fcfa(Math.round((b.total * DEPOSIT) / 100))} dans les ${APPROVED_HOLD_H} h :\n${BASE_URL}/suivi?ref=${b.ref}`);
}

function adminOverview() {
  const out = [];
  const t = today();
  for (let i = 0; i < 21; i++) out.push(dayInfo(addDays(t, i)));
  return out;
}

// ---------------------------------------------------------------- HTTP
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.json': 'application/json',
};

const sign = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
const makeToken = () => {
  const p = Buffer.from(JSON.stringify({ exp: Date.now() + 12 * 3600e3 })).toString('base64url');
  return `${p}.${sign(p)}`;
};
function checkToken(t) {
  if (!t) return false;
  const [p, s] = t.split('.');
  if (!p || !s) return false;
  const e = sign(p);
  if (s.length !== e.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(e))) return false;
  try { return JSON.parse(Buffer.from(p, 'base64url').toString()).exp > Date.now(); } catch { return false; }
}
const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean).map((c) => {
  const i = c.indexOf('='); return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))];
}));
const isAdmin = (req) => checkToken(cookies(req).adm);

const attempts = new Map();
function tooManyAttempts(ip) {
  const a = attempts.get(ip);
  return a && a.reset > Date.now() && a.n >= 8;
}
function noteAttempt(ip, ok) {
  if (ok) return attempts.delete(ip);
  const a = attempts.get(ip);
  if (!a || a.reset < Date.now()) attempts.set(ip, { n: 1, reset: Date.now() + 15 * 60000 });
  else a.n++;
}

function send(res, code, data, headers = {}) {
  const isStr = typeof data === 'string' || Buffer.isBuffer(data);
  res.writeHead(code, {
    'Content-Type': isStr ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', ...headers,
  });
  res.end(isStr ? data : JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 100e3) { reject(new HttpError(413, 'Requête trop volumineuse.')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch { reject(new HttpError(400, 'JSON invalide.')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' || pathname === '/suivi' ? '/index.html' : pathname === '/admin' ? '/admin.html' : pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return send(res, 404, { error: 'Introuvable' });
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
  fs.createReadStream(file).pipe(res);
}

const SIMPAY_PAGE = (tx) => `<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Paiement simulé</title><body style="font-family:system-ui;background:#0d0618;color:#fff;display:grid;place-items:center;min-height:100vh;margin:0">
<div style="max-width:380px;padding:32px;border:1px solid #e8c36a55;border-radius:20px;text-align:center">
<h2 style="color:#e8c36a">Paiement simulé</h2><p>Mode test : aucun argent n'est débité.</p>
<button id="ok" style="padding:14px 28px;border:0;border-radius:99px;background:linear-gradient(135deg,#7c3aed,#c084fc);color:#fff;font-size:16px;cursor:pointer">Payer (simulation)</button>
<p><a href="/" style="color:#c9b6ff">Annuler</a></p></div>
<script>document.getElementById('ok').onclick=async()=>{const r=await fetch('/api/sim/confirm',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({tx:${Number(tx)}})});const j=await r.json();location.href=j.redirect||'/'}</script></body></html>`;

async function route(req, res) {
  const url = new URL(req.url, BASE_URL);
  const p = url.pathname;
  const m = req.method;
  const ip = req.socket.remoteAddress;
  let r;

  // ---- pages techniques de paiement
  if (m === 'GET' && p === '/simpay') {
    if (payments.provider() !== 'simulated') return send(res, 404, { error: 'Introuvable' });
    return send(res, 200, SIMPAY_PAGE(url.searchParams.get('tx')));
  }
  if (m === 'POST' && p === '/api/sim/confirm') {
    if (payments.provider() !== 'simulated') throw new HttpError(404, 'Introuvable');
    const body = await readBody(req);
    const b = markPaid(Number(body.tx));
    return send(res, 200, { redirect: b ? `/suivi?ref=${b.ref}&paid=1` : '/' });
  }
  if (m === 'GET' && p === '/pay/return') {
    const pay = db.prepare('SELECT * FROM payments WHERE id=?').get(Number(url.searchParams.get('tx')));
    if (!pay) return send(res, 302, '', { Location: '/' });
    let ok = false;
    try { ok = (await payments.verify(pay.provider_tx)) === 'approved'; } catch (e) { console.error('verify', e.message); }
    const b = ok ? markPaid(pay.id) : db.prepare('SELECT * FROM bookings WHERE id=?').get(pay.booking_id);
    return send(res, 302, '', { Location: `/suivi?ref=${b.ref}${ok ? '&paid=1' : '&paid=0'}` });
  }
  if (m === 'POST' && p === '/api/webhooks/fedapay') {
    const body = await readBody(req);
    const txId = body && body.entity && body.entity.id;
    const pay = txId && db.prepare('SELECT * FROM payments WHERE provider_tx=?').get(String(txId));
    if (pay) {
      try { if ((await payments.verify(pay.provider_tx)) === 'approved') markPaid(pay.id); }
      catch (e) { console.error('webhook verify', e.message); }
    }
    return send(res, 200, { ok: true });
  }

  // ---- API publique
  if (p.startsWith('/api/') && !p.startsWith('/api/admin/')) {
    if (m === 'GET' && p === '/api/config') {
      return send(res, 200, { deposit: DEPOSIT, provider: payments.provider(), today: today() });
    }
    if (m === 'GET' && p === '/api/services') {
      return send(res, 200, db.prepare('SELECT id,category,name,price FROM services WHERE active=1 ORDER BY sort,id').all());
    }
    if (m === 'GET' && p === '/api/availability') {
      expireStale();
      const t = today();
      return send(res, 200, Array.from({ length: 28 }, (_, i) => {
        const d = addDays(t, i); return { date: d, state: publicState(dayInfo(d)) };
      }));
    }
    if (m === 'POST' && p === '/api/bookings') return send(res, 201, await createBooking(await readBody(req)));
    if ((r = p.match(/^\/api\/booking\/([A-Za-z0-9-]+)$/)) && m === 'GET') {
      expireStale();
      return send(res, 200, bookingView(findOwned(r[1], url.searchParams.get('phone'))));
    }
    if ((r = p.match(/^\/api\/bookings\/([A-Za-z0-9-]+)\/pay$/)) && m === 'POST') {
      expireStale();
      const body = await readBody(req);
      const b = findOwned(r[1], body.phone);
      if (b.status !== 'awaiting_payment') throw new HttpError(409, 'Cette réservation n\'attend pas de paiement.');
      try { return send(res, 200, { payUrl: await startPayment(b) }); }
      catch (e) { console.error('payment init', e.message); throw new HttpError(502, 'Le paiement n\'a pas pu démarrer. Réessayez dans un instant.'); }
    }
    throw new HttpError(404, 'Introuvable');
  }

  // ---- admin
  if (m === 'POST' && p === '/api/admin/login') {
    if (tooManyAttempts(ip)) throw new HttpError(429, 'Trop d\'essais. Réessayez dans 15 minutes.');
    const body = await readBody(req);
    const a = Buffer.from(String(body.password || '')), b = Buffer.from(ADMIN_PASSWORD);
    const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    noteAttempt(ip, ok);
    if (!ok) throw new HttpError(401, 'Mot de passe incorrect.');
    return send(res, 200, { ok: true }, { 'Set-Cookie': `adm=${makeToken()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200` });
  }
  if (m === 'POST' && p === '/api/admin/logout') {
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'adm=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
  }
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(req)) throw new HttpError(401, 'Connexion requise.');
    expireStale();

    if (m === 'GET' && p === '/api/admin/overview') {
      return send(res, 200, { days: adminOverview(), defaultCapacity: +getSetting('capacity', DEFAULT_CAP) });
    }
    if (m === 'GET' && p === '/api/admin/bookings') {
      const date = url.searchParams.get('date');
      if (!isDate(date)) throw new HttpError(400, 'Date invalide.');
      const rows = db.prepare('SELECT * FROM bookings WHERE date=? ORDER BY created_at').all(date);
      return send(res, 200, {
        day: dayInfo(date),
        bookings: rows.map((b) => ({ id: b.id, ...bookingView(b), phone: b.phone, notes: b.notes, createdAt: b.created_at })),
      });
    }
    if ((r = p.match(/^\/api\/admin\/days\/(\d{4}-\d{2}-\d{2})$/)) && m === 'PUT') {
      const body = await readBody(req);
      const cur = db.prepare('SELECT * FROM days WHERE date=?').get(r[1]);
      const closed = body.closed != null ? (body.closed ? 1 : 0) : cur ? cur.closed : 0;
      let cap = cur ? cur.capacity : null;
      if (body.capacity !== undefined) {
        cap = body.capacity === null ? null : Math.floor(+body.capacity);
        if (cap !== null && (!(cap >= 0) || cap > 500)) throw new HttpError(400, 'Capacité invalide.');
      }
      db.prepare('INSERT INTO days(date,capacity,closed) VALUES (?,?,?) ON CONFLICT(date) DO UPDATE SET capacity=excluded.capacity, closed=excluded.closed').run(r[1], cap, closed);
      return send(res, 200, dayInfo(r[1]));
    }
    if ((r = p.match(/^\/api\/admin\/days\/(\d{4}-\d{2}-\d{2})\/approve-next$/)) && m === 'POST') {
      const body = await readBody(req);
      const info = dayInfo(r[1]);
      const want = Math.max(1, Math.floor(+body.count || 1));
      const room = Math.max(0, info.capacity - info.approved);
      const take = Math.min(want, room);
      const rows = db.prepare("SELECT * FROM bookings WHERE date=? AND status='waitlist' ORDER BY created_at LIMIT ?").all(r[1], take);
      rows.forEach((b) => approveBooking(b, false));
      return send(res, 200, { approved: rows.length, day: dayInfo(r[1]) });
    }
    if ((r = p.match(/^\/api\/admin\/bookings\/(\d+)\/approve$/)) && m === 'POST') {
      const b = db.prepare('SELECT * FROM bookings WHERE id=?').get(+r[1]);
      if (!b) throw new HttpError(404, 'Introuvable');
      approveBooking(b, !!(await readBody(req)).force);
      return send(res, 200, { ok: true });
    }
    if ((r = p.match(/^\/api\/admin\/bookings\/(\d+)\/status$/)) && m === 'POST') {
      const { status } = await readBody(req);
      if (!['done', 'cancelled'].includes(status)) throw new HttpError(400, 'Statut invalide.');
      const b = db.prepare('SELECT * FROM bookings WHERE id=?').get(+r[1]);
      if (!b) throw new HttpError(404, 'Introuvable');
      db.prepare('UPDATE bookings SET status=? WHERE id=?').run(status, b.id);
      if (status === 'cancelled') {
        notify(b.phone, `Miracle Beauty : votre réservation ${b.ref} du ${fmtDate(b.date)} a été annulée. Contactez-nous pour toute question.`);
      }
      return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/services') {
      if (m === 'GET') return send(res, 200, db.prepare('SELECT * FROM services ORDER BY sort,id').all());
      if (m === 'POST') {
        const b = await readBody(req);
        const name = String(b.name || '').trim().slice(0, 80), category = String(b.category || '').trim().slice(0, 40);
        const price = Math.floor(+b.price);
        if (!name || !category || !(price >= 0)) throw new HttpError(400, 'Nom, catégorie et prix requis.');
        const sort = db.prepare('SELECT COALESCE(MAX(sort),0)+1 n FROM services').get().n;
        const id = db.prepare('INSERT INTO services(category,name,price,sort) VALUES (?,?,?,?)').run(category, name, price, sort).lastInsertRowid;
        return send(res, 201, { id });
      }
    }
    if ((r = p.match(/^\/api\/admin\/services\/(\d+)$/)) && m === 'PUT') {
      const b = await readBody(req);
      const cur = db.prepare('SELECT * FROM services WHERE id=?').get(+r[1]);
      if (!cur) throw new HttpError(404, 'Introuvable');
      const price = b.price != null ? Math.floor(+b.price) : cur.price;
      if (!(price >= 0)) throw new HttpError(400, 'Prix invalide.');
      db.prepare('UPDATE services SET name=?, category=?, price=?, active=? WHERE id=?')
        .run(b.name != null ? String(b.name).slice(0, 80) : cur.name, b.category != null ? String(b.category).slice(0, 40) : cur.category,
          price, b.active != null ? (b.active ? 1 : 0) : cur.active, cur.id);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/settings') {
      if (m === 'GET') return send(res, 200, { capacity: +getSetting('capacity', DEFAULT_CAP) });
      if (m === 'PUT') {
        const cap = Math.floor(+(await readBody(req)).capacity);
        if (!(cap >= 0 && cap <= 500)) throw new HttpError(400, 'Capacité invalide.');
        setSetting('capacity', cap);
        return send(res, 200, { capacity: cap });
      }
    }
    if (m === 'GET' && p === '/api/admin/notifications') {
      return send(res, 200, db.prepare('SELECT * FROM notifications ORDER BY id DESC LIMIT 100').all());
    }
    if ((r = p.match(/^\/api\/admin\/notifications\/(\d+)\/mark-sent$/)) && m === 'POST') {
      db.prepare("UPDATE notifications SET status='sent' WHERE id=? AND status IN ('outbox','failed')").run(+r[1]);
      return send(res, 200, { ok: true });
    }
    throw new HttpError(404, 'Introuvable');
  }

  if (m === 'GET') return serveStatic(req, res, p);
  throw new HttpError(404, 'Introuvable');
}

const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    if (e instanceof HttpError) return send(res, e.code, { error: e.message });
    console.error(e);
    send(res, 500, { error: 'Erreur interne.' });
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Miracle Beauty : ${BASE_URL}  (paiement : ${payments.provider()})`);
    if (ADMIN_PASSWORD === 'changeme') console.warn('⚠ ADMIN_PASSWORD par défaut : changez-le dans .env');
  });
}
module.exports = { server, db };
