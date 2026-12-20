'use strict';
// Envoi WhatsApp via l'API Cloud de Meta. Sans configuration, le message est
// simplement rangé dans la boîte d'envoi (statut "outbox") pour envoi manuel.

async function send(db, phone, text) {
  const token = process.env.WHATSAPP_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_ID;
  let status = 'outbox';
  let error = null;

  if (token && phoneId) {
    try {
      const r = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: phone,
          type: 'text',
          text: { body: text, preview_url: true },
        }),
        signal: AbortSignal.timeout(6000),
      });
      if (r.ok) status = 'sent';
      else {
        status = 'failed';
        error = (await r.text()).slice(0, 300);
      }
    } catch (e) {
      status = 'failed';
      error = String(e.message || e);
    }
  }

  await db.run('INSERT INTO notifications(phone, message, status, error, created_at) VALUES (?,?,?,?,?)',
    phone, text, status, error, Date.now());
  return status;
}

module.exports = { send };
