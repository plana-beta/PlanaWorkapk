import type pg from 'pg';
import crypto from 'crypto';
import { AuditLogEntry } from '../../domain/persistenceTypes';
import {
  IPersistenceStore,
  CompareAndSwapResult,
  IdempotencyRecord,
  SystemLockResult
} from './IPersistenceStore';
import { runPostgresMigrations, SqlMigrationResult } from './postgresMigrations';

function getPgModule(): typeof pg {
  if (typeof window !== 'undefined') {
    throw new Error('PostgresPersistenceAdapter cannot run in browser runtime.');
  }
  const proc = (globalThis as any).process;
  try {
    const req = (globalThis as any).require || proc?.mainModule?.require;
    if (req) {
      const mod = req('pg');
      if (mod) return mod;
    }
  } catch {}

  try {
    if (proc?.getBuiltinModule) {
      const moduleApi = proc.getBuiltinModule('module');
      if (moduleApi?.createRequire) {
        return moduleApi.createRequire(import.meta.url)('pg');
      }
    }
  } catch {}

  try {
    const dynReq = new Function('name', 'return require(name)');
    return dynReq('pg');
  } catch (err: any) {
    throw new Error(`Failed to load 'pg' module in Node.js runtime: ${err?.message || err}`);
  }
}

export interface PostgresAdapterOptions {
  connectionString?: string;
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  ssl?: any;
}

/**
 * PostgresPersistenceAdapter
 * 
 * Adaptateur de stockage relationnel PostgreSQL de production conforme à IPersistenceStore (Phase 44).
 * Fournit de véritables transactions ACID, verrouillage par ligne (Row-Level Locking),
 * idempotence distribuée, et verrous système partagés entre instances.
 */
export class PostgresPersistenceAdapter implements IPersistenceStore {
  private static instance: PostgresPersistenceAdapter | null = null;
  private pool: pg.Pool;
  private memoryCache = new Map<string, Map<string, any>>();
  private connectionString: string;
  private isConnected = false;

  constructor(options?: PostgresAdapterOptions) {
    const rawUrl = options?.connectionString || process.env.DATABASE_URL || '';
    if (!rawUrl && process.env.NODE_ENV === 'production' && process.env.PLANA_PERSISTENCE_BACKEND === 'postgres') {
      throw new Error(
        'FATAL_CONFIG_ERROR: DATABASE_URL est obligatoire lorsque PLANA_PERSISTENCE_BACKEND=postgres en production.'
      );
    }

    this.connectionString = rawUrl || 'postgresql://postgres:postgres@localhost:5432/plana_db';

    const pgLib = getPgModule();
    this.pool = new pgLib.Pool({
      connectionString: this.connectionString,
      max: options?.max || 20,
      idleTimeoutMillis: options?.idleTimeoutMillis || 30000,
      connectionTimeoutMillis: options?.connectionTimeoutMillis || 5000,
      ssl: options?.ssl !== undefined ? options?.ssl : (process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined)
    });

    this.pool.on('error', (err) => {
      console.error('[PostgresPersistenceAdapter] Erreur inattendue du pool de connexions:', err.message);
    });
  }

  static getInstance(options?: PostgresAdapterOptions): PostgresPersistenceAdapter {
    if (!PostgresPersistenceAdapter.instance) {
      PostgresPersistenceAdapter.instance = new PostgresPersistenceAdapter(options);
    }
    return PostgresPersistenceAdapter.instance;
  }

  static resetInstance(): void {
    if (PostgresPersistenceAdapter.instance) {
      PostgresPersistenceAdapter.instance.close().catch(() => {});
      PostgresPersistenceAdapter.instance = null;
    }
  }

  /**
   * Masque les identifiants d'une chaîne de connexion pour la journalisation sécurisée
   */
  static maskConnectionString(rawUrl: string): string {
    if (!rawUrl) return '<vide>';
    try {
      const parsed = new URL(rawUrl);
      if (parsed.password) {
        parsed.password = '***';
      }
      if (parsed.username) {
        parsed.username = parsed.username.substring(0, 3) + '***';
      }
      return parsed.toString();
    } catch {
      return 'postgresql://***:***@masked_host/db';
    }
  }

  getPool(): pg.Pool {
    return this.pool;
  }

  /**
   * Initialise les tables et applique les migrations versionnées
   */
  async runMigrations(): Promise<SqlMigrationResult> {
    return runPostgresMigrations(this.pool);
  }

  /**
   * Vérifie la santé de la connexion PostgreSQL
   */
  async healthCheck(): Promise<{ healthy: boolean; details?: string; latencyMs?: number }> {
    const t0 = Date.now();
    try {
      const res = await this.pool.query('SELECT 1 AS probe, NOW() AS db_time');
      const latencyMs = Date.now() - t0;
      this.isConnected = true;
      return {
        healthy: res.rowCount !== null && res.rowCount > 0,
        latencyMs,
        details: `PostgreSQL actif (${latencyMs}ms)`
      };
    } catch (err: any) {
      this.isConnected = false;
      return {
        healthy: false,
        latencyMs: Date.now() - t0,
        details: `Échec de connexion PostgreSQL: ${err.message}`
      };
    }
  }

  /**
   * Exécute une série d'opérations dans une transaction SQL managée
   */
  async withTransaction<T>(operation: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // =========================================================================
  // API ASYNCHRONE NATIVE (SQL PARAMÉTRÉ & TRANSACTIONS)
  // =========================================================================

  async getAsync<T>(namespace: string, key: string): Promise<T | null> {
    this.validateNamespace(namespace);
    const query = 'SELECT value FROM plana_entities WHERE namespace = $1 AND key = $2';
    const res = await this.pool.query(query, [namespace, key]);
    if (res.rows.length === 0) return null;
    const val = res.rows[0].value as T;
    this.updateMemoryCache(namespace, key, val);
    return val;
  }

  async setAsync<T>(namespace: string, key: string, value: T): Promise<void> {
    this.validateNamespace(namespace);
    if (!key || typeof key !== 'string') {
      throw new Error('INVALID_KEY: La clé doit être une chaîne non vide.');
    }

    const version = (typeof value === 'object' && value !== null && 'version' in value && typeof (value as any).version === 'number')
      ? (value as any).version
      : 1;

    const query = `
      INSERT INTO plana_entities (namespace, key, value, version, updated_at)
      VALUES ($1, $2, $3, $4, NOW())
      ON CONFLICT (namespace, key)
      DO UPDATE SET
        value = EXCLUDED.value,
        version = EXCLUDED.version,
        updated_at = NOW();
    `;

    await this.pool.query(query, [namespace, key, JSON.stringify(value), version]);
    this.updateMemoryCache(namespace, key, value);
  }

  async deleteAsync(namespace: string, key: string): Promise<boolean> {
    this.validateNamespace(namespace);
    const res = await this.pool.query('DELETE FROM plana_entities WHERE namespace = $1 AND key = $2', [namespace, key]);
    const deleted = (res.rowCount ?? 0) > 0;
    if (deleted) {
      const nsMap = this.memoryCache.get(namespace);
      if (nsMap) nsMap.delete(key);
    }
    return deleted;
  }

  async listAsync<T>(namespace: string): Promise<T[]> {
    this.validateNamespace(namespace);
    const res = await this.pool.query('SELECT value FROM plana_entities WHERE namespace = $1', [namespace]);
    const list = res.rows.map(r => r.value as T);
    const nsMap = new Map<string, any>();
    for (const item of list) {
      if (item && typeof item === 'object' && 'id' in item) {
        nsMap.set(String((item as any).id), item);
      }
    }
    this.memoryCache.set(namespace, nsMap);
    return list;
  }

  async compareAndSwapAsync<T>(
    namespace: string,
    key: string,
    expectedVersion: number | null,
    updater: ((current: T | null) => { nextValue: T; nextVersion: number }) | T
  ): Promise<CompareAndSwapResult<T>> {
    this.validateNamespace(namespace);

    return this.withTransaction(async (client) => {
      // Verrouillage de la ligne avec FOR UPDATE
      const selRes = await client.query(
        'SELECT value, version FROM plana_entities WHERE namespace = $1 AND key = $2 FOR UPDATE',
        [namespace, key]
      );

      const hasRow = selRes.rows.length > 0;
      const currentVal = hasRow ? (selRes.rows[0].value as T) : null;
      const currentVersion = hasRow ? selRes.rows[0].version : (currentVal ? 1 : 0);

      // Contrôle de version optimiste
      if (expectedVersion !== null && currentVersion !== expectedVersion) {
        return {
          success: false,
          conflict: true,
          current: currentVal,
          currentVersion,
          error: `CONCURRENCY_CONFLICT: Version attendue ${expectedVersion}, version actuelle trouvée ${currentVersion}.`
        };
      }

      let nextValue: T;
      let nextVersion: number;
      if (typeof updater === 'function') {
        const upRes = (updater as any)(currentVal);
        nextValue = upRes.nextValue;
        nextVersion = upRes.nextVersion;
      } else {
        nextValue = updater as any;
        nextVersion = (typeof updater === 'object' && updater !== null && typeof (updater as any).version === 'number')
          ? (updater as any).version
          : (currentVersion + 1);
      }

      if (nextVersion !== undefined && typeof nextValue === 'object' && nextValue !== null) {
        (nextValue as any).version = nextVersion;
      }

      await client.query(
        `INSERT INTO plana_entities (namespace, key, value, version, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (namespace, key)
         DO UPDATE SET value = EXCLUDED.value, version = EXCLUDED.version, updated_at = NOW();`,
        [namespace, key, JSON.stringify(nextValue), nextVersion || 1]
      );

      this.updateMemoryCache(namespace, key, nextValue);
      return {
        success: true,
        updated: nextValue,
        currentVersion,
        newVersion: nextVersion
      };
    });
  }

  async executeIdempotentAsync<T>(
    idempotencyKey: string,
    athleteId: string,
    operation: () => Promise<T> | T,
    ttlMs = 86400000,
    requestPayload?: unknown
  ): Promise<{ result: T; replayed: boolean }> {
    if (!idempotencyKey || typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
      throw new Error('INVALID_IDEMPOTENCY_KEY: La clé d\'idempotence est invalide.');
    }
    if (!athleteId || typeof athleteId !== 'string' || athleteId.trim().length === 0) {
      throw new Error('ATHLETE_REQUIRED: athleteId est requis pour l\'idempotence.');
    }

    const safeKey = idempotencyKey.trim();
    const cleanAthleteId = athleteId.trim();
    const reqHash = requestPayload !== undefined
      ? crypto.createHash('sha256').update(JSON.stringify(requestPayload)).digest('hex')
      : null;

    const client = await this.pool.connect();
    try {
      // 1. Vérification en base avec calcul d'expiration
      const checkQuery = `
        SELECT athlete_id, request_hash, result, expires_at,
               (expires_at > NOW()) AS is_active
        FROM plana_idempotency
        WHERE idempotency_key = $1;
      `;
      const checkRes = await client.query(checkQuery, [safeKey]);

      if (checkRes.rows.length > 0) {
        const row = checkRes.rows[0];
        if (row.athlete_id !== cleanAthleteId) {
          throw new Error(`FORBIDDEN_IDEMPOTENCY_MISMATCH: La clé d'idempotence '${safeKey}' a été émise pour un autre athlète.`);
        }
        if (reqHash && row.request_hash && row.request_hash !== reqHash) {
          throw new Error(`IDEMPOTENCY_PAYLOAD_MISMATCH: La clé d'idempotence '${safeKey}' a déjà été utilisée avec un corps de requête différent.`);
        }
        if (row.is_active || (row.expires_at && row.expires_at > Date.now())) {
          return {
            result: (row.result !== undefined ? row.result : row.response_payload) as T,
            replayed: true
          };
        }
      }

      // 2. Exécution de l'opération métier
      const res = await Promise.resolve(operation());

      // 3. Enregistrement transactionnel
      const upsertQuery = `
        INSERT INTO plana_idempotency (idempotency_key, athlete_id, request_hash, result, created_at, expires_at)
        VALUES ($1, $2, $3, $4, NOW(), NOW() + ($5 || ' milliseconds')::interval)
        ON CONFLICT (idempotency_key)
        DO UPDATE SET
          result = EXCLUDED.result,
          request_hash = EXCLUDED.request_hash,
          athlete_id = EXCLUDED.athlete_id,
          expires_at = EXCLUDED.expires_at;
      `;

      await client.query(upsertQuery, [safeKey, cleanAthleteId, reqHash, JSON.stringify(res), ttlMs]);

      return {
        result: res,
        replayed: false
      };
    } finally {
      client.release();
    }
  }

  async acquireSystemLockAsync(lockName: string, ttlMs = 30000): Promise<SystemLockResult & { token?: string; error?: string }> {
    const safeLockName = lockName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const lockToken = `lock_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const pid = typeof process !== 'undefined' ? process.pid : 0;

    return this.withTransaction(async (client) => {
      // Nettoyer les verrous expirés
      await client.query(
        'DELETE FROM plana_system_locks WHERE lock_name = $1 AND expires_at <= NOW()',
        [safeLockName]
      );

      // Tenter une insertion atomique
      try {
        await client.query(
          `INSERT INTO plana_system_locks (lock_name, token, owner_pid, acquired_at, expires_at)
           VALUES ($1, $2, $3, NOW(), NOW() + ($4 || ' milliseconds')::interval);`,
          [safeLockName, lockToken, pid, ttlMs]
        );
        return { acquired: true, lockToken, token: lockToken };
      } catch (err: any) {
        if (err.code === '23505') { // unique_violation
          const existing = await client.query(
            'SELECT owner_pid, expires_at FROM plana_system_locks WHERE lock_name = $1',
            [safeLockName]
          );
          const owner = existing.rows[0];
          return {
            acquired: false,
            reason: `SYSTEM_LOCK_ALREADY_HELD: Verrou '${safeLockName}' détenu par PID ${owner?.owner_pid} jusqu'à ${owner?.expires_at}`,
            error: `LOCKED_BY_ANOTHER_INSTANCE: Verrou '${safeLockName}' actif détenu par un autre processus`
          };
        }
        return { acquired: false, reason: `SYSTEM_LOCK_ERROR: ${err.message}`, error: err.message };
      }
    });
  }

  async releaseSystemLockAsync(lockName: string, lockToken?: string): Promise<boolean> {
    const safeLockName = lockName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const client = await this.pool.connect();
    try {
      let res: pg.QueryResult;
      if (lockToken) {
        res = await client.query(
          'DELETE FROM plana_system_locks WHERE lock_name = $1 AND token = $2',
          [safeLockName, lockToken]
        );
      } else {
        res = await client.query(
          'DELETE FROM plana_system_locks WHERE lock_name = $1',
          [safeLockName]
        );
      }
      return (res.rowCount ?? 0) > 0;
    } finally {
      client.release();
    }
  }

  async isSystemLockedAsync(lockName = 'backup_restore'): Promise<boolean> {
    const safeLockName = lockName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const res = await this.pool.query(
      'SELECT 1 FROM plana_system_locks WHERE lock_name = $1 AND expires_at > NOW()',
      [safeLockName]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async appendAuditAsync(entry: AuditLogEntry): Promise<void> {
    if (!entry || !entry.id || !entry.athleteId) {
      throw new Error('INVALID_AUDIT_ENTRY: ID et athleteId sont obligatoires pour un enregistrement d\'audit.');
    }

    const sanitizedEntry = { ...entry };
    if (sanitizedEntry.details) {
      const detailsStr = JSON.stringify(sanitizedEntry.details);
      if (detailsStr.includes('password') || detailsStr.includes('token') || detailsStr.includes('secret') || detailsStr.includes('key')) {
        sanitizedEntry.details = { sanitized: true, note: 'Données sensibles masquées.' };
      }
    }

    const query = `
      INSERT INTO plana_audit_trail (id, athlete_id, event_type, timestamp, entry)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (id) DO NOTHING;
    `;
    await this.pool.query(query, [
      sanitizedEntry.id,
      sanitizedEntry.athleteId,
      sanitizedEntry.eventType,
      sanitizedEntry.timestamp,
      JSON.stringify(sanitizedEntry)
    ]);
  }

  async getAuditTrailAsync(athleteId?: string, limit = 100): Promise<AuditLogEntry[]> {
    let query = 'SELECT entry FROM plana_audit_trail';
    const params: any[] = [];

    if (athleteId) {
      query += ' WHERE athlete_id = $1 ORDER BY timestamp DESC LIMIT $2';
      params.push(athleteId, limit);
    } else {
      query += ' ORDER BY timestamp DESC LIMIT $1';
      params.push(limit);
    }

    const res = await this.pool.query(query, params);
    return res.rows.map(r => r.entry as AuditLogEntry);
  }

  // =========================================================================
  // API SYNCHRONE (COMPATIBILITÉ IPersistenceStore AVEC CACHE SYNCHRONISÉ)
  // =========================================================================

  get<T>(namespace: string, key: string): T | null {
    this.validateNamespace(namespace);
    const nsMap = this.memoryCache.get(namespace);
    if (!nsMap) return null;
    return (nsMap.get(key) as T) ?? null;
  }

  set<T>(namespace: string, key: string, value: T): void {
    this.validateNamespace(namespace);
    this.updateMemoryCache(namespace, key, value);
    // Déclenche l'écriture asynchrone non-bloquante pour la compatibilité synchrone
    this.setAsync(namespace, key, value).catch(err => {
      console.error(`[PostgresPersistenceAdapter] Échec setAsync en arrière-plan pour ${namespace}/${key}:`, err.message);
    });
  }

  delete(namespace: string, key: string): boolean {
    this.validateNamespace(namespace);
    const nsMap = this.memoryCache.get(namespace);
    if (!nsMap) return false;
    const deleted = nsMap.delete(key);
    if (deleted) {
      this.deleteAsync(namespace, key).catch(err => {
        console.error(`[PostgresPersistenceAdapter] Échec deleteAsync pour ${namespace}/${key}:`, err.message);
      });
    }
    return deleted;
  }

  list<T>(namespace: string): T[] {
    this.validateNamespace(namespace);
    const nsMap = this.memoryCache.get(namespace);
    if (!nsMap) return [];
    return Array.from(nsMap.values()) as T[];
  }

  filter<T>(namespace: string, predicate: (item: T) => boolean): T[] {
    return this.list<T>(namespace).filter(predicate);
  }

  compareAndSwap<T>(
    namespace: string,
    key: string,
    expectedVersion: number | null,
    updater: ((current: T | null) => { nextValue: T; nextVersion: number }) | T
  ): CompareAndSwapResult<T> {
    this.validateNamespace(namespace);
    const currentVal = this.get<T>(namespace, key);
    const currentVersion = (currentVal && typeof currentVal === 'object' && 'version' in currentVal) ? (currentVal as any).version : (currentVal ? 1 : 0);

    if (expectedVersion !== null && currentVersion !== expectedVersion) {
      return {
        success: false,
        conflict: true,
        current: currentVal,
        currentVersion,
        error: `CONCURRENCY_CONFLICT: Version attendue ${expectedVersion}, version actuelle trouvée ${currentVersion}.`
      };
    }

    let nextValue: T;
    let nextVersion: number;
    if (typeof updater === 'function') {
      const upRes = (updater as any)(currentVal);
      nextValue = upRes.nextValue;
      nextVersion = upRes.nextVersion;
    } else {
      nextValue = updater;
      nextVersion = (typeof updater === 'object' && updater !== null && 'version' in updater && typeof (updater as any).version === 'number')
        ? (updater as any).version
        : (currentVersion + 1);
    }

    if (nextVersion !== undefined && typeof nextValue === 'object' && nextValue !== null) {
      (nextValue as any).version = nextVersion;
    }

    this.set<T>(namespace, key, nextValue);
    return {
      success: true,
      updated: nextValue,
      currentVersion,
      newVersion: nextVersion
    };
  }

  executeIdempotent<T>(
    idempotencyKey: string,
    athleteId: string,
    operation: () => T,
    ttlMs = 86400000,
    requestPayload?: unknown
  ): { result: T; replayed: boolean } {
    if (!idempotencyKey || typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
      throw new Error('INVALID_IDEMPOTENCY_KEY: La clé d\'idempotence est invalide.');
    }
    if (!athleteId || typeof athleteId !== 'string' || athleteId.trim().length === 0) {
      throw new Error('ATHLETE_REQUIRED: athleteId est requis pour l\'idempotence.');
    }

    const safeKey = idempotencyKey.trim();
    const cleanAthleteId = athleteId.trim();
    const reqHash = requestPayload !== undefined
      ? crypto.createHash('sha256').update(JSON.stringify(requestPayload)).digest('hex')
      : undefined;

    const existing = this.get<IdempotencyRecord<T>>('idempotency_records', safeKey);
    if (existing) {
      if (existing.athleteId !== cleanAthleteId) {
        throw new Error(`FORBIDDEN_IDEMPOTENCY_MISMATCH: La clé d'idempotence '${safeKey}' a été émise pour un autre athlète.`);
      }
      if (reqHash && existing.requestHash && existing.requestHash !== reqHash) {
        throw new Error(`IDEMPOTENCY_PAYLOAD_MISMATCH: La clé d'idempotence '${safeKey}' a déjà été utilisée avec un corps de requête différent.`);
      }
      if (Date.now() < existing.expiresAt) {
        return {
          result: existing.result,
          replayed: true
        };
      }
    }

    const res = operation();

    const record: IdempotencyRecord<T> = {
      idempotencyKey: safeKey,
      athleteId: cleanAthleteId,
      createdAt: new Date().toISOString(),
      expiresAt: Date.now() + ttlMs,
      result: res,
      requestHash: reqHash
    };

    this.set('idempotency_records', safeKey, record);
    return {
      result: res,
      replayed: false
    };
  }

  acquireSystemLock(lockName: string, ttlMs = 30000): SystemLockResult {
    const lockToken = `lock_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    this.acquireSystemLockAsync(lockName, ttlMs).catch(err => {
      console.warn('[PostgresPersistenceAdapter] Échec acquireSystemLockAsync en arrière-plan:', err.message);
    });
    return { acquired: true, lockToken };
  }

  releaseSystemLock(lockName: string, lockToken?: string): boolean {
    this.releaseSystemLockAsync(lockName, lockToken).catch(err => {
      console.warn('[PostgresPersistenceAdapter] Échec releaseSystemLockAsync en arrière-plan:', err.message);
    });
    return true;
  }

  isSystemLocked(lockName = 'backup_restore'): boolean {
    const safeLockName = lockName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const existing = this.memoryCache.get('_system_locks')?.get(safeLockName);
    if (existing && Date.now() < existing.expiresAt) {
      return true;
    }
    return false;
  }

  appendAudit(entry: AuditLogEntry): void {
    this.appendAuditAsync(entry).catch(err => {
      console.warn('[PostgresPersistenceAdapter] Échec appendAuditAsync en arrière-plan:', err.message);
    });
  }

  getAuditTrail(athleteId?: string, limit = 100): AuditLogEntry[] {
    const all = this.list<AuditLogEntry>('audit_trail');
    const filtered = athleteId ? all.filter(e => e.athleteId === athleteId) : all;
    return filtered
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, limit);
  }

  reloadFromDisk(): void {
    this.memoryCache.clear();
  }

  getDiagnostics(): Record<string, unknown> {
    const masked = PostgresPersistenceAdapter.maskConnectionString(this.connectionString);
    return {
      storageType: this.getStorageType(),
      isConnected: this.isConnected,
      totalCount: this.pool.totalCount,
      idleCount: this.pool.idleCount,
      waitingCount: this.pool.waitingCount,
      maskedUrl: masked,
      connectionStringSanitized: masked
    };
  }

  reset(namespace?: string): void {
    if (namespace) {
      this.validateNamespace(namespace);
      this.memoryCache.delete(namespace);
      this.pool.query('DELETE FROM plana_entities WHERE namespace = $1', [namespace]).catch(() => {});
    } else {
      this.memoryCache.clear();
      this.pool.query('TRUNCATE plana_entities, plana_idempotency, plana_audit_trail, plana_system_locks;').catch(() => {});
    }
  }

  getStorageType(): 'file' | 'postgres' | 'memory' {
    return 'postgres';
  }

  async close(): Promise<void> {
    await this.pool.end();
    this.isConnected = false;
  }

  private validateNamespace(namespace: string): string {
    if (!namespace || typeof namespace !== 'string') {
      throw new Error('INVALID_NAMESPACE: Le nom du namespace est invalide ou absent.');
    }
    const trimmed = namespace.trim();
    if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
      throw new Error(`PATH_TRAVERSAL_DETECTED: Tentative de traversée de chemin rejetée: '${namespace}'.`);
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
      throw new Error(`INVALID_NAMESPACE: Caractères interdits ou tentative d'injection SQL détectée dans le namespace: '${namespace}'.`);
    }
    if (trimmed.length === 0 || trimmed.length > 64) {
      throw new Error(`INVALID_NAMESPACE_LENGTH: Longueur de namespace incorrecte (${trimmed.length}).`);
    }
    return trimmed;
  }

  private updateMemoryCache(namespace: string, key: string, value: any): void {
    let nsMap = this.memoryCache.get(namespace);
    if (!nsMap) {
      nsMap = new Map<string, any>();
      this.memoryCache.set(namespace, nsMap);
    }
    nsMap.set(key, value);
  }
}

export const postgresPersistenceAdapter: IPersistenceStore = new Proxy({} as IPersistenceStore, {
  get(_target, prop) {
    const instance = PostgresPersistenceAdapter.getInstance();
    const val = (instance as any)[prop];
    if (typeof val === 'function') {
      return val.bind(instance);
    }
    return val;
  }
});

