'use strict';
// Fournisseurs de paiement.
//  - simulated : page de faux paiement, pour tester tout le parcours
//  - fedapay   : Mobile Money (MTN, Moov...) et cartes, au Bénin et en Afrique de l'Ouest

const provider = () => process.env.PAYMENT_PROVIDER || 'simulated';

// Sécurité : en production sur Vercel, le faux paiement confirme des réservations
// gratuitement. Il faut donc l'autoriser explicitement (ALLOW_SIMULATED_PAYMENTS=1).
function simulatedAllowed() {
  return provider() === 'simulated' &&
    (process.env.VERCEL_ENV !== 'production' || process.env.ALLOW_SIMULATED_PAYMENTS === '1');
}

function fedaBase() {
  return process.env.FEDAPAY_ENV === 'live' ? 'https://api.fedapay.com' : 'https://sandbox-api.fedapay.com';
}

async function feda(pathname, method, body) {
  const key = process.env.FEDAPAY_SECRET_KEY;
  if (!key) throw new Error('FEDAPAY_SECRET_KEY manquante');
  const r = await fetch(fedaBase() + pathname, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const text = await r.text();
  let data = {};
  try { data = JSON.parse(text); } catch { /* réponse non JSON */ }
  if (!r.ok) throw new Error(`FedaPay ${r.status}: ${text.slice(0, 200)}`);
  return data;
}

// La réponse FedaPay enveloppe l'objet sous "v1/transaction" (ou parfois "transaction")
const unwrapTx = (d) => d['v1/transaction'] || d.transaction || d;

/** Crée un paiement. Retourne { url, providerTx }. */
async function init({ booking, amount, baseUrl, localTx }) {
  if (provider() === 'simulated') {
    if (!simulatedAllowed()) throw new Error('Paiement non configuré : définissez PAYMENT_PROVIDER=fedapay');
    return { url: `${baseUrl}/simpay?tx=${localTx}`, providerTx: String(localTx) };
  }
  if (provider() === 'fedapay') {
    const [first, ...rest] = booking.name.split(/\s+/);
    const created = unwrapTx(await feda('/v1/transactions', 'POST', {
      description: `Miracle Beauty - réservation ${booking.ref}`,
      amount,
      currency: { iso: 'XOF' },
      callback_url: `${baseUrl}/pay/return?tx=${localTx}`,
      customer: {
        firstname: first,
        lastname: rest.join(' ') || first,
        phone_number: { number: booking.phone.replace(/^229/, ''), country: 'bj' },
      },
    }));
    const token = await feda(`/v1/transactions/${created.id}/token`, 'POST');
    if (!token.url) throw new Error('FedaPay: lien de paiement absent');
    return { url: token.url, providerTx: String(created.id) };
  }
  throw new Error(`Fournisseur inconnu : ${provider()}`);
}

/** Interroge le fournisseur (source de vérité). Retourne 'approved' | 'pending' | 'declined'. */
async function verify(providerTx) {
  if (provider() === 'fedapay') {
    const tx = unwrapTx(await feda(`/v1/transactions/${providerTx}`, 'GET'));
    if (tx.status === 'approved') return 'approved';
    if (['declined', 'canceled', 'cancelled', 'refunded'].includes(tx.status)) return 'declined';
    return 'pending';
  }
  return 'pending';
}

module.exports = { init, verify, provider, simulatedAllowed };
