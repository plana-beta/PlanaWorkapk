import type { Pool, PoolClient } from 'pg';

export interface SqlMigration {
  version: number;
  name: string;
  description: string;
  upSql?: string;
  up: (client: PoolClient) => Promise<void>;
}

export interface SqlMigrationResult {
  success: boolean;
  initialVersion: number;
  finalVersion: number;
  currentVersion?: number;
  appliedMigrations: string[];
  error?: string;
}

export const SQL_MIGRATIONS: SqlMigration[] = [
  {
    version: 1,
    name: '001_initial_plana_schema',
    description: 'Crée les tables fondamentales: plana_entities, plana_idempotency, plana_audit_trail, plana_system_locks et leurs index',
    upSql: `
      CREATE TABLE IF NOT EXISTS plana_entities (
        namespace VARCHAR(64) NOT NULL,
        key VARCHAR(255) NOT NULL,
        value JSONB NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (namespace, key)
      );
      CREATE TABLE IF NOT EXISTS plana_idempotency (
        idempotency_key VARCHAR(128) PRIMARY KEY,
        athlete_id VARCHAR(64) NOT NULL,
        request_hash VARCHAR(64),
        result JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS plana_audit_trail (
        id VARCHAR(128) PRIMARY KEY,
        athlete_id VARCHAR(64) NOT NULL,
        event_type VARCHAR(64) NOT NULL,
        timestamp TIMESTAMPTZ NOT NULL,
        entry JSONB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS plana_system_locks (
        lock_name VARCHAR(64) PRIMARY KEY,
        token VARCHAR(64) NOT NULL,
        owner_pid INTEGER,
        acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS plana_schema_migrations (
        version INTEGER PRIMARY KEY,
        name VARCHAR(128) NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `,
    up: async (client: PoolClient) => {
      // 1. Table des entités avec versionnage et namespace
      await client.query(`
        CREATE TABLE IF NOT EXISTS plana_entities (
          namespace VARCHAR(64) NOT NULL,
          key VARCHAR(255) NOT NULL,
          value JSONB NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (namespace, key)
        );
      `);

      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_plana_entities_ns ON plana_entities (namespace);
      `);

      // 2. Table d'idempotence avec détection de modification de corps de requête (request_hash)
      await client.query(`
        CREATE TABLE IF NOT EXISTS plana_idempotency (
          idempotency_key VARCHAR(128) PRIMARY KEY,
          athlete_id VARCHAR(64) NOT NULL,
          request_hash VARCHAR(64),
          result JSONB NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          expires_at TIMESTAMPTZ NOT NULL
        );
      `);

      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_plana_idemp_ath ON plana_idempotency (athlete_id);
      `);

      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_plana_idemp_exp ON plana_idempotency (expires_at);
      `);

      // 3. Table du journal d'audit immuable
      await client.query(`
        CREATE TABLE IF NOT EXISTS plana_audit_trail (
          id VARCHAR(128) PRIMARY KEY,
          athlete_id VARCHAR(64) NOT NULL,
          event_type VARCHAR(64) NOT NULL,
          timestamp TIMESTAMPTZ NOT NULL,
          entry JSONB NOT NULL
        );
      `);

      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_plana_audit_ath ON plana_audit_trail (athlete_id, timestamp DESC);
      `);

      // 4. Table des verrous système partagés
      await client.query(`
        CREATE TABLE IF NOT EXISTS plana_system_locks (
          lock_name VARCHAR(64) PRIMARY KEY,
          token VARCHAR(64) NOT NULL,
          owner_pid INTEGER,
          acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          expires_at TIMESTAMPTZ NOT NULL
        );
      `);
    }
  }
];

/**
 * Exécute les migrations PostgreSQL de manière ordonnée et atomique,
 * protégée par un verrou consultatif PostgreSQL (advisory lock)
 * pour éliminer les courses entre réplicas de serveurs au démarrage.
 */
export async function runPostgresMigrations(pool: Pool): Promise<SqlMigrationResult> {
  const client = await pool.connect();
  const appliedMigrations: string[] = [];
  let initialVersion = 0;
  let currentVersion = 0;

  try {
    // 1. Transaction de migration avec verrou consultatif transactionnel
    await client.query('BEGIN');

    // Identifiant d'advisory lock fixe pour les migrations de Plana
    await client.query('SELECT pg_advisory_xact_lock(987654321)');

    // 2. S'assurer de la présence de la table de suivi des migrations
    await client.query(`
      CREATE TABLE IF NOT EXISTS plana_schema_migrations (
        version INTEGER PRIMARY KEY,
        name VARCHAR(128) NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // 3. Lire les migrations déjà appliquées
    const res = await client.query(`SELECT version FROM plana_schema_migrations ORDER BY version ASC`);
    const appliedVersions = new Set<number>(res.rows.map(r => r.version));
    
    if (res.rows.length > 0) {
      initialVersion = Math.max(...res.rows.map(r => r.version));
      currentVersion = initialVersion;
      
      const maxKnownVersion = Math.max(...SQL_MIGRATIONS.map(m => m.version), 0);
      if (initialVersion > maxKnownVersion) {
        throw new Error(
          `INCOMPATIBLE_SCHEMA_VERSION: La base de données est en version v${initialVersion}, mais ce binaire supporte au maximum la version v${maxKnownVersion}. Veuillez mettre à jour l'application.`
        );
      }
    }

    // 4. Appliquer les migrations manquantes dans l'ordre croissant
    const sorted = [...SQL_MIGRATIONS].sort((a, b) => a.version - b.version);

    for (const migration of sorted) {
      if (!appliedVersions.has(migration.version)) {
        await migration.up(client);
        await client.query(
          `INSERT INTO plana_schema_migrations (version, name, applied_at) VALUES ($1, $2, NOW())`,
          [migration.version, migration.name]
        );
        appliedMigrations.push(migration.name);
        currentVersion = migration.version;
      }
    }

    await client.query('COMMIT');

    return {
      success: true,
      initialVersion,
      finalVersion: currentVersion,
      currentVersion,
      appliedMigrations
    };
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    return {
      success: false,
      initialVersion,
      finalVersion: currentVersion,
      currentVersion,
      appliedMigrations,
      error: `POSTGRES_MIGRATION_FAILED: ${err.message}`
    };
  } finally {
    client.release();
  }
}

export const postgresMigrations = {
  runMigrations: async (poolOrUrl: Pool | any): Promise<SqlMigrationResult> => {
    let pool: Pool;
    let shouldEnd = false;
    if (typeof poolOrUrl === 'string') {
      const pgModule = await import('pg');
      const PoolClass = (pgModule as any).default?.Pool || (pgModule as any).Pool;
      pool = new PoolClass({ connectionString: poolOrUrl });
      shouldEnd = true;
    } else {
      pool = poolOrUrl;
    }
    try {
      return await runPostgresMigrations(pool);
    } finally {
      if (shouldEnd) {
        await pool.end().catch(() => {});
      }
    }
  },
  getAllMigrations: () => SQL_MIGRATIONS,
  getAppliedVersions: async (pool: Pool): Promise<number[]> => {
    const client = await pool.connect();
    try {
      const res = await client.query('SELECT version FROM plana_schema_migrations ORDER BY version ASC');
      return res.rows.map((r: any) => r.version);
    } finally {
      client.release();
    }
  }
};

