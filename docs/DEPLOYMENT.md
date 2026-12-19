# Déploiement OpenAgriMap

## Architecture recommandée

L'application ne peut pas être déployée comme un simple site statique, car le
frontend dépend de l'API, du proxy, des comptes et des uploads.

Pour une première mise en ligne, utiliser :

- un hébergeur managé capable d'exécuter le serveur Node ;
- PostgreSQL avec PostGIS pour les observations et les comptes ;
- un stockage objet persistant pour les photos ;
- HTTPS géré par la plateforme, des variables d'environnement et des sauvegardes.

Un serveur unique avec disque persistant peut convenir à un pilote, mais il
nécessite davantage de maintenance. Le stockage JSON local ne doit pas être la
seule copie des données de production.

## Configuration

| Variable | Usage |
|---|---|
| `NODE_ENV=production` | active les cookies `Secure` et le mode production |
| `PORT`, `HOST` | paramètres fournis par l'hébergeur pour son écoute |
| `DATA_FILE` | chemin persistant du store JSON pour un pilote |
| `DATA_DIR`, `UPLOADS_DIR` | emplacements persistants des données et photos |
| `TRUST_PROXY=true` | à activer uniquement derrière un proxy de confiance qui définit `X-Forwarded-For` |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | initialisation d'un administrateur au premier démarrage |
| `ADMIN_DISPLAY_NAME` | nom public optionnel de cet administrateur |

Ne jamais versionner de mot de passe ou de jeton réel. Les comptes publics sont
toujours des contributeurs ; l'administrateur est initialisé par configuration.

## Migration des données

Le schéma cible est [`server/schema.sql`](../server/schema.sql). Prévoir une
migration des observations, des comptes et des sessions, puis des sauvegardes
régulières. Les photos doivent être stockées hors du système de fichiers éphémère
d'un hébergeur sans volume persistant.

Les fichiers `data/`, `server/` et les autres fichiers non publics ne sont pas
servis par le serveur HTTP. Ne pas contourner cette règle avec un serveur
statique supplémentaire pointant à la racine du dépôt.

## Validation et mise en production

1. Exécuter `npm test` et vérifier les parcours de signalement, modération et upload.
2. Configurer les variables d'environnement et le stockage persistant.
3. Vérifier HTTPS, les cookies de session, les limites de débit et les logs.
4. Tester la restauration d'une sauvegarde.
5. Faire valider la conformité RGPD et l'usage RPG/ASP avant l'ouverture au public.
6. Déployer depuis la branche validée, puis superviser `/api/health` et les erreurs.

La CI exécute les tests sur Node 18, 20 et 22. Aucun déploiement public n'est
réalisé depuis le sandbox de développement.
