import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { serverDurableStore, ServerDurableStore } from './ServerDurableStore';
import { serverAuthService } from '../auth/ServerAuthService';
import { planningPersistenceService } from './PlanningPersistenceService';
import { AdaptiveTrainingService } from '../AdaptiveTrainingService';
import { TrainingPlanIntegrityService } from '../TrainingPlanIntegrityService';
import { TrainingProgressionService } from '../TrainingProgressionService';
import { useAppStore } from '../../store';
import { PlannedWorkout } from '../../domain/models';
import fs from 'fs';
import path from 'path';

describe('Phase 39 — Production Persistence, Security & State Integrity', () => {
  const athlete1 = 'ath-pers-001';
  const athlete2 = 'ath-pers-002';

  beforeEach(() => {
    // Reset Zustand store
    useAppStore.setState({
      plannedWorkouts: [
        {
          id: 'w-101',
          date: '2026-03-10',
          title: 'Sortie Endurance Fondamentale',
          sport: 'Ride',
          type: 'ENDURANCE',
          durationMin: 90,
          targetDurationMin: 90,
          targetIntensity: { type: 'RPE', value: '4' },
          targetTss: 50,
          status: 'planned'
        },
        {
          id: 'w-102',
          date: '2026-03-12',
          title: 'Intervalles Seuil Z4',
          sport: 'Ride',
          type: 'INTERVALS',
          durationMin: 75,
          targetDurationMin: 75,
          targetIntensity: { type: 'RPE', value: '8' },
          targetTss: 85,
          status: 'planned'
        }
      ]
    });

    serverDurableStore.reset('adaptive_proposals');
    serverDurableStore.reset('integrity_proposals');
    serverDurableStore.reset('progression_proposals');
    serverDurableStore.reset('auth_sessions');
    serverDurableStore.reset('planning_state');
    serverDurableStore.reset('authoritative_planning');
    serverDurableStore.reset('audit_trail');
  });

  // -------------------------------------------------------------------------
  // 1. Création et récupération durable d'une proposition
  // -------------------------------------------------------------------------
  it('1. crée et récupère durablement une proposition via le stockage persistant', () => {
    const proposalId = 'prop-persist-1001';
    const proposal = {
      id: proposalId,
      athleteId: athlete1,
      type: 'REDUCE_LOAD' as const,
      urgency: 'HIGH' as const,
      title: 'Alléger la séance du jeudi',
      justification: 'Fatigue accumulée',
      targetWorkoutId: 'w-101',
      proposedChanges: {
        originalWorkout: { id: 'w-101', title: 'Sortie Endurance Fondamentale', date: '2026-03-10', durationMin: 90 },
        proposedWorkout: { id: 'w-101', title: 'Récupération Z1', date: '2026-03-10', durationMin: 45 }
      },
      compatibleCoachProposal: {
        id: proposalId,
        action: 'REDUCE_LOAD' as const,
        reason: 'Fatigue accumulée',
        explanation: 'Réduction de 50%',
        affectedWorkoutIds: ['w-101'],
        confidence: 'HIGH' as const
      },
      status: 'PENDING' as const,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86400000).toISOString()
    };

    serverDurableStore.set('adaptive_proposals', proposalId, proposal);

    // Récupération directe
    const retrieved = serverDurableStore.get<any>('adaptive_proposals', proposalId);
    expect(retrieved).toBeDefined();
    expect(retrieved?.id).toBe(proposalId);
    expect(retrieved?.athleteId).toBe(athlete1);
    expect(retrieved?.status).toBe('PENDING');
  });

  // -------------------------------------------------------------------------
  // 2. Conservation du statut après redémarrage simulé
  // -------------------------------------------------------------------------
  it('2. conserve les données et statuts après redémarrage simulé du serveur', () => {
    const proposalId = 'prop-restart-2001';
    const proposal = {
      id: proposalId,
      athleteId: athlete1,
      status: 'ACCEPTED' as const,
      userDecision: 'ACCEPTED' as const,
      title: 'Proposition post-redémarrage',
      createdAt: new Date().toISOString()
    };

    // Écriture par le store actuel
    serverDurableStore.set('adaptive_proposals', proposalId, proposal);

    // Simulation de redémarrage de process : création d'une nouvelle instance avec le même dossier
    const freshStore = new (ServerDurableStore as any)();
    const loadedAfterRestart = freshStore.get('adaptive_proposals', proposalId);

    expect(loadedAfterRestart).toBeDefined();
    expect(loadedAfterRestart?.id).toBe(proposalId);
    expect(loadedAfterRestart?.status).toBe('ACCEPTED');
  });

  // -------------------------------------------------------------------------
  // 3. Reprise d'une opération après erreur
  // -------------------------------------------------------------------------
  it('3. permet la reprise d\'une opération après échec sans corrompre l\'état', () => {
    const proposalId = 'prop-retry-3001';
    const proposal = {
      id: proposalId,
      athleteId: athlete1,
      type: 'REDUCE_LOAD' as const,
      urgency: 'HIGH' as const,
      title: 'Alléger séance introuvable',
      justification: 'Test erreur',
      targetWorkoutId: 'w-non-existent', // Provoquera une erreur
      proposedChanges: {
        originalWorkout: { id: 'w-non-existent', title: 'Inexistante', date: '2026-03-10', durationMin: 90 },
        proposedWorkout: { id: 'w-non-existent', title: 'Inexistante allégée', date: '2026-03-10', durationMin: 45 }
      },
      compatibleCoachProposal: {
        id: proposalId,
        action: 'REDUCE_LOAD' as const,
        reason: 'Test',
        explanation: 'Test',
        affectedWorkoutIds: ['w-non-existent'],
        confidence: 'HIGH' as const
      },
      status: 'PENDING' as const,
      createdAt: new Date().toISOString()
    };

    AdaptiveTrainingService.registerProposal(proposal as any);

    // Tentative d'exécution qui échoue (séance cible introuvable)
    const firstExec = AdaptiveTrainingService.executeProposal(proposalId, athlete1);
    expect(firstExec.success).toBe(false);
    expect(firstExec.conflict).toBe(true);

    // Vérifier que la proposition est marquée FAILED dans le store
    const stored = AdaptiveTrainingService.getProposal(proposalId);
    expect(stored?.status).toBe('FAILED');

    // Réinitialiser la séance cible dans le store
    useAppStore.setState({
      plannedWorkouts: [
        {
          id: 'w-non-existent',
          date: '2026-03-10',
          title: 'Inexistante',
          sport: 'Ride',
          type: 'ENDURANCE',
          durationMin: 90,
          targetDurationMin: 90,
          status: 'planned'
        }
      ]
    });

    // Remettre au statut ACCEPTED pour permettre une reprise
    stored!.status = 'ACCEPTED';
    AdaptiveTrainingService.registerProposal(stored!);

    // La reprise s'exécute avec succès
    const secondExec = AdaptiveTrainingService.executeProposal(proposalId, athlete1);
    expect(secondExec.success).toBe(true);
    expect(secondExec.proposal?.status).toBe('EXECUTED');
  });

  // -------------------------------------------------------------------------
  // 4. Idempotence après exécution
  // -------------------------------------------------------------------------
  it('4. garantit l\'idempotence stricte lors d\'exécutions successives', () => {
    const proposalId = 'prop-idem-4001';
    const proposal = {
      id: proposalId,
      athleteId: athlete1,
      type: 'REDUCE_LOAD' as const,
      urgency: 'HIGH' as const,
      title: 'Idempotence test',
      justification: 'Test',
      targetWorkoutId: 'w-101',
      proposedChanges: {
        originalWorkout: { id: 'w-101', title: 'Sortie Endurance Fondamentale', date: '2026-03-10', durationMin: 90 },
        proposedWorkout: { id: 'w-101', title: 'Sortie Allégée', date: '2026-03-10', durationMin: 45 }
      },
      compatibleCoachProposal: {
        id: proposalId,
        action: 'REDUCE_LOAD' as const,
        reason: 'Test',
        explanation: 'Test',
        affectedWorkoutIds: ['w-101'],
        confidence: 'HIGH' as const,
        proposedModifications: [{ workoutId: 'w-101', newDurationMin: 45 }]
      },
      status: 'ACCEPTED' as const,
      createdAt: new Date().toISOString()
    };

    AdaptiveTrainingService.registerProposal(proposal as any);

    // 1ère exécution
    const exec1 = AdaptiveTrainingService.executeProposal(proposalId, athlete1);
    expect(exec1.success).toBe(true);

    // 2ème exécution identique
    const exec2 = AdaptiveTrainingService.executeProposal(proposalId, athlete1);
    expect(exec2.success).toBe(false);
    expect(exec2.alreadyExecuted).toBe(true);
    expect(exec2.message).toContain('déjà été exécutée');

    // Vérifier que la séance n'a pas été re-mutée ou dégradée deux fois
    const updatedWorkout = useAppStore.getState().plannedWorkouts.find(w => w.id === 'w-101');
    expect(updatedWorkout?.durationMin).toBe(45);
  });

  // -------------------------------------------------------------------------
  // 5. Tentative de double exécution concurrente
  // -------------------------------------------------------------------------
  it('5. protège contre la double exécution concurrente via verrou d\'état', () => {
    const proposalId = 'prop-race-5001';
    const proposal = {
      id: proposalId,
      athleteId: athlete1,
      type: 'REDUCE_LOAD' as const,
      urgency: 'HIGH' as const,
      title: 'Concurrence test',
      justification: 'Test',
      targetWorkoutId: 'w-101',
      proposedChanges: {
        originalWorkout: { id: 'w-101', title: 'Sortie Endurance Fondamentale', date: '2026-03-10', durationMin: 90 },
        proposedWorkout: { id: 'w-101', title: 'Sortie Allégée', date: '2026-03-10', durationMin: 45 }
      },
      compatibleCoachProposal: {
        id: proposalId,
        action: 'REDUCE_LOAD' as const,
        reason: 'Test',
        explanation: 'Test',
        affectedWorkoutIds: ['w-101'],
        confidence: 'HIGH' as const,
        proposedModifications: [{ workoutId: 'w-101', newDurationMin: 45 }]
      },
      status: 'ACCEPTED' as const,
      createdAt: new Date().toISOString()
    };

    AdaptiveTrainingService.registerProposal(proposal as any);

    // Simuler deux appels quasi-simultanés
    const res1 = AdaptiveTrainingService.executeProposal(proposalId, athlete1);
    const res2 = AdaptiveTrainingService.executeProposal(proposalId, athlete1);

    expect(res1.success).toBe(true);
    expect(res2.success).toBe(false);
    expect(res2.alreadyExecuted).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 6. Modification concurrente du planning (conflit de fingerprint)
  // -------------------------------------------------------------------------
  it('6. bloque l\'exécution si le planning a été modifié concurremment', () => {
    const proposalId = 'prop-fingerprint-6001';
    const storeWorkouts = useAppStore.getState().plannedWorkouts;
    const initialFingerprint = TrainingPlanIntegrityService.calculatePlanFingerprint(storeWorkouts);

    const integrityProposal = {
      id: proposalId,
      athleteId: athlete1,
      type: 'RESOLVE_CONFLICT' as const,
      title: 'Correction conflit planning',
      problemStatement: 'Surcharge détectée',
      evidence: { observedIssues: [], affectedWorkoutIds: ['w-101'] },
      diffs: [
        {
          workoutId: 'w-101',
          modificationType: 'UPDATE' as const,
          before: { durationMin: 90 },
          after: { durationMin: 60 }
        }
      ],
      planFingerprint: initialFingerprint, // Lié à l'empreinte initiale
      status: 'ACCEPTED' as const,
      createdAt: new Date().toISOString()
    };

    TrainingPlanIntegrityService.registerProposal(integrityProposal as any);

    // Une modification concurrente survient sur le planning avant exécution :
    useAppStore.setState({
      plannedWorkouts: storeWorkouts.map(w =>
        w.id === 'w-102' ? { ...w, title: 'Séance modifiée entre-temps' } : w
      )
    });

    // L'exécution doit être rejetée pour conflit de concurrence
    const result = TrainingPlanIntegrityService.executeProposal(proposalId, athlete1);
    expect(result.success).toBe(false);
    expect(result.conflict).toBe(true);
    expect(result.error).toContain('CONFLICT_PLAN_MODIFIED');
  });

  // -------------------------------------------------------------------------
  // 7. Conflit de version et réponse HTTP 409
  // -------------------------------------------------------------------------
  it('7. retourne un conflit explicite (409 / conflict=true) en cas de version obsolète', () => {
    // 1. Initialiser le plan serveur à la version 1
    const workouts: PlannedWorkout[] = [
      { id: 'w-1', date: '2026-03-01', title: 'Séance V1', sport: 'Ride', type: 'ENDURANCE', durationMin: 60, status: 'planned' }
    ];
    const commit1 = planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: workouts,
      mutatedBy: 'CLIENT_A'
    });
    expect(commit1.success).toBe(true);
    expect(commit1.newPlan?.version).toBe(1);

    // 2. Client B met à jour le plan vers la version 2
    const commit2 = planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: [{ ...workouts[0], title: 'Séance V2 par Client B' }],
      clientVersion: 1,
      mutatedBy: 'CLIENT_B'
    });
    expect(commit2.success).toBe(true);
    expect(commit2.newPlan?.version).toBe(2);

    // 3. Client A tente de soumettre avec son ancienne version 1 -> Conflit !
    const commitStale = planningPersistenceService.commitPlanning({
      athleteId: athlete1,
      plannedWorkouts: [{ ...workouts[0], title: 'Séance concurrente Client A' }],
      clientVersion: 1, // Obsolète ! Le serveur est à la version 2
      mutatedBy: 'CLIENT_A'
    });

    expect(commitStale.success).toBe(false);
    expect(commitStale.conflict).toBe(true);
    expect(commitStale.error).toContain('CONCURRENCY_CONFLICT');
  });

  // -------------------------------------------------------------------------
  // 8. Proposition expirée
  // -------------------------------------------------------------------------
  it('8. refuse catégoriquement d\'exécuter ou d\'accepter une proposition expirée', () => {
    const expiredProposalId = 'prop-expired-8001';
    const pastDate = new Date(Date.now() - 3600000).toISOString(); // 1 heure dans le passé

    const expiredProposal = {
      id: expiredProposalId,
      athleteId: athlete1,
      type: 'REDUCE_LOAD' as const,
      urgency: 'HIGH' as const,
      title: 'Proposition périmée',
      justification: 'Trop tard',
      targetWorkoutId: 'w-101',
      proposedChanges: {
        originalWorkout: { id: 'w-101', title: 'Sortie', date: '2026-03-10', durationMin: 90 },
        proposedWorkout: { id: 'w-101', title: 'Sortie allégée', date: '2026-03-10', durationMin: 45 }
      },
      compatibleCoachProposal: {
        id: expiredProposalId,
        action: 'REDUCE_LOAD' as const,
        reason: 'Trop tard',
        explanation: 'Expiré',
        affectedWorkoutIds: ['w-101'],
        confidence: 'HIGH' as const
      },
      status: 'PENDING' as const,
      createdAt: new Date(Date.now() - 7200000).toISOString(),
      expiresAt: pastDate
    };

    AdaptiveTrainingService.registerProposal(expiredProposal as any);

    // Tentative d'acceptation -> rejetée
    const acceptRes = AdaptiveTrainingService.acceptProposal(expiredProposalId, athlete1);
    expect(acceptRes.success).toBe(false);
    expect(acceptRes.expired).toBe(true);
    expect(acceptRes.error).toContain('PROPOSAL_EXPIRED');

    // Tentative d'exécution directe -> rejetée
    const execRes = AdaptiveTrainingService.executeProposal(expiredProposalId, athlete1);
    expect(execRes.success).toBe(false);
    expect(execRes.error).toContain('PROPOSAL_EXPIRED');
  });

  // -------------------------------------------------------------------------
  // 9. Proposition appartenant à un autre athlète
  // -------------------------------------------------------------------------
  it('9. interdit formellement à un athlète d\'accepter ou d\'exécuter la proposition d\'un autre athlète', () => {
    const foreignProposalId = 'prop-foreign-9001';
    const proposal = {
      id: foreignProposalId,
      athleteId: athlete2, // Appartient à athlete2 !
      type: 'REDUCE_LOAD' as const,
      urgency: 'HIGH' as const,
      title: 'Proposition privée',
      justification: 'Confidentiel',
      targetWorkoutId: 'w-101',
      proposedChanges: {
        originalWorkout: { id: 'w-101', title: 'Sortie', date: '2026-03-10', durationMin: 90 },
        proposedWorkout: { id: 'w-101', title: 'Sortie', date: '2026-03-10', durationMin: 45 }
      },
      compatibleCoachProposal: {
        id: foreignProposalId,
        action: 'REDUCE_LOAD' as const,
        reason: 'Privé',
        explanation: 'Privé',
        affectedWorkoutIds: ['w-101'],
        confidence: 'HIGH' as const
      },
      status: 'PENDING' as const,
      createdAt: new Date().toISOString()
    };

    AdaptiveTrainingService.registerProposal(proposal as any);

    // athlete1 tente d'accepter la proposition de athlete2
    const acceptRes = AdaptiveTrainingService.acceptProposal(foreignProposalId, athlete1);
    expect(acceptRes.success).toBe(false);
    expect(acceptRes.error).toContain('FORBIDDEN_ATHLETE_MISMATCH');

    // athlete1 tente d'exécuter la proposition de athlete2
    const execRes = AdaptiveTrainingService.executeProposal(foreignProposalId, athlete1);
    expect(execRes.success).toBe(false);
    expect(execRes.error).toContain('FORBIDDEN_ATHLETE_MISMATCH');
  });

  // -------------------------------------------------------------------------
  // 10. En-tête falsifié ou altéré
  // -------------------------------------------------------------------------
  it('10. rejette les requêtes avec en-têtes ou jetons falsifiés', () => {
    // 1. Jeton forgé de toutes pièces
    const fakeToken = 'plana_token_ath-001_1999999999999_fakeSignature1234567890';
    const verifyFake = serverAuthService.verifySessionToken(fakeToken);
    expect(verifyFake.valid).toBe(false);
    expect(verifyFake.error).toContain('SIGNATURE_INVALID');

    // 2. Requête HTTP avec token forgé dans Authorization
    const reqWithFakeToken = {
      headers: { authorization: `Bearer ${fakeToken}` },
      body: {}
    };
    const auth1 = serverAuthService.authenticateRequest(reqWithFakeToken);
    expect(auth1.authenticated).toBe(false);

    // 3. Incohérence entre x-athlete-id déclaré et body.athleteId
    const reqMismatch = {
      headers: { 'x-athlete-id': athlete1 },
      body: { athleteId: athlete2 }
    };
    const auth2 = serverAuthService.authenticateRequest(reqMismatch);
    expect(auth2.authenticated).toBe(false);
    expect(auth2.error).toContain('FORBIDDEN');
  });

  // -------------------------------------------------------------------------
  // 11. Reconstitution de l'état d'un athlète à partir des traces d'audit
  // -------------------------------------------------------------------------
  it('11. reconstitue fidèlement l\'historique d\'un athlète à partir des traces d\'audit immuables', () => {
    const now = new Date().toISOString();

    serverDurableStore.appendAudit({
      id: 'audit-seq-1',
      athleteId: athlete1,
      timestamp: now,
      eventType: 'PROPOSAL_CREATED',
      resourceType: 'proposal',
      resourceId: 'prop-1',
      action: 'CREATE',
      status: 'SUCCESS'
    });

    serverDurableStore.appendAudit({
      id: 'audit-seq-2',
      athleteId: athlete1,
      timestamp: now,
      eventType: 'PROPOSAL_ACCEPTED',
      resourceType: 'proposal',
      resourceId: 'prop-1',
      action: 'ACCEPT',
      status: 'SUCCESS'
    });

    serverDurableStore.appendAudit({
      id: 'audit-seq-3',
      athleteId: athlete1,
      timestamp: now,
      eventType: 'PROPOSAL_EXECUTED',
      resourceType: 'proposal',
      resourceId: 'prop-1',
      action: 'EXECUTE',
      status: 'SUCCESS'
    });

    // Isolation : un audit pour athlete2 ne doit pas polluer athlete1
    serverDurableStore.appendAudit({
      id: 'audit-seq-4',
      athleteId: athlete2,
      timestamp: now,
      eventType: 'PROPOSAL_CREATED',
      resourceType: 'proposal',
      resourceId: 'prop-other',
      action: 'CREATE',
      status: 'SUCCESS'
    });

    const trail = serverDurableStore.getAuditTrail(athlete1);
    expect(trail.length).toBe(3);
    expect(trail.map(t => t.eventType)).toEqual([
      'PROPOSAL_CREATED',
      'PROPOSAL_ACCEPTED',
      'PROPOSAL_EXECUTED'
    ]);
    expect(trail.every(t => t.athleteId === athlete1)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 12. Validation des transitions d'état autorisées
  // -------------------------------------------------------------------------
  it('12. interdit les transitions d\'état non conformes (ex: REJECT après EXECUTED)', () => {
    const proposalId = 'prop-trans-12001';
    const integrityProposal = {
      id: proposalId,
      athleteId: athlete1,
      type: 'RESOLVE_CONFLICT' as const,
      title: 'Transition test',
      problemStatement: 'Surcharge',
      evidence: { observedIssues: [], affectedWorkoutIds: ['w-101'] },
      diffs: [],
      status: 'EXECUTED' as const, // Déjà exécutée
      createdAt: new Date().toISOString()
    };

    TrainingPlanIntegrityService.registerProposal(integrityProposal as any);

    // Tenter de rejeter une proposition déjà exécutée
    const rejectRes = TrainingPlanIntegrityService.rejectProposal(proposalId, athlete1);
    expect(rejectRes.success).toBe(false);
    expect(rejectRes.error).toContain('INVALID_STATE_TRANSITION');

    // Tenter d'accepter une proposition qui n'est pas PENDING
    const acceptRes = TrainingPlanIntegrityService.acceptProposal(proposalId, athlete1);
    expect(acceptRes.success).toBe(false);
    expect(acceptRes.error).toContain('INVALID_STATE_TRANSITION');
  });

  // -------------------------------------------------------------------------
  // 13. Révocation de jeton et rejet des requêtes subséquentes
  // -------------------------------------------------------------------------
  it('13. révoque un jeton de session et bloque immédiatement les requêtes subséquentes', () => {
    const { token } = serverAuthService.createSessionToken(athlete1, 2);
    expect(token).toBeDefined();

    // 1. Authentification valide avec le jeton émis
    const authValid = serverAuthService.authenticateRequest({
      headers: { authorization: `Bearer ${token}` }
    });
    expect(authValid.authenticated).toBe(true);
    expect(authValid.athleteId).toBe(athlete1);

    // 2. Révocation explicite
    const revoked = serverAuthService.revokeSession(token);
    expect(revoked).toBe(true);

    // 3. Tentative subséquente avec le jeton révoqué -> Rejetée !
    const authRevoked = serverAuthService.authenticateRequest({
      headers: { authorization: `Bearer ${token}` }
    });
    expect(authRevoked.authenticated).toBe(false);
    expect(authRevoked.error).toContain('SESSION_REVOKED');
  });

  // -------------------------------------------------------------------------
  // 14. Comportement en cas de stockage corrompu ou indisponible
  // -------------------------------------------------------------------------
  it('14. reste résilient et ne crash pas en cas de fichier de stockage corrompu', () => {
    const testNamespace = 'test_corrupt_ns';
    const filePath = path.join(process.cwd(), '.data', `${testNamespace}.json`);

    try {
      // Écrire du JSON corrompu sur le disque
      if (!fs.existsSync(path.dirname(filePath))) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
      }
      fs.writeFileSync(filePath, '{ invalid_json_syntax: [broken');

      // Tenter de charger le namespace via un nouveau store
      const robustStore = new (ServerDurableStore as any)();
      const item = robustStore.get(testNamespace, 'any_key');

      // Doit retourner null gracieusement sans crash
      expect(item).toBeNull();
    } finally {
      // Nettoyage
      if (fs.existsSync(filePath)) {
        try { fs.unlinkSync(filePath); } catch {}
      }
    }
  });
});
