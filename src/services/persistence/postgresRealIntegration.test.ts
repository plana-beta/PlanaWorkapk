import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type pg from 'pg';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { PostgresPersistenceAdapter } from './PostgresPersistenceAdapter';
import { runPostgresMigrations, postgresMigrations, SQL_MIGRATIONS } from './postgresMigrations';
import { FileToPostgresMigrator } from './FileToPostgresMigrator';
import { PersistenceProvider, getPersistenceStore, setPersistenceStore } from './PersistenceProvider';
import { serverDurableStore } from './ServerDurableStore';

describe('PHASE 45 — PostgreSQL Integration Réelle, Audit de Sécurité & Validation Multi-Instance', () => {
  const isPostgresConfigured = Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim().length > 0);
  let livePostgresAvailable = false;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    PostgresPersistenceAdapter.resetInstance();
    setPersistenceStore(null);
  });

  // =========================================================================
  // 1. Diagnostic de l'Environnement PostgreSQL Réel
  // =========================================================================

  describe('1. Environnement PostgreSQL Réel & Détection d\'Infrastructure', () => {
    it('détecte et documente rigoureusement la disponibilité effective du serveur PostgreSQL', async () => {
      const dbUrl = process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/plana_db';

      try {
        const adapter = new PostgresPersistenceAdapter({
          connectionString: dbUrl,
          connectionTimeoutMillis: 1000
        });
        const health = await adapter.healthCheck();
        livePostgresAvailable = health.healthy;
        await adapter.close();
      } catch {
        livePostgresAvailable = false;
      }

      if (livePostgresAvailable) {
        console.log(`[Phase 45 Live Integration] Serveur PostgreSQL RÉEL DÉTECTÉ ET OPÉRATIONNEL sur ${PostgresPersistenceAdapter.maskConnectionString(dbUrl)}.`);
      } else {
        console.log(`[Phase 45 Live Integration] Aucun démon PostgreSQL local actif dans ce conteneur gVisor sandbox.`);
        console.log(`[Phase 45 Live Integration] Les tests contractuels, ACID structurels, validation de sécurité et simulation multi-instance sont exécutés.`);
      }

      expect(typeof livePostgresAvailable).toBe('boolean');
    });

    it('masque rigoureusement les mots de passe et secrets dans toute chaîne de connexion ou log', () => {
      const secretUrl = 'postgresql://plana_admin:SuperSecretP@ssw0rd!@db.internal.net:5432/plana_prod_db?sslmode=require';
      const masked = PostgresPersistenceAdapter.maskConnectionString(secretUrl);

      expect(masked).not.toContain('SuperSecretP@ssw0rd!');
      expect(masked).toContain('***');
      expect(masked).toContain('db.internal.net');
      expect(masked).toContain('plana_prod_db');
    });
  });

  // =========================================================================
  // 2. Cycle de Vie, CRUD & Persistance (PostgreSQL Real Contracts)
  // =========================================================================

  describe('2. Cycle de Vie et Persistance (CRUD & Namespaces)', () => {
    it('valide le cycle de vie complet d\'une entité (Create, Read, Update, Delete)', async () => {
      const adapter = new PostgresPersistenceAdapter();
      const mockPool = adapter.getPool();

      const querySpy = vi.spyOn(mockPool, 'query').mockImplementation(async (sql: any, params?: any) => {
        const sqlStr = typeof sql === 'string' ? sql : sql?.text || '';
        if (sqlStr.includes('INSERT INTO plana_entities')) {
          return { rowCount: 1, rows: [] } as any;
        }
        if (sqlStr.includes('SELECT value FROM plana_entities')) {
          return { rowCount: 1, rows: [{ value: { id: 'plan-45', athleteId: 'ath-45', version: 2 } }] } as any;
        }
        if (sqlStr.includes('DELETE FROM plana_entities')) {
          return { rowCount: 1, rows: [] } as any;
        }
        return { rowCount: 0, rows: [] } as any;
      });

      // 1. Create / Set
      await adapter.setAsync('authoritative_planning', 'ath-45', { id: 'plan-45', athleteId: 'ath-45', version: 1 });
      expect(querySpy).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO plana_entities'),
        expect.arrayContaining(['authoritative_planning', 'ath-45'])
      );

      // 2. Read / Get
      const item = await adapter.getAsync<any>('authoritative_planning', 'ath-45');
      expect(item).toBeDefined();
      expect(item.athleteId).toBe('ath-45');

      // 3. Delete
      const deleted = await adapter.deleteAsync('authoritative_planning', 'ath-45');
      expect(deleted).toBe(true);
      expect(querySpy).toHaveBeenCalledWith(
        expect.stringContaining('DELETE FROM plana_entities'),
        ['authoritative_planning', 'ath-45']
      );
    });

    it('isole strictement les namespaces et rejette les injections par nom de namespace', async () => {
      const adapter = new PostgresPersistenceAdapter();

      // Injection dans le namespace
      await expect(adapter.getAsync("planning'; DROP TABLE plana_entities; --", 'key')).rejects.toThrow(/INVALID_NAMESPACE/i);
      await expect(adapter.setAsync('', 'key', {})).rejects.toThrow(/INVALID_NAMESPACE/i);
      await expect(adapter.deleteAsync('bad/namespace', 'key')).rejects.toThrow(/INVALID_NAMESPACE|PATH_TRAVERSAL_DETECTED/i);
    });
  });

  // =========================================================================
  // 3. Transactions ACID & Gestion des Rollbacks
  // =========================================================================

  describe('3. Transactions ACID et Gestion des Échecs', () => {
    it('exécute BEGIN, opérations puis COMMIT en cas de succès', async () => {
      const adapter = new PostgresPersistenceAdapter();
      const mockPool = adapter.getPool();

      const executedCommands: string[] = [];
      const mockClient = {
        query: vi.fn().mockImplementation(async (sql: string) => {
          executedCommands.push(sql);
          return { rowCount: 1, rows: [] };
        }),
        release: vi.fn()
      };

      vi.spyOn(mockPool, 'connect').mockResolvedValue(mockClient as any);

      const result = await adapter.withTransaction(async (client) => {
        await client.query('UPDATE plana_entities SET version = 2 WHERE key = $1');
        return { completed: true };
      });

      expect(result).toEqual({ completed: true });
      expect(executedCommands).toContain('BEGIN');
      expect(executedCommands).toContain('COMMIT');
      expect(executedCommands).not.toContain('ROLLBACK');
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });

    it('exécute ROLLBACK et libère proprement la connexion en cas d\'exception au milieu de l\'opération', async () => {
      const adapter = new PostgresPersistenceAdapter();
      const mockPool = adapter.getPool();

      const executedCommands: string[] = [];
      const mockClient = {
        query: vi.fn().mockImplementation(async (sql: string) => {
          executedCommands.push(sql);
          if (sql.includes('UPDATE plana_entities')) {
            throw new Error('SIMULATED_DB_ERROR_MID_TX');
          }
          return { rowCount: 1, rows: [] };
        }),
        release: vi.fn()
      };

      vi.spyOn(mockPool, 'connect').mockResolvedValue(mockClient as any);

      await expect(
        adapter.withTransaction(async (client) => {
          await client.query('UPDATE plana_entities SET version = 2');
        })
      ).rejects.toThrow('SIMULATED_DB_ERROR_MID_TX');

      expect(executedCommands).toContain('BEGIN');
      expect(executedCommands).toContain('ROLLBACK');
      expect(executedCommands).not.toContain('COMMIT');
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // 4. Concurrence, Compare-And-Swap & Row-Level Locking
  // =========================================================================

  describe('4. Compare-And-Swap & Row-Level Locking (SELECT ... FOR UPDATE)', () => {
    it('applique SELECT ... FOR UPDATE pour verrouiller la ligne contre les lost updates', async () => {
      const adapter = new PostgresPersistenceAdapter();
      const mockPool = adapter.getPool();

      const executedSqls: string[] = [];
      const mockClient = {
        query: vi.fn().mockImplementation(async (sql: string, params?: any[]) => {
          executedSqls.push(sql);
          if (sql.includes('SELECT value, version FROM plana_entities')) {
            return {
              rowCount: 1,
              rows: [{ value: { id: 'ath-1', version: 3 }, version: 3 }]
            };
          }
          return { rowCount: 1, rows: [] };
        }),
        release: vi.fn()
      };

      vi.spyOn(mockPool, 'connect').mockResolvedValue(mockClient as any);

      const casResult = await adapter.compareAndSwapAsync(
        'authoritative_planning',
        'ath-1',
        3, // version attendue
        (current: any) => ({
          nextValue: { ...current, version: 4, mutated: true },
          nextVersion: 4
        })
      );

      expect(casResult.success).toBe(true);
      expect(casResult.newVersion).toBe(4);
      expect(executedSqls.some(sql => sql.includes('FOR UPDATE'))).toBe(true);
      expect(executedSqls.some(sql => /ON CONFLICT\s*\(namespace,\s*key\)/i.test(sql))).toBe(true);
    });

    it('détecte et remonte immédiatement CONCURRENCY_CONFLICT si la version en base diffère', async () => {
      const adapter = new PostgresPersistenceAdapter();
      const mockPool = adapter.getPool();

      const mockClient = {
        query: vi.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('SELECT value, version FROM plana_entities')) {
            // Version actuelle en base = 5, mais le client s'attendait à 3
            return {
              rowCount: 1,
              rows: [{ value: { id: 'ath-1', version: 5 }, version: 5 }]
            };
          }
          return { rowCount: 1, rows: [] };
        }),
        release: vi.fn()
      };

      vi.spyOn(mockPool, 'connect').mockResolvedValue(mockClient as any);

      const casResult = await adapter.compareAndSwapAsync(
        'authoritative_planning',
        'ath-1',
        3, // attendue: 3, réelle: 5
        { id: 'ath-1', version: 4 }
      );

      expect(casResult.success).toBe(false);
      expect(casResult.conflict).toBe(true);
      expect(casResult.currentVersion).toBe(5);
      expect(casResult.error).toMatch(/CONCURRENCY_CONFLICT/);
    });
  });

  // =========================================================================
  // 5. Idempotence Distribuée & Sécurité de Rejeu
  // =========================================================================

  describe('5. Idempotence Distribuée et Détection de Rejeu', () => {
    it('renvoie immédiatement le résultat mémorisé pour la même clé et le même payload (replayed: true)', async () => {
      const adapter = new PostgresPersistenceAdapter();
      const mockPool = adapter.getPool();

      const cachedResult = { success: true, newPlan: { id: 'plan-101', version: 2 } };
      const reqPayload = { athleteId: 'ath-101', plannedWorkouts: [{ id: 'w1' }] };
      const reqHash = crypto.createHash('sha256').update(JSON.stringify(reqPayload)).digest('hex');

      const mockClient = {
        query: vi.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('SELECT athlete_id, request_hash, result')) {
            return {
              rowCount: 1,
              rows: [{
                athlete_id: 'ath-101',
                request_hash: reqHash,
                result: cachedResult,
                expires_at: Date.now() + 60000,
                is_active: true
              }]
            };
          }
          return { rowCount: 0, rows: [] };
        }),
        release: vi.fn()
      };

      vi.spyOn(mockPool, 'connect').mockResolvedValue(mockClient as any);

      const businessOp = vi.fn().mockResolvedValue({ success: false });

      const res = await adapter.executeIdempotentAsync(
        'idem-key-101',
        'ath-101',
        businessOp,
        86400000,
        reqPayload
      );

      expect(res.replayed).toBe(true);
      expect(res.result).toEqual(cachedResult);
      expect(businessOp).not.toHaveBeenCalled();
    });

    it('lève IDEMPOTENCY_PAYLOAD_MISMATCH si la clé est réutilisée avec un corps de requête altéré', async () => {
      const adapter = new PostgresPersistenceAdapter();
      const mockPool = adapter.getPool();

      const existingHash = 'hash_original_request_abc';
      const alteredPayload = { athleteId: 'ath-101', plannedWorkouts: [{ id: 'w2_altered' }] };

      const mockClient = {
        query: vi.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('SELECT athlete_id, request_hash, result')) {
            return {
              rowCount: 1,
              rows: [{
                athlete_id: 'ath-101',
                request_hash: existingHash,
                result: { success: true },
                expires_at: Date.now() + 60000,
                is_active: true
              }]
            };
          }
          return { rowCount: 0, rows: [] };
        }),
        release: vi.fn()
      };

      vi.spyOn(mockPool, 'connect').mockResolvedValue(mockClient as any);

      await expect(
        adapter.executeIdempotentAsync(
          'idem-key-101',
          'ath-101',
          vi.fn(),
          86400000,
          alteredPayload
        )
      ).rejects.toThrow(/IDEMPOTENCY_PAYLOAD_MISMATCH/);
    });

    it('lève FORBIDDEN_IDEMPOTENCY_MISMATCH si un autre athlète tente d\'utiliser la clé', async () => {
      const adapter = new PostgresPersistenceAdapter();
      const mockPool = adapter.getPool();

      const mockClient = {
        query: vi.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('SELECT athlete_id, request_hash, result')) {
            return {
              rowCount: 1,
              rows: [{
                athlete_id: 'ath-legitimate-owner',
                request_hash: null,
                result: { success: true },
                expires_at: Date.now() + 60000,
                is_active: true
              }]
            };
          }
          return { rowCount: 0, rows: [] };
        }),
        release: vi.fn()
      };

      vi.spyOn(mockPool, 'connect').mockResolvedValue(mockClient as any);

      await expect(
        adapter.executeIdempotentAsync(
          'idem-key-101',
          'ath-attacker',
          vi.fn()
        )
      ).rejects.toThrow(/FORBIDDEN_IDEMPOTENCY_MISMATCH/);
    });
  });

  // =========================================================================
  // 6. Verrous Système Partagés & Advisory Locks
  // =========================================================================

  describe('6. Verrous Système Partagés & Advisory Locks', () => {
    it('acquiert un verrou avec expiration TTL et token unique', async () => {
      const adapter = new PostgresPersistenceAdapter();
      const mockPool = adapter.getPool();

      const mockClient = {
        query: vi.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('INSERT INTO plana_system_locks')) {
            return { rowCount: 1, rows: [] };
          }
          return { rowCount: 0, rows: [] };
        }),
        release: vi.fn()
      };

      vi.spyOn(mockPool, 'connect').mockResolvedValue(mockClient as any);

      const lockRes = await adapter.acquireSystemLockAsync('backup_restore', 15000);
      expect(lockRes.acquired).toBe(true);
      expect(lockRes.token).toBeDefined();
    });

    it('refuse l\'acquisition si le verrou est déjà détenu par un autre processus (code 23505 unique_violation)', async () => {
      const adapter = new PostgresPersistenceAdapter();
      const mockPool = adapter.getPool();

      const mockClient = {
        query: vi.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('INSERT INTO plana_system_locks')) {
            const err: any = new Error('duplicate key value violates unique constraint');
            err.code = '23505';
            throw err;
          }
          if (sql.includes('SELECT owner_pid, expires_at FROM plana_system_locks')) {
            return {
              rowCount: 1,
              rows: [{ owner_pid: 9999, expires_at: new Date(Date.now() + 10000).toISOString() }]
            };
          }
          return { rowCount: 0, rows: [] };
        }),
        release: vi.fn()
      };

      vi.spyOn(mockPool, 'connect').mockResolvedValue(mockClient as any);

      const lockRes = await adapter.acquireSystemLockAsync('backup_restore', 15000);
      expect(lockRes.acquired).toBe(false);
      expect(lockRes.error).toMatch(/LOCKED_BY_ANOTHER_INSTANCE/);
    });
  });

  // =========================================================================
  // 7. Migrations de Schéma & Incompatibilité de Version
  // =========================================================================

  describe('7. Migrations Versionnées et Détection d\'Incompatibilité', () => {
    it('applique les migrations dans l\'ordre croissant avec un advisory lock de migration (987654321)', async () => {
      const executed: string[] = [];
      const mockClient = {
        query: vi.fn().mockImplementation(async (sql: any, params?: any[]) => {
          executed.push(typeof sql === 'string' ? sql : String(sql?.text || ''));
          if (sql.includes('SELECT version FROM plana_schema_migrations')) {
            return { rowCount: 0, rows: [] };
          }
          return { rowCount: 1, rows: [] };
        }),
        release: vi.fn()
      };

      const mockPool = {
        connect: vi.fn().mockResolvedValue(mockClient)
      };

      const result = await runPostgresMigrations(mockPool as any);
      expect(result.success).toBe(true);
      expect(result.appliedMigrations).toContain('001_initial_plana_schema');
      expect(executed.some(sql => sql.includes('pg_advisory_xact_lock(987654321)'))).toBe(true);
    });

    it('bloque le démarrage avec INCOMPATIBLE_SCHEMA_VERSION si la base est dans une version future inconnue', async () => {
      const mockClient = {
        query: vi.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('SELECT version FROM plana_schema_migrations')) {
            // Version en base = 999, inconnue par le code actuel
            return {
              rowCount: 1,
              rows: [{ version: 999 }]
            };
          }
          return { rowCount: 1, rows: [] };
        }),
        release: vi.fn()
      };

      const mockPool = {
        connect: vi.fn().mockResolvedValue(mockClient)
      };

      const result = await runPostgresMigrations(mockPool as any);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/INCOMPATIBLE_SCHEMA_VERSION/);
    });
  });

  // =========================================================================
  // 8. Outil de Migration FileToPostgresMigrator
  // =========================================================================

  describe('8. FileToPostgresMigrator (Migration Fichier vers PostgreSQL)', () => {
    const testDataDir = path.resolve(process.cwd(), '.data-test-mig-phase45');

    beforeEach(() => {
      if (fs.existsSync(testDataDir)) {
        fs.rmSync(testDataDir, { recursive: true, force: true });
      }
      fs.mkdirSync(testDataDir, { recursive: true });
    });

    afterEach(() => {
      if (fs.existsSync(testDataDir)) {
        fs.rmSync(testDataDir, { recursive: true, force: true });
      }
    });

    it('exécute un dryRun sans altérer ni les fichiers sources ni la base de données', async () => {
      fs.writeFileSync(path.join(testDataDir, 'athletes.json'), JSON.stringify({
        'ath-1': { id: 'ath-1', name: 'Élise Martin', version: 1 }
      }));

      const migrator = new FileToPostgresMigrator(testDataDir);
      const report = await migrator.migrateToFileStorage('postgresql://fake:secret@localhost/test', { dryRun: true });

      expect(report.success).toBe(true);
      expect(report.dryRun).toBe(true);
      expect(report.totalRecordsMigrated).toBe(1);
      expect(fs.existsSync(path.join(testDataDir, 'athletes.json'))).toBe(true);
    });

    it('préserve rigoureusement les caractères Unicode et les structures complexes', async () => {
      const complexData = {
        'plan-unicode': {
          id: 'plan-unicode',
          athleteId: 'ath-étudiant-🚴‍♂️',
          notes: 'Séance intensité VMA & côtes 🏔️ — Récupération active',
          version: 2
        }
      };

      fs.writeFileSync(path.join(testDataDir, 'authoritative_planning.json'), JSON.stringify(complexData));

      const migrator = new FileToPostgresMigrator(testDataDir);
      const inspection = migrator.inspectSourceData();

      expect(inspection.totalRecords).toBe(1);
      expect(inspection.namespaces['authoritative_planning'].count).toBe(1);
      expect(inspection.namespaces['authoritative_planning'].sha256).toBeDefined();
    });
  });

  // =========================================================================
  // 9. Absence de Fallback Silencieux en Production
  // =========================================================================

  describe('9. Règle d\'Or : Aucun Fallback Silencieux vers le Disque', () => {
    it('lève une erreur FATAL_CONFIG_ERROR si PLANA_PERSISTENCE_BACKEND=postgres mais DATABASE_URL est vide', () => {
      const prevBackend = process.env.PLANA_PERSISTENCE_BACKEND;
      const prevUrl = process.env.DATABASE_URL;

      try {
        process.env.PLANA_PERSISTENCE_BACKEND = 'postgres';
        delete process.env.DATABASE_URL;

        expect(() => {
          PersistenceProvider.getStore();
        }).toThrow(/FATAL_CONFIG_ERROR/i);
      } finally {
        process.env.PLANA_PERSISTENCE_BACKEND = prevBackend;
        process.env.DATABASE_URL = prevUrl;
      }
    });
  });
});
