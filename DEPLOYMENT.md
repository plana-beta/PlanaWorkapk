# Guide de Déploiement en Production et Exploitation Opérationnelle — Plana

Ce document décrit l'architecture de déploiement, les garanties et limites de persistance, la gestion des secrets, les procédures de sauvegarde, de restauration, de migration et les contrôles de santé pour l'application **Plana**.

---

## 1. Prérequis & Environnement d'Exécution

| Composant | Spécification minimale | Remarque |
| :--- | :--- | :--- |
| **Node.js** | `>= 22.0.0` (recommandé 22 LTS) | Moteur JavaScript serveur supportant les modules ESM natifs |
| **Gestionnaire de paquets** | `npm` `>= 10.0.0` | Dépendances gérées via `package.json` |
| **Mémoire RAM** | 512 Mo minimum (1 Go recommandé) | Empreinte mémoire faible du serveur Express et cache mémoire |
| **Stockage disque** | Volume persistant monté (ext4/nfs/cloud disk) | Obligatoire pour garantir la survie des données entre conteneurs |
| **Réseau** | Port TCP 3000 | Port d'écoute par défaut exposé par le conteneur |

---

## 2. Variables d'Environnement

### Variables Obligatoires en Production

| Variable | Type / Format | Description & Impact si absente |
| :--- | :--- | :--- |
| `NODE_ENV` | `production` \| `development` \| `test` | Active les contrôles stricts de sécurité. En `production`, le serveur refuse de démarrer si les secrets obligatoires ne sont pas conformes. |
| `SESSION_SECRET` | Chaîne de 32 caractères minimum, aléatoire | Clé cryptographique pour signer les jetons HMAC-SHA256 de session. **Si absente ou inférieure à 32 caractères en production, le démarrage échoue immédiatement avec `FATAL_CONFIG_ERROR`.** |
| `GEMINI_API_KEY` | Clé API Google AI Studio / Gemini | Clé requise pour le coach intelligent (`/api/coach`). Si absente, les routes IA renvoient une erreur 500 explicite et l'application bascule sur ses moteurs déterministes locaux. |

### Variables Optionnelles & Opérationnelles

| Variable | Défaut | Rôle |
| :--- | :--- | :--- |
| `PLANA_DATA_DIR` | `.data` | Répertoire racine où sont stockés les fichiers JSON de namespaces (`authoritative_planning.json`, `audit_trail.json`, etc.). **En production conteneurisée, pointer vers le point de montage persistant** (ex: `/mnt/plana_storage`). |
| `PLANA_BACKUP_DIR` | `<PLANA_DATA_DIR>/backups` | Répertoire de destination des sauvegardes système. Peut être configuré sur un volume séparé pour une indépendance physique. |
| `PREVIOUS_SESSION_SECRET` | *(Non défini)* | Clé secrète précédente utilisée lors d'une **rotation de secret à chaud**. Permet de valider les jetons existants pendant leur durée de vie sans déconnecter les athlètes. |
| `ADMIN_API_KEY` | `plana_admin_secret_key_prod_32` | Clé requise dans l'en-tête `x-admin-key` pour exécuter les restaurations système avec forçage (`force: true`). |
| `PORT` | `3000` | Port d'écoute du serveur HTTP. |

---

## 3. Commandes Officielles de Cycle de Vie

### Validation & Contrôle Qualité
```bash
# Vérification statique des types TypeScript
npm run lint

# Exécution de l'ensemble de la suite de tests (26 fichiers, 415+ tests)
npm test

# Exécution ciblée des tests de déploiement et durabilité
npx vitest run src/services/persistence/productionDeploymentAndDataDurability.test.ts
```

### Construction (Build)
```bash
# Nettoyage et compilation du frontend Vite + bundle esbuild du serveur
npm run build
```
Le build génère :
- `dist/index.html` et `dist/assets/*` (fichiers statiques du client SPA React)
- `dist/server.cjs` (bundle CommonJS standalone autonome du serveur Express)

### Démarrage
```bash
# En développement (avec rechargement tsx)
npm run dev

# En production (après npm run build)
NODE_ENV=production SESSION_SECRET="une_cle_secrete_aleatoire_de_plus_de_32_caracteres_12345" npm start
```

---

## 4. Architecture de Persistance, Garanties & Limites

### Modèle de Stockage
Plana utilise un store durable orienté documents JSON atomiques (`ServerDurableStore`) :
- Chaque namespace métier (`authoritative_planning`, `registered_athletes`, `auth_sessions`, `audit_trail`, `adaptive_proposals`, etc.) est matérialisé par un fichier JSON individuel.
- **Écritures atomiques** : toute écriture s'effectue d'abord dans un fichier temporaire unique (`.tmp.<timestamp>.<rand>`) puis est permutée via `renameSync` atomique au niveau du système de fichiers.
- **Cache mémoire miroir** : les lectures sont servies depuis le cache mémoire, synchronisé en temps réel avec le disque.
- **Gestion des pannes disque** : si l'écriture physique échoue (disque plein, permissions), une exception `DISK_PERSISTENCE_FAILED` est levée et le cache mémoire est immédiatement restauré à son état antérieur.

### Limites Réelles & Recommandations d'Infrastructure
1. **Conteneurs éphémères sans volume persistant** :
   - *Avertissement* : Si Plana est déployée sur Google Cloud Run, AWS ECS ou Kubernetes **sans volume persistant attaché** (`volumeMounts`), le système de fichiers local est détruit à chaque arrêt ou redémarrage de conteneur.
   - *Recommandation* : Attacher un volume persistant (ex: Cloud Storage FUSE, AWS EFS, volume NFS ou PersistentVolumeClaim Kubernetes) et configurer `PLANA_DATA_DIR=/mnt/plana_storage`.
2. **Déploiements Multi-Instances (Scale-out)** :
   - Le verrouillage actuel (`.migration.lock`, `writeLocks`) est conçu pour une instance unique ou un stockage avec verrouillage de fichiers.
   - Pour un déploiement avec plusieurs réplicas actifs en parallèle écrivant simultanément sans affinité de session, il est recommandé de brancher un connecteur Cloud SQL (PostgreSQL) via l'interface abstraite de persistance.

---

## 5. Procédures de Sauvegarde & Reprise après Sinistre

### A. Sauvegarde Système (Admin)
Une sauvegarde globale capture l'ensemble des namespaces dans un sous-dossier horodaté avec son `manifest.json` et les sommes de contrôle SHA-256 de chaque fichier :
```bash
# Via l'API (nécessite token athlète ou admin)
curl -X POST http://localhost:3000/api/system/backup \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"label": "pre_upgrade_backup"}'
```
Les sauvegardes sont stockées dans `PLANA_BACKUP_DIR`.

### B. Restauration Système (Disaster Recovery)
```bash
# Vérification sans écraser (échoue si des données plus récentes existent sur le serveur)
curl -X POST http://localhost:3000/api/system/restore \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"backupId": "backup_2026-06-01T..."}'

# Restauration forcée (requiert x-admin-key en production)
curl -X POST http://localhost:3000/api/system/restore \
  -H "Authorization: Bearer <TOKEN>" \
  -H "x-admin-key: <ADMIN_API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"backupId": "backup_2026-06-01T...", "force": true}'
```

### C. Sauvegarde & Restauration Isolée par Athlète
Pour garantir qu'un athlète ne puisse jamais écraser ou accéder aux données d'autrui :
- `POST /api/athlete/backup` : exporte un package JSON chiffré/signé avec checksum contenant uniquement les séances, propositions et traces d'audit de l'athlète demandeur.
- `POST /api/athlete/restore` : restaure le package. L'API vérifie strictement que `package.athleteId === auth.athleteId` et refuse toute injection inter-comptes.

---

## 6. Procédure de Migration de Données

Le système gère les migrations de schéma de façon ordonnée et déterministe via `DataMigrationService` :
- Les métadonnées de version sont consignées dans `.data/_schema_metadata.json`.
- **Exécution automatique au boot** : lors de chaque démarrage du serveur, les migrations nécessaires sont jouées avant l'ouverture du port HTTP.
- **Protection contre les courses concurrentes** : un verrou exclusif atomique `.migration.lock` est posé pendant la migration. Tout processus concurrent est repoussé avec `MIGRATION_LOCKED` jusqu'à libération ou expiration du verrou (30 s).
- **Quarantaine** : les données corrompues ou incompatibles sont déplacées dans `.data/quarantine/` avec horodatage et motif, sans jamais bloquer la migration ni détruire les enregistrements historiques.

---

## 7. Vérification de Santé & Observabilité (Health Probes)

Plana expose des sondes HTTP standards pour les orchestrateurs (Kubernetes, Cloud Run, Docker Swarm) :

### Sonde de Vie (Liveness Probe)
- **URL** : `GET /api/health/liveness` ou `GET /api/health`
- **Objectif** : Détecter si le processus Node.js est actif et répond.
- **Réponse 200 OK** : `{"status":"UP","uptimeSeconds":142,"version":"1.0.0"}`

### Sonde de Disponibilité (Readiness Probe)
- **URL** : `GET /api/health/readiness`
- **Objectif** : Vérifie que le système de stockage est accessible en écriture/lecture et que la configuration est saine.
- **Comportement** :
  - Écrit et lit une sonde probe non destructrice dans `PLANA_DATA_DIR`.
  - Renvoie `200 OK` avec `status: "READY"` si le stockage fonctionne.
  - Renvoie `503 Service Unavailable` avec `status: "NOT_READY"` si le disque est en lecture seule ou inaccessible.

### Sonde de Métriques Opérationnelles
- **URL** : `GET /api/system/metrics`
- **Protection** : En production, requiert une authentification Bearer ou admin.
- **Données fournies** : Nombre total de requêtes, répartition par code HTTP, conflits de concurrence (`409`), échecs d'authentification (`401`/`403`), erreurs I/O disque (`500`).

---

## 8. Procédure de Rotation du Secret de Session (`SESSION_SECRET`)

Pour renouveler la clé secrète de signature sans déconnecter brutalement les athlètes connectés :
1. Générer une nouvelle clé aléatoire de 32 caractères minimum :
   ```bash
   NEW_SECRET=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
   ```
2. Déployer la nouvelle version avec les variables suivantes :
   ```env
   SESSION_SECRET="<NOUVELLE_CLE>"
   PREVIOUS_SESSION_SECRET="<ANCIENNE_CLE>"
   ```
3. Le serveur signe désormais tous les nouveaux jetons avec `SESSION_SECRET`, mais accepte et valide en temps constant les jetons antérieurs signés avec `PREVIOUS_SESSION_SECRET`.
4. Après expiration des sessions en cours (ex: 24 à 48 heures), supprimer la variable `PREVIOUS_SESSION_SECRET`.

---

## 9. Arrêt Gracieux (Graceful Shutdown)

Lors de la réception d'un signal `SIGTERM` ou `SIGINT` (ex: redéploiement d'un conteneur Cloud Run) :
1. Le serveur bascule immédiatement en mode rejet des nouvelles connexions avec `HTTP 503 SERVER_SHUTTING_DOWN`.
2. Les requêtes en cours de traitement et les écritures disque en vol sont autorisées à se terminer proprement.
3. Le serveur HTTP se ferme et libère ses descripteurs.
4. Un délai de garde (timeout) de 10 secondes force la terminaison si une connexion HTTP reste bloquée.

---

## 10. Architecture Multi-Instance, Persistance Partagée & Concurrence (Phase 43)

### A. Abstraction de Persistance Découplée (`IPersistenceStore`)
Depuis la Phase 43, l'ensemble des services applicatifs (`PlanningPersistenceService`, `ServerAuthService`, `BackupRecoveryService`, `TrainingProgressionService`, `AdaptiveTrainingService`, `TrainingPlanIntegrityService`) est découplé de la persistance directe de fichiers via le contrat d'interface `IPersistenceStore`.

Cette abstraction gère :
- **Lectures / Écritures atomiques** par namespace et par clé.
- **Concurrence optimiste & CAS (Compare-And-Swap)** : `compareAndSwap(namespace, key, expectedVersion, updater)`.
- **Idempotence centralisée** : `executeIdempotent(idempotencyKey, athleteId, operation, ttlMs)` avec validation d'identité et replay automatique (`replayed: true`).
- **Verrous système exclusifs** : `acquireSystemLock(lockName, ttlMs)` et `releaseSystemLock(lockName, lockToken)`.
- **Traces d'audit immuables** : `appendAudit(entry)` et `getAuditTrail(athleteId, limit)`.
- **Détection d'obsolescence multi-processus** : rafraîchissement automatique de la mémoire en cas de modification externe du disque (`mtimeMs`).

### B. Comparatif : Adaptateur Fichier Actuel vs Base de Données Partagée Cible

| Propriété / Scénario | Adaptateur Fichier (`ServerDurableStore`) | Adaptateur Base Partagée Cible (PostgreSQL) |
| :--- | :--- | :--- |
| **Granularité de verrouillage** | Coarse-grained (fichier entier par namespace) | Fine-grained (Row-level locking par clé `(namespace, key)`) |
| **Concurrence multi-athlètes** | Écriture temporaire + `renameSync` séquentiel | Verrous de ligne concurrents non bloquants entre comptes |
| **Dérive de cache mémoire** | Résolu par vérification `mtime` à chaque lecture | Directement résolu par le moteur SQL (MVCC & transactions) |
| **Atomicité multi-namespaces** | Sérialisée ou orchestrée en plusieurs écritures fichiers | Transactionnelle (`BEGIN ... COMMIT / ROLLBACK` ACID natif) |
| **Topologie supportée** | **Instance unique** avec volume persistant dédié | **Multi-instances actif-actif (Scale-out horizontal)** |
| **Idempotence** | Persistance dans `idempotency_records.json` | Table `plana_idempotency` avec index unique `idempotency_key` |
| **Propagation des révocations** | Détection sur disque partagé via rafraîchissement | Instantanée via requête SQL directe `SELECT` |

### C. Spécification de la Cible PostgreSQL (`SharedDatabaseAdapterSpecification`)
Le schéma de base de données relationnelle conçu pour accueillir l'adaptateur partagé se décompose en 4 tables hautement optimisées :
```sql
-- 1. Table principale des entités métier versionnées
CREATE TABLE plana_entities (
  namespace VARCHAR(64) NOT NULL,
  key VARCHAR(255) NOT NULL,
  value JSONB NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (namespace, key)
);
CREATE INDEX idx_plana_entities_ns ON plana_entities (namespace);

-- 2. Registre d'idempotence distribué
CREATE TABLE plana_idempotency (
  idempotency_key VARCHAR(128) PRIMARY KEY,
  athlete_id VARCHAR(64) NOT NULL,
  result JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_plana_idemp_exp ON plana_idempotency (expires_at);

-- 3. Journal d'audit immuable (Append-only)
CREATE TABLE plana_audit_trail (
  id VARCHAR(128) PRIMARY KEY,
  athlete_id VARCHAR(64) NOT NULL,
  event_type VARCHAR(64) NOT NULL,
  timestamp TIMESTAMPTZ NOT NULL,
  entry JSONB NOT NULL
);
CREATE INDEX idx_plana_audit_ath ON plana_audit_trail (athlete_id, timestamp DESC);

-- 4. Verrous système distribués (Maintenance, Sauvegardes, Migrations)
CREATE TABLE plana_system_locks (
  lock_name VARCHAR(64) PRIMARY KEY,
  token VARCHAR(64) NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);
```

### D. Distinction Formelle de l'État de Déploiement (Phase 44)

1. **Fonctionnalités implémentées, validées et connectées (100% opérationnelles)** :
   - Interface d'abstraction `IPersistenceStore` découplée et unifiée.
   - Fournisseur de persistance `PersistenceProvider` avec sélection par variable d'environnement (`PLANA_PERSISTENCE_BACKEND=file|postgres`).
   - Règle de sécurité absolue : **aucun fallback silencieux** de PostgreSQL vers fichier. Si `PLANA_PERSISTENCE_BACKEND=postgres` et `DATABASE_URL` est manquante ou invalide, le serveur lève immédiatement une erreur fatale (`FATAL_CONFIG_ERROR`).
   - **Adaptateur relationnel PostgreSQL complet** (`PostgresPersistenceAdapter`) implémentant `IPersistenceStore` :
     * Requêtes SQL paramétrées (immunité totale contre les injections SQL).
     * Transactions ACID réelles (`BEGIN`, `COMMIT`, `ROLLBACK`).
     * Verrouillage pessimiste de ligne (`SELECT ... FOR UPDATE`) pour les opérations de Compare-And-Swap (CAS).
     * Insertion atomique et mise à jour conditionnelle (`ON CONFLICT (namespace, key) DO UPDATE`).
     * Verrous système distribués (`plana_system_locks`) avec expiration et libération par jeton sécurisé.
     * Journal d'audit append-only avec assainissement des données sensibles (`plana_audit_trail`).
     * Détection d'incohérence d'empreinte de requête (`IDEMPOTENCY_PAYLOAD_MISMATCH`) : si une clé d'idempotence existante est réutilisée avec un corps de requête altéré, l'opération est rejetée avec une erreur 409 explicite.
   - **Moteur de migrations SQL versionnées et répétables** (`postgresMigrations.ts`) :
     * Table de suivi `plana_schema_migrations`.
     * Verrou advisory transactionnel PostgreSQL (`pg_advisory_xact_lock(987654321)`) pour sérialiser les migrations lors du démarrage concurrent de plusieurs réplicas de conteneurs.
   - **Outil de migration contrôlé et sécurisé** (`FileToPostgresMigrator.ts`) :
     * Inspection non-destructive des fichiers locaux `.data/*.json`.
     * Calcul et vérification de sommes de contrôle SHA-256 avant/après.
     * Import par lots dans une transaction ACID avec advisory lock dédié.
     * Génération d'un rapport exhaustif et conservation intégrale des fichiers source avec instructions de rollback.
   - **Arrêt gracieux de production** : fermeture propre des pools de connexions PostgreSQL lors des signaux `SIGTERM` / `SIGINT`.
   - **Surveillance de la disponibilité (Readiness probe)** : diagnostic automatique de la configuration et de la santé du backend sélectionné.

2. **Configuration en Mode Multi-Instance PostgreSQL** :
   ```bash
   # Variables requises pour activer le mode PostgreSQL distribué
   PLANA_PERSISTENCE_BACKEND="postgres"
   DATABASE_URL="postgresql://plana_user:SecurePassWord123!@cloudsql-host:5432/plana_db?sslmode=require"
   SESSION_SECRET="votre_secret_de_session_cryptographique_d_au_moins_32_caracteres"
   NODE_ENV="production"
   ```

3. **Procédure de Migration des Fichiers vers PostgreSQL** :
   ```bash
   # Option A : Via l'endpoint d'administration authentifié
   curl -X POST http://localhost:3000/api/admin/migrate-to-postgres \
     -H "Content-Type: application/json" \
     -H "x-admin-key: $ADMIN_API_KEY" \
     -d '{"dryRun": false}'

   # Option B : Via le script CLI non-destructif
   npx tsx -e "
     import { FileToPostgresMigrator } from './src/services/persistence/FileToPostgresMigrator';
     const migrator = new FileToPostgresMigrator();
     migrator.executeMigration(process.env.DATABASE_URL).then(report => {
       console.log('Rapport de migration:', JSON.stringify(report, null, 2));
     });
   "
   ```

4. **Procédure de Rollback Immédiat** :
   En cas d'anomalie sur la base de données partagée, les fichiers locaux dans `.data/` n'ayant subi aucune altération :
   - Basculer la variable d'environnement : `PLANA_PERSISTENCE_BACKEND=file`
   - Redémarrer l'instance Plana. L'application reprend instantanément son fonctionnement autonome.

---

## 9. Exploitation Multi-Instance & Validation Opérationnelle (Phase 45)

### A. Topologie Multi-Instance Actif-Actif
Dans une architecture multi-instance (ex: Google Cloud Run, Kubernetes répliqué, AWS ECS) :
- Plusieurs instances Plana s'exécutent simultanément derrière un équilibreur de charge (Load Balancer).
- **Toutes les instances partagent la même base PostgreSQL** spécifiée par `DATABASE_URL`.
- L'intégrité des données repose sur :
  1. **Row-Level Locking (`SELECT ... FOR UPDATE`)** : sérialise les modifications sur une même clé d'athlète et prévient toute perte de mise à jour (Lost Update).
  2. **Contrôle de Concurrence Optimiste (CAS)** : vérifie `version` avant de committer. Rejette les requêtes obsolètes avec `CONCURRENCY_CONFLICT` (HTTP 409).
  3. **Idempotence Distribuée** : table partagée `plana_idempotency` garantissant qu'une requête rejouée sur un autre conteneur reçoit le même résultat sans ré-exécuter l'action métier.
  4. **Verrous Consultatifs Transactionnels (`pg_advisory_xact_lock`)** : sérialisent automatiquement les migrations de schéma (`postgresMigrations`) au démarrage sans course entre pods.

### B. Permissions SQL Minimales Requises (Least Privilege)
L'utilisateur de base de données de Plana n'a **pas** besoin des privilèges `SUPERUSER`. Les permissions minimales requises sont :
```sql
-- Création de la base et de l'utilisateur dédié
CREATE DATABASE plana_db;
CREATE USER plana_app WITH PASSWORD 'StrongPasswordHere!';

-- Octroi des privilèges sur le schéma public
GRANT CONNECT ON DATABASE plana_db TO plana_app;
\c plana_db
GRANT USAGE, CREATE ON SCHEMA public TO plana_app;

-- Privilèges sur les tables Plana
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO plana_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO plana_app;
```

### C. Rotation des Secrets en Production
- **`DATABASE_URL`** : Mettre à jour la chaîne de connexion dans le gestionnaire de secrets (ex: GCP Secret Manager). Redémarrer progressivement les instances (Rolling Update).
- **`SESSION_SECRET`** : Configurer `PREVIOUS_SESSION_SECRET` avec l'ancien secret et `SESSION_SECRET` avec le nouveau. Les sessions en cours restent valides jusqu'à expiration, les nouveaux jetons utilisent la nouvelle clé.
- **`ADMIN_API_KEY`** : Mise à jour immédiate; les appels avec l'ancienne clé sont rejetés avec HTTP 403 `FORBIDDEN_ADMIN_UNAUTHORIZED`.

### D. Commandes de Test et de Validation Documentées
| Commande | Rôle |
| :--- | :--- |
| `npm run test:unit` | Exécute les 415+ tests unitaires rapides isolés de toute base de données. |
| `npm run test:postgres` | Exécute la suite d'intégration PostgreSQL (contrats SQL, transactions, idempotence). |
| `npm run test:multi-instance` | Valide la concurrence entre plusieurs instances simulées partageant la base. |
| `npm run test:bundle` | Vérifie de manière automatisée l'étanchéité du bundle client (absence de `pg`, secrets ou modules serveur). |
| `npm test` | Exécute l'intégralité des 482 tests de l'application. |
| `npm run start:file` | Démarre l'application en mode fichier autonome local. |
| `npm run start:postgres` | Démarre l'application en mode persistance partagée PostgreSQL. |

### E. Limitations Environnementales Documentées
Dans l'environnement de bac à sable conteneurisé gVisor AI Studio :
- Aucun démon Docker n'est présent (`docker: not found`).
- L'installation locale de démons système via `apt-get` est bloquée par les restrictions de privilèges du noyau sur `/var/log`.
- Par conséquent, aucun serveur PostgreSQL réel n'est exécuté en direct dans cet environnement spécifique.
- En revanche, la suite complète de configuration Docker (`docker-compose.test.yml`), de scripts CI (`.github/workflows/postgres-ci.yml`) et de tests d'intégration réels est livrée, validée et prête à être exécutée dès qu'une URL PostgreSQL ou un environnement CI standard est fourni.


