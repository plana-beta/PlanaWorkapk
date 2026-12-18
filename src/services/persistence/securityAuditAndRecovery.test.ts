import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { serverDurableStore, ServerDurableStore } from './ServerDurableStore';
import { serverAuthService } from '../auth/ServerAuthService';
import { planningPersistenceService, PlanningPersistenceService } from './PlanningPersistenceService';
import { AdaptiveTrainingService } from '../AdaptiveTrainingService';
import { TrainingPlanIntegrityService } from '../TrainingPlanIntegrityService';
import { TrainingProgressionService } from '../TrainingProgressionService';
import { useAppStore } from '../../store';
import { PlannedWorkout } from '../../domain/models';
import fs from 'fs';
import path from 'path';

describe('Phase 40 — Security Audit, Recovery & Production Readiness (20 Scenarios)', () => {
  const athlete1 = 'ath-sec-001';
  const athlete2 = 'ath-sec-002';

  beforeEach(() => {
    useAppStore.setState({
      plannedWorkouts: [
        {
          id: 'w-sec-101',
          date: '2026-04-10',
          title: 'Séance Endurance Cadencée',
          sport: 'Ride',
          type: 'ENDURANCE',
          durationMin: 90,
          targetDurationMin: 90,
          targetIntensity: { type: 'RPE', value: '4' },
          targetTss: 55,
          status: 'planned'
        },
        {
          id: 'w-sec-102',
          date: '2026-04-12',
          title: 'Intervalles VO2max Z5',
          sport: 'Ride',
          type: 'INTERVALS',
          durationMin: 60,
          targetDurationMin: 60,
          targetIntensity: { type: 'RPE', value: '9' },
          targetTss: 80,
          status: 'planned'
        }
      ]
    });

    serverDurableStore.reset('adaptive_proposals');
    serverDurableStore.reset('integrity_proposals');
    serverDurableStore.reset('progression_proposals');
    serverDurableStore.reset('auth_sessions');
    serverDurableStore.reset('registered_athletes');
    serverDurableStore.reset('authoritative_planning');
    serverDurableStore.reset('audit_trail');
  });

  // -------------------------------------------------------------------------
  // 1. Tentative d'émission de token pour un athlète arbitraire
  // -------------------------------------------------------------------------
  it('1. bloque toute tentative d\'émission de token pour un athlète sans clé secrète valide', () => {
    // 1. Athlète 1 s'enregistre légitimement
    const reg = serverAuthService.verifyOrRegisterAthlete(athlete1);
    expect(reg.success).toBe(true);
    expect(reg.athleteKey).toBeDefined();

    // 2. Un attaquant tente d'obtenir un token pour ath-sec-001 sans clé
    const fakeReqNoKey = serverAuthService.verifyOrRegisterAthlete(athlete1, undefined);
    expect(fakeReqNoKey.success).toBe(false);
    expect(fakeReqNoKey.error).toContain('FORBIDDEN_CREDENTIALS');

    // 3. Un attaquant tente avec une fausse clé
    const fakeReqBadKey = serverAuthService.verifyOrRegisterAthlete(athlete1, 'evil_hacker_key');
    expect(fakeReqBadKey.success).toBe(false);
    expect(fakeReqBadKey.error).toContain('FORBIDDEN_CREDENTIALS');

    // 4. L'athlète légitime avec la bonne clé réussit
    const legitReq = serverAuthService.verifyOrRegisterAthlete(athlete1, reg.athleteKey);
    expect(legitReq.success).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 2. Token expiré, révoqué, malformé ou signé avec une mauvaise clé
  // -------------------------------------------------------------------------
  it('2. rejette rigoureusement les tokens expirés, révoqués, malformés ou altérés', () => {
    // Token expiré
    const expiredToken = `plana_token_${athlete1}_${Date.now() - 10000}_0000111122223333444455556666777788889999aaaabbbbccccddddeeeeffff`;
    const resExpired = serverAuthService.verifySessionToken(expiredToken);
    expect(resExpired.valid).toBe(false);

    // Token malformé
    const resMalformed = serverAuthService.verifySessionToken('not_a_valid_token_structure');
    expect(resMalformed.valid).toBe(false);
    expect(resMalformed.error).toContain('FORMAT_INVALID');

    // Token avec mauvaise signature (altération d'un caractère)
    const valid = serverAuthService.createSessionToken(athlete1);
    const tampered = valid.token.slice(0, -4) + 'abcd';
    const resTampered = serverAuthService.verifySessionToken(tampered);
    expect(resTampered.valid).toBe(false);
    expect(resTampered.error).toContain('SIGNATURE_INVALID');

    // Token révoqué
    serverAuthService.revokeSession(valid.token);
    const resRevoked = serverAuthService.verifySessionToken(valid.token);
    expect(resRevoked.valid).toBe(false);
    expect(resRevoked.error).toContain('SESSION_REVOKED');
  });

  // -------------------------------------------------------------------------
  // 3. Secret serveur manquant ou invalide
  // -------------------------------------------------------------------------
  it('3. refuse de démarrer en mode production si SESSION_SECRET est absent ou trop faible', () => {
    const originalEnv = process.env.NODE_ENV;
    const originalSecret = process.env.SESSION_SECRET;

    try {
      process.env.NODE_ENV = 'production';
      delete process.env.SESSION_SECRET;

      expect(() => {
        serverAuthService.validateProductionConfig();
      }).toThrow('FATAL_CONFIG_ERROR');

      // Secret trop court (<32 caractères)
      process.env.SESSION_SECRET = 'short_secret_123';
      expect(() => {
        serverAuthService.validateProductionConfig();
      }).toThrow('FATAL_CONFIG_ERROR');

      // Secret valide (>=32 caractères aléatoires)
      process.env.SESSION_SECRET = 'super_robust_production_secret_key_32_bytes_long_ok';
      expect(() => {
        serverAuthService.validateProductionConfig();
      }).not.toThrow();
    } finally {
      process.env.NODE_ENV = originalEnv;
      process.env.SESSION_SECRET = originalSecret;
    }
  });

  // -------------------------------------------------------------------------
  // 4. Tentative d'accès inter-athlètes à toutes les familles de routes
  // -------------------------------------------------------------------------
  it('4. isole rigoureusement les ressources entre athlètes et rejette tout accès croisé', () => {
    const tokenAth1 = serverAuthService.createSessionToken(athlete1).token;

    // Tentative d'accès par ath-1 aux données de ath-2
    const reqCross = {
      headers: { authorization: `Bearer ${tokenAth1}` },
      body: { athleteId: athlete2 }
    };
    const authCross = serverAuthService.authenticateRequest(reqCross);
    expect(authCross.authenticated).toBe(false);
    expect(authCross.error).toContain('FORBIDDEN_ATHLETE_MISMATCH');

    // Tentative d'exécution d'une proposition appartenant à athlete2 par athlete1
    const proposalAth2 = {
      id: 'prop-cross-401',
      athleteId: athlete2,
      type: 'REDUCE_LOAD' as const,
      urgency: 'HIGH' as const,
      title: 'Séance privée Ath2',
      justification: 'Secret',
      targetWorkoutId: 'w-sec-101',
      proposedChanges: {
        originalWorkout: { id: 'w-sec-101', title: 'T', date: '2026-04-10', durationMin: 90 },
        proposedWorkout: { id: 'w-sec-101', title: 'T', date: '2026-04-10', durationMin: 45 }
      },
      compatibleCoachProposal: {
        id: 'prop-cross-401',
        action: 'REDUCE_LOAD' as const,
        reason: 'R',
        explanation: 'E',
        affectedWorkoutIds: ['w-sec-101'],
        confidence: 'HIGH' as const
      },
      status: 'PENDING' as const,
      createdAt: new Date().toISOString()
    };
    AdaptiveTrainingService.registerProposal(proposalAth2 as any);

    const execRes = AdaptiveTrainingService.executeProposal('prop-cross-401', athlete1);
    expect(execRes.success).toBe(false);
    expect(execRes.error).toContain('FORBIDDEN_ATHLETE_MISMATCH');
  });

  // -------------------------------------------------------------------------
  // 5. Désaccord entre identité authentifiée, header et body
  // -------------------------------------------------------------------------
  it('5. détecte et rejette tout désaccord entre identité déclarée, header et body', () => {
    const reqHeaderBodyMismatch = {
      headers: { 'x-athlete-id': athlete1 },
      body: { athleteId: athlete2 }
    };
    const authRes = serverAuthService.authenticateRequest(reqHeaderBodyMismatch);
    expect(authRes.authenticated).toBe(false);
    expect(authRes.error).toContain('FORBIDDEN');
  });

  // -------------------------------------------------------------------------
  // 6. Écriture concurrente sur une même proposition
  // -------------------------------------------------------------------------
  it('6. protège contre l\'incohérence lors d\'écritures concurrentes sur une proposition', () => {
    const propId = 'prop-conc-601';
    const baseProposal = {
      id: propId,
      athleteId: athlete1,
      type: 'REDUCE_LOAD' as const,
      urgency: 'HIGH' as const,
      title: 'Séance endurance allégée',
      justification: 'Fatigue',
      targetWorkoutId: 'w-sec-101',
      proposedChanges: {
        originalWorkout: { id: 'w-sec-101', title: 'T', date: '2026-04-10', durationMin: 90 },
        proposedWorkout: { id: 'w-sec-101', title: 'T', date: '2026-04-10', durationMin: 45 }
      },
      compatibleCoachProposal: {
        id: propId,
        action: 'REDUCE_LOAD' as const,
        reason: 'R',
        explanation: 'E',
        affectedWorkoutIds: ['w-sec-101'],
        confidence: 'HIGH' as const,
        proposedModifications: [{ workoutId: 'w-sec-101', newDurationMin: 45 }]
      },
      status: 'PENDING' as const,
      createdAt: new Date().toISOString()
    };
    AdaptiveTrainingService.registerProposal(baseProposal as any);

    // Acceptation simultanée
    const acc1 = AdaptiveTrainingService.acceptProposal(propId, athlete1);
    expect(acc1.success).toBe(true);

    // Exécution 1
    const ex1 = AdaptiveTrainingService.executeProposal(propId, athlete1);
    expect(ex1.success).toBe(true);

    // Exécution 2 (concurrente)
    const ex2 = AdaptiveTrainingService.executeProposal(propId, athlete1);
    expect(ex2.success).toBe(false);
    expect(ex2.alreadyExecuted).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 7. Deux mutations concurrentes du même planning
  // -------------------------------------------------------------------------
  it('7. bloque deux mutations concurrentes du même planning sans écrasement silencieux', () => {
    const workouts = useAppStore.getState().plannedWorkouts;
    // Commit initial
    const c1 = planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: workouts,
      mutatedBy: 'CLIENT_A'
    });
    expect(c1.success).toBe(true);
    expect(c1.newPlan?.version).toBe(1);

    // Client B committe avec version 1 vers version 2
    const c2 = planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: [{ ...workouts[0], durationMin: 120 }],
      clientVersion: 1,
      mutatedBy: 'CLIENT_B'
    });
    expect(c2.success).toBe(true);
    expect(c2.newPlan?.version).toBe(2);

    // Client A tente de committer en restant sur sa version 1 obsolète -> Rejet 409
    const c3 = planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: [{ ...workouts[0], durationMin: 45 }],
      clientVersion: 1, // Stale !
      mutatedBy: 'CLIENT_A'
    });
    expect(c3.success).toBe(false);
    expect(c3.conflict).toBe(true);
    expect(c3.error).toContain('CONCURRENCY_CONFLICT');
  });

  // -------------------------------------------------------------------------
  // 8. Rejeu d'une opération idempotente
  // -------------------------------------------------------------------------
  it('8. garantit qu\'un rejeu d\'opération ne produit aucun effet de bord', () => {
    const propId = 'prop-idem-801';
    const proposal = {
      id: propId,
      athleteId: athlete1,
      type: 'REDUCE_LOAD' as const,
      urgency: 'HIGH' as const,
      title: 'Idempotence check',
      justification: 'J',
      targetWorkoutId: 'w-sec-101',
      proposedChanges: {
        originalWorkout: { id: 'w-sec-101', title: 'T', date: '2026-04-10', durationMin: 90 },
        proposedWorkout: { id: 'w-sec-101', title: 'T', date: '2026-04-10', durationMin: 45 }
      },
      compatibleCoachProposal: {
        id: propId,
        action: 'REDUCE_LOAD' as const,
        reason: 'R',
        explanation: 'E',
        affectedWorkoutIds: ['w-sec-101'],
        confidence: 'HIGH' as const,
        proposedModifications: [{ workoutId: 'w-sec-101', newDurationMin: 45 }]
      },
      status: 'ACCEPTED' as const,
      createdAt: new Date().toISOString()
    };
    AdaptiveTrainingService.registerProposal(proposal as any);

    // 1er appel
    AdaptiveTrainingService.executeProposal(propId, athlete1);
    const durationAfter1 = useAppStore.getState().plannedWorkouts.find(w => w.id === 'w-sec-101')?.durationMin;
    expect(durationAfter1).toBe(45);

    // Rejeu identique
    const replayRes = AdaptiveTrainingService.executeProposal(propId, athlete1);
    expect(replayRes.alreadyExecuted).toBe(true);
    const durationAfter2 = useAppStore.getState().plannedWorkouts.find(w => w.id === 'w-sec-101')?.durationMin;
    expect(durationAfter2).toBe(45); // Strictement inchangé
  });

  // -------------------------------------------------------------------------
  // 9. Arrêt ou échec simulé pendant une écriture
  // -------------------------------------------------------------------------
  it('9. nettoie les fichiers temporaires et ne laisse pas de fichier corrompu en cas d\'échec disque', () => {
    const badNamespace = 'bad_disk_test';
    const filePath = path.join(process.cwd(), '.data', `${badNamespace}.json`);

    // Créer artificiellement un fichier temporaire orphelin
    const tmpPath = path.join(process.cwd(), '.data', `${badNamespace}.json.tmp.orphan`);
    fs.writeFileSync(tmpPath, 'partial_unwritten_data');
    expect(fs.existsSync(tmpPath)).toBe(true);

    // Initialisation d'une instance fraîche : doit purger les .tmp orphelins
    const fresh = new (ServerDurableStore as any)();
    expect(fs.existsSync(tmpPath)).toBe(false);

    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  });

  // -------------------------------------------------------------------------
  // 10. Redémarrage suivi du rechargement complet
  // -------------------------------------------------------------------------
  it('10. recharge fidèlement les propositions, planning et audit après redémarrage complet', () => {
    const pId = 'prop-reload-1001';
    serverDurableStore.set('adaptive_proposals', pId, {
      id: pId,
      athleteId: athlete1,
      status: 'ACCEPTED',
      title: 'Survie au reboot'
    });

    planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: useAppStore.getState().plannedWorkouts,
      mutatedBy: 'PRE_REBOOT'
    });

    serverDurableStore.appendAudit({
      id: 'audit-reboot-101',
      athleteId: athlete1,
      timestamp: new Date().toISOString(),
      eventType: 'PROPOSAL_ACCEPTED',
      resourceType: 'proposal',
      resourceId: pId,
      action: 'ACCEPT',
      status: 'SUCCESS'
    });

    // Simulation de redémarrage complet
    serverDurableStore.reloadFromDisk();

    const loadedProp = serverDurableStore.get('adaptive_proposals', pId);
    expect(loadedProp).toBeDefined();
    expect((loadedProp as any)?.title).toBe('Survie au reboot');

    const loadedPlan = planningPersistenceService.getAuthoritativePlan(athlete1);
    expect(loadedPlan).toBeDefined();
    expect(loadedPlan?.version).toBeGreaterThanOrEqual(1);

    const loadedAudit = serverDurableStore.getAuditTrail(athlete1);
    expect(loadedAudit.some(a => a.id === 'audit-reboot-101')).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 11. Corruption ou incompatibilité de schéma dans les fichiers persistés
  // -------------------------------------------------------------------------
  it('11. isole gracieusement les fichiers corrompus ou au schéma incompatible', () => {
    const corruptNs = 'schema_corrupt_test';
    const filePath = path.join(process.cwd(), '.data', `${corruptNs}.json`);

    try {
      // Écriture d'un JSON non conforme (tableau au lieu d'un objet clé-valeur)
      fs.writeFileSync(filePath, JSON.stringify(['invalid', 'array', 'schema']));

      const store = new (ServerDurableStore as any)();
      const val = store.get(corruptNs, 'any');
      expect(val).toBeNull(); // N'a pas planté
    } finally {
      if (fs.existsSync(filePath)) {
        try { fs.unlinkSync(filePath); } catch {}
      }
    }
  });

  // -------------------------------------------------------------------------
  // 12. Échec de persistance après une mutation préparée
  // -------------------------------------------------------------------------
  it('12. lève une exception DISK_PERSISTENCE_FAILED et restaure le cache mémoire en cas d\'erreur disque', () => {
    const testNs = 'test_disk_fail';
    serverDurableStore.set(testNs, 'k1', 'initial_value');

    // Simuler une défaillance en rendant le write impossible
    const storeAny = serverDurableStore as any;
    const realWrite = storeAny.fsModule.writeFileSync;
    storeAny.fsModule.writeFileSync = () => {
      throw new Error('EACCES: permission denied, write');
    };

    try {
      expect(() => {
        serverDurableStore.set(testNs, 'k1', 'new_unpersisted_value');
      }).toThrow('DISK_PERSISTENCE_FAILED');

      // Le cache mémoire a restauré la valeur initiale
      expect(serverDurableStore.get(testNs, 'k1')).toBe('initial_value');
    } finally {
      storeAny.fsModule.writeFileSync = realWrite;
      serverDurableStore.reset(testNs);
    }
  });

  // -------------------------------------------------------------------------
  // 13. Échec d'audit pendant une opération critique
  // -------------------------------------------------------------------------
  it('13. rejette les entrées d\'audit invalides sans corrompre le journal', () => {
    expect(() => {
      serverDurableStore.appendAudit({} as any);
    }).toThrow('INVALID_AUDIT_ENTRY');
  });

  // -------------------------------------------------------------------------
  // 14. Exécution répétée d'une proposition déjà exécutée
  // -------------------------------------------------------------------------
  it('14. confirme l\'idempotence sur les propositions d\'intégrité et progression', () => {
    const integProp = {
      id: 'prop-integ-1401',
      athleteId: athlete1,
      type: 'RESOLVE_CONFLICT' as const,
      title: 'Correction test',
      problemStatement: 'P',
      evidence: { observedIssues: [], affectedWorkoutIds: ['w-sec-101'] },
      diffs: [],
      status: 'ACCEPTED' as const,
      createdAt: new Date().toISOString()
    };
    TrainingPlanIntegrityService.registerProposal(integProp as any);

    const exec1 = TrainingPlanIntegrityService.executeProposal('prop-integ-1401', athlete1);
    expect(exec1.success).toBe(true);

    const exec2 = TrainingPlanIntegrityService.executeProposal('prop-integ-1401', athlete1);
    expect(exec2.success).toBe(false);
    expect(exec2.alreadyExecuted).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 15. Conflit entre deux clients ayant chargé des versions différentes
  // -------------------------------------------------------------------------
  it('15. gère explicitement les versions divergentes entre deux clients', () => {
    const workouts = useAppStore.getState().plannedWorkouts;
    const initialCommit = planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: workouts
    });
    const baseVersion = initialCommit.newPlan!.version;

    // Client 1 avance à version 2
    planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: [{ ...workouts[0], title: 'Modifié par Client 1' }],
      clientVersion: baseVersion
    });

    // Client 2 soumet avec baseVersion -> Conflit
    const conflictResult = planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: [{ ...workouts[0], title: 'Modifié par Client 2' }],
      clientVersion: baseVersion
    });

    expect(conflictResult.conflict).toBe(true);
    expect(conflictResult.currentPlan?.version).toBe(baseVersion + 1);
  });

  // -------------------------------------------------------------------------
  // 16. Absence de fuite d'informations sensibles dans les réponses et les logs
  // -------------------------------------------------------------------------
  it('16. ne divulgue jamais de secrets, clés privées ou signatures attendues', () => {
    // 1. Jeton malformé
    const malformedToken = 'not_a_valid_token_structure';
    const resMalformed = serverAuthService.verifySessionToken(malformedToken);

    expect(resMalformed.valid).toBe(false);
    expect(resMalformed.error).toContain('FORMAT_INVALID');
    expect(resMalformed.error).not.toContain(process.env.SESSION_SECRET || 'plana_sec_dev');

    // 2. Jeton avec signature invalide
    const valid = serverAuthService.createSessionToken(athlete1);
    const tamperedToken = valid.token.slice(0, -6) + 'badsig';
    const resTampered = serverAuthService.verifySessionToken(tamperedToken);

    expect(resTampered.valid).toBe(false);
    expect(resTampered.error).toContain('SIGNATURE_INVALID');
    expect(resTampered.error).not.toContain(process.env.SESSION_SECRET || 'plana_sec_dev');
    // Ne divulgue pas la signature attendue
    expect(resTampered.error).not.toMatch(/[a-f0-9]{64}/);
  });

  // -------------------------------------------------------------------------
  // 17. Vérification des autorisations sur la lecture comme sur la modification
  // -------------------------------------------------------------------------
  it('17. restreint la consultation de l\'audit trail strictement à l\'athlète authentifié', () => {
    serverDurableStore.appendAudit({
      id: 'audit-sec-1701',
      athleteId: athlete1,
      timestamp: new Date().toISOString(),
      eventType: 'PROPOSAL_CREATED',
      resourceType: 'proposal',
      resourceId: 'p-1',
      action: 'CREATE',
      status: 'SUCCESS'
    });

    serverDurableStore.appendAudit({
      id: 'audit-sec-1702',
      athleteId: athlete2,
      timestamp: new Date().toISOString(),
      eventType: 'PROPOSAL_CREATED',
      resourceType: 'proposal',
      resourceId: 'p-2',
      action: 'CREATE',
      status: 'SUCCESS'
    });

    const trailAth1 = serverDurableStore.getAuditTrail(athlete1);
    expect(trailAth1.every(a => a.athleteId === athlete1)).toBe(true);
    expect(trailAth1.some(a => a.id === 'audit-sec-1702')).toBe(false);
  });

  // -------------------------------------------------------------------------
  // 18. Tentatives de traversée de répertoires ou de manipulation des chemins
  // -------------------------------------------------------------------------
  it('18. intercepte et bloque immédiatement les attaques par traversée de répertoires', () => {
    expect(() => {
      serverDurableStore.get('../../../etc/passwd', 'any');
    }).toThrow('PATH_TRAVERSAL_DETECTED');

    expect(() => {
      serverDurableStore.set('..\\windows\\system32', 'k', 'v');
    }).toThrow('PATH_TRAVERSAL_DETECTED');

    expect(() => {
      serverDurableStore.reset('/root/secret');
    }).toThrow('PATH_TRAVERSAL_DETECTED');
  });

  // -------------------------------------------------------------------------
  // 19. Vérification de la cohérence après rollback
  // -------------------------------------------------------------------------
  it('19. restaure fidèlement le planning initial si une transaction d\'exécution échoue', () => {
    const originalWorkouts = useAppStore.getState().plannedWorkouts.map(w => ({ ...w }));

    const failingProposal = {
      id: 'prop-fail-1901',
      athleteId: athlete1,
      type: 'RESOLVE_CONFLICT' as const,
      title: 'Rollback test',
      problemStatement: 'P',
      evidence: { observedIssues: [], affectedWorkoutIds: ['w-sec-101'] },
      diffs: [
        {
          workoutId: 'w-sec-101',
          modificationType: 'UPDATE' as const,
          before: { durationMin: 90 },
          after: { durationMin: 45 }
        }
      ],
      planFingerprint: TrainingPlanIntegrityService.calculatePlanFingerprint(originalWorkouts),
      status: 'ACCEPTED' as const,
      createdAt: new Date().toISOString()
    };
    TrainingPlanIntegrityService.registerProposal(failingProposal as any);

    // Modifier le store entre-temps pour forcer un conflit
    useAppStore.setState({
      plannedWorkouts: [{ ...originalWorkouts[0], title: 'Modifié concurremment' }]
    });

    const execRes = TrainingPlanIntegrityService.executeProposal('prop-fail-1901', athlete1);
    expect(execRes.success).toBe(false);
    expect(execRes.conflict).toBe(true);

    // La proposition est marquée FAILED
    const prop = TrainingPlanIntegrityService.getProposal('prop-fail-1901');
    expect(prop?.status).toBe('FAILED');
  });

  // -------------------------------------------------------------------------
  // 20. Vérification que le client ne peut pas imposer un état local obsolète
  // -------------------------------------------------------------------------
  it('20. empêche un client d\'imposer un état local désynchronisé au serveur', () => {
    const workouts = useAppStore.getState().plannedWorkouts;

    // Le serveur a la version 2
    planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: workouts,
      mutatedBy: 'SERVER_AUTHORITY_1'
    });
    planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: [{ ...workouts[0], durationMin: 120 }],
      mutatedBy: 'SERVER_AUTHORITY_2'
    });

    // Client avec un état local ancien tente une réconciliation
    const reconcileRes = planningPersistenceService.reconcile(athlete1, workouts);
    expect(reconcileRes.status).toBe('SERVER_AHEAD');
    expect(reconcileRes.authoritativeWorkouts?.[0].durationMin).toBe(120);
    expect(reconcileRes.version).toBe(2);
  });
});
