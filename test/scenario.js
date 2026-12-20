'use strict';
// Scénario de bout en bout sur une base temporaire : node --no-warnings test/scenario.js
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 't.db'), ADMIN_PASSWORD: 'secret-test', DEFAULT_CAPACITY: '2',
  PAYMENT_PROVIDER: 'simulated', BASE_URL: 'http://127.0.0.1:3999', PORT: '3999',
});
const { server } = require('../server');
const assert = require('node:assert/strict');

const B = 'http://127.0.0.1:3999';
let cookie = '';
async function call(method, url, body, auth) {
  const r = await fetch(B + url, {
    method, redirect: 'manual',
    headers: { 'Content-Type': 'application/json', ...(auth ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* html */ }
  return { status: r.status, json, text, headers: r.headers };
}
const ok = (m) => console.log('  ✓', m);

server.listen(3999, async () => {
  try {
    const tomorrow = new Date(Date.now() + 864e5 + 3600e3).toLocaleDateString('en-CA', { timeZone: 'Africa/Porto-Novo' });
    const svcs = (await call('GET', '/api/services')).json;
    assert.ok(svcs.length > 10); ok(`${svcs.length} soins au catalogue`);
    const mk = (n) => ({ name: 'Cliente ' + n, phone: '0197000' + String(100 + n), date: tomorrow, time: '10:00', services: [svcs[0].id, svcs[9].id] });

    // 1-2 : deux places ouvertes, paiement requis
    const a = (await call('POST', '/api/bookings', mk(1))).json;
    assert.equal(a.booking.status, 'awaiting_payment'); assert.ok(a.payUrl.includes('/simpay?tx='));
    assert.equal(a.booking.total, svcs[0].price + svcs[9].price); ok('réservation ouverte → paiement demandé, total recalculé côté serveur');
    const b = (await call('POST', '/api/bookings', mk(2))).json;
    assert.equal(b.booking.status, 'awaiting_payment');

    // 3 : jour plein → liste d'attente, aucun paiement
    const c = (await call('POST', '/api/bookings', mk(3))).json;
    assert.equal(c.booking.status, 'waitlist'); assert.equal(c.payUrl, null); ok('jour complet → liste d\'attente sans paiement');

    // paiement simulé de A
    const tx = a.payUrl.split('tx=')[1];
    const conf = (await call('POST', '/api/sim/confirm', { tx })).json;
    assert.ok(conf.redirect.includes('paid=1'));
    const viewA = (await call('GET', `/api/booking/${a.booking.ref}?phone=0197000101`)).json;
    assert.equal(viewA.status, 'confirmed'); ok('paiement → réservation confirmée');
    assert.equal((await call('GET', `/api/booking/${a.booking.ref}?phone=0197000999`)).status, 404); ok('suivi refusé avec un mauvais numéro');

    // admin
    assert.equal((await call('GET', '/api/admin/overview')).status, 401); ok('admin protégé');
    assert.equal((await call('POST', '/api/admin/login', { password: 'nope' })).status, 401);
    const lg = await call('POST', '/api/admin/login', { password: 'secret-test' });
    cookie = lg.headers.get('set-cookie').split(';')[0]; assert.equal(lg.status, 200); ok('connexion admin');

    // approbation refusée tant que plein, puis capacité augmentée
    const wl = (await call('GET', '/api/admin/bookings?date=' + tomorrow, null, true)).json.bookings.find((x) => x.ref === c.booking.ref);
    assert.equal((await call('POST', `/api/admin/bookings/${wl.id}/approve`, {}, true)).status, 409); ok('approbation bloquée si jour complet');
    await call('PUT', '/api/admin/days/' + tomorrow, { capacity: 3 }, true);
    assert.equal((await call('POST', `/api/admin/bookings/${wl.id}/approve`, {}, true)).status, 200);
    assert.equal((await call('GET', `/api/booking/${c.booking.ref}?phone=0197000103`)).json.status, 'awaiting_payment'); ok('approbation → la cliente doit payer');

    // clôture manuelle : une nouvelle demande va en liste d'attente même s'il reste de la place
    await call('PUT', '/api/admin/days/' + tomorrow, { capacity: 30, closed: true }, true);
    const d = (await call('POST', '/api/bookings', mk(4))).json;
    assert.equal(d.booking.status, 'waitlist'); ok('clôture manuelle → liste d\'attente');
    const av = (await call('GET', '/api/availability')).json.find((x) => x.date === tomorrow);
    assert.equal(av.state, 'closed'); ok('tableau de disponibilités reflète la clôture');

    // réouverture + approbation des N premiers
    await call('PUT', '/api/admin/days/' + tomorrow, { closed: false }, true);
    const nx = (await call('POST', `/api/admin/days/${tomorrow}/approve-next`, { count: 5 }, true)).json;
    assert.equal(nx.approved, 1); ok('réouverture + approbation en lot');

    // les messages WhatsApp sont rangés dans la boîte d'envoi
    const msgs = (await call('GET', '/api/admin/notifications', null, true)).json;
    assert.ok(msgs.length >= 3 && msgs.every((m) => m.status === 'outbox')); ok(`${msgs.length} messages WhatsApp en boîte d'envoi`);

    // validations
    assert.equal((await call('POST', '/api/bookings', { ...mk(5), services: [] })).status, 400);
    assert.equal((await call('POST', '/api/bookings', { ...mk(5), date: '2020-01-01' })).status, 400);
    assert.equal((await call('GET', '/../server.js')).status, 404);
    assert.equal((await call('GET', '/')).status, 200); assert.equal((await call('GET', '/admin')).status, 200);
    ok('validations, pages statiques et chemin protégé');
    console.log('\nTous les tests passent.');
    process.exitCode = 0;
  } catch (e) {
    console.error('\n✗ ÉCHEC :', e.message); process.exitCode = 1;
  } finally { server.close(); }
});
