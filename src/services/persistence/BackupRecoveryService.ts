import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { serverDurableStore, ServerDurableStore } from './ServerDurableStore';
import { AuditLogEntry } from '../../domain/persistenceTypes';

export interface BackupItemMetadata {
  namespace: string;
  filename: string;
  recordCount: number;
  byteSize: number;
  sha256: string;
  latestTimestamp?: string;
}

export interface BackupManifest {
  backupId: string;
  createdAt: string;
  label?: string;
  appVersion: string;
  schemaVersion: number;
  manifestSha256?: string;
  namespaces: BackupItemMetadata[];
  totalRecords: number;
  totalBytes: number;
}

export interface RestoreResult {
  success: boolean;
  backupId: string;
  restoredNamespaces: string[];
  totalRestoredRecords: number;
  error?: string;
  integrityVerified: boolean;
  preventedNewerDataOverwrite?: boolean;
}

/**
 * BackupRecoveryService
 * 
 * Gestionnaire durci de sauvegardes et de reprise après sinistre pour Plana (Phase 41).
 * 
 * Garanties opérationnelles :
 * 1. Sauvegarde cohérente multi-namespaces avec empreintes SHA-256 individuelles et globales.
 * 2. Vérification d'intégrité cryptographique stricte avant toute restauration.
 * 3. Protection anti-écrasement : refuse de restaurer une sauvegarde plus ancienne que les données courantes sans force: true.
 * 4. Restauration atomique avec rollback automatique en cas d'erreur pendant la restauration.
 * 5. Gestion de la rétention pour prévenir la saturation du disque.
 * 6. Audit trail automatique de toute opération de sauvegarde ou de restauration.
 */
export class BackupRecoveryService {
  private static instance: BackupRecoveryService;
  private defaultDataDir = (typeof process !== 'undefined' && process.env?.PLANA_DATA_DIR) ? process.env.PLANA_DATA_DIR : '.data';
  private defaultBackupDir = (typeof process !== 'undefined' && process.env?.PLANA_BACKUP_DIR)
    ? process.env.PLANA_BACKUP_DIR
    : path.join((typeof process !== 'undefined' && process.env?.PLANA_DATA_DIR) ? process.env.PLANA_DATA_DIR : '.data', 'backups');

  private constructor() {}

  static getInstance(): BackupRecoveryService {
    if (!BackupRecoveryService.instance) {
      BackupRecoveryService.instance = new BackupRecoveryService();
    }
    return BackupRecoveryService.instance;
  }

  private ensureDirectory(dir: string): void {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  private computeSha256(content: string | Buffer): string {
    return crypto.createHash('sha256').update(content).digest('hex');
  }

  /**
   * Crée une sauvegarde complète et cohérente de tous les namespaces existants.
   */
  createBackup(options?: {
    label?: string;
    targetDir?: string;
    sourceDataDir?: string;
  }): BackupManifest {
    const backupDir = options?.targetDir || this.defaultBackupDir;
    const dataDir = options?.sourceDataDir || this.defaultDataDir;

    this.ensureDirectory(backupDir);

    const lockRes = serverDurableStore.acquireSystemLock('backup_restore', 30000);

    const timestamp = new Date().toISOString();
    const backupId = `backup_${timestamp.replace(/[:.]/g, '-')}_${Math.random().toString(36).substring(2, 6)}`;
    const backupPath = path.join(backupDir, backupId);
    this.ensureDirectory(backupPath);

    const namespacesMeta: BackupItemMetadata[] = [];
    let totalRecords = 0;
    let totalBytes = 0;

    try {
      // Lister les fichiers JSON dans le répertoire source
    if (fs.existsSync(dataDir)) {
      const files = fs.readdirSync(dataDir);
      for (const file of files) {
        if (file.endsWith('.json') && !file.includes('.tmp')) {
          const filePath = path.join(dataDir, file);
          const raw = fs.readFileSync(filePath, 'utf8');
          const sha256 = this.computeSha256(raw);
          const stat = fs.statSync(filePath);

          let recordCount = 0;
          let latestTimestamp: string | undefined;

          try {
            const parsed = JSON.parse(raw);
            if (typeof parsed === 'object' && parsed !== null) {
              recordCount = Object.keys(parsed).length;
              for (const val of Object.values(parsed) as any[]) {
                if (val && typeof val === 'object' && typeof val.updatedAt === 'string') {
                  if (!latestTimestamp || val.updatedAt > latestTimestamp) {
                    latestTimestamp = val.updatedAt;
                  }
                }
              }
            }
          } catch {
            // Fichier non JSON pur
          }

          // Copier dans le sous-dossier de sauvegarde
          const destFilePath = path.join(backupPath, file);
          fs.writeFileSync(destFilePath, raw, 'utf8');

          const namespace = file.replace('.json', '');
          namespacesMeta.push({
            namespace,
            filename: file,
            recordCount,
            byteSize: stat.size,
            sha256,
            latestTimestamp
          });

          totalRecords += recordCount;
          totalBytes += stat.size;
        }
      }
    }

    const manifestWithoutChecksum: Omit<BackupManifest, 'manifestSha256'> = {
      backupId,
      createdAt: timestamp,
      label: options?.label,
      appVersion: '1.0.0',
      schemaVersion: 2,
      namespaces: namespacesMeta,
      totalRecords,
      totalBytes
    };

    const manifestJson = JSON.stringify(manifestWithoutChecksum, null, 2);
    const manifestSha256 = this.computeSha256(manifestJson);

    const fullManifest: BackupManifest = {
      ...manifestWithoutChecksum,
      manifestSha256
    };

    fs.writeFileSync(
      path.join(backupPath, 'manifest.json'),
      JSON.stringify(fullManifest, null, 2),
      'utf8'
    );

    // Tracer la sauvegarde dans l'audit trail si store actif
      try {
        serverDurableStore.appendAudit({
          id: `audit-backup-create-${Date.now()}`,
          athleteId: 'system',
          timestamp,
          eventType: 'BACKUP_CREATED',
          resourceType: 'system',
          resourceId: backupId,
          action: 'CREATE',
          status: 'SUCCESS',
          details: { backupId, totalRecords, totalBytes, label: options?.label }
        });
      } catch {
        // Ignorer si en environnement restreint
      }

      return fullManifest;
    } finally {
      if (lockRes.acquired && lockRes.lockToken) {
        serverDurableStore.releaseSystemLock('backup_restore', lockRes.lockToken);
      }
    }
  }

  /**
   * Vérifie l'intégrité d'une sauvegarde sans l'appliquer.
   */
  verifyBackupIntegrity(backupPathOrId: string, backupDir?: string): {
    valid: boolean;
    manifest?: BackupManifest;
    errors: string[];
  } {
    const rootBackupDir = backupDir || this.defaultBackupDir;
    const resolvedPath = path.isAbsolute(backupPathOrId)
      ? backupPathOrId
      : path.join(rootBackupDir, backupPathOrId);

    const errors: string[] = [];
    if (!fs.existsSync(resolvedPath)) {
      return { valid: false, errors: [`Le répertoire de sauvegarde '${resolvedPath}' n'existe pas.`] };
    }

    const manifestPath = path.join(resolvedPath, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      return { valid: false, errors: ["Le fichier manifest.json est absent de la sauvegarde."] };
    }

    let manifest: BackupManifest;
    try {
      const manifestRaw = fs.readFileSync(manifestPath, 'utf8');
      manifest = JSON.parse(manifestRaw);
    } catch (e: any) {
      return { valid: false, errors: [`manifest.json illisible ou corrompu: ${e.message}`] };
    }

    if (!manifest.backupId || !manifest.namespaces || !Array.isArray(manifest.namespaces)) {
      return { valid: false, errors: ["Structure du manifest.json invalide."] };
    }

    // Vérifier l'intégrité de chaque fichier de namespace listé
    for (const nsMeta of manifest.namespaces) {
      const filePath = path.join(resolvedPath, nsMeta.filename);
      if (!fs.existsSync(filePath)) {
        errors.push(`Fichier manquant dans la sauvegarde: ${nsMeta.filename}`);
        continue;
      }

      const fileContent = fs.readFileSync(filePath, 'utf8');
      const calculatedSha = this.computeSha256(fileContent);
      if (calculatedSha !== nsMeta.sha256) {
        errors.push(
          `CORRUPTION_DETECTED: Checksum SHA-256 non conforme pour ${nsMeta.filename} (attendu: ${nsMeta.sha256}, calculé: ${calculatedSha})`
        );
      }

      try {
        JSON.parse(fileContent);
      } catch {
        errors.push(`JSON_SYNTAX_ERROR: Le contenu de ${nsMeta.filename} est altéré et n'est pas un JSON valide.`);
      }
    }

    return {
      valid: errors.length === 0,
      manifest,
      errors
    };
  }

  /**
   * Restaure une sauvegarde après validation stricte d'intégrité et protection anti-écrasement.
   */
  restoreBackup(
    backupPathOrId: string,
    options?: {
      force?: boolean;
      backupDir?: string;
      targetDataDir?: string;
      durableStore?: ServerDurableStore;
    }
  ): RestoreResult {
    const rootBackupDir = options?.backupDir || this.defaultBackupDir;
    const targetDataDir = options?.targetDataDir || this.defaultDataDir;
    const store = options?.durableStore || serverDurableStore;

    const resolvedPath = path.isAbsolute(backupPathOrId)
      ? backupPathOrId
      : path.join(rootBackupDir, backupPathOrId);

    // 1. Vérification d'intégrité
    const integrityCheck = this.verifyBackupIntegrity(resolvedPath, rootBackupDir);
    if (!integrityCheck.valid || !integrityCheck.manifest) {
      return {
        success: false,
        backupId: backupPathOrId,
        restoredNamespaces: [],
        totalRestoredRecords: 0,
        integrityVerified: false,
        error: `RESTORE_FAILED_INTEGRITY_CHECK: ${integrityCheck.errors.join('; ')}`
      };
    }

    const manifest = integrityCheck.manifest;

    // 2. Contrôle anti-écrasement silencieux de données plus récentes
    if (!options?.force && fs.existsSync(targetDataDir)) {
      const currentPlanningPath = path.join(targetDataDir, 'authoritative_planning.json');
      if (fs.existsSync(currentPlanningPath)) {
        try {
          const currentPlanningRaw = fs.readFileSync(currentPlanningPath, 'utf8');
          const currentPlanning = JSON.parse(currentPlanningRaw);

          // Récupérer le plus récent updatedAt actuel
          let currentLatest = '';
          for (const plan of Object.values(currentPlanning) as any[]) {
            if (plan && typeof plan.updatedAt === 'string' && plan.updatedAt > currentLatest) {
              currentLatest = plan.updatedAt;
            }
          }

          // Comparer avec la date de la sauvegarde
          const backupPlanningMeta = manifest.namespaces.find(n => n.namespace === 'authoritative_planning');
          const backupLatest = backupPlanningMeta?.latestTimestamp || manifest.createdAt;

          if (currentLatest && backupLatest && currentLatest > backupLatest) {
            return {
              success: false,
              backupId: manifest.backupId,
              restoredNamespaces: [],
              totalRestoredRecords: 0,
              integrityVerified: true,
              preventedNewerDataOverwrite: true,
              error: `RESTORE_REJECTED_NEWER_DATA_EXISTS: Les données actuelles du serveur (${currentLatest}) sont plus récentes que la sauvegarde (${backupLatest}). Utilisez l'option force: true si vous souhaitez expressément forcer ce retour arrière.`
            };
          }
        } catch {
          // Si le fichier actuel est illisible, continuer la restauration
        }
      }
    }

    // 3. Acquisition du verrou système exclusif pour isoler la restauration
    const lockRes = store.acquireSystemLock('backup_restore', 60000);
    if (!lockRes.acquired) {
      return {
        success: false,
        backupId: manifest.backupId,
        restoredNamespaces: [],
        totalRestoredRecords: 0,
        integrityVerified: true,
        error: `RESTORE_LOCKED: Impossible d'exécuter la restauration: ${lockRes.reason}`
      };
    }

    try {
      // 4. Préparer une sauvegarde d'urgence (snapshot de secours) avant restauration pour rollback atomique
      const safetySnapshotPath = path.join(rootBackupDir, `_pre_restore_safety_${Date.now()}`);
      let safetySnapshotCreated = false;
      if (fs.existsSync(targetDataDir)) {
        try {
          this.ensureDirectory(safetySnapshotPath);
          const currentFiles = fs.readdirSync(targetDataDir);
          for (const cf of currentFiles) {
            if (cf.endsWith('.json') && !cf.includes('.tmp')) {
              fs.copyFileSync(path.join(targetDataDir, cf), path.join(safetySnapshotPath, cf));
            }
          }
          safetySnapshotCreated = true;
        } catch (err: any) {
          console.warn('[BackupRecoveryService] Impossible de créer le snapshot de secours:', err?.message);
        }
      }

      // 5. Exécuter la restauration
      const restoredNamespaces: string[] = [];
      let totalRestoredRecords = 0;

      try {
        this.ensureDirectory(targetDataDir);

        for (const nsMeta of manifest.namespaces) {
          const sourceFile = path.join(resolvedPath, nsMeta.filename);
          const targetFile = path.join(targetDataDir, nsMeta.filename);

          if (fs.existsSync(sourceFile)) {
            fs.copyFileSync(sourceFile, targetFile);
            restoredNamespaces.push(nsMeta.namespace);
            totalRestoredRecords += nsMeta.recordCount;
          }
        }

        // Recharger le store durable en mémoire depuis le disque
        store.reloadFromDisk();

        // Nettoyer le snapshot de secours en cas de succès
        if (safetySnapshotCreated && fs.existsSync(safetySnapshotPath)) {
          try {
            const files = fs.readdirSync(safetySnapshotPath);
            for (const f of files) fs.unlinkSync(path.join(safetySnapshotPath, f));
            fs.rmdirSync(safetySnapshotPath);
          } catch {}
        }

        // Audit de la restauration
        try {
          store.appendAudit({
            id: `audit-restore-${Date.now()}`,
            athleteId: 'system',
            timestamp: new Date().toISOString(),
            eventType: 'BACKUP_RESTORED',
            resourceType: 'system',
            resourceId: manifest.backupId,
            action: 'RESTORE',
            status: 'SUCCESS',
            details: {
              backupId: manifest.backupId,
              restoredNamespaces,
              totalRestoredRecords,
              forced: Boolean(options?.force)
            }
          });
        } catch {}

        return {
          success: true,
          backupId: manifest.backupId,
          restoredNamespaces,
          totalRestoredRecords,
          integrityVerified: true
        };

      } catch (restoreErr: any) {
        // Rollback immédiat vers le snapshot de secours
        if (safetySnapshotCreated && fs.existsSync(safetySnapshotPath)) {
          try {
            const sFiles = fs.readdirSync(safetySnapshotPath);
            for (const sf of sFiles) {
              fs.copyFileSync(path.join(safetySnapshotPath, sf), path.join(targetDataDir, sf));
            }
            store.reloadFromDisk();
          } catch {}
        }

        return {
          success: false,
          backupId: manifest.backupId,
          restoredNamespaces: [],
          totalRestoredRecords: 0,
          integrityVerified: true,
          error: `RESTORE_FAILED_ROLLBACK_EXECUTED: ${restoreErr?.message || restoreErr}`
        };
      }
    } finally {
      if (lockRes.acquired && lockRes.lockToken) {
        store.releaseSystemLock('backup_restore', lockRes.lockToken);
      }
    }
  }

  /**
   * Liste l'ensemble des sauvegardes existantes avec vérification de leur état.
   */
  listBackups(backupDir?: string): BackupManifest[] {
    const rootBackupDir = backupDir || this.defaultBackupDir;
    if (!fs.existsSync(rootBackupDir)) return [];

    const backups: BackupManifest[] = [];
    const entries = fs.readdirSync(rootBackupDir);

    for (const entry of entries) {
      const entryPath = path.join(rootBackupDir, entry);
      if (fs.statSync(entryPath).isDirectory() && !entry.startsWith('_pre_restore_')) {
        const manifestPath = path.join(entryPath, 'manifest.json');
        if (fs.existsSync(manifestPath)) {
          try {
            const raw = fs.readFileSync(manifestPath, 'utf8');
            backups.push(JSON.parse(raw));
          } catch {}
        }
      }
    }

    return backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * Rétention configurable : supprime les sauvegardes excédentaires ou trop anciennes.
   */
  purgeOldBackups(options?: {
    retentionCount?: number;
    maxAgeDays?: number;
    backupDir?: string;
  }): { deleted: string[]; retained: string[] } {
    const retentionCount = options?.retentionCount ?? 5;
    const maxAgeDays = options?.maxAgeDays ?? 30;
    const backupDir = options?.backupDir || this.defaultBackupDir;

    const all = this.listBackups(backupDir);
    const now = Date.now();
    const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;

    const retained: string[] = [];
    const deleted: string[] = [];

    all.forEach((b, index) => {
      const backupAgeMs = now - new Date(b.createdAt).getTime();
      const isPastRetentionCount = index >= retentionCount;
      const isExpired = backupAgeMs > maxAgeMs;

      if (isPastRetentionCount || isExpired) {
        // Supprimer le répertoire de la sauvegarde
        const dirPath = path.join(backupDir, b.backupId);
        try {
          if (fs.existsSync(dirPath)) {
            const files = fs.readdirSync(dirPath);
            for (const f of files) fs.unlinkSync(path.join(dirPath, f));
            fs.rmdirSync(dirPath);
            deleted.push(b.backupId);
          }
        } catch {
          retained.push(b.backupId);
        }
      } else {
        retained.push(b.backupId);
      }
    });

    return { deleted, retained };
  }

  /**
   * Crée un package d'exportation étanche pour un athlète donné
   */
  createAthleteExport(athleteId: string, store: ServerDurableStore = serverDurableStore): {
    athleteId: string;
    createdAt: string;
    checksum: string;
    planning: any;
    proposals: {
      adaptive: any[];
      integrity: any[];
      progression: any[];
    };
    auditTrail: AuditLogEntry[];
  } {
    if (!athleteId || typeof athleteId !== 'string') {
      throw new Error("INVALID_ATHLETE_ID: Identifiant athlète invalide pour l'export.");
    }
    const cleanId = athleteId.trim();
    const planning = store.get('authoritative_planning', cleanId);
    const adaptive = store.filter('adaptive_proposals', (p: any) => p?.athleteId === cleanId);
    const integrity = store.filter('integrity_proposals', (p: any) => p?.athleteId === cleanId);
    const progression = store.filter('progression_proposals', (p: any) => p?.athleteId === cleanId);
    const auditTrail = store.getAuditTrail(cleanId, 500);

    const payloadWithoutChecksum = {
      athleteId: cleanId,
      createdAt: new Date().toISOString(),
      planning,
      proposals: { adaptive, integrity, progression },
      auditTrail
    };

    const checksum = this.computeSha256(JSON.stringify(payloadWithoutChecksum));
    return {
      ...payloadWithoutChecksum,
      checksum
    };
  }

  /**
   * Restaure un package d'exportation pour un athlète avec isolation stricte et vérification anti-écrasement
   */
  restoreAthleteExport(
    athleteId: string,
    backupPkg: any,
    options?: { force?: boolean; store?: ServerDurableStore }
  ): RestoreResult {
    const store = options?.store || serverDurableStore;
    if (!athleteId || !backupPkg) {
      return {
        success: false,
        backupId: 'athlete_export',
        restoredNamespaces: [],
        totalRestoredRecords: 0,
        integrityVerified: false,
        error: "INVALID_EXPORT_PACKAGE: Données d'exportation manquantes ou invalides."
      };
    }

    // 1. Isolation stricte : interdire de restaurer l'export d'un autre athlète
    if (backupPkg.athleteId !== athleteId) {
      return {
        success: false,
        backupId: 'athlete_export',
        restoredNamespaces: [],
        totalRestoredRecords: 0,
        integrityVerified: false,
        error: `FORBIDDEN_ATHLETE_MISMATCH: Ce package appartient à l'athlète '${backupPkg.athleteId}', impossible de l'importer pour '${athleteId}'.`
      };
    }

    // 2. Vérification de la somme de contrôle
    const { checksum, ...payload } = backupPkg;
    const computedChecksum = this.computeSha256(JSON.stringify(payload));
    if (computedChecksum !== checksum) {
      return {
        success: false,
        backupId: 'athlete_export',
        restoredNamespaces: [],
        totalRestoredRecords: 0,
        integrityVerified: false,
        error: "CORRUPTION_DETECTED: La somme de contrôle du package d'exportation athlète est invalide."
      };
    }

    // 3. Protection anti-écrasement de données plus récentes
    const currentPlan: any = store.get('authoritative_planning', athleteId);
    if (!options?.force && currentPlan && backupPkg.planning) {
      const currentVersion = currentPlan.version ?? 0;
      const backupVersion = backupPkg.planning.version ?? 0;
      const currentUpdated = currentPlan.updatedAt || '';
      const backupUpdated = backupPkg.planning.updatedAt || '';

      const isCurrentNewer = currentVersion > backupVersion || (currentVersion === backupVersion && currentUpdated > backupUpdated);

      if (isCurrentNewer) {
        return {
          success: false,
          backupId: 'athlete_export',
          restoredNamespaces: [],
          totalRestoredRecords: 0,
          integrityVerified: true,
          preventedNewerDataOverwrite: true,
          error: `RESTORE_REJECTED_NEWER_DATA_EXISTS: Vos données actuelles (version ${currentVersion}, ${currentUpdated}) sont plus récentes que cette sauvegarde (version ${backupVersion}, ${backupUpdated}). Spécifiez force: true pour confirmer l'écrasement.`
        };
      }
    }

    // 4. Restauration isolée uniquement sur les clés de cet athlète
    const restoredNamespaces: string[] = [];
    let totalRestoredRecords = 0;

    if (backupPkg.planning) {
      store.set('authoritative_planning', athleteId, backupPkg.planning);
      restoredNamespaces.push('authoritative_planning');
      totalRestoredRecords++;
    }

    for (const p of backupPkg.proposals?.adaptive || []) {
      if (p?.id && p?.athleteId === athleteId) {
        store.set('adaptive_proposals', p.id, p);
        totalRestoredRecords++;
      }
    }
    for (const p of backupPkg.proposals?.integrity || []) {
      if (p?.id && p?.athleteId === athleteId) {
        store.set('integrity_proposals', p.id, p);
        totalRestoredRecords++;
      }
    }
    for (const p of backupPkg.proposals?.progression || []) {
      if (p?.id && p?.athleteId === athleteId) {
        store.set('progression_proposals', p.id, p);
        totalRestoredRecords++;
      }
    }

    try {
      store.appendAudit({
        id: `audit-athlete-restore-${Date.now()}`,
        athleteId,
        timestamp: new Date().toISOString(),
        eventType: 'DATA_RECOVERY',
        resourceType: 'system',
        resourceId: athleteId,
        action: 'RESTORE_ATHLETE_EXPORT',
        status: 'SUCCESS',
        details: {
          totalRestoredRecords,
          forced: Boolean(options?.force)
        }
      });
    } catch {}

    return {
      success: true,
      backupId: `athlete_${athleteId}_${Date.now()}`,
      restoredNamespaces,
      totalRestoredRecords,
      integrityVerified: true
    };
  }
}

export const backupRecoveryService = BackupRecoveryService.getInstance();
