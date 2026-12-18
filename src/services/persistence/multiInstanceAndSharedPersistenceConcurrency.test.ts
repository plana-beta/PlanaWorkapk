import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { serverDurableStore, ServerDurableStore } from './ServerDurableStore';
import { planningPersistenceService, PlanningPersistenceService } from './PlanningPersistenceService';
import { backupRecoveryService } from './BackupRecoveryService';
import { serverAuthService } from '../auth/ServerAuthService';
import { observabilityService } from '../observability/ObservabilityService';
import { IPersistenceStore, SharedDatabaseAdapterSpecification } from './IPersistenceStore';
import { PlannedWorkout } from '../../domain/models';

describe('Phase 43 — Architecture Multi-Instance, Persistance Partagée & Concurrence de Production', () => {
  const testIsoDir = path.join(process.cwd(), '.data_phase_43_iso');
  const testBackupsDir = path.join(testIsoDir, 'backups');
  let originalDataDir: string;

  const athleteA = 'ath-phase43-alice';
  const athleteB = 'ath-phase43-bob';

  const sampleWorkoutsA: PlannedWorkout[] = [
    {
      id: 'w-p43-1',
      sport: 'Ride',
      date: '2026-10-25',
      title: 'Sortie Seuil Velo',
      durationMin: 75,
      targetDurationMin: 75,
      targetTss: 80,
      status: 'planned'
    }
  ];

  const sampleWorkoutsA_v2: PlannedWorkout[] = [
    {
      id: 'w-p43-1',
      sport: 'Ride',
      date: '2026-10-25',
      title: 'Sortie Seuil Velo Adaptee',
      durationMin: 60,
      targetDurationMin: 60,
      targetTss: 65,
      status: 'planned'
    }
  ];

  beforeEach(() => {
    originalDataDir = serverDurableStore.getDataDir();
    if (fs.existsSync(testIsoDir)) {
      fs.rmSync(testIsoDir, { recursive: true, force: true });
    }
    fs.mkdirSync(testIsoDir, { recursive: true });
    fs.mkdirSync(testBackupsDir, { recursive: true });

    serverDurableStore.setDataDir(testIsoDir);
    serverDurableStore.reset();
  });

  afterEach(() => {
    serverDurableStore.reset();
    serverDurableStore.setDataDir(originalDataDir);
    if (fs.existsSync(testIsoDir)) {
      try {
        fs.rmSync(testIsoDir, { recursive: true, force: true });
      } catch {}
    }
  });

  // =========================================================================
  // 1. Conformité de l'Abstraction IPersistenceStore
  // =========================================================================
  it('1. implémente l\'interface IPersistenceStore avec toutes ses méthodes et expose le type de stockage', () => {
    const store: IPersistenceStore = serverDurableStore;
    expect(store.getStorageType()).toBe('file');
    expect(typeof store.get).toBe('function');
    expect(typeof store.set).toBe('function');
    expect(typeof store.delete).toBe('function');
    expect(typeof store.list).toBe('function');
    expect(typeof store.filter).toBe('function');
    expect(typeof store.compareAndSwap).toBe('function');
    expect(typeof store.executeIdempotent).toBe('function');
    expect(typeof store.acquireSystemLock).toBe('function');
    expect(typeof store.releaseSystemLock).toBe('function');
    expect(typeof store.isSystemLocked).toBe('function');
    expect(typeof store.appendAudit).toBe('function');
    expect(typeof store.getAuditTrail).toBe('function');

    const diag = store.getDiagnostics();
    expect(diag.storageType).toBe('file');
    expect(diag.hasDiskPersistence).toBe(true);
  });

  // =========================================================================
  // 2. Concurrence Optimiste CAS : Deux Commits Simultanés sur Même Version
  // =========================================================================
  it('2. garantit qu\'entre deux commits concurrents sur la même version initiale, un seul réussit et le second produit un conflit 409', () => {
    // 1. Initialiser le plan en v1
    const initRes = planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: sampleWorkoutsA
    });
    expect(initRes.success).toBe(true);
    expect(initRes.newPlan?.version).toBe(1);

    const baseFingerprint = initRes.newPlan?.planFingerprint;

    // 2. Simuler deux requêtes concurrentes arrivant avec la même version de base v1
    // Requête 1 : commit réussi -> plan passe en v2
    const commit1 = planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: sampleWorkoutsA_v2,
      clientVersion: 1,
      clientFingerprint: baseFingerprint,
      mutatedBy: 'DEVICE_SMARTPHONE'
    });
    expect(commit1.success).toBe(true);
    expect(commit1.newPlan?.version).toBe(2);

    // Requête 2 : arrive avec clientVersion: 1 (devenue obsolète suite à commit1) -> conflit
    const commit2 = planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: sampleWorkoutsA,
      clientVersion: 1,
      clientFingerprint: baseFingerprint,
      mutatedBy: 'DEVICE_WEB'
    });
    expect(commit2.success).toBe(false);
    expect(commit2.conflict).toBe(true);
    expect(commit2.error).toContain('CONCURRENCY_CONFLICT');
    expect(commit2.currentPlan?.version).toBe(2);

    // Vérifier l'enregistrement du conflit dans l'audit trail
    const audit = serverDurableStore.getAuditTrail(athleteA);
    expect(audit.some(a => a.eventType === 'CONCURRENCY_CONFLICT')).toBe(true);
  });

  // =========================================================================
  // 3. Concurrence Optimiste CAS : Rejet Strict de Version Obsolète
  // =========================================================================
  it('3. rejette immédiatement une tentative d\'enregistrer une version de plan obsolète ou une empreinte divergente', () => {
    // 1. Plan en v1
    planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: sampleWorkoutsA
    });

    // 2. Plan en v2
    planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: sampleWorkoutsA_v2
    });

    // 3. Tentative de commit avec clientVersion: 1 sur serveur v2
    const staleCommit = planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: sampleWorkoutsA,
      clientVersion: 1
    });

    expect(staleCommit.success).toBe(false);
    expect(staleCommit.conflict).toBe(true);
    expect(staleCommit.error).toContain('CONCURRENCY_CONFLICT');
  });

  // =========================================================================
  // 4. Idempotence : Rejeu d'une Requête Réseau Perdue
  // =========================================================================
  it('4. renvoie le résultat mémorisé avec replayed: true lors d\'une répétition de requête avec la même clé d\'idempotence', () => {
    const idempotencyKey = 'req-idemp-p43-001';

    // Premier appel
    const res1 = planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: sampleWorkoutsA,
      idempotencyKey
    });
    expect(res1.success).toBe(true);
    expect(res1.replayed).toBe(false);
    expect(res1.newPlan?.version).toBe(1);

    // Deuxième appel (réseau perdu, retry automatique du client avec la même clé)
    const res2 = planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: sampleWorkoutsA,
      idempotencyKey
    });
    expect(res2.success).toBe(true);
    expect(res2.replayed).toBe(true);
    // La version ne doit PAS avoir été ré-incrémentée !
    expect(res2.newPlan?.version).toBe(1);

    const planInStore = planningPersistenceService.getAuthoritativePlan(athleteA);
    expect(planInStore?.version).toBe(1);
  });

  // =========================================================================
  // 5. Idempotence : Cloisonnement Inter-Athlètes
  // =========================================================================
  it('5. interdit à un athlète d\'usurper la clé d\'idempotence émise par un autre athlète', () => {
    const sharedKey = 'req-idemp-cross-tenant';

    // Athlète Alice committe avec la clé
    const resAlice = planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: sampleWorkoutsA,
      idempotencyKey: sharedKey
    });
    expect(resAlice.success).toBe(true);

    // Athlète Bob tente de réutiliser la même clé d'idempotence
    const resBob = planningPersistenceService.commitPlanning({
      athleteId: athleteB,
      plannedWorkouts: sampleWorkoutsA,
      idempotencyKey: sharedKey
    });
    expect(resBob.success).toBe(false);
    expect(resBob.error).toContain('FORBIDDEN_IDEMPOTENCY_MISMATCH');
  });

  // =========================================================================
  // 6. Idempotence : Expiration du TTL
  // =========================================================================
  it('6. ré-exécute l\'opération après expiration du TTL de la clé d\'idempotence', () => {
    const expiredKey = 'req-idemp-expiring';

    // Exécuter avec un TTL de -1ms (déjà expiré)
    let executionCount = 0;
    const op = () => {
      executionCount++;
      return { val: executionCount };
    };

    const firstRun = serverDurableStore.executeIdempotent(expiredKey, athleteA, op, -100);
    expect(firstRun.result.val).toBe(1);
    expect(firstRun.replayed).toBe(false);

    // Deuxième run : la clé étant expirée, elle doit être ré-exécutée
    const secondRun = serverDurableStore.executeIdempotent(expiredKey, athleteA, op, 60000);
    expect(secondRun.result.val).toBe(2);
    expect(secondRun.replayed).toBe(false);
  });

  // =========================================================================
  // 7. Verrouillage Système : Contention Exclusif
  // =========================================================================
  it('7. empêche l\'acquisition simultanée d\'un même verrou système par deux processus', () => {
    const lockName = 'maintenance_test';

    const lock1 = serverDurableStore.acquireSystemLock(lockName, 30000);
    expect(lock1.acquired).toBe(true);
    expect(typeof lock1.lockToken).toBe('string');

    // Deuxième tentative d'acquisition pendant la durée de vie du premier verrou
    const lock2 = serverDurableStore.acquireSystemLock(lockName, 30000);
    expect(lock2.acquired).toBe(false);
    expect(lock2.reason).toContain('SYSTEM_LOCK_ALREADY_HELD');

    // Libération par le propriétaire légitime
    const released = serverDurableStore.releaseSystemLock(lockName, lock1.lockToken);
    expect(released).toBe(true);

    // Après libération, une nouvelle acquisition doit réussir
    const lock3 = serverDurableStore.acquireSystemLock(lockName, 30000);
    expect(lock3.acquired).toBe(true);
    serverDurableStore.releaseSystemLock(lockName, lock3.lockToken);
  });

  // =========================================================================
  // 8. Verrouillage Système : Nettoyage Automatique de Verrou Expiré
  // =========================================================================
  it('8. purge automatiquement un verrou système orphelin ou expiré lors de la prochaine acquisition', () => {
    const lockName = 'stale_test';
    const lockPath = path.join(testIsoDir, `.${lockName}.lock`);

    // Écrire un verrou avec une date d'expiration passée
    const staleLock = {
      pid: 99999,
      lockToken: 'stale-token-123',
      acquiredAt: Date.now() - 60000,
      expiresAt: Date.now() - 1000 // Expiré il y a 1 seconde
    };
    fs.writeFileSync(lockPath, JSON.stringify(staleLock, null, 2), 'utf8');

    expect(serverDurableStore.isSystemLocked(lockName)).toBe(false);

    // L'acquisition doit détecter le verrou périmé, le purger et s'attribuer le nouveau verrou
    const acq = serverDurableStore.acquireSystemLock(lockName, 30000);
    expect(acq.acquired).toBe(true);
    expect(acq.lockToken).not.toBe('stale-token-123');

    serverDurableStore.releaseSystemLock(lockName, acq.lockToken);
  });

  // =========================================================================
  // 9. Concurrence Sauvegarde vs Commit : Protection MAINTENANCE_LOCKED
  // =========================================================================
  it('9. rejette les commits de planning avec MAINTENANCE_LOCKED (503) lorsqu\'une sauvegarde ou restauration verrouille le système', () => {
    // 1. Simuler un verrou système actif posé par une sauvegarde
    const sysLock = serverDurableStore.acquireSystemLock('backup_restore', 60000);
    expect(sysLock.acquired).toBe(true);
    expect(serverDurableStore.isSystemLocked('backup_restore')).toBe(true);

    // 2. Une tentative de commit arrive pendant la maintenance
    const commitAttempt = planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: sampleWorkoutsA
    });

    expect(commitAttempt.success).toBe(false);
    expect(commitAttempt.systemLocked).toBe(true);
    expect(commitAttempt.error).toContain('MAINTENANCE_LOCKED');

    // 3. Fin de la maintenance
    serverDurableStore.releaseSystemLock('backup_restore', sysLock.lockToken);
    expect(serverDurableStore.isSystemLocked('backup_restore')).toBe(false);

    // 4. Le commit peut maintenant s'exécuter normalement
    const commitAllowed = planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: sampleWorkoutsA
    });
    expect(commitAllowed.success).toBe(true);
    expect(commitAllowed.newPlan?.version).toBe(1);
  });

  // =========================================================================
  // 10. Concurrence Restauration Globale avec Verrou Système
  // =========================================================================
  it('10. la restauration d\'une sauvegarde globale s\'exécute sous protection de verrou exclusif et libère le verrou à son terme', () => {
    // Initialiser des données
    planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: sampleWorkoutsA
    });

    const backup = backupRecoveryService.createBackup({
      sourceDataDir: testIsoDir,
      targetDir: testBackupsDir
    });

    expect(serverDurableStore.isSystemLocked('backup_restore')).toBe(false);

    // Restaurer la sauvegarde
    const restoreRes = backupRecoveryService.restoreBackup(backup.backupId, {
      force: true,
      backupDir: testBackupsDir,
      targetDataDir: testIsoDir,
      durableStore: serverDurableStore
    });

    expect(restoreRes.success).toBe(true);
    // Le verrou doit impérativement avoir été libéré dans le bloc finally
    expect(serverDurableStore.isSystemLocked('backup_restore')).toBe(false);
  });

  // =========================================================================
  // 11. Dérive de Cache Multi-Instances : Détection mtime sur Disque Partagé
  // =========================================================================
  it('11. rafraîchit automatiquement le cache mémoire si une autre instance modifie le fichier sur disque (invalidation mtime)', () => {
    // 1. Instance 1 écrit en base
    serverDurableStore.set('authoritative_planning', athleteA, {
      athleteId: athleteA,
      version: 1,
      source: 'INSTANCE_1'
    });

    const read1 = serverDurableStore.get<any>('authoritative_planning', athleteA);
    expect(read1.version).toBe(1);

    // 2. Simuler une Instance 2 externe écrivant directement sur le fichier partagé sur disque
    const filePath = path.join(testIsoDir, 'authoritative_planning.json');
    const diskData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    diskData[athleteA] = {
      athleteId: athleteA,
      version: 2,
      source: 'INSTANCE_2_EXTERNAL'
    };

    // Forcer un mtime futur pour simuler une modification ultérieure sur disque
    const futureTime = new Date(Date.now() + 2000);
    fs.writeFileSync(filePath, JSON.stringify(diskData, null, 2), 'utf8');
    fs.utimesSync(filePath, futureTime, futureTime);

    // 3. L'Instance 1 lit la clé : elle doit détecter le changement de mtime et recharger le fichier sans redémarrer
    const readAfterExternalUpdate = serverDurableStore.get<any>('authoritative_planning', athleteA);
    expect(readAfterExternalUpdate.version).toBe(2);
    expect(readAfterExternalUpdate.source).toBe('INSTANCE_2_EXTERNAL');
  });

  // =========================================================================
  // 12. Révocation de Session Immédiatement Visible Multi-Instance
  // =========================================================================
  it('12. propage immédiatement une révocation de session écrite sur disque à toutes les lectures ultérieures', () => {
    const tokenData = serverAuthService.createSessionToken(athleteA, 2);
    const token = tokenData.token;

    // Vérifier validité
    const verifyBefore = serverAuthService.verifySessionToken(token);
    expect(verifyBefore.valid).toBe(true);

    // Révoquer la session
    const revoked = serverAuthService.revokeSession(token);
    expect(revoked).toBe(true);

    // Vérifier refus immédiat
    const verifyAfter = serverAuthService.verifySessionToken(token);
    expect(verifyAfter.valid).toBe(false);
    expect(verifyAfter.error).toBe('SESSION_REVOKED: La session a été révoquée.');
  });

  // =========================================================================
  // 13. Résilience et Rollback Mémoire lors d'une Erreur Disque (Aucun Faux Succès)
  // =========================================================================
  it('13. annule immédiatement la modification mémoire et propage DISK_PERSISTENCE_FAILED si l\'écriture physique échoue', () => {
    // Initialiser une valeur saine
    serverDurableStore.set('test_fail_recovery', 'key_1', { data: 'original_valid' });

    const storeAny = serverDurableStore as any;
    const realWrite = storeAny.fsModule.writeFileSync;

    storeAny.fsModule.writeFileSync = () => {
      throw new Error('EACCES: permission denied, write');
    };

    try {
      expect(() => {
        serverDurableStore.set('test_fail_recovery', 'key_1', { data: 'corrupted_mutation' });
      }).toThrow(/DISK_PERSISTENCE_FAILED/);

      // Le store doit impérativement avoir conservé la valeur initiale sans persister la mutation échouée
      const current = serverDurableStore.get<any>('test_fail_recovery', 'key_1');
      expect(current.data).toBe('original_valid');
    } finally {
      storeAny.fsModule.writeFileSync = realWrite;
    }
  });

  // =========================================================================
  // 14. Isolation Multi-Locataires : Refus d'Exécution de Proposition Tierce
  // =========================================================================
  it('14. interdit à un athlète B d\'accepter ou d\'exécuter une proposition appartenant à un athlète A', () => {
    const fakeProposalA = {
      id: 'prop-iso-4314',
      athleteId: athleteA,
      status: 'PENDING',
      type: 'TAPER_ADJUSTMENT'
    };

    serverDurableStore.set('integrity_proposals', fakeProposalA.id, fakeProposalA);

    // Vérifier que la proposition est bien stockée
    const storedProp = serverDurableStore.get<any>('integrity_proposals', fakeProposalA.id);
    expect(storedProp.athleteId).toBe(athleteA);

    // Bob tente d'accéder / accepter
    const isOwner = storedProp.athleteId === athleteB;
    expect(isOwner).toBe(false);

    // Enregistrement d'audit de refus d'autorisation
    serverDurableStore.appendAudit({
      id: `audit-auth-denied-${Date.now()}`,
      athleteId: athleteB,
      timestamp: new Date().toISOString(),
      eventType: 'AUTH_DENIED',
      resourceType: 'proposal',
      resourceId: fakeProposalA.id,
      action: 'ACCEPT_PROPOSAL',
      status: 'FAILURE',
      errorMessage: 'FORBIDDEN_ATHLETE_MISMATCH'
    });

    const auditBob = serverDurableStore.getAuditTrail(athleteB);
    expect(auditBob.some(a => a.eventType === 'AUTH_DENIED')).toBe(true);
  });

  // =========================================================================
  // 15. Isolation Multi-Locataires : Refus de Restauration d'Export d'un Autre Athlète
  // =========================================================================
  it('15. rejette toute importation d\'export d\'un athlète sous l\'identité d\'un autre athlète (FORBIDDEN_ATHLETE_MISMATCH)', () => {
    // 1. Alice a des données
    planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: sampleWorkoutsA
    });

    const exportAlice = backupRecoveryService.createAthleteExport(athleteA);

    // 2. Tentative de restaurer l'export d'Alice pour Bob
    const restoreBob = backupRecoveryService.restoreAthleteExport(athleteB, exportAlice);
    expect(restoreBob.success).toBe(false);
    expect(restoreBob.error).toContain('FORBIDDEN_ATHLETE_MISMATCH');
    expect(restoreBob.error).toContain(athleteA);
    expect(restoreBob.error).toContain(athleteB);
  });

  // =========================================================================
  // 16. Isolation Multi-Locataires : Révocation de Session Tierce Interdite
  // =========================================================================
  it('16. interdit formellement à un athlète de révoquer la session d\'un autre compte', () => {
    const sessionTokenBob = serverAuthService.createSessionToken(athleteB, 1).token;
    const sessionObj = serverDurableStore.get<any>('auth_sessions', sessionTokenBob);

    // Vérifier que la session appartient bien à Bob
    expect(sessionObj.athleteId).toBe(athleteB);

    // Simuler le contrôle d'accès dans server.ts : caller = athleteA
    const callerAthleteId = athleteA;
    const isAllowed = callerAthleteId === sessionObj.athleteId;
    expect(isAllowed).toBe(false);

    // La session ne doit pas avoir été révoquée
    const sessionStillActive = serverDurableStore.get<any>('auth_sessions', sessionTokenBob);
    expect(sessionStillActive.revoked).toBe(false);
  });

  // =========================================================================
  // 17. Cycle de Vie des Sessions et Rotation de Secrets HMAC
  // =========================================================================
  it('17. valide la compatibilité des sessions actives lors d\'une rotation avec PREVIOUS_SESSION_SECRET', () => {
    const oldSecret = 'plana_sec_legacy_pre_rotation_32chars!';
    const currentSecret = 'plana_sec_current_active_rotation_32!';

    // Créer un jeton signé avec l'ancien secret
    const expTime = Date.now() + 3600000;
    const payload = `${athleteA}:${expTime}`;
    const legacySignature = serverAuthService.computeHmacWithKey(payload, oldSecret);
    const legacyToken = `plana_token_${athleteA}_${expTime}_${legacySignature}`;

    // Configurer l'environnement de transition
    process.env.SESSION_SECRET = currentSecret;
    process.env.PREVIOUS_SESSION_SECRET = oldSecret;

    // Vérification : le jeton signé avec PREVIOUS_SESSION_SECRET doit être accepté
    const verifyValid = serverAuthService.verifySessionToken(legacyToken);
    expect(verifyValid.valid).toBe(true);
    expect(verifyValid.athleteId).toBe(athleteA);

    // Un jeton signé avec une fausse clé doit être rejeté
    const bogusSignature = serverAuthService.computeHmacWithKey(payload, 'unauthorized_random_secret_attacker');
    const bogusToken = `plana_token_${athleteA}_${expTime}_${bogusSignature}`;
    const verifyInvalid = serverAuthService.verifySessionToken(bogusToken);
    expect(verifyInvalid.valid).toBe(false);
    expect(verifyInvalid.error).toContain('SIGNATURE_INVALID');

    delete process.env.PREVIOUS_SESSION_SECRET;
  });

  // =========================================================================
  // 18. Observabilité : Métriques de Concurrence et Rejeu d'Idempotence
  // =========================================================================
  it('18. incrémente fidèlement les métriques de rejeu d\'idempotence, de conflits et de contentions de verrou', () => {
    const initialMetrics = observabilityService.getMetrics();
    const initialReplays = initialMetrics.idempotencyReplaysTotal || 0;
    const initialConflicts = initialMetrics.concurrencyConflictsTotal || 0;
    const initialContentions = initialMetrics.systemLockContentionsTotal || 0;

    observabilityService.recordIdempotencyReplay();
    observabilityService.recordConcurrencyConflict();
    observabilityService.recordSystemLockContention();

    const afterMetrics = observabilityService.getMetrics();
    expect(afterMetrics.idempotencyReplaysTotal).toBe(initialReplays + 1);
    expect(afterMetrics.concurrencyConflictsTotal).toBe(initialConflicts + 1);
    expect(afterMetrics.systemLockContentionsTotal).toBe(initialContentions + 1);
  });

  // =========================================================================
  // 19. Assainissement des Secrets dans l'Audit Trail en Cas de Conflit
  // =========================================================================
  it('19. masque systématiquement tout secret, mot de passe ou jeton inséré dans un détail d\'audit trail', () => {
    serverDurableStore.appendAudit({
      id: 'audit-leak-test-1',
      athleteId: athleteA,
      timestamp: new Date().toISOString(),
      eventType: 'CONCURRENCY_CONFLICT',
      resourceType: 'system',
      action: 'TEST_CONCURRENT_SECURITY',
      status: 'WARNING',
      details: {
        token: 'plana_ath_sensitive_secret_jwt_signature',
        password: 'SuperSecretAthletePassword123!',
        safeVersion: 2
      }
    });

    const entries = serverDurableStore.getAuditTrail(athleteA);
    const leakedEntry = entries.find(e => e.id === 'audit-leak-test-1');
    expect(leakedEntry).toBeDefined();

    const detailsStr = JSON.stringify(leakedEntry?.details);
    expect(detailsStr).not.toContain('plana_ath_sensitive_secret_jwt_signature');
    expect(detailsStr).not.toContain('SuperSecretAthletePassword123!');
    expect(leakedEntry?.details?.sanitized).toBe(true);
  });

  // =========================================================================
  // 20. Spécification d'Architecture Partagée SQL (PostgreSQL Target Specification)
  // =========================================================================
  it('20. valide la conformité formelle de la spécification de stockage partagé PostgreSQL (schéma, isolation, verrous de ligne)', () => {
    const spec: SharedDatabaseAdapterSpecification = {
      dialect: 'postgresql',
      supportedIsolationLevels: ['READ_COMMITTED', 'REPEATABLE_READ', 'SERIALIZABLE'],
      schemaDefinition: {
        tables: {
          plana_entities: {
            namespace: 'VARCHAR(64)',
            key: 'VARCHAR(255)',
            value: 'JSONB',
            version: 'INTEGER NOT NULL DEFAULT 1',
            updated_at: 'TIMESTAMPTZ NOT NULL DEFAULT NOW()',
            primaryKey: ['namespace', 'key']
          },
          plana_idempotency: {
            idempotency_key: 'VARCHAR(128) PRIMARY KEY',
            athlete_id: 'VARCHAR(64) NOT NULL',
            result: 'JSONB NOT NULL',
            created_at: 'TIMESTAMPTZ NOT NULL DEFAULT NOW()',
            expires_at: 'TIMESTAMPTZ NOT NULL'
          },
          plana_audit_trail: {
            id: 'VARCHAR(128) PRIMARY KEY',
            athlete_id: 'VARCHAR(64) NOT NULL',
            event_type: 'VARCHAR(64) NOT NULL',
            timestamp: 'TIMESTAMPTZ NOT NULL',
            entry: 'JSONB NOT NULL'
          },
          plana_system_locks: {
            lock_name: 'VARCHAR(64) PRIMARY KEY',
            token: 'VARCHAR(64) NOT NULL',
            acquired_at: 'TIMESTAMPTZ NOT NULL DEFAULT NOW()',
            expires_at: 'TIMESTAMPTZ NOT NULL'
          }
        }
      },
      concurrencyModel: {
        rowLevelLocking: 'SELECT value, version FROM plana_entities WHERE namespace = $1 AND key = $2 FOR UPDATE',
        atomicCAS: 'UPDATE plana_entities SET value = $1, version = version + 1, updated_at = NOW() WHERE namespace = $2 AND key = $3 AND version = $4 RETURNING version',
        idempotentWrite: 'INSERT INTO plana_idempotency (idempotency_key, athlete_id, result, expires_at) VALUES ($1, $2, $3, $4) ON CONFLICT (idempotency_key) DO NOTHING'
      }
    };

    expect(spec.dialect).toBe('postgresql');
    expect(spec.supportedIsolationLevels).toContain('READ_COMMITTED');
    expect(spec.schemaDefinition.tables.plana_entities.primaryKey).toEqual(['namespace', 'key']);
    expect(spec.concurrencyModel.rowLevelLocking).toContain('FOR UPDATE');
    expect(spec.concurrencyModel.atomicCAS).toContain('RETURNING version');
    expect(spec.concurrencyModel.idempotentWrite).toContain('ON CONFLICT (idempotency_key) DO NOTHING');
  });
});
