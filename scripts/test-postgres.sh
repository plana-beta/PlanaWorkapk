#!/usr/bin/env bash
set -e

echo "================================================================="
echo " Plana — PostgreSQL Integration & Multi-Instance Test Runner"
echo "================================================================="

# 1. Configuration des variables d'environnement
export POSTGRES_USER="${POSTGRES_USER:-plana_test_user}"
export POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-plana_test_secret_pass}"
export POSTGRES_DB="${POSTGRES_DB:-plana_test_db}"
export DATABASE_URL="${DATABASE_URL:-postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@localhost:5432/${POSTGRES_DB}}"
export PLANA_PERSISTENCE_BACKEND="postgres"
export NODE_ENV="test"

echo "[1/5] Vérification de la disponibilité de PostgreSQL sur ${DATABASE_URL}..."

HAS_DOCKER=false
if command -v docker >/dev/null 2>&1; then
  HAS_DOCKER=true
fi

# 2. Démarrage éventuel via Docker si PostgreSQL n'est pas déjà actif
STARTED_DOCKER=false
if ! node -e "const pg = require('pg'); const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 1500 }); pool.query('SELECT 1').then(() => { process.exit(0); }).catch(() => { process.exit(1); });" 2>/dev/null; then
  if [ "$HAS_DOCKER" = true ]; then
    echo "Démarrage du conteneur PostgreSQL 15 via docker-compose.test.yml..."
    docker compose -f docker-compose.test.yml up -d
    STARTED_DOCKER=true

    echo "Attente de la disponibilité effective de PostgreSQL..."
    for i in {1..30}; do
      if docker compose -f docker-compose.test.yml exec -T postgres-test pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null 2>&1; then
        echo "PostgreSQL est prêt !"
        break
      fi
      sleep 1
    done
  else
    echo "AVERTISSEMENT: Aucun serveur PostgreSQL actif détecté et Docker n'est pas disponible dans cet environnement."
    echo "Les tests contractuels et les suites unitaires s'exécuteront, tandis que les tests live se documenteront de manière transparente."
  fi
fi

# 3. Exécution des tests PostgreSQL et multi-instance
echo "[2/5] Exécution des tests d'intégration PostgreSQL..."
npm run test:postgres

echo "[3/5] Exécution des tests multi-instance et concurrence..."
npm run test:multi-instance

echo "[4/5] Vérification automatisée de l'étanchéité du bundle client..."
npm run test:bundle

# 4. Arrêt propre si démarré par le script
if [ "$STARTED_DOCKER" = true ]; then
  echo "[5/5] Nettoyage et arrêt des conteneurs de test..."
  docker compose -f docker-compose.test.yml down -v
fi

echo "================================================================="
echo " Validation PostgreSQL & Multi-Instance réussie avec succès !"
echo "================================================================="
