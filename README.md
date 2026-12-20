# Miracle Beauty — site de réservation

Site de réservation pour soins (manucure, pédicure, visage, corps) avec fiche dynamique, paiement, liste d'attente et clôture par jour. Conçu pour **Vercel** + une base **Postgres** (Neon).

## Mise en ligne sur Vercel

1. **Créer la base** : dans le projet Vercel, onglet *Storage* → *Create Database* → **Neon (Postgres)** → connecter au projet. Vercel ajoute tout seul la variable `DATABASE_URL`. Les tables et les soins de départ sont créés au premier lancement.
2. **Variables d'environnement** (Settings → Environment Variables) :

   | Variable | Valeur |
   |---|---|
   | `ADMIN_PASSWORD` | un mot de passe solide (obligatoire) |
   | `PAYMENT_PROVIDER` | `fedapay` en production |
   | `FEDAPAY_SECRET_KEY` | clé secrète FedaPay |
   | `FEDAPAY_ENV` | `sandbox` pour tester, `live` ensuite |
   | `BASE_URL` | l'adresse du site (ex. `https://miracle-beauty.vercel.app`), sans `/` final |
   | `DEFAULT_CAPACITY`, `DEPOSIT_PERCENT` | facultatif (30 et 100 par défaut) |
   | `ADMIN_WHATSAPP` | facultatif : le numéro de votre amie, pour être alertée à chaque réservation |
   | `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID` | facultatif : envoi WhatsApp automatique |

3. **Redéployer** après avoir saisi les variables (Deployments → ⋯ → Redeploy).
4. **Webhook FedaPay** : ajoutez `https://votre-site/api/webhooks/fedapay` dans le tableau de bord FedaPay.

> **Tester avant d'avoir FedaPay** : ajoutez `ALLOW_SIMULATED_PAYMENTS=1` (avec `PAYMENT_PROVIDER=simulated`). Le paiement est alors un faux bouton. **Ne laissez jamais ce réglage ouvert au public** : n'importe qui pourrait confirmer une réservation sans payer. Sans cette variable, le faux paiement est bloqué en production.

Sur Vercel, le site tourne en fonctions courtes : il n'y a aucun serveur permanent, et rien n'est écrit sur le disque. Tout est dans Postgres.

## Essai en local

Il faut Node.js 22.5 ou plus récent. Sans `DATABASE_URL`, le site utilise un fichier SQLite local (aucune installation).

```bash
cp .env.example .env     # puis éditez .env
npm start                # http://localhost:3000  (admin : /admin)
npm test                 # parcours complet automatique
```

Pour tester avec la vraie base : `npm install`, puis mettez `DATABASE_URL` (chaîne de connexion Neon) dans `.env`.

## Comment ça marche

**Côté cliente** : elle choisit ses soins (la fiche se remplit à droite), un jour, une heure, ses coordonnées.

- Jour **ouvert** : elle paie tout de suite (Mobile Money ou carte). Sa place est gardée 30 minutes pendant le paiement, puis la réservation est **confirmée**.
- Jour **clôturé ou complet** : sa demande va en **liste d'attente**. Rien n'est débité, et elle le voit dans « Mon suivi ».
- Quand l'admin approuve, la cliente reçoit un message WhatsApp avec un lien pour payer (24 h pour le faire).

**Côté administratrice** (`/admin`) :

- Voir les réservations de chaque jour, avec les soins demandés.
- **Clôturer / rouvrir** un jour, ou fixer sa capacité. Quand les réservations approuvées atteignent la capacité, le jour se ferme tout seul (un verrou évite tout dépassement si deux clientes réservent en même temps).
- Approuver une demande, ou « approuver les N premiers de la liste » (par ordre d'arrivée).
- Marquer terminée ou annuler, modifier les soins et les prix.
- Onglet **Messages WhatsApp** : boîte d'envoi avec bouton « Envoyer ».

## À savoir

- Le paiement FedaPay, l'envoi WhatsApp Meta et la connexion à Postgres sont écrits d'après leur documentation mais **n'ont pas pu être testés en conditions réelles** (pas d'accès réseau ni de comptes). Testez d'abord en `sandbox`, avec une vraie base Neon, avant d'ouvrir au public.
- WhatsApp n'autorise l'envoi automatique à une cliente qui n'a jamais écrit au numéro que via des **modèles de message approuvés par Meta**. En attendant, la boîte d'envoi manuelle fonctionne.
- Les prix fournis sont des exemples : modifiez-les dans « Soins et tarifs ».
- La limite d'essais de connexion admin est par instance serveur : choisissez un mot de passe long.
- Les remboursements (annulation d'une réservation payée) se font depuis le compte du fournisseur de paiement.
- KKiaPay n'est pas branché ; `lib/payments.js` permet d'ajouter un autre fournisseur.

## Structure

```
api/index.js      point d'entrée Vercel
vercel.json       routes (pages /suivi et /admin, API)
server.js         API et règles de réservation (aussi utilisable en local)
lib/db.js         Postgres en ligne, SQLite en local
lib/payments.js   simulé + FedaPay
lib/whatsapp.js   WhatsApp Cloud API + boîte d'envoi
public/           site clients et admin
test/scenario.js  test de bout en bout
```
