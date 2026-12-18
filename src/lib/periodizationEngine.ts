import { Goal, Sport, PlannedWorkout } from '../domain/models';
import { EventGoal } from '../types';
import {
  PeriodizationCycle,
  PeriodizationPhase,
  PeriodizationPhaseType
} from '../domain/planIntegrityTypes';
import {
  parseISO,
  format,
  addDays,
  subDays,
  subWeeks,
  differenceInDays,
  differenceInWeeks,
  startOfWeek,
  endOfWeek,
  isBefore,
  isAfter
} from 'date-fns';

/**
 * Moteur de périodisation sportive à long terme (Phase 38)
 * 
 * Principes stricts :
 * 1. Repose EXCLUSIVEMENT sur des objectifs, événements et dates réels fournis par l'athlète.
 * 2. N'invente JAMAIS de dates fictives ou de performances cibles imaginaires.
 * 3. Si les informations sont insuffisantes, signale explicitement les éléments manquants.
 * 4. Déterministe, explicable et mathématiquement vérifiable.
 */
export class PeriodizationEngine {
  /**
   * Construit un cycle de périodisation à partir d'un objectif réel ou d'un événement sportif.
   */
  static buildPeriodizationCycle(params: {
    athleteId: string;
    goal?: Goal | EventGoal | null;
    currentDate?: Date;
    plannedWorkouts?: PlannedWorkout[];
  }): PeriodizationCycle {
    const {
      athleteId,
      goal,
      currentDate = new Date(),
      plannedWorkouts = []
    } = params;

    const todayStr = format(currentDate, 'yyyy-MM-dd');

    // 1. Contrôle des données obligatoires
    if (!goal || !goal.date) {
      return {
        id: `cycle-incomplete-${Date.now()}`,
        athleteId,
        startDate: todayStr,
        endDate: todayStr,
        totalWeeks: 0,
        phases: [],
        isComplete: false,
        missingData: [
          "Aucun objectif avec une date d'échéance valide n'est configuré dans le profil athlète.",
          "Impossible de structurer une périodisation sans date cible d'événement."
        ],
        recommendations: [
          "Définir un objectif avec date cible (ex: triathlon, course cycliste, marathon) pour structurer le macrocycle."
        ]
      };
    }

    let targetDate: Date;
    try {
      targetDate = parseISO(goal.date);
      if (isNaN(targetDate.getTime())) {
        throw new Error('Invalid date');
      }
    } catch {
      return {
        id: `cycle-invalid-date-${Date.now()}`,
        athleteId,
        startDate: todayStr,
        endDate: todayStr,
        totalWeeks: 0,
        phases: [],
        isComplete: false,
        missingData: [`Date d'objectif invalide ou non exploitable: ${goal.date}`],
        recommendations: ["Renseigner une date d'objectif au format YYYY-MM-DD valide."]
      };
    }

    // Objectif expiré ?
    const daysUntilTarget = differenceInDays(targetDate, currentDate);
    if (daysUntilTarget < 0) {
      return {
        id: `cycle-expired-${Date.now()}`,
        athleteId,
        goalId: (goal as any).id,
        goalTitle: (goal as any).title || (goal as any).name || 'Objectif échu',
        targetDate: goal.date,
        startDate: goal.date,
        endDate: goal.date,
        totalWeeks: 0,
        phases: [],
        isComplete: false,
        missingData: [
          `L'objectif '${(goal as any).title || (goal as any).name}' est échu depuis ${Math.abs(daysUntilTarget)} jour(s).`
        ],
        recommendations: [
          "Mettre à jour la date de l'événement ou définir un nouvel objectif futur."
        ]
      };
    }

    // Horizon temporel disponible
    const totalWeeks = Math.max(1, Math.ceil(daysUntilTarget / 7));
    const goalTitle = (goal as any).title || (goal as any).name || 'Événement sportif';
    const sportFocus = (goal as any).sportFocus || ((goal as any).isTriathlon ? 'Triathlon' : 'Sport');

    // Détermination déterministe des phases de périodisation selon le délai disponible
    // Modèle classique de périodisation (Bompa/Friel) :
    // - Taper : 1 à 3 semaines (selon durée restante)
    // - Peak : 2 semaines
    // - Specific Build : 30-40% du temps restant
    // - General Prep (Base) : reste
    const phases: PeriodizationPhase[] = [];
    let taperWeeks = 2;
    if (totalWeeks <= 3) {
      taperWeeks = 1;
    } else if (totalWeeks >= 16) {
      taperWeeks = 3;
    }

    let peakWeeks = totalWeeks >= 8 ? 2 : 1;
    if (totalWeeks <= 3) peakWeeks = 0;

    const remainingForPrep = Math.max(0, totalWeeks - taperWeeks - peakWeeks);
    const specificWeeks = Math.round(remainingForPrep * 0.45);
    const baseWeeks = Math.max(1, remainingForPrep - specificWeeks);

    let currentCursor = startOfWeek(currentDate, { weekStartsOn: 1 });

    // Phase 1 : Préparation générale (si applicable)
    if (baseWeeks > 0) {
      const phaseStart = currentCursor;
      const phaseEnd = addDays(phaseStart, baseWeeks * 7 - 1);
      const phaseStartStr = format(phaseStart, 'yyyy-MM-dd');
      const phaseEndStr = format(phaseEnd, 'yyyy-MM-dd');

      phases.push({
        id: `phase-base-${Date.now()}`,
        name: 'Préparation Générale (Base)',
        type: 'GENERAL_PREPARATION',
        startDate: phaseStartStr,
        endDate: phaseEndStr,
        durationWeeks: baseWeeks,
        goalId: (goal as any).id,
        sportFocus,
        focusDescription: 'Développement de l endurance aérobie fondamentale, renforcement musculaire et efficience technique.',
        targetVolumeHoursRange: [8, 12],
        weeklyStructure: 'LOAD',
        isCurrent: !isBefore(currentDate, phaseStart) && !isAfter(currentDate, phaseEnd),
        keySessionsCount: this.countKeySessions(plannedWorkouts, phaseStartStr, phaseEndStr)
      });

      currentCursor = addDays(phaseEnd, 1);
    }

    // Phase 2 : Développement spécifique
    if (specificWeeks > 0) {
      const phaseStart = currentCursor;
      const phaseEnd = addDays(phaseStart, specificWeeks * 7 - 1);
      const phaseStartStr = format(phaseStart, 'yyyy-MM-dd');
      const phaseEndStr = format(phaseEnd, 'yyyy-MM-dd');

      phases.push({
        id: `phase-build-${Date.now()}`,
        name: 'Développement Spécifique (Build)',
        type: 'SPECIFIC_DEVELOPMENT',
        startDate: phaseStartStr,
        endDate: phaseEndStr,
        durationWeeks: specificWeeks,
        goalId: (goal as any).id,
        sportFocus,
        focusDescription: 'Travail au seuil, allures de course cibles et augmentation de la puissance critique.',
        targetVolumeHoursRange: [10, 14],
        weeklyStructure: 'LOAD',
        isCurrent: !isBefore(currentDate, phaseStart) && !isAfter(currentDate, phaseEnd),
        keySessionsCount: this.countKeySessions(plannedWorkouts, phaseStartStr, phaseEndStr)
      });

      currentCursor = addDays(phaseEnd, 1);
    }

    // Phase 3 : Pic / Compétition
    if (peakWeeks > 0) {
      const phaseStart = currentCursor;
      const phaseEnd = addDays(phaseStart, peakWeeks * 7 - 1);
      const phaseStartStr = format(phaseStart, 'yyyy-MM-dd');
      const phaseEndStr = format(phaseEnd, 'yyyy-MM-dd');

      phases.push({
        id: `phase-peak-${Date.now()}`,
        name: 'Pic & Allures Cibles (Peak)',
        type: 'COMPETITION_PEAK',
        startDate: phaseStartStr,
        endDate: phaseEndStr,
        durationWeeks: peakWeeks,
        goalId: (goal as any).id,
        sportFocus,
        focusDescription: 'Simulations d allure de course, intensité de précision sans épuisement des réserves.',
        targetVolumeHoursRange: [8, 11],
        weeklyStructure: 'COMPETITION',
        isCurrent: !isBefore(currentDate, phaseStart) && !isAfter(currentDate, phaseEnd),
        keySessionsCount: this.countKeySessions(plannedWorkouts, phaseStartStr, phaseEndStr)
      });

      currentCursor = addDays(phaseEnd, 1);
    }

    // Phase 4 : Affûtage (Taper)
    if (taperWeeks > 0) {
      const phaseStart = currentCursor;
      const phaseEnd = targetDate;
      const phaseStartStr = format(phaseStart, 'yyyy-MM-dd');
      const phaseEndStr = format(phaseEnd, 'yyyy-MM-dd');

      phases.push({
        id: `phase-taper-${Date.now()}`,
        name: 'Affûtage (Taper)',
        type: 'TAPER',
        startDate: phaseStartStr,
        endDate: phaseEndStr,
        durationWeeks: taperWeeks,
        goalId: (goal as any).id,
        sportFocus,
        focusDescription: 'Réduction progressive du volume (-30% à -50%) tout en maintenant l intensité pour dissiper la fatigue.',
        targetVolumeHoursRange: [4, 7],
        weeklyStructure: 'TAPER',
        isCurrent: !isBefore(currentDate, phaseStart) && !isAfter(currentDate, phaseEnd),
        keySessionsCount: this.countKeySessions(plannedWorkouts, phaseStartStr, phaseEndStr)
      });

      currentCursor = addDays(phaseEnd, 1);
    }

    // Phase 5 : Récupération / Transition post-objectif (1 semaine)
    const postStart = currentCursor;
    const postEnd = addDays(postStart, 6);
    const postStartStr = format(postStart, 'yyyy-MM-dd');
    const postEndStr = format(postEnd, 'yyyy-MM-dd');

    phases.push({
      id: `phase-recovery-${Date.now()}`,
      name: 'Transition & Régénération',
      type: 'TRANSITION_RECOVERY',
      startDate: postStartStr,
      endDate: postEndStr,
      durationWeeks: 1,
      goalId: (goal as any).id,
      sportFocus,
      focusDescription: 'Récupération active, décharge physiologique et repos mental après l épreuve.',
      targetVolumeHoursRange: [2, 5],
      weeklyStructure: 'RECOVERY',
      isCurrent: !isBefore(currentDate, postStart) && !isAfter(currentDate, postEnd),
      keySessionsCount: this.countKeySessions(plannedWorkouts, postStartStr, postEndStr)
    });

    const cycleStartStr = phases.length > 0 ? phases[0].startDate : todayStr;
    const cycleEndStr = phases.length > 0 ? phases[phases.length - 1].endDate : todayStr;

    return {
      id: `cycle-${(goal as any).id || 'current'}-${format(targetDate, 'yyyyMMdd')}`,
      athleteId,
      goalId: (goal as any).id,
      goalTitle,
      targetDate: goal.date,
      sportFocus,
      startDate: cycleStartStr,
      endDate: cycleEndStr,
      totalWeeks,
      phases,
      isComplete: true,
      recommendations: [
        `Cycle structuré en ${phases.length} phases sur ${totalWeeks} semaines jusqu à l échéance du ${goal.date}.`,
        'Respecter une réduction de volume pendant la phase d affûtage sans supprimer les rappels d intensité.'
      ]
    };
  }

  /**
   * Compte les séances clés (longues ou haute intensité) sur une période
   */
  private static countKeySessions(
    plannedWorkouts: PlannedWorkout[],
    startDateStr: string,
    endDateStr: string
  ): number {
    return plannedWorkouts.filter(w => {
      if (w.date < startDateStr || w.date > endDateStr) return false;
      const isLong = (w.targetDurationMin || w.durationMin || 0) >= 90;
      const isHighIntensity = (w.targetTss && w.targetTss >= 70) ||
        (w.targetIntensity && typeof w.targetIntensity === 'object' &&
          (String((w.targetIntensity as any).value).includes('Z4') ||
           String((w.targetIntensity as any).value).includes('Z5') ||
           String((w.targetIntensity as any).value).includes('PMA') ||
           String((w.targetIntensity as any).value).includes('Seuil')));
      return isLong || isHighIntensity;
    }).length;
  }
}
