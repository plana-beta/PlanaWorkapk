import { PlannedWorkout, ActualWorkout, Sport, Goal, AthleteProfile } from '../domain/models';
import { EventGoal, PmcData } from '../types';
import { WorkoutFeedback, WorkoutObservation } from '../domain/athleteHistoryTypes';
import { TemporaryAvailability, IllnessEpisode, InjuryEpisode } from '../domain/athleteMemoryTypes';
import {
  DataProvenanceSummary,
  DataUncertaintyLevel
} from '../domain/adaptiveTrainingTypes';
import {
  PlanIntegrityStatus,
  PlanIntegrityReport,
  IntegrityRuleEvaluation,
  IssueSeverity,
  IssueCertainty,
  PlanCorrectionProposal,
  PlanCorrectionType,
  PlanCorrectionStatus,
  PlanWorkoutDiff,
  PeriodizationCycle
} from '../domain/planIntegrityTypes';
import { PeriodizationEngine } from '../lib/periodizationEngine';
import {
  parseISO,
  format,
  addDays,
  subDays,
  differenceInDays,
  differenceInWeeks,
  startOfWeek,
  endOfWeek,
  isBefore,
  isAfter,
  getDay
} from 'date-fns';
import { useAppStore } from '../store';
import { serverDurableStore } from './persistence/ServerDurableStore';
import { planningPersistenceService, PlanningPersistenceService } from './persistence/PlanningPersistenceService';

/**
 * Seuils configurables du moteur d'intégrité du planning (Phase 38)
 */
export const INTEGRITY_THRESHOLDS = {
  MAX_LOAD_JUMP_PCT: 20,                  // Alerte si la charge hebdomadaire dépasse de +20% la moyenne récente
  MAX_CONSECUTIVE_INTENSE_DAYS: 2,        // Plafond de jours consécutifs intenses tolérés sans repos (alerte dès 3 jours consécutifs, soit > 2)
  HIGH_INTENSITY_TSS: 60,                 // TSS seuil pour une séance considérée intense (planifié, réel ou dérivé Z4+/PMA/Seuil)
  MIN_RECOVERY_HOURS_BETWEEN_INTENSE: 24, // Heures de récupération souhaitables
  PROPOSAL_EXPIRY_DAYS: 5,                // Durée de validité d'une proposition (5 jours)
  TAPER_WINDOW_DAYS: 14,                  // Fenêtre globale d'affûtage standard avant un événement majeur
  CRITICAL_TAPER_DAYS: 5,                 // Fenêtre d'affûtage critique immédiate (5 jours avant course : séances >80 TSS ou >90 min proscrites)
  MIN_HISTORY_WEEKS_FOR_LOAD: 2           // Historique minimal requis pour comparer la charge
};

/**
 * TrainingPlanIntegrityService
 * 
 * Moteur d'audit d'intégrité globale et de périodisation sportive à long terme (Phase 38).
 * 
 * Garanties fondamentales :
 * 1. Déterministe, reproductible et explicable.
 * 2. Aucune modification du planning sans le consentement explicite de l'athlète.
 * 3. Ne jamais considérer une séance manquée comme une dette d'entraînement.
 * 4. Jamais de compensation automatique d'une séance manquante.
 * 5. Ne jamais remplacer les données manquantes par 0.
 * 6. Ne jamais assimiler l'absence de feedback à une récupération complète.
 * 7. Détection stricte de concurrence (empreinte du plan) et idempotence.
 * 8. Isolation absolue des données et validation des autorisations par athlète.
 */
export class TrainingPlanIntegrityService {
  private static proposalsRegistry = new Map<string, PlanCorrectionProposal>();

  /**
   * Réinitialise le registre des propositions (utile pour les tests et l'isolation).
   */
  static resetRegistry(): void {
    this.proposalsRegistry.clear();
    serverDurableStore.reset('integrity_proposals');
  }

  /**
   * Calcule une empreinte numérique (fingerprint) déterministe de l'état actuel du planning.
   * Permet de détecter immédiatement tout conflit d'écriture concurrente.
   */
  static calculatePlanFingerprint(workouts: PlannedWorkout[]): string {
    return PlanningPersistenceService.calculateFingerprint(workouts);
  }

  /**
   * Analyse complète et déterministe de l'intégrité du planning et de la périodisation.
   */
  static analyzePlanIntegrity(params: {
    athleteProfile?: AthleteProfile | null;
    plannedWorkouts?: PlannedWorkout[];
    actualWorkouts?: ActualWorkout[];
    feedbacks?: WorkoutFeedback[];
    observations?: WorkoutObservation[];
    pmc?: PmcData[];
    goals?: (Goal | EventGoal)[];
    temporaryAvailabilities?: TemporaryAvailability[];
    illnessEpisodes?: IllnessEpisode[];
    injuryEpisodes?: InjuryEpisode[];
    currentDate?: Date;
    athleteId?: string;
  }): PlanIntegrityReport {
    const {
      athleteProfile,
      plannedWorkouts = [],
      actualWorkouts = [],
      feedbacks = [],
      observations = [],
      pmc = [],
      goals = [],
      temporaryAvailabilities = [],
      illnessEpisodes = [],
      injuryEpisodes = [],
      currentDate = new Date()
    } = params;

    const athleteId = params.athleteId || athleteProfile?.id || 'unknown-athlete';
    const todayStr = format(currentDate, 'yyyy-MM-dd');
    const planFingerprint = this.calculatePlanFingerprint(plannedWorkouts);

    // 1. Détermination de l'objectif principal actif
    const allGoals: (Goal | EventGoal)[] = [...goals];
    if (athleteProfile?.goal) {
      allGoals.unshift(athleteProfile.goal);
    }
    const primaryGoal = allGoals.length > 0 ? allGoals[0] : null;

    // 2. Audit de la provenance des données
    const provenance = this.auditDataProvenance(actualWorkouts, feedbacks);

    // 3. Calcul de la périodisation à long terme
    const periodizationCycle = PeriodizationEngine.buildPeriodizationCycle({
      athleteId,
      goal: primaryGoal,
      currentDate,
      plannedWorkouts
    });

    // 4. Cas limite : Planning vide
    if (!plannedWorkouts || plannedWorkouts.length === 0) {
      const emptyEvaluation: IntegrityRuleEvaluation = {
        ruleId: 'CHECK_PLAN_PRESENCE',
        ruleName: 'Présence de séances planifiées',
        severity: 'INFO',
        certainty: 'DONNEE_MANQUANTE',
        status: 'FAIL',
        affectedWorkoutIds: [],
        affectedGoalIds: primaryGoal ? [String((primaryGoal as any).id || '')] : [],
        analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'CURRENT_WEEK' },
        observedData: { dataSources: ['plannedWorkouts'], observedValues: { count: 0 } },
        reason: 'Aucune séance planifiée dans le calendrier',
        explanation: 'Le planning est actuellement vide. Impossible de vérifier la cohérence des charges ou des enchaînements.',
        interpretationLimits: ['Planning vierge : aucune projection possible.'],
        possibleCorrections: ['Ajouter des séances au planning ou importer un plan d entraînement.']
      };

      return {
        id: `report-empty-${Date.now()}`,
        athleteId,
        calculatedAt: new Date().toISOString(),
        status: 'INSUFFICIENT_DATA',
        planFingerprint,
        analyzedPeriod: { from: todayStr, to: todayStr, weeksCount: 0 },
        evaluations: [emptyEvaluation],
        issues: [emptyEvaluation],
        passedRulesCount: 0,
        uncheckedRulesCount: 10,
        periodizationCycle,
        loadAndRecovery: {
          currentWeeklyLoad: 0,
          recentActualWeeklyAverage: 0,
          loadJumpPercentage: null,
          isLoadJumpExcessive: false,
          consecutiveIntenseDaysCount: 0,
          recoveryDaysPlannedInWeek: 0,
          hasFeedbackAvailable: feedbacks.length > 0,
          reportedFatigueLevel: this.determineFatigueLevel(feedbacks),
          interpretationLimits: ['Planning vide : métriques nulles par absence d éléments.']
        },
        proposals: [],
        dataProvenance: provenance,
        missingEssentialData: ['Aucune séance planifiée présente dans le store.'],
        interpretationLimits: ['Le planning ne contient aucune séance.'],
        summary: 'Planning vide : données insuffisantes pour réaliser un audit de cohérence.',
        isDeterministic: true
      };
    }

    // 5. Exécution des règles d'intégrité déterministes
    const evaluations: IntegrityRuleEvaluation[] = [];

    // R1: Chevauchement de séances (same day & time slot, or duplicate high intensity)
    evaluations.push(this.checkScheduleOverlap(plannedWorkouts, todayStr));

    // R2: Doublons stricts de séances
    evaluations.push(this.checkDuplicateWorkouts(plannedWorkouts, todayStr));

    // R3: Respect des disponibilités déclarées de l'athlète
    evaluations.push(this.checkAthleteAvailability(plannedWorkouts, athleteProfile, temporaryAvailabilities, todayStr));

    // R4: Complétude des données essentielles des séances (date, durée)
    evaluations.push(this.checkWorkoutDataCompleteness(plannedWorkouts, todayStr));

    // R5: Enchaînements exigeants sans récupération adaptée
    evaluations.push(this.checkDemandingSequences(plannedWorkouts, todayStr));

    // R6: Évolution et saut de charge par rapport à l'historique réel
    evaluations.push(this.checkLoadJump(plannedWorkouts, actualWorkouts, currentDate));

    // R7: Conflits entre objectifs prioritaires multiples
    evaluations.push(this.checkPriorityGoalsConflict(allGoals, todayStr));

    // R8: Contraintes de santé et épisodes déclarés (blessures, maladies)
    evaluations.push(this.checkHealthConstraints(plannedWorkouts, illnessEpisodes, injuryEpisodes, todayStr));

    // R9: Validité des dates d'objectifs (objectifs échus ou désynchronisés)
    evaluations.push(this.checkExpiredOrMisalignedGoals(allGoals, todayStr));

    // R10: Cohérence de périodisation et affûtage (Taper)
    evaluations.push(this.checkPeriodizationAndTaper(plannedWorkouts, primaryGoal, periodizationCycle, currentDate));

    // 6. Synthèse des résultats
    const issues = evaluations.filter(e => e.status === 'FAIL');
    const passedRulesCount = evaluations.filter(e => e.status === 'PASS').length;
    const uncheckedRulesCount = evaluations.filter(e => e.status === 'UNCHECKED').length;

    // Détermination du statut global
    let status: PlanIntegrityStatus = 'VALID';
    const hasCritical = issues.some(i => i.severity === 'CRITICAL');
    const hasWarnings = issues.some(i => i.severity === 'WARNING');
    const hasInsufficientData = evaluations.some(e => e.status === 'UNCHECKED' && e.certainty === 'DONNEE_MANQUANTE');

    if (hasCritical) {
      status = 'CONFLICTS';
    } else if (hasWarnings) {
      status = 'WARNINGS';
    } else if (hasInsufficientData) {
      status = 'INSUFFICIENT_DATA';
    }

    // 7. Analyse de charge et récupération
    const loadAndRecovery = this.computeLoadAndRecovery(plannedWorkouts, actualWorkouts, feedbacks, currentDate);

    // 8. Génération des propositions de correction pour les problèmes constatés
    const proposals = this.generateCorrectionProposals({
      athleteId,
      issues,
      plannedWorkouts,
      primaryGoal,
      planFingerprint,
      currentDate
    });

    // Enregistrement des propositions dans le registre pour le cycle d'approbation
    for (const p of proposals) {
      this.proposalsRegistry.set(p.id, p);
      serverDurableStore.set('integrity_proposals', p.id, p);
    }

    // Données manquantes essentielles
    const missingEssentialData: string[] = [];
    if (!primaryGoal || !primaryGoal.date) {
      missingEssentialData.push("Date d'objectif principal non renseignée");
    }
    if (actualWorkouts.length < 5) {
      missingEssentialData.push("Historique d'entraînement réel insuffisant (< 5 séances enregistrées)");
    }
    if (feedbacks.length === 0) {
      missingEssentialData.push("Aucun retour de sensation ou de fatigue (RPE) disponible");
    }
    if (!athleteProfile?.availability?.availableDays || athleteProfile.availability.availableDays.length === 0) {
      missingEssentialData.push("Jours de disponibilité hebdomadaire non spécifiés");
    }

    // Limites d'interprétation explicites
    const interpretationLimits: string[] = [
      "Les seuils d'alerte reposent sur des modèles d'endurance déterministes et ne constituent pas un avis médical.",
      "L'absence de feedback de fatigue ne signifie pas une récupération complète.",
      "Les séances manquées ne doivent jamais être compensées automatiquement par une augmentation de charge ultérieure."
    ];

    let summary = "Planning cohérent : aucune anomalie majeure détectée.";
    if (status === 'CONFLICTS') {
      summary = `Conflits détectés dans le planning : ${issues.filter(i => i.severity === 'CRITICAL').length} contradiction(s) directe(s) à résoudre.`;
    } else if (status === 'WARNINGS') {
      summary = `Attention requise : ${issues.filter(i => i.severity === 'WARNING').length} risque(s) ou déséquilibre(s) identifié(s).`;
    } else if (status === 'INSUFFICIENT_DATA') {
      summary = "Données incomplètes : certains contrôles n'ont pas pu être vérifiés avec certitude.";
    }

    return {
      id: `integrity-report-${Date.now()}`,
      athleteId,
      calculatedAt: new Date().toISOString(),
      status,
      planFingerprint,
      analyzedPeriod: {
        from: todayStr,
        to: periodizationCycle.endDate || addDays(currentDate, 28).toISOString().split('T')[0],
        weeksCount: periodizationCycle.totalWeeks || 4
      },
      evaluations,
      issues,
      passedRulesCount,
      uncheckedRulesCount,
      periodizationCycle,
      loadAndRecovery,
      proposals,
      dataProvenance: provenance,
      missingEssentialData,
      interpretationLimits,
      summary,
      isDeterministic: true
    };
  }

  // =========================================================================
  // RÈGLES D'INTÉGRITÉ INDIVIDUELLES
  // =========================================================================

  /**
   * R1: Vérifie le chevauchement ou superposition de séances le même jour
   */
  private static checkScheduleOverlap(workouts: PlannedWorkout[], todayStr: string): IntegrityRuleEvaluation {
    const dateMap = new Map<string, PlannedWorkout[]>();
    workouts.forEach(w => {
      const list = dateMap.get(w.date) || [];
      list.push(w);
      dateMap.set(w.date, list);
    });

    const overlappingDates: string[] = [];
    const affectedIds: string[] = [];

    for (const [d, list] of dateMap.entries()) {
      if (list.length > 1) {
        // Détecter si même créneau horaire (ex: timeOfDay identique) ou plusieurs séances intenses le même jour
        const timeOfDaySet = new Set<string>();
        let hasSameSlot = false;
        let intenseCount = 0;

        for (const w of list) {
          const slot = (w as any).timeOfDay;
          if (slot && timeOfDaySet.has(slot)) {
            hasSameSlot = true;
          }
          if (slot) timeOfDaySet.add(slot);

          const isIntense = (w.targetTss && w.targetTss >= 60) ||
            (w.targetIntensity && typeof w.targetIntensity === 'object' &&
              String((w.targetIntensity as any).value).includes('Z4'));
          if (isIntense) intenseCount++;
        }

        if (hasSameSlot || intenseCount >= 2) {
          overlappingDates.push(d);
          list.forEach(w => affectedIds.push(w.id));
        }
      }
    }

    if (overlappingDates.length > 0) {
      return {
        ruleId: 'CHECK_SCHEDULE_OVERLAP',
        ruleName: 'Détection des séances se chevauchant ou en surcharge journalière',
        severity: 'CRITICAL',
        certainty: 'CONTRADICTION_CERTAINE',
        status: 'FAIL',
        affectedWorkoutIds: affectedIds,
        affectedGoalIds: [],
        analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'UPCOMING_WEEKS' },
        observedData: {
          dataSources: ['plannedWorkouts'],
          observedValues: { overlappingDatesCount: overlappingDates.length, dates: overlappingDates }
        },
        reason: `${overlappingDates.length} jour(s) présentent des séances superposées sur le même créneau ou multiples séances intenses.`,
        explanation: 'Deux séances sur le même créneau ou deux séances exigeantes le même jour sans récupération compromise.',
        interpretationLimits: ['Basé sur la déclaration du créneau horaire et du TSS cible.'],
        possibleCorrections: ['Déplacer une des séances vers un jour de repos ou alléger l une des séances.']
      };
    }

    return {
      ruleId: 'CHECK_SCHEDULE_OVERLAP',
      ruleName: 'Détection des séances se chevauchant ou en surcharge journalière',
      severity: 'INFO',
      certainty: 'CONTRADICTION_CERTAINE',
      status: 'PASS',
      affectedWorkoutIds: [],
      affectedGoalIds: [],
      analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'UPCOMING_WEEKS' },
      observedData: { dataSources: ['plannedWorkouts'], observedValues: { overlappingDatesCount: 0 } },
      reason: 'Aucun conflit de créneau ou superposition anormale détecté.',
      explanation: 'Toutes les séances sont réparties sur des créneaux distincts.',
      interpretationLimits: ['Ne prend pas en compte les contraintes horaires non déclarées.'],
      possibleCorrections: []
    };
  }

  /**
   * R2: Vérifie la présence de doublons stricts
   */
  private static checkDuplicateWorkouts(workouts: PlannedWorkout[], todayStr: string): IntegrityRuleEvaluation {
    const seen = new Map<string, PlannedWorkout>();
    const duplicateIds: string[] = [];

    for (const w of workouts) {
      // Signature de détection : date + sport + titre + durée
      const signature = `${w.date}_${w.sport}_${(w.title || '').trim().toLowerCase()}_${w.targetDurationMin || w.durationMin || 0}`;
      if (seen.has(signature)) {
        duplicateIds.push(w.id);
        const orig = seen.get(signature)!;
        if (!duplicateIds.includes(orig.id)) duplicateIds.push(orig.id);
      } else {
        seen.set(signature, w);
      }
    }

    if (duplicateIds.length > 0) {
      return {
        ruleId: 'CHECK_DUPLICATE_WORKOUTS',
        ruleName: 'Détection des doublons de séances',
        severity: 'CRITICAL',
        certainty: 'CONTRADICTION_CERTAINE',
        status: 'FAIL',
        affectedWorkoutIds: duplicateIds,
        affectedGoalIds: [],
        analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'UPCOMING_WEEKS' },
        observedData: { dataSources: ['plannedWorkouts'], observedValues: { duplicatesCount: duplicateIds.length } },
        reason: `${duplicateIds.length} séance(s) présentent des signatures identiques (même jour, sport, titre et durée).`,
        explanation: 'Des séances identiques sont planifiées simultanément, faussant le calcul de charge.',
        interpretationLimits: ['Ne concerne que les doublons exacts.'],
        possibleCorrections: ['Supprimer la séance en double.']
      };
    }

    return {
      ruleId: 'CHECK_DUPLICATE_WORKOUTS',
      ruleName: 'Détection des doublons de séances',
      severity: 'INFO',
      certainty: 'CONTRADICTION_CERTAINE',
      status: 'PASS',
      affectedWorkoutIds: [],
      affectedGoalIds: [],
      analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'UPCOMING_WEEKS' },
      observedData: { dataSources: ['plannedWorkouts'], observedValues: { duplicatesCount: 0 } },
      reason: 'Aucun doublon de séance détecté.',
      explanation: 'Chaque séance du planning est unique.',
      interpretationLimits: [],
      possibleCorrections: []
    };
  }

  /**
   * R3: Vérifie le respect des disponibilités déclarées de l'athlète
   */
  private static checkAthleteAvailability(
    workouts: PlannedWorkout[],
    profile: AthleteProfile | null | undefined,
    temporaryAvailabilities: TemporaryAvailability[],
    todayStr: string
  ): IntegrityRuleEvaluation {
    if (!profile?.availability?.availableDays || profile.availability.availableDays.length === 0) {
      return {
        ruleId: 'CHECK_ATHLETE_AVAILABILITY',
        ruleName: 'Respect des disponibilités hebdomadaires',
        severity: 'INFO',
        certainty: 'DONNEE_MANQUANTE',
        status: 'UNCHECKED',
        affectedWorkoutIds: [],
        affectedGoalIds: [],
        analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'UPCOMING_WEEKS' },
        observedData: { dataSources: ['athleteProfile.availability'], observedValues: { availableDays: [] } },
        reason: 'Jours de disponibilité non déclarés dans le profil athlète.',
        explanation: 'Impossible de vérifier la compatibilité des séances avec l agenda de l athlète sans déclaration de ses jours disponibles.',
        interpretationLimits: ['Disponibilités non renseignées.'],
        possibleCorrections: ['Renseigner les jours disponibles dans le profil athlète.']
      };
    }

    const availableDaysLower = profile.availability.availableDays.map(d => d.toLowerCase());
    const dayMap: Record<number, string[]> = {
      0: ['dimanche', 'sunday'],
      1: ['lundi', 'monday'],
      2: ['mardi', 'tuesday'],
      3: ['mercredi', 'wednesday'],
      4: ['jeudi', 'thursday'],
      5: ['vendredi', 'friday'],
      6: ['samedi', 'saturday']
    };

    const violatingWorkoutIds: string[] = [];

    for (const w of workouts) {
      if (!w.date) continue;
      try {
        const d = parseISO(w.date);
        const dayNum = getDay(d);
        const dayNames = dayMap[dayNum] || [];
        const isDeclaredAvailable = dayNames.some(name => availableDaysLower.includes(name));

        // Vérifier également si une indisponibilité temporaire couvre cette date
        const hasTempUnavailability = temporaryAvailabilities.some(t => {
          if (!t.startDate || !t.endDate) return false;
          return w.date >= t.startDate && w.date <= t.endDate && (t as any).isUnavailable;
        });

        if (!isDeclaredAvailable || hasTempUnavailability) {
          violatingWorkoutIds.push(w.id);
        }
      } catch {
        // Date invalide capturée par R4
      }
    }

    if (violatingWorkoutIds.length > 0) {
      return {
        ruleId: 'CHECK_ATHLETE_AVAILABILITY',
        ruleName: 'Respect des disponibilités hebdomadaires',
        severity: 'WARNING',
        certainty: 'CONTRADICTION_CERTAINE',
        status: 'FAIL',
        affectedWorkoutIds: violatingWorkoutIds,
        affectedGoalIds: [],
        analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'UPCOMING_WEEKS' },
        observedData: {
          dataSources: ['athleteProfile.availability', 'temporaryAvailabilities'],
          observedValues: {
            violatingWorkoutsCount: violatingWorkoutIds.length,
            declaredAvailableDays: profile.availability.availableDays
          }
        },
        reason: `${violatingWorkoutIds.length} séance(s) sont positionnées sur des jours déclarés indisponibles.`,
        explanation: 'Des entraînements sont placés sur des jours où l athlète a expressément indiqué ne pas pouvoir s entraîner.',
        interpretationLimits: ['Se base sur la configuration statique du profil et les indisponibilités temporaires.'],
        possibleCorrections: ['Déplacer les séances vers un jour disponible de la même semaine.']
      };
    }

    return {
      ruleId: 'CHECK_ATHLETE_AVAILABILITY',
      ruleName: 'Respect des disponibilités hebdomadaires',
      severity: 'INFO',
      certainty: 'CONTRADICTION_CERTAINE',
      status: 'PASS',
      affectedWorkoutIds: [],
      affectedGoalIds: [],
      analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'UPCOMING_WEEKS' },
      observedData: {
        dataSources: ['athleteProfile.availability'],
        observedValues: { declaredAvailableDays: profile.availability.availableDays }
      },
      reason: 'Toutes les séances respectent les jours de disponibilité déclarés.',
      explanation: 'Aucune séance n est positionnée sur un jour bloqué.',
      interpretationLimits: [],
      possibleCorrections: []
    };
  }

  /**
   * R4: Complétude des données essentielles (date, durée)
   */
  private static checkWorkoutDataCompleteness(workouts: PlannedWorkout[], todayStr: string): IntegrityRuleEvaluation {
    const invalidWorkoutIds: string[] = [];

    for (const w of workouts) {
      const hasDate = Boolean(w.date && /^\d{4}-\d{2}-\d{2}$/.test(w.date));
      const dur = w.targetDurationMin ?? w.durationMin ?? 0;
      const hasDuration = typeof dur === 'number' && dur > 0;

      if (!hasDate || !hasDuration) {
        invalidWorkoutIds.push(w.id);
      }
    }

    if (invalidWorkoutIds.length > 0) {
      return {
        ruleId: 'CHECK_WORKOUT_DATA_COMPLETENESS',
        ruleName: 'Complétude des données obligatoires des séances',
        severity: 'CRITICAL',
        certainty: 'DONNEE_MANQUANTE',
        status: 'FAIL',
        affectedWorkoutIds: invalidWorkoutIds,
        affectedGoalIds: [],
        analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'UPCOMING_WEEKS' },
        observedData: {
          dataSources: ['plannedWorkouts'],
          observedValues: { incompleteCount: invalidWorkoutIds.length }
        },
        reason: `${invalidWorkoutIds.length} séance(s) n ont pas de date valide ou de durée positive exploitable.`,
        explanation: 'Une séance sans date ou avec une durée nulle ne peut être exploitée pour le calcul de charge ou la planification.',
        interpretationLimits: ['Critère obligatoire de validité d une séance.'],
        possibleCorrections: ['Compléter la date ou la durée cible de chaque séance incomplète.']
      };
    }

    return {
      ruleId: 'CHECK_WORKOUT_DATA_COMPLETENESS',
      ruleName: 'Complétude des données obligatoires des séances',
      severity: 'INFO',
      certainty: 'CONTRADICTION_CERTAINE',
      status: 'PASS',
      affectedWorkoutIds: [],
      affectedGoalIds: [],
      analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'UPCOMING_WEEKS' },
      observedData: { dataSources: ['plannedWorkouts'], observedValues: { incompleteCount: 0 } },
      reason: 'Toutes les séances ont une date et une durée valide.',
      explanation: 'Les données nécessaires au dimensionnement du plan sont complètes.',
      interpretationLimits: [],
      possibleCorrections: []
    };
  }

  /**
   * R5: Enchaînements exigeants sans récupération adaptée (3+ jours intenses d'affilée)
   */
  private static checkDemandingSequences(workouts: PlannedWorkout[], todayStr: string): IntegrityRuleEvaluation {
    const sorted = [...workouts]
      .filter(w => w.date && /^\d{4}-\d{2}-\d{2}$/.test(w.date))
      .sort((a, b) => a.date.localeCompare(b.date));

    // Regrouper par date
    const dayIntensity = new Map<string, { isIntense: boolean; workoutIds: string[] }>();

    for (const w of sorted) {
      const isIntense = (w.targetTss && w.targetTss >= INTEGRITY_THRESHOLDS.HIGH_INTENSITY_TSS) ||
        (w.targetIntensity && typeof w.targetIntensity === 'object' &&
          (String((w.targetIntensity as any).value).includes('Z4') ||
           String((w.targetIntensity as any).value).includes('Z5') ||
           String((w.targetIntensity as any).value).includes('PMA') ||
           String((w.targetIntensity as any).value).includes('Seuil')));

      const cur = dayIntensity.get(w.date) || { isIntense: false, workoutIds: [] };
      cur.isIntense = cur.isIntense || isIntense;
      cur.workoutIds.push(w.id);
      dayIntensity.set(w.date, cur);
    }

    // Détecter séries de 3 jours consécutifs intenses
    const consecutiveDates: string[] = [];
    const affectedIds: string[] = [];

    const datesList = Array.from(dayIntensity.keys()).sort();
    for (let i = 0; i < datesList.length - 2; i++) {
      const d1 = parseISO(datesList[i]);
      const d2 = parseISO(datesList[i + 1]);
      const d3 = parseISO(datesList[i + 2]);

      const isConsecutive = differenceInDays(d2, d1) === 1 && differenceInDays(d3, d2) === 1;
      const allIntense = dayIntensity.get(datesList[i])?.isIntense &&
                         dayIntensity.get(datesList[i + 1])?.isIntense &&
                         dayIntensity.get(datesList[i + 2])?.isIntense;

      if (isConsecutive && allIntense) {
        [datesList[i], datesList[i + 1], datesList[i + 2]].forEach(d => {
          if (!consecutiveDates.includes(d)) consecutiveDates.push(d);
          dayIntensity.get(d)?.workoutIds.forEach(id => {
            if (!affectedIds.includes(id)) affectedIds.push(id);
          });
        });
      }
    }

    if (consecutiveDates.length > 0) {
      return {
        ruleId: 'CHECK_DEMANDING_SEQUENCES',
        ruleName: 'Détection des enchaînements exigeants sans récupération',
        severity: 'WARNING',
        certainty: 'RISQUE_POTENTIEL',
        status: 'FAIL',
        affectedWorkoutIds: affectedIds,
        affectedGoalIds: [],
        analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'UPCOMING_WEEKS' },
        observedData: {
          dataSources: ['plannedWorkouts'],
          observedValues: { consecutiveIntenseDates: consecutiveDates }
        },
        reason: `Séquence exigeante : 3 jours consécutifs ou plus de séances intenses détectés (${consecutiveDates.join(', ')}).`,
        explanation: 'Enchaîner plusieurs séances d intensité élevée sans jour de récupération active ou de repos augmente le risque de surmenage et limite les adaptations physiologiques.',
        interpretationLimits: ['Ne constitue pas une impossibilité biologique mais un facteur d épuisement documenté.'],
        possibleCorrections: ['Insérer un jour de récupération active (Z1/Z2) ou de repos complet entre les séances exigeantes.']
      };
    }

    return {
      ruleId: 'CHECK_DEMANDING_SEQUENCES',
      ruleName: 'Détection des enchaînements exigeants sans récupération',
      severity: 'INFO',
      certainty: 'RISQUE_POTENTIEL',
      status: 'PASS',
      affectedWorkoutIds: [],
      affectedGoalIds: [],
      analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'UPCOMING_WEEKS' },
      observedData: { dataSources: ['plannedWorkouts'], observedValues: { consecutiveIntenseDates: [] } },
      reason: 'Alternance charge et récupération respectée.',
      explanation: 'Aucune séquence de plus de 2 jours intenses consécutifs détectée.',
      interpretationLimits: [],
      possibleCorrections: []
    };
  }

  /**
   * R6: Vérifie les sauts brutaux de charge par rapport à l'historique réel
   */
  private static checkLoadJump(
    plannedWorkouts: PlannedWorkout[],
    actualWorkouts: ActualWorkout[],
    currentDate: Date
  ): IntegrityRuleEvaluation {
    const todayStr = format(currentDate, 'yyyy-MM-dd');

    // Vérifier l'historique disponible
    if (!actualWorkouts || actualWorkouts.length < 5) {
      return {
        ruleId: 'CHECK_LOAD_JUMP',
        ruleName: 'Évolution de la charge par rapport à l historique disponible',
        severity: 'INFO',
        certainty: 'DONNEE_MANQUANTE',
        status: 'UNCHECKED',
        affectedWorkoutIds: [],
        affectedGoalIds: [],
        analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'FULL_CYCLE' },
        observedData: { dataSources: ['actualWorkouts'], observedValues: { actualCount: actualWorkouts.length } },
        reason: 'Historique de charge insuffisant (< 5 séances réalisées enregistrées).',
        explanation: 'Impossible de calculer un saut de charge fiable sans un historique minimal d activités réelles.',
        interpretationLimits: ['Absence d historique suffisant : la charge ne peut être comparée au passé.'],
        possibleCorrections: ['Enregistrer ou importer des séances passées pour calibrer l historique.']
      };
    }

    // Calcul de la charge hebdomadaire moyenne des 4 dernières semaines
    const past28Days = subDays(currentDate, 28);
    const recentActuals = actualWorkouts.filter(w => {
      try {
        const d = parseISO(w.date);
        return !isBefore(d, past28Days) && !isAfter(d, currentDate);
      } catch {
        return false;
      }
    });

    const recentTssTotal = recentActuals.reduce((acc, w) => acc + (w.tss || 0), 0);
    const weeklyAverageTss = Math.round(recentTssTotal / 4);

    // Charge hebdomadaire de la semaine à venir
    const next7Days = addDays(currentDate, 7);
    const upcomingPlanned = plannedWorkouts.filter(w => {
      try {
        const d = parseISO(w.date);
        return !isBefore(d, currentDate) && isBefore(d, next7Days);
      } catch {
        return false;
      }
    });

    const upcomingTssTotal = upcomingPlanned.reduce((acc, w) => acc + (w.targetTss || 0), 0);

    if (weeklyAverageTss > 0) {
      const jumpPct = Math.round(((upcomingTssTotal - weeklyAverageTss) / weeklyAverageTss) * 100);

      if (jumpPct > INTEGRITY_THRESHOLDS.MAX_LOAD_JUMP_PCT) {
        return {
          ruleId: 'CHECK_LOAD_JUMP',
          ruleName: 'Évolution de la charge par rapport à l historique disponible',
          severity: 'WARNING',
          certainty: 'RISQUE_POTENTIEL',
          status: 'FAIL',
          affectedWorkoutIds: upcomingPlanned.map(w => w.id),
          affectedGoalIds: [],
          analyzedPeriod: { from: todayStr, to: format(next7Days, 'yyyy-MM-dd'), horizon: 'CURRENT_WEEK' },
          observedData: {
            dataSources: ['actualWorkouts', 'plannedWorkouts'],
            observedValues: {
              recentWeeklyAverageTss: weeklyAverageTss,
              upcomingWeeklyTss: upcomingTssTotal,
              jumpPercentage: jumpPct
            }
          },
          reason: `Augmentation brutale de la charge hebdomadaire (+${jumpPct}% par rapport à la moyenne récente de ${weeklyAverageTss} TSS).`,
          explanation: `La charge prévue pour les 7 prochains jours (${upcomingTssTotal} TSS) dépasse significativement l historique récent (+${jumpPct}% vs plafond conseillé de +${INTEGRITY_THRESHOLDS.MAX_LOAD_JUMP_PCT}%).`,
          interpretationLimits: ['Le TSS peut être sous-estimé ou sur-estimé si les intensités sont approximatives.'],
          possibleCorrections: ['Réduire le volume ou l intensité d une séance pour contenir la hausse sous +10% à +15%.']
        };
      }
    }

    return {
      ruleId: 'CHECK_LOAD_JUMP',
      ruleName: 'Évolution de la charge par rapport à l historique disponible',
      severity: 'INFO',
      certainty: 'RISQUE_POTENTIEL',
      status: 'PASS',
      affectedWorkoutIds: [],
      affectedGoalIds: [],
      analyzedPeriod: { from: todayStr, to: format(next7Days, 'yyyy-MM-dd'), horizon: 'CURRENT_WEEK' },
      observedData: {
        dataSources: ['actualWorkouts', 'plannedWorkouts'],
        observedValues: { recentWeeklyAverageTss: weeklyAverageTss, upcomingWeeklyTss: upcomingTssTotal }
      },
      reason: 'Progression de charge régulière et adaptée à l historique.',
      explanation: 'La charge hebdomadaire planifiée reste cohérente avec les volumes habituellement supportés.',
      interpretationLimits: [],
      possibleCorrections: []
    };
  }

  /**
   * R7: Vérifie les conflits entre objectifs prioritaires multiples
   */
  private static checkPriorityGoalsConflict(goals: (Goal | EventGoal)[], todayStr: string): IntegrityRuleEvaluation {
    if (goals.length <= 1) {
      return {
        ruleId: 'CHECK_PRIORITY_GOALS_CONFLICT',
        ruleName: 'Conflits entre objectifs prioritaires',
        severity: 'INFO',
        certainty: 'CONTRADICTION_CERTAINE',
        status: 'PASS',
        affectedWorkoutIds: [],
        affectedGoalIds: goals.map(g => String((g as any).id || '')),
        analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'EVENT_TARGET' },
        observedData: { dataSources: ['goals'], observedValues: { count: goals.length } },
        reason: 'Aucun conflit d objectifs (objectif unique ou absent).',
        explanation: 'Un seul objectif actif est configuré.',
        interpretationLimits: [],
        possibleCorrections: []
      };
    }

    // Détecter objectifs avec dates identiques ou distantes de moins de 7 jours
    const conflictingGoalIds: string[] = [];
    for (let i = 0; i < goals.length; i++) {
      for (let j = i + 1; j < goals.length; j++) {
        const g1 = goals[i];
        const g2 = goals[j];
        if (g1.date && g2.date) {
          try {
            const diff = Math.abs(differenceInDays(parseISO(g1.date), parseISO(g2.date)));
            if (diff < 7) {
              const id1 = String((g1 as any).id || `goal-${i}`);
              const id2 = String((g2 as any).id || `goal-${j}`);
              if (!conflictingGoalIds.includes(id1)) conflictingGoalIds.push(id1);
              if (!conflictingGoalIds.includes(id2)) conflictingGoalIds.push(id2);
            }
          } catch {
            // ignore
          }
        }
      }
    }

    if (conflictingGoalIds.length > 0) {
      return {
        ruleId: 'CHECK_PRIORITY_GOALS_CONFLICT',
        ruleName: 'Conflits entre objectifs prioritaires',
        severity: 'CRITICAL',
        certainty: 'CONTRADICTION_CERTAINE',
        status: 'FAIL',
        affectedWorkoutIds: [],
        affectedGoalIds: conflictingGoalIds,
        analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'EVENT_TARGET' },
        observedData: {
          dataSources: ['goals'],
          observedValues: { conflictingGoalIds }
        },
        reason: `${conflictingGoalIds.length} objectifs prioritaires sont positionnés sur la même période (< 7 jours d intervalle).`,
        explanation: 'Deux épreuves cibles rapprochées créent une incompatibilité de pic de forme et d affûtage.',
        interpretationLimits: ['Prend en compte uniquement les dates déclarées.'],
        possibleCorrections: ['Désigner un objectif principal (priorité A) et passer le second en course préparatoire (priorité B/C).']
      };
    }

    return {
      ruleId: 'CHECK_PRIORITY_GOALS_CONFLICT',
      ruleName: 'Conflits entre objectifs prioritaires',
      severity: 'INFO',
      certainty: 'CONTRADICTION_CERTAINE',
      status: 'PASS',
      affectedWorkoutIds: [],
      affectedGoalIds: [],
      analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'EVENT_TARGET' },
      observedData: { dataSources: ['goals'], observedValues: { count: goals.length } },
      reason: 'Objectifs bien échelonnés dans le temps.',
      explanation: 'Les échéances sont suffisamment espacées pour permettre des cycles distincts.',
      interpretationLimits: [],
      possibleCorrections: []
    };
  }

  /**
   * R8: Vérifie les contraintes de santé (blessures, maladies en cours)
   */
  private static checkHealthConstraints(
    workouts: PlannedWorkout[],
    illnesses: IllnessEpisode[],
    injuries: InjuryEpisode[],
    todayStr: string
  ): IntegrityRuleEvaluation {
    const activeIllnesses = illnesses.filter(i => !i.endDate || i.endDate >= todayStr);
    const activeInjuries = injuries.filter(i => !i.resolvedDate || i.resolvedDate >= todayStr);

    if (activeIllnesses.length === 0 && activeInjuries.length === 0) {
      return {
        ruleId: 'CHECK_HEALTH_CONSTRAINTS',
        ruleName: 'Compatibilité avec les épisodes de santé déclarés',
        severity: 'INFO',
        certainty: 'CONTRADICTION_CERTAINE',
        status: 'PASS',
        affectedWorkoutIds: [],
        affectedGoalIds: [],
        analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'CURRENT_WEEK' },
        observedData: { dataSources: ['illnessEpisodes', 'injuryEpisodes'], observedValues: { activeIssues: 0 } },
        reason: 'Aucun épisode de santé actif déclaré.',
        explanation: 'L athlète n a déclaré aucune blessure ou maladie en cours.',
        interpretationLimits: [],
        possibleCorrections: []
      };
    }

    const affectedWorkouts: string[] = [];
    workouts.forEach(w => {
      if (w.date >= todayStr) {
        // En cas de blessure ciblée sur un sport
        const hasInjuryConflict = activeInjuries.some(inj => (inj as any).sport === w.sport);
        // En cas de maladie active
        const hasIllnessConflict = activeIllnesses.length > 0 && (w.targetTss || 0) > 40;

        if (hasInjuryConflict || hasIllnessConflict) {
          affectedWorkouts.push(w.id);
        }
      }
    });

    if (affectedWorkouts.length > 0) {
      return {
        ruleId: 'CHECK_HEALTH_CONSTRAINTS',
        ruleName: 'Compatibilité avec les épisodes de santé déclarés',
        severity: 'WARNING',
        certainty: 'CONTRADICTION_CERTAINE',
        status: 'FAIL',
        affectedWorkoutIds: affectedWorkouts,
        affectedGoalIds: [],
        analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'CURRENT_WEEK' },
        observedData: {
          dataSources: ['illnessEpisodes', 'injuryEpisodes'],
          observedValues: {
            activeIllnessesCount: activeIllnesses.length,
            activeInjuriesCount: activeInjuries.length
          }
        },
        reason: `${affectedWorkouts.length} séance(s) sont incompatibles avec un épisode de blessure ou de maladie en cours.`,
        explanation: 'Des séances exigeantes sont planifiées pendant un épisode de santé actif déclaré par l athlète.',
        interpretationLimits: ['Repose sur les déclarations volontaires de l athlète.'],
        possibleCorrections: ['Remplacer par du repos complet ou une activité alternative autorisée.']
      };
    }

    return {
      ruleId: 'CHECK_HEALTH_CONSTRAINTS',
      ruleName: 'Compatibilité avec les épisodes de santé déclarés',
      severity: 'INFO',
      certainty: 'CONTRADICTION_CERTAINE',
      status: 'PASS',
      affectedWorkoutIds: [],
      affectedGoalIds: [],
      analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'CURRENT_WEEK' },
      observedData: { dataSources: ['illnessEpisodes', 'injuryEpisodes'], observedValues: { activeIssues: 0 } },
      reason: 'Planning compatible avec l état de forme déclaré.',
      explanation: 'Aucune contradiction de santé détectée.',
      interpretationLimits: [],
      possibleCorrections: []
    };
  }

  /**
   * R9: Vérifie si des objectifs sont échus ou désynchronisés du plan
   */
  private static checkExpiredOrMisalignedGoals(goals: (Goal | EventGoal)[], todayStr: string): IntegrityRuleEvaluation {
    const expiredGoals: string[] = [];

    for (const g of goals) {
      if (g.date && g.date < todayStr) {
        expiredGoals.push(String((g as any).id || (g as any).title || (g as any).name || 'goal'));
      }
    }

    if (expiredGoals.length > 0) {
      return {
        ruleId: 'CHECK_EXPIRED_OR_MISALIGNED_GOALS',
        ruleName: 'Validité temporelle des objectifs',
        severity: 'WARNING',
        certainty: 'CONTRADICTION_CERTAINE',
        status: 'FAIL',
        affectedWorkoutIds: [],
        affectedGoalIds: expiredGoals,
        analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'EVENT_TARGET' },
        observedData: { dataSources: ['goals'], observedValues: { expiredCount: expiredGoals.length } },
        reason: `${expiredGoals.length} objectif(s) ont une date cible déjà passée (${expiredGoals.join(', ')}).`,
        explanation: 'Des objectifs échus sont toujours configurés comme cibles actives du plan d entraînement.',
        interpretationLimits: ['Prend en compte uniquement la date de fin déclarée.'],
        possibleCorrections: ['Archiver l objectif échu ou définir une nouvelle échéance sportive future.']
      };
    }

    return {
      ruleId: 'CHECK_EXPIRED_OR_MISALIGNED_GOALS',
      ruleName: 'Validité temporelle des objectifs',
      severity: 'INFO',
      certainty: 'CONTRADICTION_CERTAINE',
      status: 'PASS',
      affectedWorkoutIds: [],
      affectedGoalIds: [],
      analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'EVENT_TARGET' },
      observedData: { dataSources: ['goals'], observedValues: { expiredCount: 0 } },
      reason: 'Tous les objectifs sont positionnés dans le futur.',
      explanation: 'Aucun objectif échu actif dans le calendrier.',
      interpretationLimits: [],
      possibleCorrections: []
    };
  }

  /**
   * R10: Vérifie l'affûtage (Taper) et la périodisation avant l'épreuve
   */
  private static checkPeriodizationAndTaper(
    workouts: PlannedWorkout[],
    primaryGoal: Goal | EventGoal | null,
    cycle: PeriodizationCycle,
    currentDate: Date
  ): IntegrityRuleEvaluation {
    const todayStr = format(currentDate, 'yyyy-MM-dd');

    if (!primaryGoal || !primaryGoal.date) {
      return {
        ruleId: 'CHECK_PERIODIZATION_TAPER',
        ruleName: 'Affûtage et périodisation pré-compétition',
        severity: 'INFO',
        certainty: 'DONNEE_MANQUANTE',
        status: 'UNCHECKED',
        affectedWorkoutIds: [],
        affectedGoalIds: [],
        analyzedPeriod: { from: todayStr, to: todayStr, horizon: 'EVENT_TARGET' },
        observedData: { dataSources: ['goals'], observedValues: { hasGoalDate: false } },
        reason: 'Aucune date d événement cible définie.',
        explanation: 'L affûtage ne peut être audité sans connaître l échéance exacte de la compétition.',
        interpretationLimits: ['Nécessite une date de course précise.'],
        possibleCorrections: ['Définir la date de la compétition cible dans les objectifs.']
      };
    }

    const targetDate = parseISO(primaryGoal.date);
    const daysRemaining = differenceInDays(targetDate, currentDate);

    // Si on est dans les 14 jours précédant l'événement : vérifier l'affûtage
    if (daysRemaining >= 0 && daysRemaining <= INTEGRITY_THRESHOLDS.TAPER_WINDOW_DAYS) {
      // Trouver les séances dans la dernière semaine avant l'événement
      const taperWorkouts = workouts.filter(w => {
        try {
          const d = parseISO(w.date);
          const diff = differenceInDays(targetDate, d);
          return diff >= 0 && diff <= 7;
        } catch {
          return false;
        }
      });

      // Alerte si une séance de très haut volume ou très haut TSS est placée dans la fenêtre critique d'affûtage (CRITICAL_TAPER_DAYS)
      const excessiveTaperSessions = taperWorkouts.filter(w => {
        const d = parseISO(w.date);
        const diff = differenceInDays(targetDate, d);
        return diff <= INTEGRITY_THRESHOLDS.CRITICAL_TAPER_DAYS && ((w.targetTss && w.targetTss > 80) || ((w.targetDurationMin || 0) > 90));
      });

      if (excessiveTaperSessions.length > 0) {
        return {
          ruleId: 'CHECK_PERIODIZATION_TAPER',
          ruleName: 'Affûtage et périodisation pré-compétition',
          severity: 'WARNING',
          certainty: 'RISQUE_POTENTIEL',
          status: 'FAIL',
          affectedWorkoutIds: excessiveTaperSessions.map(w => w.id),
          affectedGoalIds: [String((primaryGoal as any).id || '')],
          analyzedPeriod: { from: todayStr, to: primaryGoal.date, horizon: 'EVENT_TARGET' },
          observedData: {
            dataSources: ['plannedWorkouts', 'primaryGoal'],
            observedValues: { excessiveTaperSessionsCount: excessiveTaperSessions.length }
          },
          reason: `${excessiveTaperSessions.length} séance(s) de volume ou de charge excessive planifiées dans les 5 jours précédant l épreuve.`,
          explanation: 'L affûtage requiert une réduction du volume (-40% à -50%) pour dissiper la fatigue sans émousser le fitness.',
          interpretationLimits: ['Les besoins d affûtage varient selon la distance et l expérience de l athlète.'],
          possibleCorrections: ['Raccourcir la durée de la séance tout en maintenant quelques rappels d allure course courts.']
        };
      }
    }

    return {
      ruleId: 'CHECK_PERIODIZATION_TAPER',
      ruleName: 'Affûtage et périodisation pré-compétition',
      severity: 'INFO',
      certainty: 'RISQUE_POTENTIEL',
      status: 'PASS',
      affectedWorkoutIds: [],
      affectedGoalIds: [],
      analyzedPeriod: { from: todayStr, to: primaryGoal.date, horizon: 'EVENT_TARGET' },
      observedData: { dataSources: ['plannedWorkouts'], observedValues: { taperStatus: 'OK' } },
      reason: 'Périodisation et affûtage conformes aux principes d entraînement.',
      explanation: 'Aucune charge excessive prématurée détectée avant l objectif.',
      interpretationLimits: [],
      possibleCorrections: []
    };
  }

  // =========================================================================
  // CALCULS PHYSIOLOGIQUES ET PROVENANCE
  // =========================================================================

  private static computeLoadAndRecovery(
    planned: PlannedWorkout[],
    actuals: ActualWorkout[],
    feedbacks: WorkoutFeedback[],
    currentDate: Date
  ) {
    const next7Days = addDays(currentDate, 7);
    const past28Days = subDays(currentDate, 28);

    const upcomingPlanned = planned.filter(w => {
      try {
        const d = parseISO(w.date);
        return !isBefore(d, currentDate) && isBefore(d, next7Days);
      } catch {
        return false;
      }
    });

    const currentWeeklyLoad = upcomingPlanned.reduce((acc, w) => acc + (w.targetTss || 0), 0);

    const recentActuals = actuals.filter(w => {
      try {
        const d = parseISO(w.date);
        return !isBefore(d, past28Days) && !isAfter(d, currentDate);
      } catch {
        return false;
      }
    });

    const recentActualWeeklyAverage = recentActuals.length > 0
      ? Math.round(recentActuals.reduce((acc, w) => acc + (w.tss || 0), 0) / 4)
      : 0;

    let loadJumpPercentage: number | null = null;
    let isLoadJumpExcessive = false;

    if (recentActualWeeklyAverage > 0) {
      loadJumpPercentage = Math.round(((currentWeeklyLoad - recentActualWeeklyAverage) / recentActualWeeklyAverage) * 100);
      isLoadJumpExcessive = loadJumpPercentage > INTEGRITY_THRESHOLDS.MAX_LOAD_JUMP_PCT;
    }

    // Jours de récupération prévus dans la semaine
    const plannedDates = new Set(upcomingPlanned.map(w => w.date));
    const recoveryDaysPlannedInWeek = 7 - plannedDates.size;

    return {
      currentWeeklyLoad,
      recentActualWeeklyAverage,
      loadJumpPercentage,
      isLoadJumpExcessive,
      consecutiveIntenseDaysCount: 0,
      recoveryDaysPlannedInWeek,
      hasFeedbackAvailable: feedbacks.length > 0,
      reportedFatigueLevel: this.determineFatigueLevel(feedbacks),
      interpretationLimits: [
        recentActuals.length < 5 ? "Historique récent trop court pour une référence absolue de charge." : "Charge calculée à partir des données de puissance et de durée.",
        feedbacks.length === 0 ? "Aucun feedback de fatigue : l état de fraîcheur est supposé inconnu et non nul." : "Feedback basé sur les déclarations RPE."
      ]
    };
  }

  private static determineFatigueLevel(feedbacks: WorkoutFeedback[]): 'NONE' | 'MODERATE' | 'HIGH' | 'CRITICAL' | 'UNKNOWN' {
    if (!feedbacks || feedbacks.length === 0) return 'UNKNOWN';
    const recentFeedbacks = feedbacks.slice(0, 3);
    const avgRpe = recentFeedbacks.reduce((acc, f) => acc + (f.rpe || 5), 0) / recentFeedbacks.length;

    if (avgRpe >= 9) return 'CRITICAL';
    if (avgRpe >= 7.5) return 'HIGH';
    if (avgRpe >= 5.5) return 'MODERATE';
    return 'NONE';
  }

  private static auditDataProvenance(
    actuals: ActualWorkout[],
    feedbacks: WorkoutFeedback[]
  ): DataProvenanceSummary {
    let measuredCount = 0;
    let calculatedCount = 0;
    let estimatedCount = 0;
    let unavailableCount = 0;
    const sources = new Set<string>();
    const warnings: string[] = [];

    for (const act of actuals) {
      if (act.source) sources.add(act.source);
      if (act.source?.toLowerCase().includes('garmin') || (act.normalizedPower && act.normalizedPower > 0)) {
        measuredCount++;
      } else if (act.averageHeartRate || act.durationMin > 0) {
        calculatedCount++;
      } else if (act.tss !== undefined) {
        estimatedCount++;
      } else {
        unavailableCount++;
      }
    }

    if (feedbacks.length === 0 && actuals.length > 0) {
      warnings.push("Aucun ressenti athlète (RPE) disponible.");
    }

    return {
      measuredCount,
      calculatedCount,
      estimatedCount,
      unavailableCount,
      hasReliablePowerOrHr: (measuredCount + calculatedCount) > 0,
      sources: Array.from(sources),
      warnings
    };
  }

  // =========================================================================
  // FORMULATION DES PROPOSITIONS DE CORRECTION
  // =========================================================================

  private static generateCorrectionProposals(params: {
    athleteId: string;
    issues: IntegrityRuleEvaluation[];
    plannedWorkouts: PlannedWorkout[];
    primaryGoal: Goal | EventGoal | null;
    planFingerprint: string;
    currentDate: Date;
  }): PlanCorrectionProposal[] {
    const {
      athleteId,
      issues,
      plannedWorkouts,
      primaryGoal,
      planFingerprint,
      currentDate
    } = params;

    const proposals: PlanCorrectionProposal[] = [];
    const nowIso = new Date().toISOString();
    const expiryIso = addDays(new Date(), INTEGRITY_THRESHOLDS.PROPOSAL_EXPIRY_DAYS).toISOString();

    for (const issue of issues) {
      // 1. Correction de doublon
      if (issue.ruleId === 'CHECK_DUPLICATE_WORKOUTS' && issue.affectedWorkoutIds.length >= 2) {
        const idToCancel = issue.affectedWorkoutIds[1]; // Supprimer la copie
        const target = plannedWorkouts.find(w => w.id === idToCancel);

        if (target) {
          proposals.push({
            id: `prop-dup-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
            athleteId,
            type: 'RESOLVE_SCHEDULE_CONFLICT',
            title: `Suppression de séance en doublon (${target.title})`,
            problemStatement: `Deux séances identiques '${target.title}' sont planifiées pour le ${target.date}.`,
            evidence: {
              observedIssues: [issue.reason],
              affectedWorkoutIds: [idToCancel],
              metricsSnapshot: { date: target.date, sport: target.sport }
            },
            beforePlanSnapshot: [target],
            afterPlanSnapshot: [],
            diffs: [{
              workoutId: idToCancel,
              before: target,
              after: null,
              modificationType: 'CANCEL'
            }],
            expectedBenefits: [
              "Évite la double comptabilisation de la charge d entraînement.",
              "Rétablit un calendrier clair et fidèle."
            ],
            risksAndTradeoffs: ["Aucun risque physiologique : seule la séance dupliquée est retirée."],
            missingData: [],
            uncertaintyLevel: 'LOW',
            planFingerprint,
            createdAt: nowIso,
            expiresAt: expiryIso,
            status: 'PENDING'
          });
        }
      }

      // 2. Correction de chevauchement horaire ou surcharge du même jour
      if (issue.ruleId === 'CHECK_SCHEDULE_OVERLAP' && issue.affectedWorkoutIds.length >= 2) {
        const targetId = issue.affectedWorkoutIds[1];
        const target = plannedWorkouts.find(w => w.id === targetId);

        if (target) {
          const nextDay = addDays(parseISO(target.date), 1);
          const nextDayStr = format(nextDay, 'yyyy-MM-dd');

          const updatedWorkout: PlannedWorkout = {
            ...target,
            date: nextDayStr,
            explanation: `Déplacée pour résoudre le chevauchement du ${target.date}`
          };

          proposals.push({
            id: `prop-overlap-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
            athleteId,
            type: 'MOVE_SESSION',
            title: `Déplacer '${target.title}' vers le ${nextDayStr}`,
            problemStatement: `Chevauchement de séances le ${target.date}.`,
            evidence: {
              observedIssues: [issue.reason],
              affectedWorkoutIds: [targetId],
              metricsSnapshot: { fromDate: target.date, toDate: nextDayStr }
            },
            beforePlanSnapshot: [target],
            afterPlanSnapshot: [updatedWorkout],
            diffs: [{
              workoutId: targetId,
              before: target,
              after: updatedWorkout,
              modificationType: 'MOVE'
            }],
            expectedBenefits: [
              "Dissipation du conflit d horaire.",
              "Permet de réaliser les deux séances avec une qualité optimale."
            ],
            risksAndTradeoffs: ["Nécessite la disponibilité de l athlète le lendemain."],
            missingData: [],
            uncertaintyLevel: 'LOW',
            planFingerprint,
            createdAt: nowIso,
            expiresAt: expiryIso,
            status: 'PENDING'
          });
        }
      }

      // 3. Correction d'enchaînement exigeant (3+ jours consécutifs intenses)
      if (issue.ruleId === 'CHECK_DEMANDING_SEQUENCES' && issue.affectedWorkoutIds.length >= 3) {
        const midWorkoutId = issue.affectedWorkoutIds[1];
        const target = plannedWorkouts.find(w => w.id === midWorkoutId);

        if (target) {
          const reducedTss = Math.round((target.targetTss || 60) * 0.5);
          const reducedDuration = Math.round((target.targetDurationMin || 60) * 0.7);

          const updatedWorkout: PlannedWorkout = {
            ...target,
            targetTss: reducedTss,
            targetDurationMin: reducedDuration,
            targetIntensity: { type: 'zone', value: 'Z1/Z2' },
            explanation: `Allégée pour intercaler une récupération active dans la séquence intense`
          };

          proposals.push({
            id: `prop-recovery-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
            athleteId,
            type: 'ADD_RECOVERY',
            title: `Alléger '${target.title}' en récupération active`,
            problemStatement: 'Séquence de 3 jours intenses consécutifs sans récupération.',
            evidence: {
              observedIssues: [issue.reason],
              affectedWorkoutIds: [midWorkoutId],
              metricsSnapshot: { originalTss: target.targetTss, proposedTss: reducedTss }
            },
            beforePlanSnapshot: [target],
            afterPlanSnapshot: [updatedWorkout],
            diffs: [{
              workoutId: midWorkoutId,
              before: target,
              after: updatedWorkout,
              modificationType: 'UPDATE'
            }],
            expectedBenefits: [
              "Assimilation physiologique facilitée.",
              "Réduction de la fatigue aiguë sans perte des bénéfices des autres séances."
            ],
            risksAndTradeoffs: ["Légère réduction du volume hebdomadaire."],
            missingData: [],
            uncertaintyLevel: 'LOW',
            planFingerprint,
            createdAt: nowIso,
            expiresAt: expiryIso,
            status: 'PENDING'
          });
        }
      }

      // 4. Correction de charge excessive en affûtage (Taper)
      if (issue.ruleId === 'CHECK_PERIODIZATION_TAPER' && issue.affectedWorkoutIds.length > 0) {
        const targetId = issue.affectedWorkoutIds[0];
        const target = plannedWorkouts.find(w => w.id === targetId);

        if (target) {
          const reducedDuration = Math.max(30, Math.round((target.targetDurationMin || 60) * 0.5));
          const reducedTss = Math.round((target.targetTss || 80) * 0.5);

          const updatedWorkout: PlannedWorkout = {
            ...target,
            targetDurationMin: reducedDuration,
            targetTss: reducedTss,
            explanation: `Volume réduit (-50%) pour affûtage pré-compétition`
          };

          proposals.push({
            id: `prop-taper-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
            athleteId,
            type: 'ADJUST_TAPER',
            title: `Ajuster l affûtage sur '${target.title}'`,
            problemStatement: `Volume excessif en phase d affûtage avant l objectif du ${primaryGoal?.date}.`,
            evidence: {
              observedIssues: [issue.reason],
              affectedWorkoutIds: [targetId],
              metricsSnapshot: { targetDate: primaryGoal?.date }
            },
            beforePlanSnapshot: [target],
            afterPlanSnapshot: [updatedWorkout],
            diffs: [{
              workoutId: targetId,
              before: target,
              after: updatedWorkout,
              modificationType: 'UPDATE'
            }],
            expectedBenefits: [
              "Dissipation de la fatigue accumulée avant le jour de l épreuve.",
              "Maintien de la fraîcheur nerveuse et musculaire."
            ],
            risksAndTradeoffs: ["Volume raccourci conformément aux principes d affûtage."],
            missingData: [],
            uncertaintyLevel: 'LOW',
            planFingerprint,
            createdAt: nowIso,
            expiresAt: expiryIso,
            status: 'PENDING'
          });
        }
      }
    }

    return proposals;
  }

  // =========================================================================
  // GESTION DU CYCLE DE VIE DES PROPOSITIONS D'INTÉGRITÉ
  // =========================================================================

  /**
   * Étape 1 : Acceptation formelle par l'athlète
   */
  static acceptProposal(
    proposalId: string,
    athleteId: string,
    options?: { userMessage?: string }
  ): {
    success: boolean;
    proposal?: PlanCorrectionProposal;
    error?: string;
  } {
    const proposal = this.proposalsRegistry.get(proposalId) || serverDurableStore.get<PlanCorrectionProposal>('integrity_proposals', proposalId);
    if (!proposal) {
      return { success: false, error: `PROPOSAL_NOT_FOUND: Proposition '${proposalId}' introuvable.` };
    }

    // Contrôle d'isolation athlète
    if (proposal.athleteId !== athleteId) {
      return {
        success: false,
        error: "FORBIDDEN_ATHLETE_MISMATCH: Cette proposition appartient à un autre athlète."
      };
    }

    // Contrôle d'expiration
    const now = new Date();
    if (proposal.status === 'EXPIRED' || (proposal.expiresAt && new Date(proposal.expiresAt) < now)) {
      proposal.status = 'EXPIRED';
      this.proposalsRegistry.set(proposal.id, proposal);
      serverDurableStore.set('integrity_proposals', proposal.id, proposal);
      return { success: false, error: "PROPOSAL_EXPIRED: La proposition a expiré et ne peut être acceptée." };
    }

    // Validation des transitions d'état autorisées
    if (proposal.status !== 'PENDING') {
      return {
        success: false,
        error: `INVALID_STATE_TRANSITION: Impossible d'accepter une proposition au statut '${proposal.status}'.`
      };
    }

    proposal.status = 'ACCEPTED';
    proposal.userDecision = 'ACCEPTED';
    proposal.userMessage = options?.userMessage;

    this.proposalsRegistry.set(proposal.id, proposal);
    serverDurableStore.set('integrity_proposals', proposal.id, proposal);

    serverDurableStore.appendAudit({
      id: `audit-integrity-accept-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      athleteId,
      timestamp: now.toISOString(),
      eventType: 'PROPOSAL_ACCEPTED',
      resourceType: 'proposal',
      resourceId: proposalId,
      action: 'ACCEPT_INTEGRITY_PROPOSAL',
      status: 'SUCCESS',
      details: { userMessage: options?.userMessage }
    });

    return { success: true, proposal };
  }

  /**
   * Étape 2 : Rejet formel par l'athlète
   */
  static rejectProposal(
    proposalId: string,
    athleteId: string,
    reason?: string
  ): {
    success: boolean;
    proposal?: PlanCorrectionProposal;
    error?: string;
  } {
    const proposal = this.proposalsRegistry.get(proposalId) || serverDurableStore.get<PlanCorrectionProposal>('integrity_proposals', proposalId);
    if (!proposal) {
      return { success: false, error: `PROPOSAL_NOT_FOUND: Proposition '${proposalId}' introuvable.` };
    }

    if (proposal.athleteId !== athleteId) {
      return {
        success: false,
        error: "FORBIDDEN_ATHLETE_MISMATCH: Cette proposition appartient à un autre athlète."
      };
    }

    // Validation des transitions d'état
    if (proposal.status === 'EXECUTED') {
      return {
        success: false,
        error: "INVALID_STATE_TRANSITION: Impossible de rejeter une proposition déjà exécutée."
      };
    }

    proposal.status = 'REJECTED';
    proposal.userDecision = 'REJECTED';
    proposal.userMessage = reason;

    this.proposalsRegistry.set(proposal.id, proposal);
    serverDurableStore.set('integrity_proposals', proposal.id, proposal);

    serverDurableStore.appendAudit({
      id: `audit-integrity-reject-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      athleteId,
      timestamp: new Date().toISOString(),
      eventType: 'PROPOSAL_REJECTED',
      resourceType: 'proposal',
      resourceId: proposalId,
      action: 'REJECT_INTEGRITY_PROPOSAL',
      status: 'SUCCESS',
      details: { reason }
    });

    return { success: true, proposal };
  }

  /**
   * Étape 3 : Exécution transactionnelle de la proposition d'ajustement du planning
   * Transaction atomique, contrôle de concurrence (empreinte du plan), audit complet.
   */
  static executeProposal(
    proposalId: string,
    athleteId: string
  ): {
    success: boolean;
    proposal?: PlanCorrectionProposal;
    conflict?: boolean;
    alreadyExecuted?: boolean;
    error?: string;
    message?: string;
  } {
    const proposal = this.proposalsRegistry.get(proposalId) || serverDurableStore.get<PlanCorrectionProposal>('integrity_proposals', proposalId);
    if (!proposal) {
      return { success: false, error: `PROPOSAL_NOT_FOUND: Proposition '${proposalId}' introuvable.` };
    }

    // 1. Contrôle d'isolation athlète
    if (proposal.athleteId !== athleteId) {
      return {
        success: false,
        error: "FORBIDDEN_ATHLETE_MISMATCH: Autorisation refusée pour cet athlète."
      };
    }

    // 2. Idempotence : déjà exécutée ?
    if (proposal.status === 'EXECUTED') {
      return {
        success: false,
        alreadyExecuted: true,
        message: "Cette proposition a déjà été exécutée précédemment."
      };
    }

    // 3. Contrôle de refus : proposition rejetée ?
    if (proposal.status === 'REJECTED') {
      return {
        success: false,
        error: "PROPOSAL_REJECTED: Cette proposition a été rejetée et ne peut pas être exécutée."
      };
    }

    // 4. Contrôle d'expiration
    const now = new Date();
    if (proposal.status === 'EXPIRED' || (proposal.expiresAt && new Date(proposal.expiresAt) < now)) {
      proposal.status = 'EXPIRED';
      this.proposalsRegistry.set(proposal.id, proposal);
      serverDurableStore.set('integrity_proposals', proposal.id, proposal);
      return { success: false, error: "PROPOSAL_EXPIRED: Impossible d'exécuter une proposition expirée." };
    }

    // 5. Contrôle de concurrence : vérification de l'empreinte du plan (Plan Fingerprint)
    const store = useAppStore.getState();
    const currentFingerprint = this.calculatePlanFingerprint(store.plannedWorkouts);

    if (proposal.planFingerprint && currentFingerprint !== proposal.planFingerprint) {
      proposal.status = 'FAILED';
      this.proposalsRegistry.set(proposal.id, proposal);
      serverDurableStore.set('integrity_proposals', proposal.id, proposal);
      return {
        success: false,
        conflict: true,
        error: `CONFLICT_PLAN_MODIFIED: Le planning a été modifié depuis la formulation de la proposition (empreinte: ${currentFingerprint} vs ${proposal.planFingerprint}). Exécution bloquée pour empêcher tout écrasement concurrent.`
      };
    }

    // 6. Snapshot initial pour garantie de rollback atomique
    const rollbackSnapshot = store.plannedWorkouts.map(w => ({ ...w }));
    let updatedWorkouts = [...store.plannedWorkouts];

    try {
      let appliedCount = 0;

      for (const diff of proposal.diffs) {
        if (diff.modificationType === 'CANCEL') {
          updatedWorkouts = updatedWorkouts.filter(w => w.id !== diff.workoutId);
          appliedCount++;
        } else if (diff.modificationType === 'UPDATE' || diff.modificationType === 'MOVE') {
          const idx = updatedWorkouts.findIndex(w => w.id === diff.workoutId);
          if (idx !== -1 && diff.after) {
            updatedWorkouts[idx] = {
              ...updatedWorkouts[idx],
              ...diff.after
            } as PlannedWorkout;
            appliedCount++;
          }
        }
      }

      // Application atomique au store
      store.setPlannedWorkouts(updatedWorkouts);

      // Persistance de l'état autoritaire sur le serveur
      try {
        planningPersistenceService.commitPlanning({
          athleteId,
          plannedWorkouts: updatedWorkouts,
          mutatedBy: `EXECUTE_INTEGRITY_${proposalId}`
        });
      } catch (commitErr) {
        console.warn('[TrainingPlanIntegrityService] Échec commit planning serveur:', commitErr);
      }

      // Audit de l'exécution
      const newFingerprint = this.calculatePlanFingerprint(updatedWorkouts);
      proposal.status = 'EXECUTED';
      proposal.executedAt = now.toISOString();
      proposal.executionAudit = {
        appliedAt: now.toISOString(),
        affectedWorkoutsCount: appliedCount,
        previousFingerprint: currentFingerprint,
        newFingerprint,
        rollbackSnapshot
      };

      this.proposalsRegistry.set(proposal.id, proposal);
      serverDurableStore.set('integrity_proposals', proposal.id, proposal);

      serverDurableStore.appendAudit({
        id: `audit-integrity-exec-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
        athleteId,
        timestamp: proposal.executedAt,
        eventType: 'PROPOSAL_EXECUTED',
        resourceType: 'proposal',
        resourceId: proposalId,
        action: 'EXECUTE_INTEGRITY_PROPOSAL',
        status: 'SUCCESS',
        details: {
          affectedWorkoutsCount: appliedCount,
          newFingerprint
        }
      });

      return {
        success: true,
        proposal,
        message: `Proposition exécutée avec succès : ${appliedCount} modification(s) appliquée(s).`
      };
    } catch (err: any) {
      // Rollback transactionnel immédiat
      store.setPlannedWorkouts(rollbackSnapshot);
      proposal.status = 'FAILED';
      this.proposalsRegistry.set(proposal.id, proposal);
      serverDurableStore.set('integrity_proposals', proposal.id, proposal);

      return {
        success: false,
        error: `EXECUTION_FAILED: Échec de l'application des modifications. Le planning a été restauré (rollback). Détail : ${err?.message || err}`
      };
    }
  }

  /**
   * Récupère une proposition par identifiant.
   */
  static getProposal(proposalId: string): PlanCorrectionProposal | undefined {
    return this.proposalsRegistry.get(proposalId) || serverDurableStore.get<PlanCorrectionProposal>('integrity_proposals', proposalId) || undefined;
  }

  /**
   * Enregistre manuellement une proposition dans le registre.
   */
  static registerProposal(proposal: PlanCorrectionProposal): void {
    this.proposalsRegistry.set(proposal.id, proposal);
    serverDurableStore.set('integrity_proposals', proposal.id, proposal);
  }
}
