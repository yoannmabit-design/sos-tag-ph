# SOS Tag

Détails et procédures : `README.md`. Répondre en français ; l'interface reste en anglais.

## Règles critiques

- Lien des QR et des puces : `/s?code=CODE`, jamais `/s/CODE`. Une puce verrouillée ne se corrige plus.
- Ne jamais lancer `firebase deploy` seul : toujours `--only` et `--project sos-tag-ph`. Une erreur de projet remplacerait les règles Firestore d'un autre site.
- GitHub fait référence. Avant de déployer depuis un ordinateur, vérifier que le dossier est à jour.
- Ne jamais afficher le code d'activation dans la réponse publique de `scan` ni sur l'autocollant.
- `scan` et `reportLocation` sont publiques : n'y renvoyer que les champs publics du profil.
- Données d'urgence et de santé : demander avant de modifier `firestore.rules`, `scan` ou `deleteAccount`.
- Aucun secret dans le dépôt.

## Repères

- Pages : `s.html` (scan), `app.html` (propriétaire), `admin.html` (lots), `stock.html` (stock et représentants), `shop.html` (boutique).
- Fonctions : `functions/index.js` et `functions/stock.js`, région `asia-southeast1`.
- Après une modification de page, changer `CACHE` dans `public/sw.js`.
