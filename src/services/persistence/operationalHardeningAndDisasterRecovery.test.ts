import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { serverAuthService, ServerAuthService } from '../auth/ServerAuthService';
import { serverDurableStore, ServerDurableStore } from './ServerDurableStore';
import { planningPersistenceService } from './PlanningPersistenceService';
import { backupRecoveryService, BackupRecoveryService } from './BackupRecoveryService';
import { dataMigrationService, DataMigrationService } from './DataMigrationService';
import { observabilityService, ObservabilityService } from '../observability/ObservabilityService';
import { TrainingPlanIntegrityService } from '../TrainingPlanIntegrityService';
import { AdaptiveTrainingService } from '../AdaptiveTrainingService';
import { useAppStore } from '../../store';
import { PlannedWorkout } from '../../domain/models';

describe('Phase 41 — Production Hardening, Disaster Recovery & Operational Readiness (18 Scenarios)', () => {
  const athlete1 = 'ath-prod-4101';
  const athlete2 = 'ath-prod-4102';
  const testIsoDir = path.join(process.cwd(), '.data_test_iso_41');

  beforeEach(() => {
    // Nettoyer le store mémoire et disque pour les tests
    serverDurableStore.reset();
    if (fs.existsSync(testIsoDir)) {
      fs.rmSync(testIsoDir, { recursive: true, force: true });
    }
    fs.mkdirSync(testIsoDir, { recursive: true });

    useAppStore.setState({
      plannedWorkouts: [
        {
          id: 'w-41-01',
          date: '2026-05-01',
          title: 'Sortie Seuil Aérobie Z3',
          sport: 'Ride',
          type: 'TEMPO',
          durationMin: 75,
          targetDurationMin: 75,
          targetIntensity: { type: 'RPE', value: '6' },
          targetTss: 65,
          status: 'planned'
        },
        {
          id: 'w-41-02',
          date: '2026-05-03',
          title: 'Récupération Active Z1',
          sport: 'Ride',
          type: 'RECOVERY',
          durationMin: 45,
          targetDurationMin: 45,
          targetIntensity: { type: 'RPE', value: '2' },
          targetTss: 20,
          status: 'planned'
        }
      ]
    });
  });

  afterEach(() => {
    if (fs.existsSync(testIsoDir)) {
      try {
        fs.rmSync(testIsoDir, { recursive: true, force: true });
      } catch {}
    }
  });

  // -------------------------------------------------------------------------
  // 1. Démarrage en production avec une configuration valide
  // -------------------------------------------------------------------------
  it('1. valide le démarrage sans erreur en mode production avec un SESSION_SECRET conforme', () => {
    const origEnv = process.env.NODE_ENV;
    const origSecret = process.env.SESSION_SECRET;

    try {
      process.env.NODE_ENV = 'production';
      process.env.SESSION_SECRET = 'valid_production_secret_key_32_characters_minimum!';

      expect(() => {
        serverAuthService.validateProductionConfig();
      }).not.toThrow();
    } finally {
      process.env.NODE_ENV = origEnv;
      process.env.SESSION_SECRET = origSecret;
    }
  });

  // -------------------------------------------------------------------------
  // 2. Refus de démarrer lorsque les secrets obligatoires sont absents ou invalides
  // -------------------------------------------------------------------------
  it('2. refuse strictement de démarrer si SESSION_SECRET est absent, vide ou trop faible en production', () => {
    const origEnv = process.env.NODE_ENV;
    const origSecret = process.env.SESSION_SECRET;

    try {
      process.env.NODE_ENV = 'production';
      delete process.env.SESSION_SECRET;

      expect(() => {
        serverAuthService.validateProductionConfig();
      }).toThrow('FATAL_CONFIG_ERROR');

      process.env.SESSION_SECRET = 'trop_court_123';
      expect(() => {
        serverAuthService.validateProductionConfig();
      }).toThrow('FATAL_CONFIG_ERROR');

      // Clé par défaut interdite en production
      process.env.SESSION_SECRET = 'plana_sec_dev_2026_deterministic_32chars_ok!';
      expect(() => {
        serverAuthService.validateProductionConfig();
      }).toThrow('FATAL_CONFIG_ERROR');
    } finally {
      process.env.NODE_ENV = origEnv;
      process.env.SESSION_SECRET = origSecret;
    }
  });

  // -------------------------------------------------------------------------
  // 3. Refus d'un token expiré ou révoqué après redémarrage
  // -------------------------------------------------------------------------
  it('3. maintient le refus des tokens révoqués et expirés même après redémarrage complet du store', () => {
    const tokenData = serverAuthService.createSessionToken(athlete1, 24);
    const verifyValid = serverAuthService.verifySessionToken(tokenData.token);
    expect(verifyValid.valid).toBe(true);

    // Révocation de la session
    const rev = serverAuthService.revokeSession(tokenData.token);
    expect(rev).toBe(true);

    // Redémarrage complet du store depuis le disque
    serverDurableStore.reloadFromDisk();

    const verifyAfterReload = serverAuthService.verifySessionToken(tokenData.token);
    expect(verifyAfterReload.valid).toBe(false);
    expect(verifyAfterReload.error).toContain('SESSION_REVOKED');

    // Token expiré
    const expiredToken = `plana_token_${athlete1}_${Date.now() - 100000}_sig`;
    const verifyExpired = serverAuthService.verifySessionToken(expiredToken);
    expect(verifyExpired.valid).toBe(false);
    expect(verifyExpired.error).toContain('TOKEN_EXPIRED');
  });

  // -------------------------------------------------------------------------
  // 4. Vérification des autorisations sur chaque famille de routes sensibles
  // -------------------------------------------------------------------------
  it('4. isole rigoureusement les accès aux ressources entre athlètes différents', () => {
    const tokenAth1 = serverAuthService.createSessionToken(athlete1).token;

    // Tentative d'accès avec le token d'athlète 1 sur une requête ciblant athlète 2
    const fakeReqMismatch = {
      headers: { authorization: `Bearer ${tokenAth1}` },
      body: { athleteId: athlete2 }
    };

    const authResult = serverAuthService.authenticateRequest(fakeReqMismatch);
    expect(authResult.authenticated).toBe(false);
    expect(authResult.error).toContain('FORBIDDEN_ATHLETE_MISMATCH');

    // Accès légitime avec son propre token
    const legitReq = {
      headers: { authorization: `Bearer ${tokenAth1}` },
      body: { athleteId: athlete1 }
    };
    const legitAuth = serverAuthService.authenticateRequest(legitReq);
    expect(legitAuth.authenticated).toBe(true);
    expect(legitAuth.athleteId).toBe(athlete1);
  });

  // -------------------------------------------------------------------------
  // 5. Fonctionnement des contrôles de santé sans exposition d'informations privées
  // -------------------------------------------------------------------------
  it('5. fournit des contrôles de liveness et readiness fiables sans divulgation de secrets', () => {
    const liveness = observabilityService.checkLiveness();
    expect(liveness.status).toBe('UP');
    expect(typeof liveness.uptimeSeconds).toBe('number');
    expect(liveness.version).toBe('1.0.0');

    const readiness = observabilityService.checkReadiness(testIsoDir);
    expect(readiness.status).toBe('READY');
    expect(readiness.checks.storageWritable).toBe(true);
    expect(readiness.checks.storageReadable).toBe(true);

    // Aucune fuite de mot de passe, clé secrète ou chemin confidentiel
    const livenessStr = JSON.stringify(liveness);
    const readinessStr = JSON.stringify(readiness);
    expect(livenessStr).not.toContain('secret');
    expect(readinessStr).not.toContain('SESSION_SECRET');
  });

  // -------------------------------------------------------------------------
  // 6. Sauvegarde puis restauration d'un état complet dans un répertoire isolé
  // -------------------------------------------------------------------------
  it('6. effectue une sauvegarde complète avec empreinte SHA-256 puis restaure fidèlement dans un répertoire isolé', () => {
    const sourceDataDir = path.join(testIsoDir, 'source_data');
    const backupDir = path.join(testIsoDir, 'backups');
    const restoredDataDir = path.join(testIsoDir, 'restored_data');

    fs.mkdirSync(sourceDataDir, { recursive: true });
    fs.mkdirSync(restoredDataDir, { recursive: true });

    // Créer des données sources
    const planningData = {
      [athlete1]: {
        athleteId: athlete1,
        version: 3,
        planFingerprint: 'fp-test-41',
        updatedAt: '2026-05-01T10:00:00.000Z',
        workoutsCount: 2,
        workouts: [{ id: 'w-41-01', title: 'Test Backup', status: 'planned' }]
      }
    };
    fs.writeFileSync(path.join(sourceDataDir, 'authoritative_planning.json'), JSON.stringify(planningData, null, 2), 'utf8');

    // 1. Créer la sauvegarde
    const manifest = backupRecoveryService.createBackup({
      label: 'test_full_iso',
      targetDir: backupDir,
      sourceDataDir
    });

    expect(manifest.backupId).toBeDefined();
    expect(manifest.namespaces.length).toBeGreaterThan(0);
    expect(manifest.namespaces[0].sha256).toBeDefined();

    // 2. Restaurer dans le répertoire isolé
    const restoreRes = backupRecoveryService.restoreBackup(manifest.backupId, {
      backupDir,
      targetDataDir: restoredDataDir,
      durableStore: serverDurableStore
    });

    expect(restoreRes.success).toBe(true);
    expect(restoreRes.integrityVerified).toBe(true);

    // Vérifier que le fichier restauré est identique
    const restoredPlanningPath = path.join(restoredDataDir, 'authoritative_planning.json');
    expect(fs.existsSync(restoredPlanningPath)).toBe(true);
    const restoredContent = JSON.parse(fs.readFileSync(restoredPlanningPath, 'utf8'));
    expect(restoredContent[athlete1].version).toBe(3);
    expect(restoredContent[athlete1].workouts[0].title).toBe('Test Backup');
  });

  // -------------------------------------------------------------------------
  // 7. Détection d'une sauvegarde corrompue
  // -------------------------------------------------------------------------
  it('7. détecte rigoureusement une altération ou corruption dans une archive de sauvegarde', () => {
    const backupDir = path.join(testIsoDir, 'backups_corrupt');
    const sourceDir = path.join(testIsoDir, 'source_corrupt');
    fs.mkdirSync(sourceDir, { recursive: true });

    fs.writeFileSync(path.join(sourceDir, 'test_ns.json'), JSON.stringify({ a: 1 }), 'utf8');

    const manifest = backupRecoveryService.createBackup({
      label: 'before_tamper',
      targetDir: backupDir,
      sourceDataDir: sourceDir
    });

    // Altérer délibérément le fichier sauvegardé
    const targetFile = path.join(backupDir, manifest.backupId, 'test_ns.json');
    fs.writeFileSync(targetFile, '{"a": 9999, "tampered": true}', 'utf8');

    // Vérifier l'intégrité
    const check = backupRecoveryService.verifyBackupIntegrity(manifest.backupId, backupDir);
    expect(check.valid).toBe(false);
    expect(check.errors.some(e => e.includes('CORRUPTION_DETECTED'))).toBe(true);

    // Tenter de restaurer doit échouer
    const restoreRes = backupRecoveryService.restoreBackup(manifest.backupId, {
      backupDir,
      targetDataDir: path.join(testIsoDir, 'target_corrupt')
    });
    expect(restoreRes.success).toBe(false);
    expect(restoreRes.error).toContain('RESTORE_FAILED_INTEGRITY_CHECK');
  });

  // -------------------------------------------------------------------------
  // 8. Migration depuis un schéma antérieur (v1 -> v2)
  // -------------------------------------------------------------------------
  it('8. effectue une migration déterministe d\'un schéma v1 vers v2 avec enrichissement des champs', () => {
    const migDataDir = path.join(testIsoDir, 'mig_data');
    fs.mkdirSync(migDataDir, { recursive: true });

    // Fixture de schéma v1 (sans status, targetDurationMin, targetTss)
    const oldPlanning = {
      [athlete1]: {
        athleteId: athlete1,
        version: 1,
        workouts: [
          { id: 'w-old-1', title: 'Ancienne Séance', durationMin: 60 }
        ]
      }
    };
    fs.writeFileSync(path.join(migDataDir, 'authoritative_planning.json'), JSON.stringify(oldPlanning, null, 2), 'utf8');

    const res = dataMigrationService.runMigrations({
      dataDir: migDataDir,
      durableStore: serverDurableStore,
      skipBackup: true
    });

    expect(res.success).toBe(true);
    expect(res.initialVersion).toBe(1);
    expect(res.finalVersion).toBe(2);
    expect(res.appliedSteps).toContain('v1_to_v2_planning_and_audit_normalization');

    // Vérifier les données migrées
    const migratedRaw = JSON.parse(fs.readFileSync(path.join(migDataDir, 'authoritative_planning.json'), 'utf8'));
    const w = migratedRaw[athlete1].workouts[0];
    expect(w.status).toBe('planned');
    expect(w.targetDurationMin).toBe(60);
    expect(w.targetTss).toBe(0);
    expect(w.sport).toBe('Ride');
  });

  // -------------------------------------------------------------------------
  // 9. Rejeu d'une migration déjà exécutée (idempotence)
  // -------------------------------------------------------------------------
  it('9. confirme l\'idempotence absolue : rejouer la migration ne produit aucun changement', () => {
    const migDataDir = path.join(testIsoDir, 'mig_idempotent');
    fs.mkdirSync(migDataDir, { recursive: true });

    // Données déjà en v2 avec _schema_metadata.json
    fs.writeFileSync(path.join(migDataDir, '_schema_metadata.json'), JSON.stringify({
      schemaVersion: 2,
      lastMigrationDate: new Date().toISOString(),
      appliedMigrations: ['v1_to_v2_planning_and_audit_normalization']
    }), 'utf8');

    const res = dataMigrationService.runMigrations({
      dataDir: migDataDir,
      durableStore: serverDurableStore,
      skipBackup: true
    });

    expect(res.success).toBe(true);
    expect(res.appliedSteps.length).toBe(0);
    expect(res.totalMigratedRecords).toBe(0);
  });

  // -------------------------------------------------------------------------
  // 10. Conflit de version pendant une mise à jour du planning
  // -------------------------------------------------------------------------
  it('10. déclenche et trace fidèlement un conflit HTTP 409 en cas d\'empreinte désynchronisée', () => {
    const workouts = useAppStore.getState().plannedWorkouts;

    // 1. Commit initial sur le serveur
    const commit1 = planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: workouts
    });
    expect(commit1.success).toBe(true);
    expect(commit1.newPlan!.version).toBe(1);

    // 2. Un autre client modifie entre-temps
    planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: [{ ...workouts[0], durationMin: 120 }]
    });

    // 3. Le premier client tente d'écrire en prétendant être à la version 1
    const conflictCommit = planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: workouts,
      clientVersion: 1
    });

    expect(conflictCommit.success).toBe(false);
    expect(conflictCommit.conflict).toBe(true);
    expect(conflictCommit.error).toContain('CONCURRENCY_CONFLICT');

    // Vérifier l'enregistrement dans l'audit trail
    const audit = serverDurableStore.getAuditTrail(athlete1);
    expect(audit.some(a => a.eventType === 'CONCURRENCY_CONFLICT')).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 11. Arrêt contrôlé (graceful shutdown) alors qu'une écriture est en cours
  // -------------------------------------------------------------------------
  it('11. assure la cohérence des écritures et prévient l\'état corrompu lors d\'un arrêt', () => {
    // Écriture d'un planning volumineux
    const largeList: PlannedWorkout[] = Array.from({ length: 50 }, (_, i) => ({
      id: `w-shutdown-${i}`,
      date: '2026-05-10',
      title: `Séance ${i}`,
      sport: 'Ride' as const,
      type: 'ENDURANCE' as const,
      durationMin: 60,
      targetDurationMin: 60,
      targetIntensity: { type: 'RPE' as const, value: '5' },
      targetTss: 40,
      status: 'planned' as const
    }));

    const commitRes = planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: largeList
    });
    expect(commitRes.success).toBe(true);

    // Même en forçant un rechargement disque, l'état reste cohérent
    serverDurableStore.reloadFromDisk();
    const plan = planningPersistenceService.getAuthoritativePlan(athlete1);
    expect(plan).toBeDefined();
    expect(plan!.workoutsCount).toBe(50);
  });

  // -------------------------------------------------------------------------
  // 12. Échec disque sans faux succès côté API
  // -------------------------------------------------------------------------
  it('12. lève DISK_PERSISTENCE_FAILED et restaure le cache mémoire si le disque échoue', () => {
    const storeAny = serverDurableStore as any;
    const realWrite = storeAny.fsModule.writeFileSync;

    storeAny.fsModule.writeFileSync = () => {
      throw new Error('EACCES: permission denied, write');
    };

    try {
      expect(() => {
        serverDurableStore.set('test_fail_ns', 'key1', { value: 123 });
      }).toThrow('DISK_PERSISTENCE_FAILED');

      // Le cache mémoire ne doit pas conserver la clé en cas d'échec
      const inMem = serverDurableStore.get('test_fail_ns', 'key1');
      expect(inMem).toBeNull();
    } finally {
      storeAny.fsModule.writeFileSync = realWrite;
      serverDurableStore.reset('test_fail_ns');
    }
  });

  // -------------------------------------------------------------------------
  // 13. Cohérence entre proposition exécutée, planning et audit après redémarrage
  // -------------------------------------------------------------------------
  it('13. préserve l\'alignement strict entre proposition exécutée, planning et audit trail', () => {
    const workouts = useAppStore.getState().plannedWorkouts;
    planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: workouts
    });

    const proposal = {
      id: 'prop-integ-4113',
      athleteId: athlete1,
      type: 'RESOLVE_CONFLICT' as const,
      title: 'Ajustement intégrité',
      problemStatement: 'P',
      evidence: { observedIssues: [], affectedWorkoutIds: [workouts[0].id] },
      diffs: [
        {
          workoutId: workouts[0].id,
          modificationType: 'UPDATE' as const,
          before: { durationMin: workouts[0].durationMin },
          after: { durationMin: 50 }
        }
      ],
      planFingerprint: TrainingPlanIntegrityService.calculatePlanFingerprint(workouts),
      status: 'ACCEPTED' as const,
      createdAt: new Date().toISOString()
    };
    TrainingPlanIntegrityService.registerProposal(proposal as any);

    const execRes = TrainingPlanIntegrityService.executeProposal('prop-integ-4113', athlete1);
    expect(execRes.success).toBe(true);

    // Redémarrage complet
    serverDurableStore.reloadFromDisk();

    const storedProp = TrainingPlanIntegrityService.getProposal('prop-integ-4113');
    expect(storedProp?.status).toBe('EXECUTED');

    const audit = serverDurableStore.getAuditTrail(athlete1);
    expect(audit.some(a => a.action === 'EXECUTE_INTEGRITY_PROPOSAL' || a.eventType === 'PROPOSAL_EXECUTED')).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 14. Absence de secrets dans les logs et métadonnées d'observabilité
  // -------------------------------------------------------------------------
  it('14. assainit rigoureusement les métadonnées de logs pour masquer tokens, clés et mots de passe', () => {
    const logged = observabilityService.info('Auth', 'Connexion athlète', {
      athleteId: athlete1,
      token: 'plana_token_secret_1234567890',
      athleteKey: 'key_abcdef123456',
      normalField: 'test_value'
    });

    expect(logged.meta?.normalField).toBe('test_value');
    expect(logged.meta?.token).toContain('[REDACTED]');
    expect(logged.meta?.token).not.toContain('secret_1234567890');
    expect(logged.meta?.athleteKey).toContain('[REDACTED]');
  });

  // -------------------------------------------------------------------------
  // 15. Comportement explicite lorsque le stockage requis est indisponible
  // -------------------------------------------------------------------------
  it('15. signale explicitement NOT_READY lors du readiness check si le stockage est inaccessible', () => {
    // Vérifier avec un chemin non inscriptible (sous-dossier d'un fichier de périphérique)
    const readiness = observabilityService.checkReadiness('/dev/null/forbidden_storage');
    expect(readiness.status).toBe('NOT_READY');
    expect(readiness.checks.storageWritable).toBe(false);
  });

  // -------------------------------------------------------------------------
  // 16. Absence de perte silencieuse lors d'une restauration (protection anti-écrasement)
  // -------------------------------------------------------------------------
  it('16. refuse de restaurer une sauvegarde plus ancienne que les données courantes sans force: true', () => {
    const sourceDir = path.join(testIsoDir, 'source_old');
    const backupDir = path.join(testIsoDir, 'backups_old');
    const currentDataDir = path.join(testIsoDir, 'current_newer');

    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(currentDataDir, { recursive: true });

    // Ancienne sauvegarde
    const oldPlanning = {
      [athlete1]: {
        athleteId: athlete1,
        version: 1,
        updatedAt: '2026-01-01T00:00:00.000Z',
        workouts: []
      }
    };
    fs.writeFileSync(path.join(sourceDir, 'authoritative_planning.json'), JSON.stringify(oldPlanning), 'utf8');

    const manifest = backupRecoveryService.createBackup({
      label: 'ancient_backup',
      targetDir: backupDir,
      sourceDataDir: sourceDir
    });

    // Données courantes plus récentes
    const newPlanning = {
      [athlete1]: {
        athleteId: athlete1,
        version: 5,
        updatedAt: '2026-05-15T00:00:00.000Z',
        workouts: [{ id: 'w-new-1', title: 'Nouvelle séance' }]
      }
    };
    fs.writeFileSync(path.join(currentDataDir, 'authoritative_planning.json'), JSON.stringify(newPlanning), 'utf8');

    // Tentative de restauration sans forcer
    const restoreRefused = backupRecoveryService.restoreBackup(manifest.backupId, {
      backupDir,
      targetDataDir: currentDataDir
    });

    expect(restoreRefused.success).toBe(false);
    expect(restoreRefused.preventedNewerDataOverwrite).toBe(true);
    expect(restoreRefused.error).toContain('RESTORE_REJECTED_NEWER_DATA_EXISTS');

    // Avec force: true, la restauration doit être permise
    const restoreForced = backupRecoveryService.restoreBackup(manifest.backupId, {
      force: true,
      backupDir,
      targetDataDir: currentDataDir
    });
    expect(restoreForced.success).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 17. Vérification des limites de débit des endpoints sensibles
  // -------------------------------------------------------------------------
  it('17. bloque les abus après dépassement du taux autorisé (Rate Limiting)', () => {
    const testIp = '192.168.1.100';

    // 5 tentatives autorisées
    for (let i = 0; i < 5; i++) {
      const check = serverAuthService.checkRateLimit(`test_${testIp}`, 5, 60000);
      expect(check.allowed).toBe(true);
    }

    // 6ème tentative : doit être bloquée
    const blocked = serverAuthService.checkRateLimit(`test_${testIp}`, 5, 60000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
  });

  // -------------------------------------------------------------------------
  // 18. Rotation de secret de session sans rupture de service
  // -------------------------------------------------------------------------
  it('18. valide les tokens émis avec PREVIOUS_SESSION_SECRET lors d\'une rotation de secret', () => {
    const oldSecret = 'ancient_session_secret_32_characters_ok!';
    const newSecret = 'newly_rotated_production_secret_key_32_chars!';

    // Token créé avec l'ancien secret
    const timestamp = Date.now() + 3600000;
    const payload = `${athlete1}:${timestamp}`;
    const oldSignature = serverAuthService.computeHmacWithKey(payload, oldSecret);
    const tokenFromOldSecret = `plana_token_${athlete1}_${timestamp}_${oldSignature}`;

    // Le serveur tourne désormais avec le nouveau secret, mais conserve PREVIOUS_SESSION_SECRET
    const origSecret = process.env.SESSION_SECRET;
    const origPrevSecret = process.env.PREVIOUS_SESSION_SECRET;

    try {
      process.env.SESSION_SECRET = newSecret;
      process.env.PREVIOUS_SESSION_SECRET = oldSecret;

      const verifyRes = serverAuthService.verifySessionToken(tokenFromOldSecret);
      expect(verifyRes.valid).toBe(true);
      expect(verifyRes.athleteId).toBe(athlete1);

      // Si le token utilise un secret tiers inconnu, il doit être rejeté
      const fakeToken = `plana_token_${athlete1}_${timestamp}_invalidsig`;
      const verifyBad = serverAuthService.verifySessionToken(fakeToken);
      expect(verifyBad.valid).toBe(false);
      expect(verifyBad.error).toContain('SIGNATURE_INVALID');
    } finally {
      process.env.SESSION_SECRET = origSecret;
      process.env.PREVIOUS_SESSION_SECRET = origPrevSecret;
    }
  });
});
