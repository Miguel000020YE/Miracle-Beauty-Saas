'use strict';
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fcfa = (n) => new Intl.NumberFormat('fr-FR').format(n).replace(/[\u202f\u00a0]/g, ' ') + ' FCFA';
const fdate = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
const STATUS = {
  awaiting_payment: 'Approuvée, paiement attendu', confirmed: 'Confirmée (payée)', waitlist: "Liste d'attente",
  done: 'Terminée', cancelled: 'Annulée', expired: 'Expirée',
};
const todayStr = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Porto-Novo' });

async function api(url, method = 'GET', body) {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && url !== '/api/admin/login') { showLogin(); throw new Error(j.error); }
  if (!r.ok) throw new Error(j.error || 'Erreur');
  return j;
}

let tab = 'res';
let curDate = todayStr();

function showLogin() { $('#app').hidden = true; $('#login').hidden = false; }
async function boot() {
  try { await api('/api/admin/overview'); $('#login').hidden = true; $('#app').hidden = false; render(); }
  catch { showLogin(); }
}
$('#go').onclick = async () => {
  $('#lerr').textContent = '';
  try { await api('/api/admin/login', 'POST', { password: $('#pw').value }); $('#pw').value = ''; boot(); }
  catch (e) { $('#lerr').textContent = e.message; }
};
$('#pw').addEventListener('keydown', (e) => e.key === 'Enter' && $('#go').click());
$('#logout').onclick = async () => { await api('/api/admin/logout', 'POST'); showLogin(); };
$('#tabs').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  tab = b.dataset.t;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('on', x === b));
  render();
};

const fail = (e) => alert(e.message);
function render() { ({ res: viewRes, days: viewDays, svc: viewSvc, msg: viewMsg })[tab]().catch(fail); }

// ------------------------------------------------------------ réservations
async function viewRes() {
  const { day, bookings } = await api('/api/admin/bookings?date=' + curDate);
  const v = $('#view');
  v.innerHTML = `
    <div class="bar">
      <input type="date" id="d" value="${curDate}">
      <span class="kpi">Approuvées : <b>${day.approved}/${day.capacity}</b></span>
      <span class="kpi">Liste d'attente : <b>${day.waitlist}</b></span>
      <span class="badge ${day.open ? 'b-confirmed' : 'b-waitlist'}">${day.closed ? 'Clôturé' : day.full ? 'Complet' : 'Ouvert'}</span>
    </div>
    <div class="bar">
      <button class="btn small ${day.closed ? '' : 'gold'}" id="toggle">${day.closed ? 'Rouvrir les réservations' : 'Clôturer les réservations'}</button>
      <label style="margin:0">Capacité du jour</label>
      <input type="number" min="0" max="500" id="cap" value="${day.capacity}" style="width:90px">
      <button class="btn small ghost" id="setcap">Enregistrer</button>
      ${day.waitlist ? `<label style="margin:0">Approuver les</label><input type="number" min="1" id="nx" value="${Math.max(1, Math.min(day.waitlist, day.capacity - day.approved))}" style="width:80px"><button class="btn small" id="next">premiers de la liste</button>` : ''}
    </div>
    ${bookings.length ? bookings.map((b) => `
      <div class="item">
        <div>
          <strong>${esc(b.ref)} · ${esc(b.name)}</strong> <span class="badge b-${b.status}">${STATUS[b.status] || b.status}</span>
          <p>🕒 ${esc(b.time)} · <a href="https://wa.me/${esc(b.phone)}" target="_blank" rel="noopener">+${esc(b.phone)}</a></p>
          <p>${b.items.map((i) => esc(i.name)).join(' · ')}</p>
          ${b.notes ? `<p>📝 ${esc(b.notes)}</p>` : ''}
          <p>Total ${fcfa(b.total)}</p>
        </div>
        <div class="acts">
          ${b.status === 'waitlist' ? `<button class="btn small" data-a="approve" data-id="${b.id}">Approuver</button>` : ''}
          ${b.status === 'confirmed' ? `<button class="btn small gold" data-a="done" data-id="${b.id}">Terminée</button>` : ''}
          ${['waitlist', 'awaiting_payment', 'confirmed'].includes(b.status) ? `<button class="btn small ghost" data-a="cancel" data-id="${b.id}">Annuler</button>` : ''}
        </div>
      </div>`).join('') : '<p class="lead">Aucune réservation ce jour-là.</p>'}`;

  $('#d').onchange = (e) => { curDate = e.target.value || curDate; render(); };
  $('#toggle').onclick = () => api('/api/admin/days/' + curDate, 'PUT', { closed: !day.closed }).then(render).catch(fail);
  $('#setcap').onclick = () => api('/api/admin/days/' + curDate, 'PUT', { capacity: +$('#cap').value }).then(render).catch(fail);
  const nx = $('#next');
  if (nx) nx.onclick = () => api(`/api/admin/days/${curDate}/approve-next`, 'POST', { count: +$('#nx').value })
    .then((r) => { alert(`${r.approved} réservation(s) approuvée(s). Les clientes sont prévenues sur WhatsApp.`); render(); }).catch(fail);
  v.onclick = async (e) => {
    const b = e.target.closest('[data-a]'); if (!b) return;
    const id = b.dataset.id, a = b.dataset.a;
    try {
      if (a === 'approve') {
        try { await api(`/api/admin/bookings/${id}/approve`, 'POST', {}); }
        catch (err) {
          if (!confirm(err.message + '\n\nApprouver quand même (dépasse la capacité) ?')) return;
          await api(`/api/admin/bookings/${id}/approve`, 'POST', { force: true });
        }
      } else if (a === 'done') await api(`/api/admin/bookings/${id}/status`, 'POST', { status: 'done' });
      else if (a === 'cancel') {
        if (!confirm('Annuler cette réservation ? Si elle est déjà payée, le remboursement se fait à part, depuis votre compte de paiement.')) return;
        await api(`/api/admin/bookings/${id}/status`, 'POST', { status: 'cancelled' });
      }
      render();
    } catch (err) { fail(err); }
  };
}

// ------------------------------------------------------------ jours
async function viewDays() {
  const { days, defaultCapacity } = await api('/api/admin/overview');
  $('#view').innerHTML = `
    <div class="bar">
      <label style="margin:0">Capacité par défaut (réservations approuvées par jour)</label>
      <input type="number" id="dc" min="0" max="500" value="${defaultCapacity}" style="width:90px">
      <button class="btn small" id="dcs">Enregistrer</button>
    </div>
    <table class="tbl"><thead><tr><th>Jour</th><th>Approuvées</th><th>Attente</th><th>Capacité</th><th>État</th><th></th></tr></thead><tbody>
    ${days.map((d) => `<tr>
      <td>${esc(fdate(d.date))}</td><td>${d.approved}</td><td>${d.waitlist}</td>
      <td><input type="number" min="0" max="500" value="${d.capacity}" data-cap="${d.date}" style="width:80px"></td>
      <td><span class="badge ${d.open ? 'b-confirmed' : 'b-waitlist'}">${d.closed ? 'Clôturé' : d.full ? 'Complet' : 'Ouvert'}</span></td>
      <td><button class="btn small ${d.closed ? '' : 'ghost'}" data-tg="${d.date}" data-closed="${d.closed ? 1 : 0}">${d.closed ? 'Rouvrir' : 'Clôturer'}</button>
          <button class="btn small ghost" data-go="${d.date}">Voir</button></td></tr>`).join('')}
    </tbody></table>`;
  $('#dcs').onclick = () => api('/api/admin/settings', 'PUT', { capacity: +$('#dc').value }).then(() => { alert('Enregistré.'); render(); }).catch(fail);
  $('#view').onchange = (e) => {
    const i = e.target.closest('[data-cap]');
    if (i) api('/api/admin/days/' + i.dataset.cap, 'PUT', { capacity: +i.value }).then(render).catch(fail);
  };
  $('#view').onclick = (e) => {
    const t = e.target.closest('[data-tg]'), g = e.target.closest('[data-go]');
    if (t) api('/api/admin/days/' + t.dataset.tg, 'PUT', { closed: t.dataset.closed !== '1' }).then(render).catch(fail);
    if (g) { curDate = g.dataset.go; tab = 'res'; document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('on', x.dataset.t === 'res')); render(); }
  };
}

// ------------------------------------------------------------ soins
async function viewSvc() {
  const list = await api('/api/admin/services');
  $('#view').innerHTML = `
    <div class="bar">
      <input id="n-cat" placeholder="Catégorie (ex. Manucure)" list="cats" style="width:200px">
      <datalist id="cats">${[...new Set(list.map((s) => s.category))].map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
      <input id="n-name" placeholder="Nom du soin" style="width:230px">
      <input id="n-price" type="number" min="0" placeholder="Prix FCFA" style="width:130px">
      <button class="btn small" id="add">Ajouter</button>
    </div>
    <table class="tbl"><thead><tr><th>Catégorie</th><th>Soin</th><th>Prix (FCFA)</th><th>Proposé</th></tr></thead><tbody>
    ${list.map((s) => `<tr>
      <td>${esc(s.category)}</td>
      <td><input value="${esc(s.name)}" data-f="name" data-id="${s.id}"></td>
      <td><input type="number" min="0" value="${s.price}" data-f="price" data-id="${s.id}" style="width:110px"></td>
      <td><input type="checkbox" ${s.active ? 'checked' : ''} data-f="active" data-id="${s.id}" style="width:auto"></td></tr>`).join('')}
    </tbody></table>`;
  $('#add').onclick = () => api('/api/admin/services', 'POST', { category: $('#n-cat').value, name: $('#n-name').value, price: $('#n-price').value }).then(render).catch(fail);
  $('#view').onchange = (e) => {
    const i = e.target.closest('[data-f]'); if (!i) return;
    const v = i.dataset.f === 'active' ? i.checked : i.value;
    api('/api/admin/services/' + i.dataset.id, 'PUT', { [i.dataset.f]: v }).catch(fail);
  };
}

// ------------------------------------------------------------ messages
async function viewMsg() {
  const list = await api('/api/admin/notifications');
  const label = { outbox: 'À envoyer', sent: 'Envoyé', failed: 'Échec' };
  $('#view').innerHTML = `
    <p class="lead">Messages destinés aux clientes. Tant que WhatsApp Business n'est pas relié, utilisez « Envoyer » : WhatsApp s'ouvre avec le texte déjà prêt.</p>
    ${list.length ? list.map((n) => `
      <div class="item"><div style="max-width:640px">
        <strong>+${esc(n.phone)}</strong> <span class="badge ${n.status === 'sent' ? 'b-confirmed' : n.status === 'failed' ? 'b-cancelled' : 'b-waitlist'}">${label[n.status] || n.status}</span>
        <p style="white-space:pre-wrap">${esc(n.message)}</p>${n.error ? `<p style="color:var(--bad)">${esc(n.error)}</p>` : ''}
      </div><div class="acts">
        ${n.status !== 'sent' ? `<a class="btn small" target="_blank" rel="noopener" data-sent="${n.id}" href="https://wa.me/${esc(n.phone)}?text=${encodeURIComponent(n.message)}">Envoyer</a>` : ''}
      </div></div>`).join('') : '<p class="lead">Aucun message pour le moment.</p>'}`;
  $('#view').onclick = (e) => {
    const a = e.target.closest('[data-sent]');
    if (a) setTimeout(() => api(`/api/admin/notifications/${a.dataset.sent}/mark-sent`, 'POST').then(render).catch(fail), 800);
  };
}

boot();
