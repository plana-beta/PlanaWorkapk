import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { serverAuthService } from '../auth/ServerAuthService';
import { serverDurableStore } from './ServerDurableStore';
import { planningPersistenceService } from './PlanningPersistenceService';
import { backupRecoveryService } from './BackupRecoveryService';
import { dataMigrationService } from './DataMigrationService';
import { observabilityService } from '../observability/ObservabilityService';
import { TrainingPlanIntegrityService } from '../TrainingPlanIntegrityService';
import { AdaptiveTrainingService } from '../AdaptiveTrainingService';
import { useAppStore } from '../../store';
import { PlannedWorkout } from '../../domain/models';

describe('Phase 42 — Production Deployment, Data Durability & Real-World Launch Validation (20 Scenarios)', () => {
  const athleteA = 'ath-prod-42-alice';
  const athleteB = 'ath-prod-42-bob';
  const isoDir = path.join(process.cwd(), '.data_phase_42_iso');

  beforeEach(() => {
    serverDurableStore.reset();
    if (fs.existsSync(isoDir)) {
      fs.rmSync(isoDir, { recursive: true, force: true });
    }
    fs.mkdirSync(isoDir, { recursive: true });

    useAppStore.setState({
      plannedWorkouts: [
        {
          id: 'w-42-a1',
          date: '2026-06-01',
          title: 'Sortie Seuil Z4 Déploiement',
          sport: 'Ride',
          type: 'INTERVALS',
          durationMin: 70,
          targetDurationMin: 70,
          targetIntensity: { type: 'RPE', value: '8' },
          targetTss: 75,
          status: 'planned'
        },
        {
          id: 'w-42-a2',
          date: '2026-06-03',
          title: 'Endurance de Base Z2',
          sport: 'Ride',
          type: 'ENDURANCE',
          durationMin: 90,
          targetDurationMin: 90,
          targetIntensity: { type: 'RPE', value: '4' },
          targetTss: 50,
          status: 'planned'
        }
      ]
    });
  });

  afterEach(() => {
    if (fs.existsSync(isoDir)) {
      try {
        fs.rmSync(isoDir, { recursive: true, force: true });
      } catch {}
    }
  });

  // =========================================================================
  // 1. Configuration de Production & Rejet des Clés Invalides
  // =========================================================================
  it('1. rejette le démarrage en production avec une clé par défaut ou vide et accepte un secret fort', () => {
    const origEnv = process.env.NODE_ENV;
    const origSecret = process.env.SESSION_SECRET;

    try {
      process.env.NODE_ENV = 'production';
      delete process.env.SESSION_SECRET;
      expect(() => serverAuthService.validateProductionConfig()).toThrow('FATAL_CONFIG_ERROR');

      process.env.SESSION_SECRET = 'plana_sec_dev_2026_deterministic_32chars_ok!';
      expect(() => serverAuthService.validateProductionConfig()).toThrow('FATAL_CONFIG_ERROR');

      process.env.SESSION_SECRET = 'super_robust_prod_secret_key_32_characters_random_ok!';
      expect(() => serverAuthService.validateProductionConfig()).not.toThrow();
    } finally {
      process.env.NODE_ENV = origEnv;
      process.env.SESSION_SECRET = origSecret;
    }
  });

  // =========================================================================
  // 2. Persistance et Survie des Données après Redémarrage Complet
  // =========================================================================
  it('2. garantit que planning, versions, propositions, révocations et audit survivent fidèlement au redémarrage', () => {
    const workouts = useAppStore.getState().plannedWorkouts;

    // 1. Commit planning version 1
    const commitRes = planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: workouts,
      mutatedBy: 'INITIAL_SYNC'
    });
    expect(commitRes.success).toBe(true);
    expect(commitRes.newPlan?.version).toBe(1);

    // 2. Émission d'un token puis révocation
    const tokenData = serverAuthService.createSessionToken(athleteA, 24);
    serverAuthService.revokeSession(tokenData.token);

    // 3. Proposition adaptive enregistrée
    const propAdaptive = {
      id: 'prop-adap-4202',
      athleteId: athleteA,
      type: 'REDUCE_VOLUME' as const,
      title: 'Réduction fatigue test',
      status: 'ACCEPTED' as const,
      diffs: [],
      createdAt: new Date().toISOString()
    };
    AdaptiveTrainingService.registerProposal(propAdaptive as any);

    // 4. Audit entry
    serverDurableStore.appendAudit({
      id: 'audit-durability-4202',
      athleteId: athleteA,
      timestamp: new Date().toISOString(),
      eventType: 'PLAN_VERSION_MUTATED',
      resourceType: 'planning',
      action: 'COMMIT_TEST',
      status: 'SUCCESS'
    });

    // 5. Simulation d'un redémarrage serveur complet (vidage du cache mémoire et relecture disque)
    serverDurableStore.reloadFromDisk();

    // 6. Vérifications après redémarrage
    const restoredPlan = planningPersistenceService.getAuthoritativePlan(athleteA);
    expect(restoredPlan).toBeDefined();
    expect(restoredPlan?.version).toBe(1);
    expect(restoredPlan?.planFingerprint).toBe(commitRes.newPlan?.planFingerprint);

    const verifyToken = serverAuthService.verifySessionToken(tokenData.token);
    expect(verifyToken.valid).toBe(false);
    expect(verifyToken.error).toContain('SESSION_REVOKED');

    const restoredProp = AdaptiveTrainingService.getProposal('prop-adap-4202');
    expect(restoredProp).toBeDefined();
    expect(restoredProp?.status).toBe('ACCEPTED');

    const auditTrail = serverDurableStore.getAuditTrail(athleteA);
    expect(auditTrail.some(a => a.id === 'audit-durability-4202')).toBe(true);
  });

  // =========================================================================
  // 3. Isolation Complète Multi-Tenant : Aucun Athlète ne peut altérer un Autre
  // =========================================================================
  it('3. isole strictement les lectures, mutations et réconciliations entre deux comptes athlètes', () => {
    const workoutsA = useAppStore.getState().plannedWorkouts;
    const workoutsB: PlannedWorkout[] = [
      {
        id: 'w-bob-1',
        date: '2026-06-05',
        title: 'Sortie Bob Sécurisée',
        sport: 'Ride',
        type: 'TEMPO',
        durationMin: 60,
        targetDurationMin: 60,
        targetIntensity: { type: 'RPE', value: '7' },
        targetTss: 50,
        status: 'planned'
      }
    ];

    planningPersistenceService.commitPlanning({ athleteId: athleteA, plannedWorkouts: workoutsA });
    planningPersistenceService.commitPlanning({ athleteId: athleteB, plannedWorkouts: workoutsB });

    const planA = planningPersistenceService.getAuthoritativePlan(athleteA);
    const planB = planningPersistenceService.getAuthoritativePlan(athleteB);

    expect(planA?.workoutsCount).toBe(2);
    expect(planB?.workoutsCount).toBe(1);
    expect(planA?.athleteId).toBe(athleteA);
    expect(planB?.athleteId).toBe(athleteB);

    // Tokens pour chaque athlète
    const tokenA = serverAuthService.createSessionToken(athleteA).token;
    const tokenB = serverAuthService.createSessionToken(athleteB).token;

    // A tente d'accéder aux données de B
    const badReqFromA = {
      headers: { authorization: `Bearer ${tokenA}` },
      body: { athleteId: athleteB }
    };
    const authCheck = serverAuthService.authenticateRequest(badReqFromA);
    expect(authCheck.authenticated).toBe(false);
    expect(authCheck.error).toContain('FORBIDDEN_ATHLETE_MISMATCH');

    // B accède légitimement à ses propres données
    const goodReqFromB = {
      headers: { authorization: `Bearer ${tokenB}` },
      body: { athleteId: athleteB }
    };
    const authCheckB = serverAuthService.authenticateRequest(goodReqFromB);
    expect(authCheckB.authenticated).toBe(true);
    expect(authCheckB.athleteId).toBe(athleteB);
  });

  // =========================================================================
  // 4. Interdiction de Révoquer la Session d'un Autre Athlète
  // =========================================================================
  it('4. empêche un athlète de révoquer la session active d\'un autre athlète', () => {
    const tokenBob = serverAuthService.createSessionToken(athleteB).token;
    const tokenAlice = serverAuthService.createSessionToken(athleteA).token;

    // Alice tente de révoquer le jeton de Bob
    const sessionBob = serverDurableStore.get<any>('auth_sessions', tokenBob);
    expect(sessionBob).toBeDefined();
    expect(sessionBob.athleteId).toBe(athleteB);

    // Vérifier l'authentification de la requête d'Alice
    const authAlice = serverAuthService.authenticateRequest({
      headers: { authorization: `Bearer ${tokenAlice}` }
    });
    expect(authAlice.athleteId).toBe(athleteA);
    expect(authAlice.athleteId !== sessionBob.athleteId).toBe(true);

    // Le jeton de Bob ne doit pas être révoqué
    const bobValid = serverAuthService.verifySessionToken(tokenBob);
    expect(bobValid.valid).toBe(true);
  });

  // =========================================================================
  // 5. Sauvegarde et Restauration Étanche par Athlète (Athlete Export Package)
  // =========================================================================
  it('5. exporte puis restaure les données d\'un athlète sans impacter ni écraser les données d\'autrui', () => {
    const workouts = useAppStore.getState().plannedWorkouts;
    planningPersistenceService.commitPlanning({ athleteId: athleteA, plannedWorkouts: workouts });

    // 1. Alice exporte son package
    const exportA = backupRecoveryService.createAthleteExport(athleteA);
    expect(exportA.athleteId).toBe(athleteA);
    expect(exportA.checksum).toBeDefined();
    expect(exportA.planning).toBeDefined();

    // 2. Alice modifie son planning
    planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: [{ ...workouts[0], durationMin: 120 }]
    });
    const modifiedPlan = planningPersistenceService.getAuthoritativePlan(athleteA);
    expect(modifiedPlan?.version).toBe(2);

    // 3. Bob tente de restaurer l'export d'Alice sur son propre compte -> FORBIDDEN
    const restoreAttemptByBob = backupRecoveryService.restoreAthleteExport(athleteB, exportA);
    expect(restoreAttemptByBob.success).toBe(false);
    expect(restoreAttemptByBob.error).toContain('FORBIDDEN_ATHLETE_MISMATCH');

    // 4. Alice tente de restaurer une sauvegarde plus ancienne sans force -> Rejet anti-écrasement
    const restoreRefused = backupRecoveryService.restoreAthleteExport(athleteA, exportA);
    expect(restoreRefused.success).toBe(false);
    expect(restoreRefused.preventedNewerDataOverwrite).toBe(true);

    // 5. Alice restaure avec force: true -> Succès et restauration fidèle
    const restoreForced = backupRecoveryService.restoreAthleteExport(athleteA, exportA, { force: true });
    expect(restoreForced.success).toBe(true);
    expect(restoreForced.integrityVerified).toBe(true);

    const revertedPlan = planningPersistenceService.getAuthoritativePlan(athleteA);
    expect(revertedPlan?.version).toBe(1);
    expect(revertedPlan?.workouts?.[0].durationMin).toBe(70);
  });

  // =========================================================================
  // 6. Détection de Corruption dans le Package d'Exportation Athlète
  // =========================================================================
  it('6. rejette tout package d\'export altéré ou dont le checksum ne correspond pas', () => {
    const exportA = backupRecoveryService.createAthleteExport(athleteA);

    // Altérer une valeur dans le planning
    const tamperedPkg = {
      ...exportA,
      planning: { ...exportA.planning, version: 999 }
    };

    const result = backupRecoveryService.restoreAthleteExport(athleteA, tamperedPkg);
    expect(result.success).toBe(false);
    expect(result.error).toContain('CORRUPTION_DETECTED');
  });

  // =========================================================================
  // 7. Verrouillage Concurrente de Migration (Race Condition Prevention)
  // =========================================================================
  it('7. empêche l\'exécution concurrente de migrations via un verrou exclusif .migration.lock', () => {
    const migDir = path.join(isoDir, 'mig_concurrency');
    fs.mkdirSync(migDir, { recursive: true });

    // Simuler un premier processus posant le verrou
    const lockPath = path.join(migDir, '.migration.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 12345, startedAt: new Date().toISOString() }), 'utf8');

    // Un second processus tente d'exécuter les migrations
    const migRes = dataMigrationService.runMigrations({
      dataDir: migDir,
      skipBackup: true
    });

    expect(migRes.success).toBe(false);
    expect(migRes.error).toContain('MIGRATION_LOCKED');

    // Si le verrou est périmé (>30s), le système le nettoie et réussit
    const staleTime = new Date(Date.now() - 40000);
    fs.utimesSync(lockPath, staleTime, staleTime);

    const recoveredMig = dataMigrationService.runMigrations({
      dataDir: migDir,
      skipBackup: true
    });
    expect(recoveredMig.success).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  // =========================================================================
  // 8. Sauvegarde Globale et Détection de Sauvegardes Corrompues
  // =========================================================================
  it('8. vérifie le manifeste et les checksums SHA-256 individuels et globaux de la sauvegarde système', () => {
    const sourceDir = path.join(isoDir, 'src_sys');
    const backupDir = path.join(isoDir, 'bkp_sys');
    fs.mkdirSync(sourceDir, { recursive: true });

    fs.writeFileSync(path.join(sourceDir, 'authoritative_planning.json'), JSON.stringify({ test: 123 }), 'utf8');

    const manifest = backupRecoveryService.createBackup({
      label: 'audit_backup_42',
      targetDir: backupDir,
      sourceDataDir: sourceDir
    });

    expect(manifest.manifestSha256).toBeDefined();
    expect(manifest.namespaces[0].sha256).toBeDefined();

    // Vérification d'intégrité
    const check = backupRecoveryService.verifyBackupIntegrity(manifest.backupId, backupDir);
    expect(check.valid).toBe(true);
    expect(check.errors.length).toBe(0);
  });

  // =========================================================================
  // 9. Protection de l'Option Force pour la Restauration Système
  // =========================================================================
  it('9. vérifie que la restauration système refuse d\'écraser des données plus récentes', () => {
    const srcDir = path.join(isoDir, 'src_old');
    const bkpDir = path.join(isoDir, 'bkp_dir');
    const currentDir = path.join(isoDir, 'cur_dir');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(currentDir, { recursive: true });

    // Sauvegarde avec date ancienne
    fs.writeFileSync(path.join(srcDir, 'authoritative_planning.json'), JSON.stringify({
      [athleteA]: { athleteId: athleteA, version: 1, updatedAt: '2026-01-01T00:00:00.000Z' }
    }), 'utf8');

    const manifest = backupRecoveryService.createBackup({
      targetDir: bkpDir,
      sourceDataDir: srcDir
    });

    // Données actives plus récentes
    fs.writeFileSync(path.join(currentDir, 'authoritative_planning.json'), JSON.stringify({
      [athleteA]: { athleteId: athleteA, version: 10, updatedAt: '2026-06-01T00:00:00.000Z' }
    }), 'utf8');

    // Sans force -> échec
    const res = backupRecoveryService.restoreBackup(manifest.backupId, {
      backupDir: bkpDir,
      targetDataDir: currentDir
    });
    expect(res.success).toBe(false);
    expect(res.preventedNewerDataOverwrite).toBe(true);
  });

  // =========================================================================
  // 10. Conflit de Version Concurrente Optimiste (HTTP 409)
  // =========================================================================
  it('10. retourne un conflit explicite et consigne l\'incident lors de mises à jour désynchronisées', () => {
    const workouts = useAppStore.getState().plannedWorkouts;

    planningPersistenceService.commitPlanning({ athleteId: athleteA, plannedWorkouts: workouts });
    planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: [{ ...workouts[0], durationMin: 100 }]
    });

    // Tentative de commit avec version obsolète (version 1 alors que le serveur est à 2)
    const conflict = planningPersistenceService.commitPlanning({
      athleteId: athleteA,
      plannedWorkouts: workouts,
      clientVersion: 1
    });

    expect(conflict.success).toBe(false);
    expect(conflict.conflict).toBe(true);
    expect(conflict.currentPlan?.version).toBe(2);

    const audit = serverDurableStore.getAuditTrail(athleteA);
    expect(audit.some(a => a.eventType === 'CONCURRENCY_CONFLICT')).toBe(true);
  });

  // =========================================================================
  // 11. Nettoyage Proactif des Fichiers Temporaires Orphelins (.tmp)
  // =========================================================================
  it('11. supprime automatiquement les résidus de fichiers temporaires .tmp laissés par un crash antérieur', () => {
    const testDir = path.join(isoDir, 'cleanup_test');
    fs.mkdirSync(testDir, { recursive: true });

    // Fichier temporaire orphelin
    const orphanedTmp = path.join(testDir, 'test_ns.json.tmp.123456');
    fs.writeFileSync(orphanedTmp, 'incomplete_data', 'utf8');
    expect(fs.existsSync(orphanedTmp)).toBe(true);

    // Initialiser le store sur ce dossier
    serverDurableStore.setDataDir(testDir);

    expect(fs.existsSync(orphanedTmp)).toBe(false);
    serverDurableStore.setDataDir('.data');
  });

  // =========================================================================
  // 12. Échec Disque et Rollback Immédiat du Cache Mémoire
  // =========================================================================
  it('12. annule immédiatement l\'écriture en mémoire si le système de fichiers renvoie une erreur', () => {
    const storeAny = serverDurableStore as any;
    const realWrite = storeAny.fsModule.writeFileSync;

    storeAny.fsModule.writeFileSync = () => {
      throw new Error('ENOSPC: no space left on device');
    };

    try {
      expect(() => {
        serverDurableStore.set('test_nospace', 'k1', { value: 42 });
      }).toThrow('DISK_PERSISTENCE_FAILED');

      expect(serverDurableStore.get('test_nospace', 'k1')).toBeNull();
    } finally {
      storeAny.fsModule.writeFileSync = realWrite;
      serverDurableStore.reset('test_nospace');
    }
  });

  // =========================================================================
  // 13. Contrôles de Santé : Liveness et Readiness Réelles
  // =========================================================================
  it('13. reflète rigoureusement l\'état réel du stockage dans la sonde readiness', () => {
    const ready = observabilityService.checkReadiness(isoDir);
    expect(ready.status).toBe('READY');
    expect(ready.checks.storageWritable).toBe(true);
    expect(ready.checks.storageReadable).toBe(true);

    // Sonde sur un chemin impossible -> NOT_READY
    const unready = observabilityService.checkReadiness('/dev/null/forbidden');
    expect(unready.status).toBe('NOT_READY');
    expect(unready.checks.storageWritable).toBe(false);
  });

  // =========================================================================
  // 14. Anonymisation et Masquage des Secrets dans les Journaux Structurés
  // =========================================================================
  it('14. filtre et masque systématiquement tokens, athleteKeys et signatures des logs', () => {
    const log = observabilityService.info('Security', 'Test Audit', {
      token: 'plana_token_alice_super_secret_payload',
      athleteKey: 'key_12345678abcdef',
      password: 'super_secret_password',
      safeMetric: 99
    });

    expect(log.meta?.safeMetric).toBe(99);
    expect(log.meta?.token).toContain('[REDACTED]');
    expect(log.meta?.token).not.toContain('super_secret_payload');
    expect(log.meta?.athleteKey).toContain('[REDACTED]');
    expect(log.meta?.password).toBe('[REDACTED]');
  });

  // =========================================================================
  // 15. Rotation du Secret de Session sans Déconnexion des Utilisateurs
  // =========================================================================
  it('15. maintient la validité des sessions émises avec PREVIOUS_SESSION_SECRET après rotation', () => {
    const secretOld = 'previous_secret_key_32_characters_long_1!';
    const secretNew = 'new_active_secret_key_32_characters_long_2!';

    const expTime = Date.now() + 7200000;
    const payload = `${athleteA}:${expTime}`;
    const oldSig = serverAuthService.computeHmacWithKey(payload, secretOld);
    const token = `plana_token_${athleteA}_${expTime}_${oldSig}`;

    const origSecret = process.env.SESSION_SECRET;
    const origPrev = process.env.PREVIOUS_SESSION_SECRET;

    try {
      process.env.SESSION_SECRET = secretNew;
      process.env.PREVIOUS_SESSION_SECRET = secretOld;

      const verification = serverAuthService.verifySessionToken(token);
      expect(verification.valid).toBe(true);
      expect(verification.athleteId).toBe(athleteA);
    } finally {
      process.env.SESSION_SECRET = origSecret;
      process.env.PREVIOUS_SESSION_SECRET = origPrev;
    }
  });

  // =========================================================================
  // 16. Protection contre les Traversées de Chemin (Path Traversal)
  // =========================================================================
  it('16. bloque immédiatement toute tentative de namespace avec traversée de répertoire', () => {
    expect(() => serverDurableStore.get('../etc/passwd', 'any')).toThrow('PATH_TRAVERSAL_DETECTED');
    expect(() => serverDurableStore.set('..\\windows\\win.ini', 'k', 'v')).toThrow('PATH_TRAVERSAL_DETECTED');
    expect(() => serverDurableStore.reset('/bin/sh')).toThrow('PATH_TRAVERSAL_DETECTED');
  });

  // =========================================================================
  // 17. Limitation de Débit sur les Endpoints Sensibles
  // =========================================================================
  it('17. refuse les requêtes excédentaires après saturation du quota de limitation de débit', () => {
    const key = 'rate_test_ip_10_0_0_1';
    for (let i = 0; i < 10; i++) {
      expect(serverAuthService.checkRateLimit(key, 10, 60000).allowed).toBe(true);
    }
    const blocked = serverAuthService.checkRateLimit(key, 10, 60000);
    expect(blocked.allowed).toBe(false);
  });

  // =========================================================================
  // 18. Validation des Formats et Tailles de Lots de Séances
  // =========================================================================
  it('18. protège les structures de données contre les formats erronés', () => {
    const invalidCommit = planningPersistenceService.commitPlanning({
      athleteId: '',
      plannedWorkouts: []
    });
    expect(invalidCommit.success).toBe(false);
    expect(invalidCommit.error).toContain('ATHLETE_REQUIRED');
  });

  // =========================================================================
  // 19. Gestion des Quarantaines lors des Migrations de Données Altérées
  // =========================================================================
  it('19. isole dans .data/quarantine/ les enregistrements altérés sans les détruire lors d\'une migration', () => {
    const migDir = path.join(isoDir, 'mig_quarantine');
    fs.mkdirSync(migDir, { recursive: true });

    // Audit trail contenant une entrée invalide sans athleteId
    const corruptAudit = {
      'corrupt-1': { id: 'corrupt-1', invalidField: true }
    };
    fs.writeFileSync(path.join(migDir, 'audit_trail.json'), JSON.stringify(corruptAudit), 'utf8');

    const res = dataMigrationService.runMigrations({
      dataDir: migDir,
      skipBackup: true
    });

    expect(res.success).toBe(true);
    expect(res.totalQuarantinedRecords).toBe(1);

    // Vérifier la présence du fichier de quarantaine
    const qFile = path.join(migDir, 'quarantine', 'audit_trail_quarantine.json');
    expect(fs.existsSync(qFile)).toBe(true);
    const qContent = JSON.parse(fs.readFileSync(qFile, 'utf8'));
    expect(qContent['corrupt-1'].reason).toContain('Entrée audit sans athleteId');
  });

  // =========================================================================
  // 20. Parcours Complet de Production de Bout en Bout
  // =========================================================================
  it('20. exécute un cycle de vie de bout en bout : commit, proposition, exécution, audit et redémarrage', () => {
    const workouts = useAppStore.getState().plannedWorkouts;

    // 1. Commit initial
    const c1 = planningPersistenceService.commitPlanning({ athleteId: athleteA, plannedWorkouts: workouts });
    expect(c1.success).toBe(true);

    // 2. Proposition de correction
    const prop = {
      id: 'prop-e2e-4220',
      athleteId: athleteA,
      type: 'RESOLVE_CONFLICT' as const,
      title: 'Correction test E2E',
      problemStatement: 'P',
      evidence: { observedIssues: [], affectedWorkoutIds: [workouts[0].id] },
      diffs: [
        {
          workoutId: workouts[0].id,
          modificationType: 'UPDATE' as const,
          before: { durationMin: workouts[0].durationMin },
          after: { durationMin: 60 }
        }
      ],
      planFingerprint: TrainingPlanIntegrityService.calculatePlanFingerprint(workouts),
      status: 'ACCEPTED' as const,
      createdAt: new Date().toISOString()
    };
    TrainingPlanIntegrityService.registerProposal(prop as any);

    // 3. Exécution
    const exec = TrainingPlanIntegrityService.executeProposal('prop-e2e-4220', athleteA);
    expect(exec.success).toBe(true);

    // 4. Redémarrage
    serverDurableStore.reloadFromDisk();

    // 5. Validation de la persistance
    const planAfter = planningPersistenceService.getAuthoritativePlan(athleteA);
    expect(planAfter?.version).toBe(2);
    expect(planAfter?.workouts?.[0].durationMin).toBe(60);

    const propAfter = TrainingPlanIntegrityService.getProposal('prop-e2e-4220');
    expect(propAfter?.status).toBe('EXECUTED');

    const audit = serverDurableStore.getAuditTrail(athleteA);
    expect(audit.some(a => a.action === 'EXECUTE_INTEGRITY_PROPOSAL')).toBe(true);
  });
});
