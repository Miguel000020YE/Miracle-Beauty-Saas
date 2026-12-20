'use strict';
require('./lib/env');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { db, schema } = require('./lib/db');
const payments = require('./lib/payments');
const wa = require('./lib/whatsapp');

// ---------------------------------------------------------------- configuration
const PORT = +process.env.PORT || 3000;
const BASE_URL = (
  process.env.BASE_URL ||
  (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : `http://localhost:${PORT}`)
).replace(/\/$/, '');
const COOKIE_FLAGS = `HttpOnly; SameSite=Strict; Path=/${BASE_URL.startsWith('https') ? '; Secure' : ''}`;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'changeme';
const DEPOSIT = Math.min(100, Math.max(1, +process.env.DEPOSIT_PERCENT || 100));
const DEFAULT_CAP = +process.env.DEFAULT_CAPACITY || 30;
const ADMIN_WHATSAPP = (process.env.ADMIN_WHATSAPP || '').replace(/\D/g, '');
const PUBLIC_DIR = path.join(__dirname, 'public');
const HOLD_MIN = 30;          // minutes pour payer une place proposée tout de suite
const APPROVED_HOLD_H = 24;   // heures pour payer après approbation depuis la liste d'attente
const HOLDING = "('awaiting_payment','confirmed','done')"; // statuts qui occupent une place

// ---------------------------------------------------------------- utilitaires
const TZ = 'Africa/Porto-Novo';
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const fmtDate = (d) =>
  new Date(d + 'T12:00:00Z').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
const fcfa = (n) => new Intl.NumberFormat('fr-FR').format(n).replace(/[\u202f\u00a0]/g, ' ') + ' FCFA';
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));
const amountDue = (total) => Math.round((total * DEPOSIT) / 100);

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
async function newRef() {
  for (;;) {
    let r = 'MB-';
    for (let i = 0; i < 6; i++) r += REF_ALPHABET[crypto.randomInt(REF_ALPHABET.length)];
    if (!(await db.get('SELECT 1 AS x FROM bookings WHERE ref=?', r))) return r;
  }
}

// ---------------------------------------------------------------- démarrage (schéma, données de départ, secret)
let SECRET = null;
let booted = null;

const getSetting = async (k, d) => {
  const r = await db.get('SELECT value FROM settings WHERE key=?', k);
  return r ? r.value : d;
};
const setSetting = (k, v) =>
  db.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, String(v));

const SEED = [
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

function boot() {
  if (!booted) {
    booted = (async () => {
      await db.exec(schema());
      // Données de départ : le drapeau et l'insertion sont dans la même transaction,
      // donc une seule instance serveur les crée, même si plusieurs démarrent ensemble.
      await db.tx(async (t) => {
        const first = (await t.run("INSERT INTO settings(key,value) VALUES('seeded','1') ON CONFLICT(key) DO NOTHING")).changes === 1;
        if (!first) return;
        for (let i = 0; i < SEED.length; i++) {
          await t.run('INSERT INTO services(category,name,price,sort) VALUES (?,?,?,?)', SEED[i][0], SEED[i][1], SEED[i][2], i);
        }
      });
      await db.run("INSERT INTO settings(key,value) VALUES('secret',?) ON CONFLICT(key) DO NOTHING", crypto.randomBytes(32).toString('hex'));
      SECRET = process.env.SESSION_SECRET || (await getSetting('secret'));
    })().catch((e) => { booted = null; throw e; });
  }
  return booted;
}

// ---------------------------------------------------------------- jours et places
async function expireStale() {
  await db.run("UPDATE bookings SET status='expired' WHERE status='awaiting_payment' AND expires_at IS NOT NULL AND expires_at < ?", Date.now());
}

/** État de plusieurs jours en 3 requêtes (important avec une base distante). */
async function rangeInfo(q, dates) {
  const first = dates[0], last = dates[dates.length - 1];
  const rows = await q.all('SELECT date, capacity, closed FROM days WHERE date >= ? AND date <= ?', first, last);
  const counts = await q.all(
    `SELECT date, status, COUNT(*) AS c FROM bookings WHERE date >= ? AND date <= ? AND status IN ('awaiting_payment','confirmed','done','waitlist') GROUP BY date, status`,
    first, last);
  const defCap = +(await getSetting('capacity', DEFAULT_CAP));
  return dates.map((date) => {
    const row = rows.find((r) => r.date === date);
    const capacity = row && row.capacity != null ? row.capacity : defCap;
    const closed = !!(row && row.closed);
    let approved = 0, waitlist = 0;
    for (const c of counts) {
      if (c.date !== date) continue;
      if (c.status === 'waitlist') waitlist += c.c; else approved += c.c;
    }
    const full = approved >= capacity;
    return { date, capacity, closed, approved, waitlist, full, open: !closed && !full };
  });
}
const dayInfo = async (q, date) => (await rangeInfo(q, [date]))[0];
const publicState = (i) => (i.closed ? 'closed' : i.full ? 'full' : 'open');

function viewOf(b, items, di) {
  return {
    ref: b.ref, name: b.name, date: b.date, time: b.time, status: b.status, total: b.total,
    amount: amountDue(b.total), expiresAt: b.expires_at, items,
    day: { state: publicState(di), open: di.open },
  };
}
async function bookingView(b) {
  const items = await db.all('SELECT name, price FROM booking_items WHERE booking_id=?', b.id);
  return viewOf(b, items, await dayInfo(db, b.date));
}

// Les notifications sont attendues (await) : sur Vercel, le travail lancé après la réponse peut être coupé.
const notify = (phone, text) => wa.send(db, phone, text).catch((e) => console.error('notify', e.message));

async function itemsLine(id) {
  return (await db.all('SELECT name FROM booking_items WHERE booking_id=?', id)).map((r) => r.name).join(', ');
}

// ---------------------------------------------------------------- paiement
async function startPayment(b) {
  const amount = amountDue(b.total);
  const localTx = await db.insert('INSERT INTO payments(booking_id,provider,amount,created_at) VALUES (?,?,?,?)',
    b.id, payments.provider(), amount, Date.now());
  const res = await payments.init({ booking: b, amount, baseUrl: BASE_URL, localTx });
  await db.run('UPDATE payments SET provider_tx=? WHERE id=?', res.providerTx, localTx);
  return res.url;
}

async function markPaid(paymentId) {
  const p = await db.get('SELECT * FROM payments WHERE id=?', paymentId);
  if (!p) return null;
  // Mise à jour atomique : si le retour de paiement et le webhook arrivent ensemble, un seul passe.
  const won = (await db.run("UPDATE payments SET status='paid' WHERE id=? AND status<>'paid'", p.id)).changes === 1;
  const b = await db.get('SELECT * FROM bookings WHERE id=?', p.booking_id);
  if (!won) return b;
  if (b.status === 'awaiting_payment' || b.status === 'expired') {
    // un paiement reçu après expiration est honoré : l'argent a été encaissé
    await db.run("UPDATE bookings SET status='confirmed', expires_at=NULL WHERE id=?", b.id);
    const line = await itemsLine(b.id);
    await notify(b.phone,
      `✨ Miracle Beauty ✨\nVotre réservation ${b.ref} est confirmée !\n📅 ${fmtDate(b.date)} à ${b.time}\n💆 ${line}\nMontant réglé : ${fcfa(p.amount)}\nÀ très vite !`);
    if (ADMIN_WHATSAPP) {
      await notify(ADMIN_WHATSAPP,
        `✅ Réservation payée ${b.ref}\n${b.name} (+${b.phone})\n${fmtDate(b.date)} à ${b.time}\n${line}\nTotal ${fcfa(b.total)}`);
    }
  }
  return db.get('SELECT * FROM bookings WHERE id=?', b.id);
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
  const svc = await db.all(`SELECT id,name,price FROM services WHERE active=1 AND id IN (${ids.map(() => '?').join(',')})`, ...ids);
  if (svc.length !== ids.length) throw new HttpError(400, 'Un des soins choisis n\'est plus disponible.');
  const total = svc.reduce((s, x) => s + x.price, 0);
  const ref = await newRef();

  await expireStale();
  // Le verrou garantit que deux clientes qui réservent en même temps ne dépassent pas la capacité du jour.
  const id = await db.tx(async (t) => {
    await t.lock('day:' + date);
    const info = await dayInfo(t, date);
    const status = info.open ? 'awaiting_payment' : 'waitlist';
    const expires = status === 'awaiting_payment' ? Date.now() + HOLD_MIN * 60000 : null;
    const newId = await t.insert(
      'INSERT INTO bookings(ref,name,phone,date,time,notes,total,status,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      ref, name, phone, date, time, notes, total, status, expires, Date.now());
    for (const s of svc) await t.run('INSERT INTO booking_items(booking_id,service_id,name,price) VALUES (?,?,?,?)', newId, s.id, s.name, s.price);
    return newId;
  });

  const b = await db.get('SELECT * FROM bookings WHERE id=?', id);
  const out = { booking: await bookingView(b), payUrl: null, payError: null };

  if (b.status === 'awaiting_payment') {
    try { out.payUrl = await startPayment(b); }
    catch (e) { console.error('payment init', e.message); out.payError = 'Le paiement n\'a pas pu démarrer. Réessayez depuis votre suivi.'; }
  } else {
    await notify(phone,
      `✨ Miracle Beauty ✨\nMerci ${name} ! Votre demande ${ref} pour le ${fmtDate(date)} est en liste d'attente. Aucun paiement n'a été débité.\nNous vous prévenons dès qu'une place est validée.\nSuivi : ${BASE_URL}/suivi?ref=${ref}`);
    if (ADMIN_WHATSAPP) await notify(ADMIN_WHATSAPP, `🕒 Nouvelle demande en liste d'attente ${ref}\n${name} (+${phone})\n${fmtDate(date)} à ${time}\n${await itemsLine(id)}`);
  }
  return out;
}

async function findOwned(ref, phoneRaw) {
  const phone = normPhone(phoneRaw);
  const b = await db.get('SELECT * FROM bookings WHERE ref=?', String(ref || '').toUpperCase());
  if (!b || !phone || b.phone !== phone) throw new HttpError(404, 'Réservation introuvable. Vérifiez la référence et le numéro.');
  return b;
}

// ---------------------------------------------------------------- API admin
async function approveBooking(b0, force) {
  const b = await db.tx(async (t) => {
    await t.lock('day:' + b0.date);
    const cur = await t.get('SELECT * FROM bookings WHERE id=?', b0.id);
    if (!cur || cur.status !== 'waitlist') throw new HttpError(409, 'Cette réservation n\'est pas en liste d\'attente.');
    const info = await dayInfo(t, cur.date);
    if (info.full && !force) throw new HttpError(409, `Le jour est complet (${info.approved}/${info.capacity}). Augmentez la capacité ou forcez.`);
    await t.run("UPDATE bookings SET status='awaiting_payment', expires_at=? WHERE id=?", Date.now() + APPROVED_HOLD_H * 3600e3, cur.id);
    return cur;
  });
  await notify(b.phone,
    `✨ Miracle Beauty ✨\nBonne nouvelle ${b.name} ! Votre réservation ${b.ref} du ${fmtDate(b.date)} à ${b.time} est approuvée.\nPour la confirmer, réglez ${fcfa(amountDue(b.total))} dans les ${APPROVED_HOLD_H} h :\n${BASE_URL}/suivi?ref=${b.ref}`);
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
const clientIp = (req) => req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;

// Limite d'essais de connexion, par instance serveur (protection de base).
const attempts = new Map();
const tooManyAttempts = (ip) => { const a = attempts.get(ip); return a && a.reset > Date.now() && a.n >= 8; };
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

async function readBody(req) {
  // Sur Vercel, le corps JSON est déjà lu et placé dans req.body.
  if (req.body !== undefined) {
    const b = req.body;
    if (Buffer.isBuffer(b) || typeof b === 'string') {
      try { return JSON.parse(String(b) || '{}'); } catch { throw new HttpError(400, 'JSON invalide.'); }
    }
    return b && typeof b === 'object' ? b : {};
  }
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
  const rel = pathname === '/' || pathname === '/suivi' ? '/index.html' : pathname === '/admin' ? '/admin.html' : pathname;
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
  const ip = clientIp(req);
  let r;

  // ---- pages techniques de paiement
  if (m === 'GET' && p === '/simpay') {
    if (!payments.simulatedAllowed()) return send(res, 404, { error: 'Introuvable' });
    return send(res, 200, SIMPAY_PAGE(url.searchParams.get('tx')));
  }
  if (m === 'POST' && p === '/api/sim/confirm') {
    if (!payments.simulatedAllowed()) throw new HttpError(404, 'Introuvable');
    const body = await readBody(req);
    const b = await markPaid(Number(body.tx));
    return send(res, 200, { redirect: b ? `/suivi?ref=${b.ref}&paid=1` : '/' });
  }
  if (m === 'GET' && p === '/pay/return') {
    const pay = await db.get('SELECT * FROM payments WHERE id=?', Number(url.searchParams.get('tx')));
    if (!pay) return send(res, 302, '', { Location: '/' });
    let ok = false;
    try { ok = (await payments.verify(pay.provider_tx)) === 'approved'; } catch (e) { console.error('verify', e.message); }
    const b = ok ? await markPaid(pay.id) : await db.get('SELECT * FROM bookings WHERE id=?', pay.booking_id);
    return send(res, 302, '', { Location: `/suivi?ref=${b.ref}${ok ? '&paid=1' : '&paid=0'}` });
  }
  if (m === 'POST' && p === '/api/webhooks/fedapay') {
    const body = await readBody(req);
    const txId = body && body.entity && body.entity.id;
    const pay = txId && (await db.get('SELECT * FROM payments WHERE provider_tx=?', String(txId)));
    if (pay) {
      try { if ((await payments.verify(pay.provider_tx)) === 'approved') await markPaid(pay.id); }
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
      return send(res, 200, await db.all('SELECT id,category,name,price FROM services WHERE active=1 ORDER BY sort,id'));
    }
    if (m === 'GET' && p === '/api/availability') {
      await expireStale();
      const t = today();
      const dates = Array.from({ length: 28 }, (_, i) => addDays(t, i));
      return send(res, 200, (await rangeInfo(db, dates)).map((i) => ({ date: i.date, state: publicState(i) })));
    }
    if (m === 'POST' && p === '/api/bookings') return send(res, 201, await createBooking(await readBody(req)));
    if ((r = p.match(/^\/api\/booking\/([A-Za-z0-9-]+)$/)) && m === 'GET') {
      await expireStale();
      return send(res, 200, await bookingView(await findOwned(r[1], url.searchParams.get('phone'))));
    }
    if ((r = p.match(/^\/api\/bookings\/([A-Za-z0-9-]+)\/pay$/)) && m === 'POST') {
      await expireStale();
      const body = await readBody(req);
      const b = await findOwned(r[1], body.phone);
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
    return send(res, 200, { ok: true }, { 'Set-Cookie': `adm=${makeToken()}; ${COOKIE_FLAGS}; Max-Age=43200` });
  }
  if (m === 'POST' && p === '/api/admin/logout') {
    return send(res, 200, { ok: true }, { 'Set-Cookie': `adm=; ${COOKIE_FLAGS}; Max-Age=0` });
  }
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(req)) throw new HttpError(401, 'Connexion requise.');
    await expireStale();

    if (m === 'GET' && p === '/api/admin/overview') {
      const t = today();
      const days = await rangeInfo(db, Array.from({ length: 21 }, (_, i) => addDays(t, i)));
      return send(res, 200, { days, defaultCapacity: +(await getSetting('capacity', DEFAULT_CAP)) });
    }
    if (m === 'GET' && p === '/api/admin/bookings') {
      const date = url.searchParams.get('date');
      if (!isDate(date)) throw new HttpError(400, 'Date invalide.');
      const rows = await db.all('SELECT * FROM bookings WHERE date=? ORDER BY created_at', date);
      const items = await db.all('SELECT bi.booking_id, bi.name, bi.price FROM booking_items bi JOIN bookings b ON b.id=bi.booking_id WHERE b.date=?', date);
      const day = await dayInfo(db, date);
      return send(res, 200, {
        day,
        bookings: rows.map((b) => ({
          id: b.id, ...viewOf(b, items.filter((i) => i.booking_id === b.id).map((i) => ({ name: i.name, price: i.price })), day),
          phone: b.phone, notes: b.notes, createdAt: b.created_at,
        })),
      });
    }
    if ((r = p.match(/^\/api\/admin\/days\/(\d{4}-\d{2}-\d{2})$/)) && m === 'PUT') {
      const body = await readBody(req);
      const cur = await db.get('SELECT * FROM days WHERE date=?', r[1]);
      const closed = body.closed != null ? (body.closed ? 1 : 0) : cur ? cur.closed : 0;
      let cap = cur ? cur.capacity : null;
      if (body.capacity !== undefined) {
        cap = body.capacity === null ? null : Math.floor(+body.capacity);
        if (cap !== null && (!(cap >= 0) || cap > 500)) throw new HttpError(400, 'Capacité invalide.');
      }
      await db.run('INSERT INTO days(date,capacity,closed) VALUES (?,?,?) ON CONFLICT(date) DO UPDATE SET capacity=excluded.capacity, closed=excluded.closed', r[1], cap, closed);
      return send(res, 200, await dayInfo(db, r[1]));
    }
    if ((r = p.match(/^\/api\/admin\/days\/(\d{4}-\d{2}-\d{2})\/approve-next$/)) && m === 'POST') {
      const body = await readBody(req);
      const want = Math.max(1, Math.floor(+body.count || 1));
      const rows = await db.all("SELECT * FROM bookings WHERE date=? AND status='waitlist' ORDER BY created_at LIMIT ?", r[1], want);
      let n = 0;
      for (const b of rows) {
        try { await approveBooking(b, false); n++; }
        catch (e) { if (e instanceof HttpError && e.code === 409) break; throw e; } // jour plein : on s'arrête
      }
      return send(res, 200, { approved: n, day: await dayInfo(db, r[1]) });
    }
    if ((r = p.match(/^\/api\/admin\/bookings\/(\d+)\/approve$/)) && m === 'POST') {
      const b = await db.get('SELECT * FROM bookings WHERE id=?', +r[1]);
      if (!b) throw new HttpError(404, 'Introuvable');
      await approveBooking(b, !!(await readBody(req)).force);
      return send(res, 200, { ok: true });
    }
    if ((r = p.match(/^\/api\/admin\/bookings\/(\d+)\/status$/)) && m === 'POST') {
      const { status } = await readBody(req);
      if (!['done', 'cancelled'].includes(status)) throw new HttpError(400, 'Statut invalide.');
      const b = await db.get('SELECT * FROM bookings WHERE id=?', +r[1]);
      if (!b) throw new HttpError(404, 'Introuvable');
      await db.run('UPDATE bookings SET status=? WHERE id=?', status, b.id);
      if (status === 'cancelled') {
        await notify(b.phone, `Miracle Beauty : votre réservation ${b.ref} du ${fmtDate(b.date)} a été annulée. Contactez-nous pour toute question.`);
      }
      return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/services') {
      if (m === 'GET') return send(res, 200, await db.all('SELECT * FROM services ORDER BY sort,id'));
      if (m === 'POST') {
        const b = await readBody(req);
        const name = String(b.name || '').trim().slice(0, 80), category = String(b.category || '').trim().slice(0, 40);
        const price = Math.floor(+b.price);
        if (!name || !category || !(price >= 0)) throw new HttpError(400, 'Nom, catégorie et prix requis.');
        const sort = (await db.get('SELECT COALESCE(MAX(sort),0)+1 AS n FROM services')).n;
        const id = await db.insert('INSERT INTO services(category,name,price,sort) VALUES (?,?,?,?)', category, name, price, sort);
        return send(res, 201, { id });
      }
    }
    if ((r = p.match(/^\/api\/admin\/services\/(\d+)$/)) && m === 'PUT') {
      const b = await readBody(req);
      const cur = await db.get('SELECT * FROM services WHERE id=?', +r[1]);
      if (!cur) throw new HttpError(404, 'Introuvable');
      const price = b.price != null ? Math.floor(+b.price) : cur.price;
      if (!(price >= 0)) throw new HttpError(400, 'Prix invalide.');
      await db.run('UPDATE services SET name=?, category=?, price=?, active=? WHERE id=?',
        b.name != null ? String(b.name).slice(0, 80) : cur.name, b.category != null ? String(b.category).slice(0, 40) : cur.category,
        price, b.active != null ? (b.active ? 1 : 0) : cur.active, cur.id);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/settings') {
      if (m === 'GET') return send(res, 200, { capacity: +(await getSetting('capacity', DEFAULT_CAP)) });
      if (m === 'PUT') {
        const cap = Math.floor(+(await readBody(req)).capacity);
        if (!(cap >= 0 && cap <= 500)) throw new HttpError(400, 'Capacité invalide.');
        await setSetting('capacity', cap);
        return send(res, 200, { capacity: cap });
      }
    }
    if (m === 'GET' && p === '/api/admin/notifications') {
      return send(res, 200, await db.all('SELECT * FROM notifications ORDER BY id DESC LIMIT 100'));
    }
    if ((r = p.match(/^\/api\/admin\/notifications\/(\d+)\/mark-sent$/)) && m === 'POST') {
      await db.run("UPDATE notifications SET status='sent' WHERE id=? AND status IN ('outbox','failed')", +r[1]);
      return send(res, 200, { ok: true });
    }
    throw new HttpError(404, 'Introuvable');
  }

  if (m === 'GET') return serveStatic(req, res, p);
  throw new HttpError(404, 'Introuvable');
}

// Point d'entrée commun : serveur local (node server.js) et fonction Vercel (api/index.js)
async function handler(req, res) {
  try {
    await boot();
    await route(req, res);
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.code, { error: e.message });
    console.error(e);
    send(res, 500, { error: 'Erreur interne.' });
  }
}

const server = http.createServer(handler);

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Miracle Beauty : ${BASE_URL}  (base : ${db.kind}, paiement : ${payments.provider()})`);
    if (ADMIN_PASSWORD === 'changeme') console.warn('⚠ ADMIN_PASSWORD par défaut : changez-le dans .env');
  });
}
module.exports = { server, handler, db };
