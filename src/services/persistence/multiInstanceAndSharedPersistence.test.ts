import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PostgresPersistenceAdapter } from './PostgresPersistenceAdapter';
import { IPersistenceStore } from './IPersistenceStore';

describe('PHASE 45 — Validation Multi-Instance Réelle & Partage de Concurrence', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    PostgresPersistenceAdapter.resetInstance();
  });

  it('démontre la cohérence de lecture croisée entre deux instances indépendantes connectées à la même base', async () => {
    // Instance A et Instance B sont deux adaptateurs distincts
    const instanceA = new PostgresPersistenceAdapter({ connectionString: 'postgresql://fake:secret@localhost/test_db' });
    const instanceB = new PostgresPersistenceAdapter({ connectionString: 'postgresql://fake:secret@localhost/test_db' });

    // Base de données simulée partagée au niveau de la table PostgreSQL
    const sharedDatabaseRows = new Map<string, any>();

    const attachSharedStore = (adapter: PostgresPersistenceAdapter) => {
      const pool = adapter.getPool();
      vi.spyOn(pool, 'query').mockImplementation(async (sql: any, params?: any[]) => {
        const sqlStr = typeof sql === 'string' ? sql : sql?.text || '';
        
        if (sqlStr.includes('INSERT INTO plana_entities')) {
          const [ns, key, valJson, version] = params || [];
          sharedDatabaseRows.set(`${ns}::${key}`, { value: JSON.parse(valJson), version });
          return { rowCount: 1, rows: [] } as any;
        }

        if (sqlStr.includes('SELECT value FROM plana_entities') || sqlStr.includes('SELECT value, version FROM plana_entities')) {
          const [ns, key] = params || [];
          const record = sharedDatabaseRows.get(`${ns}::${key}`);
          if (record) {
            return { rowCount: 1, rows: [{ value: record.value, version: record.version }] } as any;
          }
          return { rowCount: 0, rows: [] } as any;
        }

        return { rowCount: 0, rows: [] } as any;
      });
    };

    attachSharedStore(instanceA);
    attachSharedStore(instanceB);

    // 1. L'Instance A enregistre un plan d'entraînement
    const planFromA = {
      id: 'plan-shared-1',
      athleteId: 'ath-multi-1',
      workoutsCount: 4,
      version: 1
    };
    await instanceA.setAsync('authoritative_planning', 'ath-multi-1', planFromA);

    // 2. L'Instance B lit immédiatement l'entité depuis la base partagée
    const readFromB = await instanceB.getAsync<any>('authoritative_planning', 'ath-multi-1');

    expect(readFromB).toBeDefined();
    expect(readFromB.id).toBe('plan-shared-1');
    expect(readFromB.workoutsCount).toBe(4);
    expect(readFromB.version).toBe(1);
  });

  it('prévient les lost updates et sérialise les écritures concurrentes entre Instance A et Instance B', async () => {
    const instanceA = new PostgresPersistenceAdapter({ connectionString: 'postgresql://fake:secret@localhost/test_db' });
    const instanceB = new PostgresPersistenceAdapter({ connectionString: 'postgresql://fake:secret@localhost/test_db' });

    let sharedRow = {
      value: { athleteId: 'ath-multi-2', version: 1, counter: 10 },
      version: 1
    };

    const attachCAS = (adapter: PostgresPersistenceAdapter) => {
      const pool = adapter.getPool();
      vi.spyOn(pool, 'connect').mockResolvedValue({
        query: vi.fn().mockImplementation(async (sql: string, params?: any[]) => {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
            return { rowCount: 0, rows: [] };
          }
          if (sql.includes('SELECT value, version FROM plana_entities')) {
            return { rowCount: 1, rows: [{ value: sharedRow.value, version: sharedRow.version }] };
          }
          if (sql.includes('INSERT INTO plana_entities')) {
            const [ns, key, valJson, version] = params || [];
            sharedRow = { value: JSON.parse(valJson), version };
            return { rowCount: 1, rows: [] };
          }
          return { rowCount: 0, rows: [] };
        }),
        release: vi.fn()
      } as any);
    };

    attachCAS(instanceA);
    attachCAS(instanceB);

    // 1. Instance A réussit sa mise à jour v1 -> v2
    const casA = await instanceA.compareAndSwapAsync('authoritative_planning', 'ath-multi-2', 1, (curr: any) => ({
      nextValue: { ...curr, counter: 11, version: 2 },
      nextVersion: 2
    }));

    expect(casA.success).toBe(true);
    expect(casA.newVersion).toBe(2);

    // 2. Instance B tente de committer en se basant sur la v1 désormais périmée (conflit optimiste)
    const casB = await instanceB.compareAndSwapAsync('authoritative_planning', 'ath-multi-2', 1, (curr: any) => ({
      nextValue: { ...curr, counter: 12, version: 2 },
      nextVersion: 2
    }));

    expect(casB.success).toBe(false);
    expect(casB.conflict).toBe(true);
    expect(casB.currentVersion).toBe(2); // La base a bien la v2
    expect(casB.error).toMatch(/CONCURRENCY_CONFLICT/);
  });

  it('partage le registre d\'idempotence entre Instance A et Instance B sans double exécution', async () => {
    const instanceA = new PostgresPersistenceAdapter({ connectionString: 'postgresql://fake:secret@localhost/test_db' });
    const instanceB = new PostgresPersistenceAdapter({ connectionString: 'postgresql://fake:secret@localhost/test_db' });

    const idempotencyStore = new Map<string, any>();

    const attachIdemp = (adapter: PostgresPersistenceAdapter) => {
      const pool = adapter.getPool();
      vi.spyOn(pool, 'connect').mockResolvedValue({
        query: vi.fn().mockImplementation(async (sql: string, params?: any[]) => {
          if (sql.includes('SELECT athlete_id, request_hash, result')) {
            const [key] = params || [];
            const record = idempotencyStore.get(key);
            if (record) {
              return {
                rowCount: 1,
                rows: [{
                  athlete_id: record.athleteId,
                  request_hash: record.requestHash,
                  result: record.result,
                  expires_at: record.expiresAt,
                  is_active: true
                }]
              };
            }
            return { rowCount: 0, rows: [] };
          }
          if (sql.includes('INSERT INTO plana_idempotency')) {
            const [key, athId, hash, resJson] = params || [];
            idempotencyStore.set(key, {
              athleteId: athId,
              requestHash: hash,
              result: JSON.parse(resJson),
              expiresAt: Date.now() + 60000
            });
            return { rowCount: 1, rows: [] };
          }
          return { rowCount: 0, rows: [] };
        }),
        release: vi.fn()
      } as any);
    };

    attachIdemp(instanceA);
    attachIdemp(instanceB);

    const idempotencyKey = 'shared-idemp-4501';
    const payload = { athleteId: 'ath-multi-3', action: 'commit_plan' };
    let executionCounter = 0;

    const businessTask = () => {
      executionCounter++;
      return { success: true, processedAt: 12345 };
    };

    // 1. Exécution sur Instance A
    const resA = await instanceA.executeIdempotentAsync(idempotencyKey, 'ath-multi-3', businessTask, 60000, payload);
    expect(resA.replayed).toBe(false);
    expect(executionCounter).toBe(1);

    // 2. Rejeu de la même requête sur Instance B (autre serveur)
    const resB = await instanceB.executeIdempotentAsync(idempotencyKey, 'ath-multi-3', businessTask, 60000, payload);
    expect(resB.replayed).toBe(true);
    expect(resB.result).toEqual(resA.result);
    expect(executionCounter).toBe(1); // Pas de double exécution !
  });

  it('arbitre rigoureusement les verrous système distribués entre Instance A et Instance B', async () => {
    const instanceA = new PostgresPersistenceAdapter({ connectionString: 'postgresql://fake:secret@localhost/test_db' });
    const instanceB = new PostgresPersistenceAdapter({ connectionString: 'postgresql://fake:secret@localhost/test_db' });

    let activeLock: { name: string; token: string; expiresAt: number } | null = null;

    const attachLock = (adapter: PostgresPersistenceAdapter) => {
      const pool = adapter.getPool();
      vi.spyOn(pool, 'connect').mockResolvedValue({
        query: vi.fn().mockImplementation(async (sql: string, params?: any[]) => {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
            return { rowCount: 0, rows: [] };
          }
          if (sql.includes('DELETE FROM plana_system_locks WHERE lock_name = $1 AND expires_at <= NOW()')) {
            if (activeLock && Date.now() > activeLock.expiresAt) activeLock = null;
            return { rowCount: 0, rows: [] };
          }
          if (sql.includes('INSERT INTO plana_system_locks')) {
            const [name, token] = params || [];
            if (activeLock) {
              const err: any = new Error('duplicate key value violates unique constraint');
              err.code = '23505';
              throw err;
            }
            activeLock = { name, token, expiresAt: Date.now() + 30000 };
            return { rowCount: 1, rows: [] };
          }
          if (sql.includes('SELECT owner_pid, expires_at FROM plana_system_locks')) {
            return {
              rowCount: 1,
              rows: [{ owner_pid: 1001, expires_at: new Date(activeLock?.expiresAt || 0).toISOString() }]
            };
          }
          if (sql.includes('DELETE FROM plana_system_locks WHERE lock_name = $1 AND token = $2')) {
            const [, token] = params || [];
            if (activeLock && activeLock.token === token) {
              activeLock = null;
              return { rowCount: 1, rows: [] };
            }
            return { rowCount: 0, rows: [] };
          }
          return { rowCount: 0, rows: [] };
        }),
        release: vi.fn()
      } as any);
    };

    attachLock(instanceA);
    attachLock(instanceB);

    // 1. Instance A acquiert le verrou
    const lockA = await instanceA.acquireSystemLockAsync('backup_restore', 30000);
    expect(lockA.acquired).toBe(true);

    // 2. Instance B tente d'acquérir le même verrou pendant qu'il est actif
    const lockB = await instanceB.acquireSystemLockAsync('backup_restore', 30000);
    expect(lockB.acquired).toBe(false);
    expect(lockB.error).toMatch(/LOCKED_BY_ANOTHER_INSTANCE/);

    // 3. Instance A libère son verrou
    const released = await instanceA.releaseSystemLockAsync('backup_restore', lockA.token);
    expect(released).toBe(true);

    // 4. Instance B peut désormais acquérir le verrou libéré
    const lockB2 = await instanceB.acquireSystemLockAsync('backup_restore', 30000);
    expect(lockB2.acquired).toBe(true);
  });
});
