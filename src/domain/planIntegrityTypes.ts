import { PlannedWorkout, ActualWorkout, Sport, Goal } from './models';
import { EventGoal, PmcData } from '../types';
import { WorkoutFeedback, WorkoutObservation, ConfidenceLevel } from './athleteHistoryTypes';
import { TemporaryAvailability, IllnessEpisode, InjuryEpisode } from './athleteMemoryTypes';
import { DataProvenanceSummary, DataUncertaintyLevel } from './adaptiveTrainingTypes';

/**
 * Statut global de l'intégrité du planning (Phase 38)
 */
export type PlanIntegrityStatus =
  | 'VALID'             // Aucune incohérence détectée parmi les règles évaluables
  | 'WARNINGS'          // Risques ou incohérences modérées nécessitant l'attention de l'athlète
  | 'CONFLICTS'         // Contradictions directes ou blocages importants dans le planning
  | 'INSUFFICIENT_DATA'; // Données indispensables manquantes pour conclure sur l'intégrité

/**
 * Gravité d'une incohérence ou d'un conflit
 */
export type IssueSeverity =
  | 'CRITICAL'          // Conflit direct empêchant la bonne exécution (ex: doublon, chevauchement direct)
  | 'WARNING'           // Risque physiologique ou organisationnel notable (ex: pic de charge brutal, 3 jours d'intensité)
  | 'INFO';             // Remarque ou préférence (ex: habitude de repos non respectée)

/**
 * Nature épistémologique du constat (impératif Phase 38)
 */
export type IssueCertainty =
  | 'CONTRADICTION_CERTAINE' // Fait vérifiable sans équivoque (ex: deux séances à la même heure, jour déclaré indisponible)
  | 'RISQUE_POTENTIEL'      // Heuristique sportive avec risque d'assimilation (ex: fatigue cumulée, charge excessive)
  | 'DONNEE_MANQUANTE'      // Évaluation impossible par manque d'information (ex: séance sans durée, absence de date d'objectif)
  | 'PREFERENCE_PLANIFICATION'; // Écart par rapport à une habitude sans violation absolue

/**
 * Phases de périodisation sportive à long terme (Phase 38)
 */
export type PeriodizationPhaseType =
  | 'GENERAL_PREPARATION'   // Préparation générale (Endurance de base, renforcement)
  | 'SPECIFIC_DEVELOPMENT'  // Développement spécifique (Seuil, intensité cible, allure spécifique)
  | 'COMPETITION_PEAK'      // Période de compétition / Pic de forme
  | 'TAPER'                 // Affûtage (Réduction de volume progressive avec maintien d'intensité)
  | 'TRANSITION_RECOVERY';  // Transition / Régénération post-objectif

export interface PeriodizationPhase {
  id: string;
  name: string;
  type: PeriodizationPhaseType;
  startDate: string;        // YYYY-MM-DD
  endDate: string;          // YYYY-MM-DD
  durationWeeks: number;
  goalId?: string;
  sportFocus?: string;
  focusDescription: string;
  targetVolumeHoursRange?: [number, number];
  weeklyStructure: 'LOAD' | 'RECOVERY' | 'TAPER' | 'COMPETITION';
  isCurrent: boolean;
  keySessionsCount: number;
}

export interface PeriodizationCycle {
  id: string;
  athleteId: string;
  goalId?: string;
  goalTitle?: string;
  targetDate?: string;
  sportFocus?: string;
  startDate: string;
  endDate: string;
  totalWeeks: number;
  phases: PeriodizationPhase[];
  isComplete: boolean;
  missingData?: string[];
  recommendations: string[];
}

/**
 * Résultat détaillé d'un contrôle de règle d'intégrité
 */
export interface IntegrityRuleEvaluation {
  ruleId: string;
  ruleName: string;
  severity: IssueSeverity;
  certainty: IssueCertainty;
  status: 'PASS' | 'FAIL' | 'UNCHECKED';
  affectedWorkoutIds: string[];
  affectedGoalIds: string[];
  analyzedPeriod: {
    from: string;
    to: string;
    horizon: 'CURRENT_WEEK' | 'UPCOMING_WEEKS' | 'FULL_CYCLE' | 'EVENT_TARGET';
  };
  observedData: {
    dataSources: string[];
    observedValues: Record<string, unknown>;
  };
  reason: string;
  explanation: string;
  interpretationLimits: string[];
  possibleCorrections: string[];
}

/**
 * Types de propositions d'ajustement du planning d'intégrité
 */
export type PlanCorrectionType =
  | 'RESOLVE_SCHEDULE_CONFLICT'
  | 'MOVE_SESSION'
  | 'REDISTRIBUTE_LOAD'
  | 'ADD_RECOVERY'
  | 'ADJUST_TAPER'
  | 'REVIEW_PERIODIZATION'
  | 'REVIEW_GOAL_CONFLICT'
  | 'NO_CHANGE';

export type PlanCorrectionStatus =
  | 'PENDING'
  | 'ACCEPTED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'EXECUTED'
  | 'FAILED';

export interface PlanWorkoutDiff {
  workoutId: string;
  before: Partial<PlannedWorkout>;
  after: Partial<PlannedWorkout> | null; // null si supprimée/annulée
  modificationType: 'UPDATE' | 'MOVE' | 'CANCEL' | 'CREATE';
}

/**
 * Proposition formelle d'ajustement du planning (Phase 38)
 */
export interface PlanCorrectionProposal {
  id: string;
  athleteId: string;
  type: PlanCorrectionType;
  title: string;
  problemStatement: string;
  evidence: {
    observedIssues: string[];
    affectedWorkoutIds: string[];
    affectedGoalIds?: string[];
    metricsSnapshot: Record<string, unknown>;
  };
  beforePlanSnapshot: PlannedWorkout[];
  afterPlanSnapshot: PlannedWorkout[];
  diffs: PlanWorkoutDiff[];
  expectedBenefits: string[];       // Formulés avec prudence
  risksAndTradeoffs: string[];      // Compromis explicites
  missingData: string[];            // Données non disponibles
  uncertaintyLevel: DataUncertaintyLevel;
  planFingerprint: string;          // Hash/signature de l'état du plan à la création pour détecter les conflits
  createdAt: string;                // ISO
  expiresAt: string;                // ISO
  status: PlanCorrectionStatus;
  userDecision?: 'ACCEPTED' | 'REJECTED';
  userMessage?: string;
  executedAt?: string;
  executionAudit?: {
    appliedAt: string;
    affectedWorkoutsCount: number;
    previousFingerprint: string;
    newFingerprint: string;
    rollbackSnapshot: PlannedWorkout[];
  };
}

/**
 * Rapport complet d'intégrité du planning et de périodisation
 */
export interface PlanIntegrityReport {
  id: string;
  athleteId: string;
  calculatedAt: string;             // ISO
  status: PlanIntegrityStatus;
  planFingerprint: string;
  analyzedPeriod: {
    from: string;
    to: string;
    weeksCount: number;
  };
  evaluations: IntegrityRuleEvaluation[];
  issues: IntegrityRuleEvaluation[]; // Filtrés FAIL
  passedRulesCount: number;
  uncheckedRulesCount: number;
  periodizationCycle?: PeriodizationCycle;
  loadAndRecovery: {
    currentWeeklyLoad: number;
    recentActualWeeklyAverage: number;
    loadJumpPercentage: number | null;
    isLoadJumpExcessive: boolean;
    consecutiveIntenseDaysCount: number;
    recoveryDaysPlannedInWeek: number;
    hasFeedbackAvailable: boolean;
    reportedFatigueLevel: 'NONE' | 'MODERATE' | 'HIGH' | 'CRITICAL' | 'UNKNOWN';
    interpretationLimits: string[];
  };
  proposals: PlanCorrectionProposal[];
  dataProvenance: DataProvenanceSummary;
  missingEssentialData: string[];
  interpretationLimits: string[];
  summary: string;
  isDeterministic: boolean;
}
