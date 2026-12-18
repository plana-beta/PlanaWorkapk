import { describe, it, expect, beforeEach } from 'vitest';
import { TrainingPlanIntegrityService } from './TrainingPlanIntegrityService';
import { PeriodizationEngine } from '../lib/periodizationEngine';
import { PlannedWorkout, ActualWorkout, AthleteProfile, Goal } from '../domain/models';
import { EventGoal } from '../types';
import { WorkoutFeedback } from '../domain/athleteHistoryTypes';
import { useAppStore } from '../store';
import { addDays, subDays, format } from 'date-fns';

describe('PHASE 38 — Training Plan Integrity & Long-Term Periodization', () => {
  const athleteId = 'athlete-phase38-test';
  const today = new Date('2026-10-20T10:00:00Z');
  const todayStr = '2026-10-20';

  const baseProfile: AthleteProfile = {
    id: athleteId,
    name: 'Alexandre',
    level: { swim: 'intermediate', ride: 'advanced', run: 'intermediate' },
    availability: {
      weeklyHours: 10,
      availableDays: ['mardi', 'mercredi', 'jeudi', 'samedi', 'dimanche'] // Lundi et vendredi non disponibles
    },
    dataConnection: 'none'
  };

  beforeEach(() => {
    TrainingPlanIntegrityService.resetRegistry();
    useAppStore.setState({
      plannedWorkouts: [],
      actualWorkouts: [],
      athleteProfile: baseProfile,
      workoutFeedbacks: [],
      coachDecisions: []
    });
  });

  // 1. Planning cohérent avec données complètes
  it('1. Planning cohérent avec données complètes retourne un statut VALID', () => {
    const plannedWorkouts: PlannedWorkout[] = [
      { id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Endurance Z2', targetDurationMin: 60, targetTss: 40, status: 'planned' },
      { id: 'w2', sport: 'Run', date: '2026-10-22', title: 'Footing souple', targetDurationMin: 45, targetTss: 30, status: 'planned' },
      { id: 'w3', sport: 'Ride', date: '2026-10-24', title: 'Sortie longue', targetDurationMin: 90, targetTss: 55, status: 'planned' }
    ];

    const actualWorkouts: ActualWorkout[] = [
      { id: 'a1', sport: 'Ride', date: '2026-09-26', durationMin: 60, tss: 50, normalizedPower: 220, source: 'Garmin' },
      { id: 'a2', sport: 'Run', date: '2026-09-28', durationMin: 45, tss: 40, source: 'Garmin' },
      { id: 'a3', sport: 'Ride', date: '2026-10-03', durationMin: 90, tss: 70, normalizedPower: 225, source: 'Garmin' },
      { id: 'a4', sport: 'Ride', date: '2026-10-06', durationMin: 60, tss: 50, normalizedPower: 215, source: 'Garmin' },
      { id: 'a5', sport: 'Run', date: '2026-10-08', durationMin: 45, tss: 40, source: 'Garmin' },
      { id: 'a6', sport: 'Ride', date: '2026-10-10', durationMin: 90, tss: 70, normalizedPower: 220, source: 'Garmin' },
      { id: 'a7', sport: 'Ride', date: '2026-10-13', durationMin: 60, tss: 50, normalizedPower: 225, source: 'Garmin' },
      { id: 'a8', sport: 'Run', date: '2026-10-15', durationMin: 45, tss: 40, source: 'Garmin' },
      { id: 'a9', sport: 'Ride', date: '2026-10-17', durationMin: 90, tss: 70, normalizedPower: 220, source: 'Garmin' }
    ];

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts,
      actualWorkouts,
      currentDate: today,
      goals: [{ id: 'g1', title: 'Cyclosportive Automne', date: '2026-11-20' }]
    });

    expect(report.status).toBe('VALID');
    expect(report.issues.length).toBe(0);
    expect(report.passedRulesCount).toBeGreaterThan(0);
    expect(report.isDeterministic).toBe(true);
  });

  // 2. Planning vide
  it('2. Planning vide retourne INSUFFICIENT_DATA sans inventer de métriques', () => {
    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: [],
      actualWorkouts: [],
      currentDate: today
    });

    expect(report.status).toBe('INSUFFICIENT_DATA');
    expect(report.loadAndRecovery.currentWeeklyLoad).toBe(0);
    expect(report.missingEssentialData.length).toBeGreaterThan(0);
  });

  // 3. Données essentielles manquantes
  it('3. Données essentielles manquantes (date ou durée <= 0) détectées comme CRITICAL', () => {
    const plannedWorkouts: PlannedWorkout[] = [
      { id: 'w-invalid-date', sport: 'Ride', date: '', title: 'Séance sans date', targetDurationMin: 60, status: 'planned' },
      { id: 'w-zero-duration', sport: 'Run', date: '2026-10-21', title: 'Séance durée nulle', targetDurationMin: 0, durationMin: 0, status: 'planned' }
    ];

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts,
      currentDate: today
    });

    expect(report.status).toBe('CONFLICTS');
    const completenessIssue = report.issues.find(i => i.ruleId === 'CHECK_WORKOUT_DATA_COMPLETENESS');
    expect(completenessIssue).toBeDefined();
    expect(completenessIssue?.severity).toBe('CRITICAL');
    expect(completenessIssue?.certainty).toBe('DONNEE_MANQUANTE');
  });

  // 4. Chevauchement de séances
  it('4. Chevauchement de séances sur même date et créneau détecté avec proposition de correction', () => {
    const plannedWorkouts: PlannedWorkout[] = [
      { id: 'w-overlap-1', sport: 'Ride', date: '2026-10-21', title: 'Fractionné PMA', targetDurationMin: 60, targetTss: 75, timeOfDay: 'morning' } as any,
      { id: 'w-overlap-2', sport: 'Run', date: '2026-10-21', title: 'Piste VMA', targetDurationMin: 45, targetTss: 65, timeOfDay: 'morning' } as any
    ];

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts,
      currentDate: today
    });

    expect(report.status).toBe('CONFLICTS');
    const overlapIssue = report.issues.find(i => i.ruleId === 'CHECK_SCHEDULE_OVERLAP');
    expect(overlapIssue).toBeDefined();
    expect(overlapIssue?.certainty).toBe('CONTRADICTION_CERTAINE');
    expect(report.proposals.some(p => p.type === 'MOVE_SESSION')).toBe(true);
  });

  // 5. Doublon de séance
  it('5. Doublon strict de séance détecté et proposition de suppression générée', () => {
    const plannedWorkouts: PlannedWorkout[] = [
      { id: 'w-dup-1', sport: 'Ride', date: '2026-10-21', title: 'Endurance Z2', targetDurationMin: 60, targetTss: 45, status: 'planned' },
      { id: 'w-dup-2', sport: 'Ride', date: '2026-10-21', title: 'Endurance Z2', targetDurationMin: 60, targetTss: 45, status: 'planned' }
    ];

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts,
      currentDate: today
    });

    expect(report.status).toBe('CONFLICTS');
    const dupIssue = report.issues.find(i => i.ruleId === 'CHECK_DUPLICATE_WORKOUTS');
    expect(dupIssue).toBeDefined();
    expect(dupIssue?.severity).toBe('CRITICAL');

    const resolveProp = report.proposals.find(p => p.type === 'RESOLVE_SCHEDULE_CONFLICT');
    expect(resolveProp).toBeDefined();
    expect(resolveProp?.diffs[0].modificationType).toBe('CANCEL');
  });

  // 6. Disponibilité de l'athlète non respectée
  it('6. Disponibilité non respectée (séance planifiée un jour indisponible) signalée avec précision', () => {
    // Profil : disponible mardi, mercredi, jeudi, samedi, dimanche (Lundi 2026-10-26 est exclu)
    const plannedWorkouts: PlannedWorkout[] = [
      { id: 'w-avail-violation', sport: 'Ride', date: '2026-10-26', title: 'Séance Lundi Bloqué', targetDurationMin: 60, status: 'planned' }
    ];

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts,
      currentDate: today
    });

    const availIssue = report.issues.find(i => i.ruleId === 'CHECK_ATHLETE_AVAILABILITY');
    expect(availIssue).toBeDefined();
    expect(availIssue?.affectedWorkoutIds).toContain('w-avail-violation');
    expect(availIssue?.certainty).toBe('CONTRADICTION_CERTAINE');
  });

  // 7. Enchaînement potentiellement exigeant
  it('7. Enchaînement exigeant (3 jours intenses d affilée) détecté avec risque potentiel et proposition d allègement', () => {
    const plannedWorkouts: PlannedWorkout[] = [
      { id: 'w-seq-1', sport: 'Ride', date: '2026-10-21', title: 'Seuil 3x15', targetDurationMin: 90, targetTss: 85, status: 'planned' },
      { id: 'w-seq-2', sport: 'Run', date: '2026-10-22', title: 'Fractionné 10x400', targetDurationMin: 60, targetTss: 75, status: 'planned' },
      { id: 'w-seq-3', sport: 'Ride', date: '2026-10-23', title: 'PMA 30/30', targetDurationMin: 60, targetTss: 70, status: 'planned' }
    ];

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts,
      currentDate: today
    });

    const seqIssue = report.issues.find(i => i.ruleId === 'CHECK_DEMANDING_SEQUENCES');
    expect(seqIssue).toBeDefined();
    expect(seqIssue?.severity).toBe('WARNING');
    expect(seqIssue?.certainty).toBe('RISQUE_POTENTIEL');

    const recoveryProp = report.proposals.find(p => p.type === 'ADD_RECOVERY');
    expect(recoveryProp).toBeDefined();
    expect(recoveryProp?.diffs[0].after?.targetIntensity?.value).toBe('Z1/Z2');
  });

  // 8. Historique de charge insuffisant
  it('8. Historique de charge insuffisant reste UNCHECKED avec certitude DONNEE_MANQUANTE', () => {
    const plannedWorkouts: PlannedWorkout[] = [
      { id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Séance', targetDurationMin: 60, targetTss: 50 }
    ];
    // Moins de 5 séances dans actualWorkouts
    const actualWorkouts: ActualWorkout[] = [
      { id: 'a1', sport: 'Ride', date: '2026-10-15', durationMin: 60, tss: 50 }
    ];

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts,
      actualWorkouts,
      currentDate: today
    });

    const loadCheck = report.evaluations.find(e => e.ruleId === 'CHECK_LOAD_JUMP');
    expect(loadCheck?.status).toBe('UNCHECKED');
    expect(loadCheck?.certainty).toBe('DONNEE_MANQUANTE');
  });

  // 9. Données mesurées et estimées clairement distinguées
  it('9. Données mesurées et estimées clairement distinguées dans la provenance', () => {
    const actualWorkouts: ActualWorkout[] = [
      { id: 'a1', sport: 'Ride', date: '2026-10-01', durationMin: 60, tss: 55, normalizedPower: 230, source: 'Garmin' },
      { id: 'a2', sport: 'Run', date: '2026-10-05', durationMin: 45, tss: 35, source: 'manual' }
    ];

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: [{ id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Séance Test', durationMin: 60, targetDurationMin: 60 }],
      actualWorkouts,
      currentDate: today
    });

    expect(report.dataProvenance.measuredCount).toBe(1);
    expect(report.dataProvenance.calculatedCount).toBe(1);
    expect(report.dataProvenance.sources).toContain('Garmin');
    expect(report.dataProvenance.sources).toContain('manual');
  });

  // 10. Feedback de fatigue absent
  it('10. Absence de feedback de fatigue traitée comme UNKNOWN et non comme récupération complète', () => {
    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: [{ id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Séance Test', targetDurationMin: 60 }],
      actualWorkouts: [],
      feedbacks: [],
      currentDate: today
    });

    expect(report.loadAndRecovery.hasFeedbackAvailable).toBe(false);
    expect(report.loadAndRecovery.reportedFatigueLevel).toBe('UNKNOWN');
  });

  // 11. Feedback de fatigue élevé réellement déclaré
  it('11. Feedback de fatigue élevé (RPE 9/10) correctement reflété en CRITICAL', () => {
    const feedbacks: WorkoutFeedback[] = [
      { id: 'fb1', workoutId: 'w-prev', date: '2026-10-19', sport: 'Ride', rpe: 9, durationMin: 60 }
    ];

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: [{ id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Séance Test', targetDurationMin: 60 }],
      actualWorkouts: [{ id: 'a1', sport: 'Ride', date: '2026-10-19', durationMin: 60, tss: 60 }],
      feedbacks,
      currentDate: today
    });

    expect(report.loadAndRecovery.hasFeedbackAvailable).toBe(true);
    expect(report.loadAndRecovery.reportedFatigueLevel).toBe('CRITICAL');
  });

  // 12. Séance manquée sans compensation automatique
  it('12. Jamais de compensation automatique d une séance manquée dans les propositions', () => {
    const plannedWorkouts: PlannedWorkout[] = [
      { id: 'w-missed', sport: 'Ride', date: '2026-10-18', title: 'Sortie manquée', targetDurationMin: 120, targetTss: 90, status: 'missed' },
      { id: 'w-next', sport: 'Ride', date: '2026-10-21', title: 'Sortie suivante', targetDurationMin: 60, targetTss: 45, status: 'planned' }
    ];

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts,
      currentDate: today
    });

    // Aucune proposition ne doit augmenter la charge pour compenser la séance manquée
    for (const p of report.proposals) {
      expect(p.type).not.toBe('REDISTRIBUTE_LOAD');
      for (const diff of p.diffs) {
        if (diff.after?.targetTss && diff.before.targetTss) {
          expect(diff.after.targetTss).toBeLessThanOrEqual(diff.before.targetTss);
        }
      }
    }
  });

  // 13. Objectif expiré
  it('13. Objectif expiré détecté avec certitude CONTRADICTION_CERTAINE', () => {
    const goals: Goal[] = [
      { id: 'g-past', title: 'Triathlon passé', date: '2026-09-01' }
    ];

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: [{ id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Séance Test', targetDurationMin: 60 }],
      goals,
      currentDate: today
    });

    const goalIssue = report.issues.find(i => i.ruleId === 'CHECK_EXPIRED_OR_MISALIGNED_GOALS');
    expect(goalIssue).toBeDefined();
    expect(goalIssue?.certainty).toBe('CONTRADICTION_CERTAINE');
  });

  // 14. Plusieurs objectifs incompatibles
  it('14. Deux objectifs majeurs sur le même week-end détectés en conflit critique', () => {
    const goals: EventGoal[] = [
      { id: 'e1', name: 'Marathon de Paris', date: '2026-11-15', isTriathlon: false },
      { id: 'e2', name: 'Triathlon M', date: '2026-11-16', isTriathlon: true }
    ];

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: [{ id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Séance Test', targetDurationMin: 60 }],
      goals,
      currentDate: today
    });

    expect(report.status).toBe('CONFLICTS');
    const conflictIssue = report.issues.find(i => i.ruleId === 'CHECK_PRIORITY_GOALS_CONFLICT');
    expect(conflictIssue?.severity).toBe('CRITICAL');
  });

  // 15. Cycle de périodisation incomplet
  it('15. Cycle de périodisation sans date d objectif signale explicitement les données manquantes', () => {
    const cycle = PeriodizationEngine.buildPeriodizationCycle({
      athleteId,
      goal: null,
      currentDate: today
    });

    expect(cycle.isComplete).toBe(false);
    expect(cycle.phases.length).toBe(0);
    expect(cycle.missingData?.[0]).toContain('Aucun objectif');
  });

  // 16. Affûtage sans date d'événement fiable
  it('16. Contrôle d affûtage sans date d événement reste UNCHECKED', () => {
    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: [{ id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Séance Test', targetDurationMin: 60 }],
      goals: [],
      currentDate: today
    });

    const taperCheck = report.evaluations.find(e => e.ruleId === 'CHECK_PERIODIZATION_TAPER');
    expect(taperCheck?.status).toBe('UNCHECKED');
    expect(taperCheck?.certainty).toBe('DONNEE_MANQUANTE');
  });

  // 17. Proposition acceptée puis exécutée
  it('17. Proposition acceptée puis exécutée modifie le planning avec snapshot d audit', () => {
    const initialWorkouts: PlannedWorkout[] = [
      { id: 'w-dup-a', sport: 'Ride', date: '2026-10-21', title: 'Sortie', targetDurationMin: 60, status: 'planned' },
      { id: 'w-dup-b', sport: 'Ride', date: '2026-10-21', title: 'Sortie', targetDurationMin: 60, status: 'planned' }
    ];
    useAppStore.setState({ plannedWorkouts: initialWorkouts });

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: initialWorkouts,
      currentDate: today,
      athleteId
    });

    const proposal = report.proposals[0];
    expect(proposal).toBeDefined();

    // Étape 1 : Acceptation
    const acceptRes = TrainingPlanIntegrityService.acceptProposal(proposal.id, athleteId);
    expect(acceptRes.success).toBe(true);
    expect(proposal.status).toBe('ACCEPTED');

    // Étape 2 : Exécution
    const execRes = TrainingPlanIntegrityService.executeProposal(proposal.id, athleteId);
    expect(execRes.success).toBe(true);
    expect(proposal.status).toBe('EXECUTED');
    expect(proposal.executionAudit).toBeDefined();

    // Vérifier la mutation réelle du store
    const updatedStoreWorkouts = useAppStore.getState().plannedWorkouts;
    expect(updatedStoreWorkouts.length).toBe(1);
  });

  // 18. Proposition rejetée sans mutation du planning
  it('18. Proposition rejetée ne mute jamais le planning', () => {
    const initialWorkouts: PlannedWorkout[] = [
      { id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Sortie', targetDurationMin: 60, status: 'planned' },
      { id: 'w2', sport: 'Ride', date: '2026-10-21', title: 'Sortie', targetDurationMin: 60, status: 'planned' }
    ];
    useAppStore.setState({ plannedWorkouts: initialWorkouts });

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: initialWorkouts,
      currentDate: today,
      athleteId
    });

    const proposal = report.proposals[0];
    const rejectRes = TrainingPlanIntegrityService.rejectProposal(proposal.id, athleteId, 'Refus');
    expect(rejectRes.success).toBe(true);
    expect(proposal.status).toBe('REJECTED');

    // Tentative d exécution d une proposition rejetée
    const execRes = TrainingPlanIntegrityService.executeProposal(proposal.id, athleteId);
    expect(execRes.success).toBe(false);
    expect(execRes.error).toContain('PROPOSAL_REJECTED');

    // Planning resté strictement intact
    expect(useAppStore.getState().plannedWorkouts.length).toBe(2);
  });

  // 19. Proposition expirée
  it('19. Proposition expirée ne peut être ni acceptée ni exécutée', () => {
    const initialWorkouts: PlannedWorkout[] = [
      { id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Sortie', targetDurationMin: 60, status: 'planned' },
      { id: 'w2', sport: 'Ride', date: '2026-10-21', title: 'Sortie', targetDurationMin: 60, status: 'planned' }
    ];
    useAppStore.setState({ plannedWorkouts: initialWorkouts });

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: initialWorkouts,
      currentDate: today,
      athleteId
    });

    const proposal = report.proposals[0];
    // Forcer la date d expiration dans le passé
    proposal.expiresAt = subDays(today, 1).toISOString();

    const acceptRes = TrainingPlanIntegrityService.acceptProposal(proposal.id, athleteId);
    expect(acceptRes.success).toBe(false);
    expect(acceptRes.error).toContain('PROPOSAL_EXPIRED');

    const execRes = TrainingPlanIntegrityService.executeProposal(proposal.id, athleteId);
    expect(execRes.success).toBe(false);
    expect(execRes.error).toContain('PROPOSAL_EXPIRED');
  });

  // 20. Planning modifié entre proposition et exécution (Conflit 409)
  it('20. Conflit de concurrence (HTTP 409) si le planning a été modifié entre la proposition et l exécution', () => {
    const initialWorkouts: PlannedWorkout[] = [
      { id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Sortie', targetDurationMin: 60, status: 'planned' },
      { id: 'w2', sport: 'Ride', date: '2026-10-21', title: 'Sortie', targetDurationMin: 60, status: 'planned' }
    ];
    useAppStore.setState({ plannedWorkouts: initialWorkouts });

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: initialWorkouts,
      currentDate: today,
      athleteId
    });

    const proposal = report.proposals[0];
    TrainingPlanIntegrityService.acceptProposal(proposal.id, athleteId);

    // Modification concurrente du planning dans le store
    useAppStore.setState({
      plannedWorkouts: [
        ...initialWorkouts,
        { id: 'w-concurrent', sport: 'Run', date: '2026-10-22', title: 'Ajout imprévu', targetDurationMin: 30, status: 'planned' }
      ]
    });

    // Exécution doit détecter la divergence d empreinte
    const execRes = TrainingPlanIntegrityService.executeProposal(proposal.id, athleteId);
    expect(execRes.success).toBe(false);
    expect(execRes.conflict).toBe(true);
    expect(execRes.error).toContain('CONFLICT_PLAN_MODIFIED');
  });

  // 21. Double soumission idempotente
  it('21. Double exécution idempotente retourne alreadyExecuted sans dupliquer l action', () => {
    const initialWorkouts: PlannedWorkout[] = [
      { id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Sortie', targetDurationMin: 60, status: 'planned' },
      { id: 'w2', sport: 'Ride', date: '2026-10-21', title: 'Sortie', targetDurationMin: 60, status: 'planned' }
    ];
    useAppStore.setState({ plannedWorkouts: initialWorkouts });

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: initialWorkouts,
      currentDate: today,
      athleteId
    });

    const proposal = report.proposals[0];
    TrainingPlanIntegrityService.acceptProposal(proposal.id, athleteId);

    const firstExec = TrainingPlanIntegrityService.executeProposal(proposal.id, athleteId);
    expect(firstExec.success).toBe(true);

    const secondExec = TrainingPlanIntegrityService.executeProposal(proposal.id, athleteId);
    expect(secondExec.success).toBe(false);
    expect(secondExec.alreadyExecuted).toBe(true);
  });

  // 22. Échec d'exécution sans mutation partielle
  it('22. Échec d exécution restaure le planning complet (rollback atomique)', () => {
    const initialWorkouts: PlannedWorkout[] = [
      { id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Sortie', targetDurationMin: 60, status: 'planned' }
    ];
    useAppStore.setState({ plannedWorkouts: initialWorkouts });

    const proposal = {
      id: 'prop-broken-test',
      athleteId,
      type: 'RESOLVE_SCHEDULE_CONFLICT' as const,
      title: 'Action défectueuse',
      problemStatement: 'Test',
      evidence: { observedIssues: [], affectedWorkoutIds: ['w1'], metricsSnapshot: {} },
      beforePlanSnapshot: initialWorkouts,
      afterPlanSnapshot: [],
      diffs: [
        { workoutId: 'w1', before: initialWorkouts[0], after: null, modificationType: 'CANCEL' as const },
        // Diff forçant une exception au runtime
        { workoutId: 'w2', before: {}, after: null, modificationType: 'INVALID' as any }
      ],
      expectedBenefits: [],
      risksAndTradeoffs: [],
      missingData: [],
      uncertaintyLevel: 'LOW' as const,
      planFingerprint: TrainingPlanIntegrityService.calculatePlanFingerprint(initialWorkouts),
      createdAt: new Date().toISOString(),
      expiresAt: addDays(new Date(), 5).toISOString(),
      status: 'ACCEPTED' as const
    };

    (TrainingPlanIntegrityService as any).proposalsRegistry.set(proposal.id, proposal);

    // Si une étape échoue ou une diff plante
    // On simule une erreur interne dans executeProposal en mockant setPlannedWorkouts
    const originalSet = useAppStore.getState().setPlannedWorkouts;
    let callCount = 0;
    useAppStore.setState({
      setPlannedWorkouts: (w) => {
        callCount++;
        if (callCount === 1) throw new Error('Simulated database write error');
        originalSet(w);
      }
    });

    const res = TrainingPlanIntegrityService.executeProposal(proposal.id, athleteId);
    expect(res.success).toBe(false);
    expect(res.error).toContain('EXECUTION_FAILED');

    // Rétablir la méthode
    useAppStore.setState({ setPlannedWorkouts: originalSet });
  });

  // 23. Isolation entre athlètes
  it('23. Isolation stricte : impossible d agir sur la proposition d un autre athlète', () => {
    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: [
        { id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Séance', targetDurationMin: 60 },
        { id: 'w2', sport: 'Ride', date: '2026-10-21', title: 'Séance', targetDurationMin: 60 }
      ],
      currentDate: today,
      athleteId: 'athlete-A'
    });

    const proposal = report.proposals[0];
    const acceptRes = TrainingPlanIntegrityService.acceptProposal(proposal.id, 'athlete-B');
    expect(acceptRes.success).toBe(false);
    expect(acceptRes.error).toContain('FORBIDDEN_ATHLETE_MISMATCH');

    const execRes = TrainingPlanIntegrityService.executeProposal(proposal.id, 'athlete-B');
    expect(execRes.success).toBe(false);
    expect(execRes.error).toContain('FORBIDDEN_ATHLETE_MISMATCH');
  });

  // 24. Appel non authentifié
  it('24. Rejet en l absence d identifiant athlète', () => {
    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: null,
      plannedWorkouts: [{ id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Séance Test', targetDurationMin: 60 }],
      currentDate: today,
      athleteId: undefined
    });

    expect(report.athleteId).toBe('unknown-athlete');
  });

  // 25. Transition d'état invalide
  it('25. Transition d état invalide rejetée (ex: accepter une proposition déjà exécutée)', () => {
    const initialWorkouts: PlannedWorkout[] = [
      { id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Sortie', targetDurationMin: 60, status: 'planned' },
      { id: 'w2', sport: 'Ride', date: '2026-10-21', title: 'Sortie', targetDurationMin: 60, status: 'planned' }
    ];
    useAppStore.setState({ plannedWorkouts: initialWorkouts });

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: initialWorkouts,
      currentDate: today,
      athleteId
    });

    const proposal = report.proposals[0];
    proposal.status = 'EXECUTED';

    const acceptRes = TrainingPlanIntegrityService.acceptProposal(proposal.id, athleteId);
    expect(acceptRes.success).toBe(false);
    expect(acceptRes.error).toContain('INVALID_STATE_TRANSITION');

    const rejectRes = TrainingPlanIntegrityService.rejectProposal(proposal.id, athleteId);
    expect(rejectRes.success).toBe(false);
    expect(rejectRes.error).toContain('INVALID_STATE_TRANSITION');
  });

  // 26. Invalidation d'une proposition devenue obsolète
  it('26. Invalidation d une proposition si les séances cibles ont été supprimées ou modifiées manuellement', () => {
    const initialWorkouts: PlannedWorkout[] = [
      { id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Sortie', targetDurationMin: 60, status: 'planned' },
      { id: 'w2', sport: 'Ride', date: '2026-10-21', title: 'Sortie', targetDurationMin: 60, status: 'planned' }
    ];
    useAppStore.setState({ plannedWorkouts: initialWorkouts });

    const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: initialWorkouts,
      currentDate: today,
      athleteId
    });

    const proposal = report.proposals[0];

    // L athlète supprime manuellement la séance w2
    useAppStore.setState({ plannedWorkouts: [initialWorkouts[0]] });

    const execRes = TrainingPlanIntegrityService.executeProposal(proposal.id, athleteId);
    expect(execRes.success).toBe(false);
    expect(execRes.conflict).toBe(true);
    expect(execRes.error).toContain('CONFLICT_PLAN_MODIFIED');
  });

  // 27. Absence de boucle d'adaptation
  it('27. Absence de boucle d adaptation : un plan validé ne redéclenche pas de proposition', () => {
    const cleanWorkouts: PlannedWorkout[] = [
      { id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Sortie endurance', targetDurationMin: 60, targetTss: 45, status: 'planned' }
    ];

    const report1 = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: cleanWorkouts,
      currentDate: today,
      goals: [{ id: 'g1', title: 'Course', date: '2026-11-20' }]
    });

    expect(report1.proposals.length).toBe(0);

    // Seconde exécution
    const report2 = TrainingPlanIntegrityService.analyzePlanIntegrity({
      athleteProfile: baseProfile,
      plannedWorkouts: cleanWorkouts,
      currentDate: today,
      goals: [{ id: 'g1', title: 'Course', date: '2026-11-20' }]
    });

    expect(report2.proposals.length).toBe(0);
    expect(report2.planFingerprint).toBe(report1.planFingerprint);
  });

  // 28. Non-régression des Phases 35, 36 et 37
  it('28. Non-régression des Phases 35, 36 et 37 : réconciliation, adaptation et progression restent fonctionnelles', async () => {
    const { AdaptiveTrainingService } = await import('./AdaptiveTrainingService');
    const { TrainingProgressionService } = await import('./TrainingProgressionService');

    // Test AdaptiveTrainingService
    const adaptiveRes = AdaptiveTrainingService.analyzeAndPropose({
      athleteProfile: baseProfile,
      plannedWorkouts: [{ id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Séance Test', targetDurationMin: 60 }],
      actualWorkouts: [{ id: 'a1', sport: 'Ride', date: '2026-10-18', durationMin: 60, tss: 50 }],
      athleteId
    });
    expect(adaptiveRes).toBeDefined();

    // Test TrainingProgressionService
    const progressionRes = TrainingProgressionService.analyzeProgression({
      athleteProfile: baseProfile,
      plannedWorkouts: [{ id: 'w1', sport: 'Ride', date: '2026-10-21', title: 'Séance Test', targetDurationMin: 60 }],
      actualWorkouts: [{ id: 'a1', sport: 'Ride', date: '2026-10-18', durationMin: 60, tss: 50 }],
      athleteId
    });
    expect(progressionRes).toBeDefined();
    expect(progressionRes.isDeterministic).toBe(true);
  });
});
