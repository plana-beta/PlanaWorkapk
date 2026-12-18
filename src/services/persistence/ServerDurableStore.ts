import crypto from 'crypto';
import { AuditLogEntry } from '../../domain/persistenceTypes';
import {
  IPersistenceStore,
  CompareAndSwapResult,
  IdempotencyRecord,
  SystemLockResult
} from './IPersistenceStore';

/**
 * ServerDurableStore
 * 
 * Système de persistance durable et adaptateur de stockage durci pour Plana (Phases 39, 40, 41, 42 & 43).
 * Implémente IPersistenceStore pour découpler les services métier du système de fichiers sous-jacent.
 * 
 * Garanties opérationnelles & multi-instance :
 * 1. Survie aux redémarrages serveur via écritures atomiques sur disque (tmp + renameSync).
 * 2. Détection de modification externe (mtime) et rafraîchissement à la demande (évite la dérive de cache entre processus).
 * 3. Atomicité conditionnelle (Compare-And-Swap / Optimistic Concurrency Control) pour prévenir les Lost Updates.
 * 4. Gestion centralisée de l'idempotence (idempotency_records) avec validation de propriété d'athlète et TTL.
 * 5. Verrouillage système exclusif (acquireSystemLock / releaseSystemLock) protégeant les sauvegardes et restaurations.
 * 6. Nettoyage proactif des fichiers temporaires orphelins et des verrous expirés.
 * 7. Prévention stricte des traversées de répertoires (Path Traversal).
 * 8. Gestion des défaillances disque : rollback mémoire instantané si l'écriture physique échoue (aucun faux succès).
 * 9. Résilience face aux fichiers corrompus et audit trail immuable avec assainissement des secrets.
 */
export class ServerDurableStore implements IPersistenceStore {
  private static instance: ServerDurableStore;
  private memoryCache = new Map<string, Map<string, any>>();
  private lastFileMtimes = new Map<string, number>();
  private dataDir = (typeof process !== 'undefined' && process.env?.PLANA_DATA_DIR) ? process.env.PLANA_DATA_DIR : '.data';
  private isNodeRuntime: boolean;
  private fsModule: any = null;
  private pathModule: any = null;
  private writeLocks = new Map<string, boolean>();

  private constructor() {
    this.isNodeRuntime = typeof window === 'undefined';
    if (this.isNodeRuntime) {
      try {
        const proc = (globalThis as any).process;
        if (proc?.getBuiltinModule) {
          this.fsModule = proc.getBuiltinModule('fs');
          this.pathModule = proc.getBuiltinModule('path');
        }
        if (!this.fsModule && proc?.versions?.node) {
          try {
            const createReq = (globalThis as any).require || proc.mainModule?.require;
            if (createReq) {
              this.fsModule = createReq('fs');
              this.pathModule = createReq('path');
            }
          } catch {}
        }
        if (this.fsModule && this.pathModule) {
          this.ensureDataDirectory();
          this.cleanupOrphanedTmpFiles();
          this.loadExistingDataFromDisk();
        }
      } catch (e) {
        console.warn('[ServerDurableStore] Mode Node.js partiel (fs non accessible), bascule sur cache mémoire:', e);
      }
    }
  }

  static getInstance(): ServerDurableStore {
    if (!ServerDurableStore.instance) {
      ServerDurableStore.instance = new ServerDurableStore();
    }
    return ServerDurableStore.instance;
  }

  private ensureDataDirectory(): void {
    if (!this.fsModule) return;
    try {
      if (!this.fsModule.existsSync(this.dataDir)) {
        this.fsModule.mkdirSync(this.dataDir, { recursive: true });
      }
    } catch (e) {
      console.warn('[ServerDurableStore] Impossible de créer .data, stockage en mémoire uniquement:', e);
    }
  }

  /**
   * Nettoie les fichiers temporaires orphelins laissés par des crashs antérieurs
   */
  private cleanupOrphanedTmpFiles(): void {
    if (!this.fsModule) return;
    try {
      if (this.fsModule.existsSync(this.dataDir)) {
        const files: string[] = this.fsModule.readdirSync(this.dataDir);
        for (const file of files) {
          if (file.includes('.tmp')) {
            try {
              const fullPath = this.pathModule ? this.pathModule.join(this.dataDir, file) : `${this.dataDir}/${file}`;
              this.fsModule.unlinkSync(fullPath);
            } catch {
              // Ignore cleanup error
            }
          }
        }
      }
    } catch {
      // Ignore directory read error
    }
  }

  /**
   * Valide strictement le nom du namespace contre les attaques par traversée de chemin
   */
  private validateNamespace(namespace: string): string {
    if (!namespace || typeof namespace !== 'string') {
      throw new Error('INVALID_NAMESPACE: Le nom du namespace est invalide ou absent.');
    }
    const trimmed = namespace.trim();
    if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
      throw new Error(`PATH_TRAVERSAL_DETECTED: Tentative de traversée de chemin rejetée: '${namespace}'.`);
    }
    const safeNamespace = trimmed.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (safeNamespace.length === 0 || safeNamespace.length > 64) {
      throw new Error(`INVALID_NAMESPACE_LENGTH: Longueur de namespace incorrecte (${safeNamespace.length}).`);
    }
    return safeNamespace;
  }

  private getFilePath(namespace: string): string {
    const safeNamespace = this.validateNamespace(namespace);
    return `${this.dataDir}/${safeNamespace}.json`;
  }

  /**
   * Vérifie si le fichier sur disque a été mis à jour par un autre processus ou une autre instance,
   * et rafraîchit le cache mémoire local le cas échéant.
   */
  private refreshNamespaceIfStale(namespace: string): void {
    if (!this.fsModule) return;
    try {
      const fullPath = this.getFilePath(namespace);
      if (this.fsModule.existsSync(fullPath)) {
        const stat = this.fsModule.statSync(fullPath);
        const lastMtime = this.lastFileMtimes.get(namespace) || 0;
        if (stat.mtimeMs > lastMtime) {
          const raw = this.fsModule.readFileSync(fullPath, 'utf8');
          if (raw && raw.trim().length > 0) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const nsMap = new Map<string, any>();
              for (const [k, v] of Object.entries(parsed)) {
                if (typeof k === 'string' && k.length > 0) {
                  nsMap.set(k, v);
                }
              }
              this.memoryCache.set(namespace, nsMap);
              this.lastFileMtimes.set(namespace, stat.mtimeMs);
            }
          }
        }
      }
    } catch {
      // Ignorer les erreurs transitoires de lecture concurrente
    }
  }

  /**
   * Recharge l'ensemble des fichiers existants sur disque avec validation de schéma
   */
  private loadExistingDataFromDisk(): void {
    if (!this.fsModule) return;
    try {
      const files: string[] = this.fsModule.readdirSync(this.dataDir);
      for (const file of files) {
        if (file.endsWith('.json') && !file.includes('.tmp')) {
          const namespace = file.replace('.json', '');
          const fullPath = `${this.dataDir}/${file}`;
          try {
            const raw = this.fsModule.readFileSync(fullPath, 'utf8');
            if (raw && raw.trim().length > 0) {
              const parsed = JSON.parse(raw);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const nsMap = new Map<string, any>();
                for (const [k, v] of Object.entries(parsed)) {
                  if (typeof k === 'string' && k.length > 0) {
                    nsMap.set(k, v);
                  }
                }
                this.memoryCache.set(namespace, nsMap);
                const stat = this.fsModule.statSync(fullPath);
                this.lastFileMtimes.set(namespace, stat.mtimeMs);
              } else {
                console.warn(`[ServerDurableStore] Schéma incompatible dans ${file} (objet clé-valeur attendu), ignoré.`);
              }
            }
          } catch (readErr) {
            console.warn(`[ServerDurableStore] Fichier corrompu ou illisible ${file}, ignoré:`, readErr);
          }
        }
      }
    } catch {
      // Ignorer si le dossier n'est pas lisible
    }
  }

  /**
   * Écrit de manière atomique le contenu d'un namespace sur disque
   */
  private persistNamespaceToDisk(namespace: string): void {
    if (!this.fsModule) return;
    this.ensureDataDirectory();

    const targetPath = this.getFilePath(namespace);
    const tmpPath = `${targetPath}.tmp.${Date.now()}.${Math.random().toString(36).substr(2, 6)}`;

    const nsMap = this.memoryCache.get(namespace);
    const dataObj = nsMap ? Object.fromEntries(nsMap.entries()) : {};

    try {
      // 1. Écriture atomique dans un fichier temporaire unique
      this.fsModule.writeFileSync(tmpPath, JSON.stringify(dataObj, null, 2), 'utf8');
      // 2. Renommage atomique vers le fichier cible
      this.fsModule.renameSync(tmpPath, targetPath);
      // 3. Mettre à jour l'horodatage mtime local
      if (this.fsModule.existsSync(targetPath)) {
        const stat = this.fsModule.statSync(targetPath);
        this.lastFileMtimes.set(namespace, stat.mtimeMs);
      }
    } catch (err: any) {
      // Nettoyage immédiat du fichier temporaire si l'opération échoue
      try {
        if (this.fsModule.existsSync(tmpPath)) {
          this.fsModule.unlinkSync(tmpPath);
        }
      } catch {}

      console.warn(`[ServerDurableStore] Échec écriture disque pour ${namespace}:`, err?.message);
      throw new Error(`DISK_PERSISTENCE_FAILED: Échec de l'enregistrement sur disque pour le namespace '${namespace}': ${err?.message || err}`);
    }
  }

  // =========================================================================
  // API PUBLIQUE DU STORE DURABLE (IPersistenceStore)
  // =========================================================================

  get<T>(namespace: string, key: string): T | null {
    this.validateNamespace(namespace);
    this.refreshNamespaceIfStale(namespace);
    const nsMap = this.memoryCache.get(namespace);
    if (!nsMap) return null;
    return (nsMap.get(key) as T) ?? null;
  }

  set<T>(namespace: string, key: string, value: T): void {
    this.validateNamespace(namespace);
    if (!key || typeof key !== 'string') {
      throw new Error('INVALID_KEY: La clé doit être une chaîne non vide.');
    }

    let nsMap = this.memoryCache.get(namespace);
    if (!nsMap) {
      nsMap = new Map<string, any>();
      this.memoryCache.set(namespace, nsMap);
    }

    // Sauvegarde de l'état précédent pour rollback en mémoire si le disque échoue
    const previousVal = nsMap.get(key);
    nsMap.set(key, value);

    try {
      this.persistNamespaceToDisk(namespace);
    } catch (err) {
      // Restaurer l'état précédent en mémoire si l'écriture sur disque a échoué
      if (previousVal !== undefined) {
        nsMap.set(key, previousVal);
      } else {
        nsMap.delete(key);
      }
      throw err;
    }
  }

  delete(namespace: string, key: string): boolean {
    this.validateNamespace(namespace);
    this.refreshNamespaceIfStale(namespace);
    const nsMap = this.memoryCache.get(namespace);
    if (!nsMap) return false;

    const previousVal = nsMap.get(key);
    const deleted = nsMap.delete(key);

    if (deleted) {
      try {
        this.persistNamespaceToDisk(namespace);
      } catch (err) {
        if (previousVal !== undefined) {
          nsMap.set(key, previousVal);
        }
        throw err;
      }
    }
    return deleted;
  }

  list<T>(namespace: string): T[] {
    this.validateNamespace(namespace);
    this.refreshNamespaceIfStale(namespace);
    const nsMap = this.memoryCache.get(namespace);
    if (!nsMap) return [];
    return Array.from(nsMap.values()) as T[];
  }

  filter<T>(namespace: string, predicate: (item: T) => boolean): T[] {
    const all = this.list<T>(namespace);
    return all.filter(predicate);
  }

  /**
   * Modification conditionnelle atomique (Compare-And-Swap / Contrôle de Concurrence Optimiste)
   * Garantit qu'une mise à jour ne s'applique que si la version attendue correspond à la version actuelle en stockage.
   */
  compareAndSwap<T extends { version?: number }>(
    namespace: string,
    key: string,
    expectedVersion: number | null,
    updater: (current: T | null) => { nextValue: T; nextVersion: number }
  ): CompareAndSwapResult<T> {
    this.validateNamespace(namespace);
    this.refreshNamespaceIfStale(namespace);

    const currentVal = this.get<T>(namespace, key);
    const currentVersion = currentVal?.version !== undefined ? currentVal.version : (currentVal ? 1 : 0);

    // Contrôle de version optimiste
    if (expectedVersion !== null && currentVersion !== expectedVersion) {
      return {
        success: false,
        conflict: true,
        current: currentVal,
        error: `CONCURRENCY_CONFLICT: Version attendue ${expectedVersion}, version actuelle trouvée ${currentVersion}.`
      };
    }

    const { nextValue, nextVersion } = updater(currentVal);
    if (nextVersion !== undefined && typeof nextValue === 'object' && nextValue !== null) {
      (nextValue as any).version = nextVersion;
    }

    try {
      this.set<T>(namespace, key, nextValue);
      return {
        success: true,
        updated: nextValue
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Erreur lors du commit de la mise à jour conditionnelle.'
      };
    }
  }

  /**
   * Exécution idempotente d'une opération avec détection de rejeu et validation de propriété
   */
  executeIdempotent<T>(
    idempotencyKey: string,
    athleteId: string,
    operation: () => T,
    ttlMs = 86400000, // 24h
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

    this.refreshNamespaceIfStale('idempotency_records');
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

    // Exécuter l'opération métier
    const res = operation();

    const record: IdempotencyRecord<T> = {
      idempotencyKey: safeKey,
      athleteId: cleanAthleteId,
      createdAt: new Date().toISOString(),
      expiresAt: Date.now() + ttlMs,
      result: res,
      requestHash: reqHash
    };

    try {
      this.set('idempotency_records', safeKey, record);
    } catch (err) {
      console.warn('[ServerDurableStore] Impossible de persister la clé d\'idempotence:', err);
    }

    return {
      result: res,
      replayed: false
    };
  }

  /**
   * Acquisition d'un verrou système exclusif (pour sauvegarde, restauration, maintenance)
   */
  acquireSystemLock(lockName: string, ttlMs = 30000): SystemLockResult {
    if (!this.fsModule || !this.pathModule) {
      return { acquired: true, lockToken: `mem_${Date.now()}` };
    }

    const safeLockName = lockName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const lockPath = this.pathModule.join(this.dataDir, `.${safeLockName}.lock`);
    const now = Date.now();
    const lockToken = `lock_${now}_${Math.random().toString(36).substring(2, 8)}`;
    const lockData = {
      pid: (typeof process !== 'undefined' ? process.pid : 0),
      lockToken,
      acquiredAt: now,
      expiresAt: now + ttlMs,
      ttlMs
    };

    try {
      if (this.fsModule.existsSync(lockPath)) {
        try {
          const raw = this.fsModule.readFileSync(lockPath, 'utf8');
          const parsed = JSON.parse(raw);
          if (now < parsed.expiresAt) {
            return {
              acquired: false,
              reason: `SYSTEM_LOCK_ALREADY_HELD: Verrou '${safeLockName}' détenu par le processus ${parsed.pid} jusqu'à ${new Date(parsed.expiresAt).toISOString()}`
            };
          }
          // Verrou expiré : suppression pour ré-acquisition
          this.fsModule.unlinkSync(lockPath);
        } catch {
          try { this.fsModule.unlinkSync(lockPath); } catch {}
        }
      }

      this.ensureDataDirectory();
      this.fsModule.writeFileSync(lockPath, JSON.stringify(lockData, null, 2), { flag: 'wx' });
      return { acquired: true, lockToken };
    } catch (err: any) {
      if (err.code === 'EEXIST') {
        return {
          acquired: false,
          reason: `SYSTEM_LOCK_CONTENTION: Conflit d'acquisition simultanée pour le verrou '${safeLockName}'.`
        };
      }
      return {
        acquired: false,
        reason: `SYSTEM_LOCK_ERROR: ${err.message}`
      };
    }
  }

  /**
   * Libération d'un verrou système exclusif
   */
  releaseSystemLock(lockName: string, lockToken?: string): boolean {
    if (!this.fsModule || !this.pathModule) return true;
    const safeLockName = lockName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const lockPath = this.pathModule.join(this.dataDir, `.${safeLockName}.lock`);

    try {
      if (this.fsModule.existsSync(lockPath)) {
        if (lockToken) {
          try {
            const raw = this.fsModule.readFileSync(lockPath, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed.lockToken && parsed.lockToken !== lockToken) {
              return false;
            }
          } catch {}
        }
        this.fsModule.unlinkSync(lockPath);
        return true;
      }
    } catch {}
    return false;
  }

  /**
   * Vérifie si un verrou système est actif
   */
  isSystemLocked(lockName = 'backup_restore'): boolean {
    if (!this.fsModule || !this.pathModule) return false;
    const safeLockName = lockName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const lockPath = this.pathModule.join(this.dataDir, `.${safeLockName}.lock`);

    try {
      if (this.fsModule.existsSync(lockPath)) {
        const raw = this.fsModule.readFileSync(lockPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (Date.now() < parsed.expiresAt) {
          return true;
        }
        try { this.fsModule.unlinkSync(lockPath); } catch {}
      }
    } catch {}
    return false;
  }

  /**
   * Enregistre un événement critique dans l'audit trail persistant
   */
  appendAudit(entry: AuditLogEntry): void {
    if (!entry || !entry.id || !entry.athleteId) {
      throw new Error('INVALID_AUDIT_ENTRY: ID et athleteId sont obligatoires pour un enregistrement d\'audit.');
    }
    // Assainir pour ne jamais logguer de secrets
    const sanitizedEntry = { ...entry };
    if (sanitizedEntry.details) {
      const detailsStr = JSON.stringify(sanitizedEntry.details);
      if (detailsStr.includes('password') || detailsStr.includes('token') || detailsStr.includes('secret') || detailsStr.includes('key')) {
        sanitizedEntry.details = { sanitized: true, note: 'Données sensibles masquées.' };
      }
    }
    this.set('audit_trail', entry.id, sanitizedEntry);
  }

  /**
   * Récupère les traces d'audit filtrées par athlète
   */
  getAuditTrail(athleteId?: string, limit = 100): AuditLogEntry[] {
    const all = this.list<AuditLogEntry>('audit_trail');
    const filtered = athleteId ? all.filter(e => e.athleteId === athleteId) : all;
    return filtered
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, limit);
  }

  /**
   * Diagnostic de l'état du stockage serveur
   */
  getDiagnostics(): {
    isNodeRuntime: boolean;
    hasDiskPersistence: boolean;
    storageType: 'file' | 'postgres' | 'memory';
    namespacesCount: number;
    namespaces: Record<string, number>;
  } {
    const namespaces: Record<string, number> = {};
    for (const [k, v] of this.memoryCache.entries()) {
      namespaces[k] = v.size;
    }
    return {
      isNodeRuntime: this.isNodeRuntime,
      hasDiskPersistence: Boolean(this.fsModule),
      storageType: this.getStorageType(),
      namespacesCount: this.memoryCache.size,
      namespaces
    };
  }

  /**
   * Réinitialise un ou tous les namespaces (utilisé pour les tests et l'isolation)
   */
  reset(namespace?: string): void {
    if (namespace) {
      this.validateNamespace(namespace);
      this.memoryCache.delete(namespace);
      this.lastFileMtimes.delete(namespace);
      if (this.fsModule) {
        try {
          const p = this.getFilePath(namespace);
          if (this.fsModule.existsSync(p)) {
            this.fsModule.unlinkSync(p);
          }
        } catch {}
      }
    } else {
      this.memoryCache.clear();
      this.lastFileMtimes.clear();
      if (this.fsModule) {
        try {
          if (this.fsModule.existsSync(this.dataDir)) {
            const files: string[] = this.fsModule.readdirSync(this.dataDir);
            for (const f of files) {
              if (f.endsWith('.json')) {
                this.fsModule.unlinkSync(`${this.dataDir}/${f}`);
              }
            }
          }
        } catch {}
      }
    }
  }

  /**
   * Force le rechargement depuis le disque (simule un redémarrage complet du serveur)
   */
  reloadFromDisk(): void {
    this.memoryCache.clear();
    this.lastFileMtimes.clear();
    this.loadExistingDataFromDisk();
  }

  getDataDir(): string {
    return this.dataDir;
  }

  setDataDir(dir: string): void {
    this.dataDir = dir;
    this.ensureDataDirectory();
    this.cleanupOrphanedTmpFiles();
    this.loadExistingDataFromDisk();
  }

  getStorageType(): 'file' | 'postgres' | 'memory' {
    return this.fsModule ? 'file' : 'memory';
  }
}

export const serverDurableStore = ServerDurableStore.getInstance();
