'use strict';
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fcfa = (n) => new Intl.NumberFormat('fr-FR').format(n).replace(/[\u202f\u00a0]/g, ' ') + ' FCFA';
const fdate = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
const STATUS = {
  awaiting_payment: 'Approuvée : paiement requis',
  confirmed: 'Confirmée ✓',
  waitlist: "En liste d'attente",
  done: 'Terminée',
  cancelled: 'Annulée',
  expired: 'Expirée',
};

async function api(url, opt = {}) {
  const r = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opt });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Une erreur est survenue.');
  return j;
}

const S = { services: [], sel: new Set(), date: null, avail: [], deposit: 100 };

// ------------------------------------------------------------ services
function renderServices() {
  const cats = [...new Set(S.services.map((s) => s.category))];
  $('#services').innerHTML = cats.map((c) => `
    <div class="cat">${esc(c)}</div>
    <div class="svc-grid">${S.services.filter((s) => s.category === c).map((s) => `
      <button type="button" class="svc ${S.sel.has(s.id) ? 'on' : ''}" data-id="${s.id}">
        <strong>${esc(s.name)}</strong><span>${fcfa(s.price)}</span>
      </button>`).join('')}</div>`).join('');
}

$('#services').addEventListener('click', (e) => {
  const b = e.target.closest('.svc');
  if (!b) return;
  const id = +b.dataset.id;
  S.sel.has(id) ? S.sel.delete(id) : S.sel.add(id);
  b.classList.toggle('on');
  renderFiche();
});
// effet 3D au survol
$('#services').addEventListener('pointermove', (e) => {
  const b = e.target.closest('.svc');
  if (!b || e.pointerType === 'touch') return;
  const r = b.getBoundingClientRect();
  b.style.setProperty('--ry', ((e.clientX - r.left) / r.width - 0.5) * 14 + 'deg');
  b.style.setProperty('--rx', (0.5 - (e.clientY - r.top) / r.height) * 14 + 'deg');
});
$('#services').addEventListener('pointerout', (e) => {
  const b = e.target.closest('.svc');
  if (b) { b.style.setProperty('--rx', '0deg'); b.style.setProperty('--ry', '0deg'); }
});

// ------------------------------------------------------------ jours
function renderDays() {
  $('#days').innerHTML = S.avail.map((d) => {
    const dt = new Date(d.date + 'T12:00:00Z');
    const wd = dt.toLocaleDateString('fr-FR', { weekday: 'short', timeZone: 'UTC' });
    const mo = dt.toLocaleDateString('fr-FR', { month: 'short', timeZone: 'UTC' });
    const label = d.state === 'open' ? 'Ouvert' : d.state === 'full' ? 'Complet' : 'Clôturé';
    return `<button type="button" class="day ${d.state} ${S.date === d.date ? 'sel' : ''}" data-date="${d.date}">
      <small>${esc(wd)}</small><strong>${+d.date.slice(8)}</strong><small>${esc(mo)}</small><em>${label}</em></button>`;
  }).join('');
}
$('#days').addEventListener('click', (e) => {
  const b = e.target.closest('.day');
  if (!b) return;
  S.date = b.dataset.date;
  renderDays();
  renderFiche();
});

function fillTimes() {
  const o = [];
  for (let h = 8; h <= 18; h++) for (const m of ['00', '30']) if (!(h === 18 && m === '30')) o.push(`${String(h).padStart(2, '0')}:${m}`);
  $('#time').innerHTML = o.map((t) => `<option ${t === '10:00' ? 'selected' : ''}>${t}</option>`).join('');
}

// ------------------------------------------------------------ fiche
function renderFiche() {
  const chosen = S.services.filter((s) => S.sel.has(s.id));
  const total = chosen.reduce((a, s) => a + s.price, 0);
  $('#f-items').innerHTML = chosen.length
    ? chosen.map((s) => `<li><span>${esc(s.name)}</span><span>${fcfa(s.price)}</span></li>`).join('')
    : '<li class="empty">Aucun soin choisi pour le moment</li>';
  $('#f-total').textContent = fcfa(total);
  const day = S.avail.find((d) => d.date === S.date);
  $('#f-when').textContent = day ? `📅 ${fdate(day.date)} à ${$('#time').value}` : '📅 Choisissez un jour';

  const btn = $('#submit');
  const waitlist = day && day.state !== 'open';
  const pay = Math.round((total * S.deposit) / 100);
  if (day && !waitlist && chosen.length) {
    $('#f-note').innerHTML = `<div class="note pay">Place disponible : vous réglez <b>${fcfa(pay)}</b> maintenant pour la confirmer.</div>`;
  } else if (day && waitlist) {
    $('#f-note').innerHTML = `<div class="note wait">Ce jour est ${day.state === 'full' ? 'complet' : 'clôturé'} : votre demande rejoint la <b>liste d'attente</b>. <b>Aucun paiement</b> n'est débité ; vous serez prévenue sur WhatsApp dès qu'elle est approuvée.</div>`;
  } else $('#f-note').innerHTML = '';

  const ready = chosen.length && day && $('#name').value.trim().length > 1 && $('#phone').value.replace(/\D/g, '').length >= 8;
  btn.disabled = !ready;
  btn.textContent = !chosen.length ? 'Choisissez vos soins' : !day ? 'Choisissez un jour'
    : !ready ? 'Renseignez vos coordonnées' : waitlist ? "Rejoindre la liste d'attente" : `Payer ${fcfa(pay)} et réserver`;
}
['#name', '#phone', '#time'].forEach((s) => $(s).addEventListener('input', renderFiche));

$('#submit').addEventListener('click', async () => {
  const btn = $('#submit');
  $('#err').textContent = '';
  btn.disabled = true;
  btn.textContent = 'Un instant…';
  try {
    const out = await api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        name: $('#name').value, phone: $('#phone').value, date: S.date, time: $('#time').value,
        notes: $('#notes').value, services: [...S.sel],
      }),
    });
    rememberBooking(out.booking.ref, $('#phone').value);
    if (out.payUrl) { location.href = out.payUrl; return; }
    location.href = `/suivi?ref=${out.booking.ref}${out.payError ? '&err=1' : '&new=1'}`;
  } catch (e) {
    $('#err').textContent = e.message;
    renderFiche();
  }
});

// ------------------------------------------------------------ suivi
const mem = () => { try { return JSON.parse(localStorage.getItem('mb_bookings') || '[]'); } catch { return []; } };
function rememberBooking(ref, phone) {
  try {
    const l = mem().filter((x) => x.ref !== ref);
    l.unshift({ ref, phone });
    localStorage.setItem('mb_bookings', JSON.stringify(l.slice(0, 8)));
  } catch { /* stockage indisponible */ }
}

function renderMine() {
  const l = mem();
  $('#mine').innerHTML = l.length ? '<span style="color:var(--mute);font-size:.85rem;width:100%">Vos réservations sur cet appareil :</span>' +
    l.map((x) => `<button class="chip" data-ref="${esc(x.ref)}" data-phone="${esc(x.phone)}">${esc(x.ref)}</button>`).join('') : '';
}
$('#mine').addEventListener('click', (e) => {
  const c = e.target.closest('.chip');
  if (!c) return;
  $('#s-ref').value = c.dataset.ref; $('#s-phone').value = c.dataset.phone; loadBooking();
});

async function loadBooking() {
  const ref = $('#s-ref').value.trim(), phone = $('#s-phone').value.trim();
  const out = $('#s-out');
  if (!ref || !phone) { out.innerHTML = '<p class="err">Indiquez la référence et votre numéro.</p>'; return; }
  try {
    const b = await api(`/api/booking/${encodeURIComponent(ref)}?phone=${encodeURIComponent(phone)}`);
    rememberBooking(b.ref, phone); renderMine();
    const dayNote = b.status === 'waitlist'
      ? `<p>Liste d'attente : <b>aucun montant n'a été débité</b>. Dès approbation, vous recevrez un message WhatsApp pour régler.</p>`
      : b.status === 'awaiting_payment'
        ? `<p>Place réservée pour vous${b.expiresAt ? ` jusqu'au ${new Date(b.expiresAt).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Africa/Porto-Novo' })}` : ''}. Réglez <b>${fcfa(b.amount)}</b> pour confirmer.</p>`
        : b.status === 'expired' ? '<p>Le délai de paiement est dépassé. Vous pouvez refaire une réservation.</p>' : '';
    out.innerHTML = `<div class="bk">
      <span class="badge b-${b.status}">${STATUS[b.status] || b.status}</span>
      <h4>${esc(b.ref)}</h4>
      <p>📅 ${esc(fdate(b.date))} à ${esc(b.time)}</p>
      <p>${b.items.map((i) => esc(i.name)).join(' · ')}</p>
      <p>Total : <b>${fcfa(b.total)}</b></p>
      <p>Disponibilité de ce jour : ${b.day.state === 'open' ? 'ouvert' : b.day.state === 'full' ? 'complet' : 'clôturé'}</p>
      ${dayNote}
      ${b.status === 'awaiting_payment' ? '<button class="btn gold" id="paynow" style="margin-top:8px">Payer maintenant</button>' : ''}
    </div>`;
    const pn = $('#paynow');
    if (pn) pn.onclick = async () => {
      pn.disabled = true; pn.textContent = 'Un instant…';
      try { location.href = (await api(`/api/bookings/${encodeURIComponent(b.ref)}/pay`, { method: 'POST', body: JSON.stringify({ phone }) })).payUrl; }
      catch (e) { pn.disabled = false; pn.textContent = 'Payer maintenant'; out.insertAdjacentHTML('beforeend', `<p class="err">${esc(e.message)}</p>`); }
    };
  } catch (e) { out.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
}
$('#s-go').addEventListener('click', loadBooking);

// ------------------------------------------------------------ démarrage
(async function init() {
  fillTimes();
  try {
    const [cfg, services, avail] = await Promise.all([api('/api/config'), api('/api/services'), api('/api/availability')]);
    S.deposit = cfg.deposit; S.services = services; S.avail = avail;
  } catch (e) { $('#services').innerHTML = `<p class="err">${esc(e.message)}</p>`; }
  renderServices(); renderDays(); renderFiche(); renderMine();

  const q = new URLSearchParams(location.search);
  const ref = q.get('ref');
  if (ref) {
    const known = mem().find((x) => x.ref === ref);
    $('#s-ref').value = ref;
    if (known) $('#s-phone').value = known.phone;
    const flash = $('#flash');
    if (q.get('paid') === '1') flash.innerHTML = '<div class="flash">✅ Paiement reçu, votre réservation est confirmée. Un message WhatsApp vous est envoyé.</div>';
    else if (q.get('paid') === '0') flash.innerHTML = '<div class="flash bad">Le paiement n\'a pas abouti. Vous pouvez réessayer ci-dessous.</div>';
    else if (q.get('new') === '1') flash.innerHTML = '<div class="flash">🕒 Demande enregistrée en liste d\'attente. Aucun paiement n\'a été débité.</div>';
    else if (q.get('err') === '1') flash.innerHTML = '<div class="flash bad">Réservation créée, mais le paiement n\'a pas pu démarrer. Cliquez sur « Payer maintenant ».</div>';
    $('#suivi').scrollIntoView();
    if (known) loadBooking();
  }

  const io = new IntersectionObserver((es) => es.forEach((x) => x.isIntersecting && x.target.classList.add('in')), { threshold: 0.08 });
  document.querySelectorAll('.reveal').forEach((n) => io.observe(n));
})();
