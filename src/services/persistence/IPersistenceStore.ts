import { AuditLogEntry } from '../../domain/persistenceTypes';

/**
 * IPersistenceStore & Specifications d'Architecture Partagée (Phases 43 & 44)
 * 
 * Contrat d'abstraction de persistance découplant les services métier
 * des détails d'implémentation du stockage (système de fichiers local,
 * mémoire isolée ou base de données relationnelle partagée PostgreSQL).
 */

export interface CompareAndSwapResult<T> {
  success: boolean;
  conflict?: boolean;
  current?: T | null;
  updated?: T;
  currentVersion?: number;
  newVersion?: number;
  error?: string;
}

export interface IdempotencyRecord<T = unknown> {
  idempotencyKey: string;
  athleteId: string;
  createdAt: string;
  expiresAt: number; // millisecond timestamp
  result: T;
  fingerprint?: string;
  requestHash?: string;
}

export interface SystemLockResult {
  acquired: boolean;
  lockToken?: string;
  reason?: string;
}

export interface IPersistenceStore {
  /**
   * Récupère une valeur typée par namespace et clé
   */
  get<T>(namespace: string, key: string): T | null;

  /**
   * Enregistre une valeur atomiquement
   */
  set<T>(namespace: string, key: string, value: T): void;

  /**
   * Supprime une clé dans un namespace
   */
  delete(namespace: string, key: string): boolean;

  /**
   * Liste toutes les valeurs d'un namespace
   */
  list<T>(namespace: string): T[];

  /**
   * Filtre les valeurs d'un namespace selon un prédicat
   */
  filter<T>(namespace: string, predicate: (item: T) => boolean): T[];

  /**
   * Modification conditionnelle atomique (Compare-And-Swap / Contrôle de Concurrence Optimiste)
   * Garantit qu'une mise à jour ne s'applique que si la version attendue correspond à la version actuelle en stockage.
   */
  compareAndSwap<T extends { version?: number }>(
    namespace: string,
    key: string,
    expectedVersion: number | null,
    updater: (current: T | null) => { nextValue: T; nextVersion: number }
  ): CompareAndSwapResult<T>;

  /**
   * Exécution idempotente d'une opération avec détection de rejeu et validation de payload
   */
  executeIdempotent<T>(
    idempotencyKey: string,
    athleteId: string,
    operation: () => T,
    ttlMs?: number,
    requestPayload?: unknown
  ): { result: T; replayed: boolean };

  /**
   * Acquisition d'un verrou système exclusif (pour sauvegarde, restauration, maintenance)
   */
  acquireSystemLock(lockName: string, ttlMs?: number): SystemLockResult;

  /**
   * Libération d'un verrou système exclusif
   */
  releaseSystemLock(lockName: string, lockToken?: string): boolean;

  /**
   * Vérifie si un verrou système est actif
   */
  isSystemLocked(lockName?: string): boolean;

  /**
   * Enregistre un événement immuable dans l'audit trail
   */
  appendAudit(entry: AuditLogEntry): void;

  /**
   * Récupère les traces d'audit filtrées
   */
  getAuditTrail(athleteId?: string, limit?: number): AuditLogEntry[];

  /**
   * Rechargement forcé de la persistance (synchronisation disque/cache)
   */
  reloadFromDisk(): void;

  /**
   * Diagnostic d'intégrité et statistiques du store
   */
  getDiagnostics(): Record<string, unknown>;

  /**
   * Réinitialise un ou tous les namespaces (utilisé pour les tests)
   */
  reset(namespace?: string): void;

  /**
   * Type d'adaptateur de stockage sous-jacent
   */
  getStorageType(): 'file' | 'postgres' | 'memory';

  // =========================================================================
  // Méthodes Asynchrones Optionnelles (Natives Base de Données / Transactions)
  // =========================================================================

  getAsync?<T>(namespace: string, key: string): Promise<T | null>;
  setAsync?<T>(namespace: string, key: string, value: T): Promise<void>;
  deleteAsync?(namespace: string, key: string): Promise<boolean>;
  listAsync?<T>(namespace: string): Promise<T[]>;
  compareAndSwapAsync?<T>(
    namespace: string,
    key: string,
    expectedVersion: number | null,
    updater: ((current: T | null) => { nextValue: T; nextVersion: number }) | T
  ): Promise<CompareAndSwapResult<T>>;
  executeIdempotentAsync?<T>(
    idempotencyKey: string,
    athleteId: string,
    operation: () => Promise<T> | T,
    ttlMs?: number,
    requestPayload?: unknown
  ): Promise<{ result: T; replayed: boolean }>;
  acquireSystemLockAsync?(lockName: string, ttlMs?: number): Promise<SystemLockResult>;
  releaseSystemLockAsync?(lockName: string, lockToken?: string): Promise<boolean>;
  isSystemLockedAsync?(lockName?: string): Promise<boolean>;
  appendAuditAsync?(entry: AuditLogEntry): Promise<void>;
  getAuditTrailAsync?(athleteId?: string, limit?: number): Promise<AuditLogEntry[]>;
  healthCheck?(): Promise<{ healthy: boolean; details?: string; latencyMs?: number }>;
  close?(): Promise<void>;
}

/**
 * Spécification d'architecture et contrat SQL pour l'adaptateur de stockage partagé (ex: PostgreSQL).
 * Définit les tables, index, sémantiques de verrouillage de ligne (SELECT ... FOR UPDATE)
 * et garanties transactionnelles requises pour éliminer le coarse-grained file clobbering.
 */
export interface SharedDatabaseAdapterSpecification {
  dialect: 'postgresql';
  supportedIsolationLevels: ['READ_COMMITTED', 'REPEATABLE_READ', 'SERIALIZABLE'];
  schemaDefinition: {
    tables: {
      plana_entities: {
        namespace: string;
        key: string;
        value: string;
        version: string;
        updated_at: string;
        primaryKey: string[];
      };
      plana_idempotency: {
        idempotency_key: string;
        athlete_id: string;
        request_hash?: string;
        result: string;
        created_at: string;
        expires_at: string;
      };
      plana_audit_trail: {
        id: string;
        athlete_id: string;
        event_type: string;
        timestamp: string;
        entry: string;
      };
      plana_system_locks: {
        lock_name: string;
        token: string;
        owner_pid?: string;
        acquired_at: string;
        expires_at: string;
      };
      plana_schema_migrations?: {
        version: string;
        name: string;
        applied_at: string;
      };
    };
  };
  concurrencyModel: {
    rowLevelLocking: string;
    atomicCAS: string;
    idempotentWrite: string;
    advisoryLock?: string;
  };
}
