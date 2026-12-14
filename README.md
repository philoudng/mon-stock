# Vault Philou

Site personnel de suivi : trésorerie (comptes et espèces), abonnements, achats / ventes / cartes obtenues par jeu (Pokémon, One Piece, Lorcana, Riftbound, Babaticket, Divers), cotes Cardmarket, objectifs financiers, bilan mensuel et annuel.

- Adresse : https://stock.philoudng.fr
- Les données sont enregistrées **dans le navigateur de l'appareil** (aucune donnée dans ce dépôt). Copie en ligne facultative avec un compte Supabase (voir plus bas), et « Sauvegarder mes données » en bas de page pour un fichier de sauvegarde.
- Fichiers : `src/index.html` (tout le site, code lisible : c'est lui qu'on modifie), `index.html` (version allégée servie en ligne, fabriquée par `npm run build` avec `tools/build.mjs`), `sw.js` (hors connexion), `manifest.webmanifest` + `icons/` (installation sur l'écran d'accueil), `CNAME` (domaine).

## Listes de cartes (`data/`)

Fichiers générés pour le scan, sans aucune donnée personnelle :
- `data/pokemon.json` — cartes Pokémon (noms français) tirées de [TCGdex](https://github.com/tcgdex/cards-database) (MIT), reliées à [pokemon-tcg-data](https://github.com/PokemonTCG/pokemon-tcg-data) (MIT) pour les liens de prix. Images : TCGdex / pokemontcg.io.
- `data/onepiece.json` — cartes One Piece tirées de [Punk Records](https://github.com/buhbbl/punk-records), elles-mêmes issues du site officiel. Images : onepiece-cardgame.com.

Les cartes et illustrations restent la propriété de leurs ayants droit (The Pokémon Company / Nintendo / Creatures / GAME FREAK ; Eiichiro Oda / Shueisha, Toei Animation, Bandai).

## Compte en ligne (Supabase, facultatif)

- `supabase/schema.sql` : table `stock_entries` (une ligne par mouvement) et règles de sécurité : chaque compte ne lit et ne modifie que ses propres lignes. À coller une fois dans Supabase → SQL Editor → Run.
- Le site garde tout dans l'appareil (fonctionne hors connexion) et synchronise : envoi des lignes modifiées, puis récupération de ce qui a changé ailleurs (heure du serveur). Une suppression est envoyée comme une ligne « supprimée ».
- Seules l'adresse du projet et la clé **publique** (publishable / anon) vont dans le site. La clé secrète (service_role / sb_secret) ne doit jamais y être.

## Bot Discord (facultatif)

- `supabase/functions/discord/index.ts` : Edge Function Supabase qui reçoit les commandes Discord (`/tresorerie`, `/mois`, `/carte`, `/objectifs`, `/reglage`), vérifie la signature Ed25519 de Discord et calcule les chiffres comme le site à partir de `stock_entries`.
- Réglages dans la table `bot_config` (lue seulement côté serveur) ; jeton du bot dans le secret `DISCORD_BOT_TOKEN`. Un seul serveur autorisé (celui du premier `/reglage`), bot privé.

## Import Whatnot (facultatif)

L'onglet Whatnot peut récupérer tes lives terminés grâce à l'API vendeur de Whatnot (bêta), via la fonction Supabase `supabase/functions/whatnot`.

1. Sur Whatnot, crée un token d'accès personnel en lecture seule (shows + rapports), dans le tableau de bord développeur.
2. Dans Supabase → Edge Functions → Secrets, ajoute `WHATNOT_TOKEN` avec ce token. Il reste côté serveur.
3. Déploie la fonction `whatnot` avec « Verify JWT » désactivé : elle vérifie elle-même ta session et n'accepte que le propriétaire (`owner_user_id` dans `bot_config`).
4. Sur le site, connecté à ton compte : onglet Whatnot → « Importer ».

Pour chaque live : ventes, frais (ventes − gains estimés), durée, pic de spectateurs, commandes, acheteurs et giveaways. Le coût d'achat, les abonnés et les notes ne sont jamais écrasés.

## Ventes Stripe (facultatif)

Les paiements reçus par lien de paiement Stripe deviennent des ventes dans Vault Philou, via la fonction `supabase/functions/stripe` (webhook).

1. Stripe → clés API → clé restreinte avec la lecture des Checkout Sessions et des Products → secret Supabase `STRIPE_API_KEY`.
2. Déploie la fonction `stripe` avec « Verify JWT » désactivé.
3. Stripe → webhooks → nouvelle destination `https://xeptwyjpeidmfxqvbpay.supabase.co/functions/v1/stripe`, événements `checkout.session.completed` et `checkout.session.async_payment_succeeded` → secret de signature (`whsec_…`) dans le secret Supabase `STRIPE_WEBHOOK_SECRET`.
4. Sur chaque produit Stripe, ajoute les métadonnées `jeu` (pokemon, onepiece, lorcana, riftbound, babaticket, divers), et si tu veux `categorie` et `cout` (prix d'achat unitaire).

Chaque article payé crée une vente (plateforme « Stripe ») dans le registre du jeu, une seule fois même si Stripe renvoie l'événement.
