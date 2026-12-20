# Miracle Beauty — site de réservation

Site de réservation pour soins (manucure, pédicure, visage, corps) avec fiche dynamique, paiement, liste d'attente et clôture par jour. Aucune dépendance à installer : il faut seulement **Node.js 22.5 ou plus récent**.

## Lancer en local

```bash
cp .env.example .env     # puis éditez .env (au minimum ADMIN_PASSWORD)
npm start
```

- Site clients : http://localhost:3000
- Espace admin : http://localhost:3000/admin
- Test automatique du parcours complet : `npm test`

## Comment ça marche

**Côté cliente** : elle choisit ses soins (la fiche se remplit à droite), un jour, une heure, ses coordonnées.

- Jour **ouvert** : elle paie tout de suite (Mobile Money ou carte). Sa place est gardée 30 minutes pendant le paiement, puis la réservation est **confirmée**.
- Jour **clôturé ou complet** : sa demande va en **liste d'attente**. Rien n'est débité, et elle le voit dans « Mon suivi ».
- Quand l'admin approuve, la cliente reçoit un message WhatsApp avec un lien pour payer (24 h pour le faire). Le paiement la fait passer dans la liste des réservations confirmées.

**Côté administratrice** (`/admin`) :

- Voir les réservations de chaque jour, avec les soins demandés.
- **Clôturer / rouvrir** un jour à la main, ou fixer sa capacité (30, 40, 50…). Quand le nombre de réservations approuvées atteint la capacité, le jour se ferme tout seul.
- Approuver une demande, ou « approuver les N premiers de la liste » (par ordre d'arrivée).
- Marquer terminée ou annuler, modifier les soins et les prix, régler la capacité par défaut.
- Onglet **Messages WhatsApp** : boîte d'envoi avec bouton « Envoyer ».

## Mise en ligne (à faire dans cet ordre)

1. **Hébergement** : un service qui exécute Node en continu avec un disque persistant (Railway, Render, un petit VPS…). Le dossier `data/` contient la base SQLite : il doit être conservé. Réglez `BASE_URL` sur l'adresse publique.
2. **Mot de passe admin** : changez `ADMIN_PASSWORD`. Utilisez toujours HTTPS en ligne.
3. **Paiement réel** : créez un compte FedaPay, puis dans `.env` :
   `PAYMENT_PROVIDER=fedapay`, `FEDAPAY_ENV=sandbox` (essais) puis `live`, `FEDAPAY_SECRET_KEY=...`.
   Dans FedaPay, ajoutez le webhook `https://votre-site/api/webhooks/fedapay`. Le serveur vérifie toujours le statut auprès de FedaPay avant de confirmer.
4. **WhatsApp automatique** : créez une app WhatsApp Business Cloud API chez Meta, puis renseignez `WHATSAPP_TOKEN` et `WHATSAPP_PHONE_ID`. Sans cela, les messages restent dans la boîte d'envoi de l'admin.

## À savoir

- Le paiement FedaPay et l'envoi WhatsApp Meta sont écrits d'après leur documentation mais **n'ont pas pu être testés ici** (pas d'accès réseau ni de compte). Testez d'abord en mode `sandbox` avec un vrai compte avant d'ouvrir au public.
- WhatsApp n'autorise l'envoi automatique d'un message à une cliente qui n'a jamais écrit au numéro que via des **modèles de message approuvés par Meta**. Il faudra créer ces modèles dans Meta Business pour les messages d'approbation. En attendant, la boîte d'envoi manuelle fonctionne toujours.
- Les prix des soins fournis sont des exemples : modifiez-les dans l'onglet « Soins et tarifs ».
- `DEPOSIT_PERCENT` permet de ne faire payer qu'un acompte (par exemple 30 %) au lieu du total.
- Les remboursements (annulation d'une réservation payée) se font depuis le compte du fournisseur de paiement.
- KKiaPay n'est pas branché ; `lib/payments.js` est fait pour ajouter un autre fournisseur facilement.

## Structure

```
server.js         API, règles de réservation, base SQLite
lib/payments.js   simulé + FedaPay
lib/whatsapp.js   WhatsApp Cloud API + boîte d'envoi
public/           site clients (index.html, app.js) et admin (admin.html, admin.js), style.css
test/scenario.js  test de bout en bout
```
