import { PlannedWorkout } from '../../domain/models';
import { PlanningVersionedState, AuditLogEntry } from '../../domain/persistenceTypes';
import { getPersistenceStore } from './PersistenceProvider';

export class PlanningPersistenceService {
  private static instance: PlanningPersistenceService;
  private commitLocks = new Map<string, boolean>();

  private constructor() {}

  static getInstance(): PlanningPersistenceService {
    if (!PlanningPersistenceService.instance) {
      PlanningPersistenceService.instance = new PlanningPersistenceService();
    }
    return PlanningPersistenceService.instance;
  }

  /**
   * Calcule l'empreinte numérique canonique et déterministe d'une liste de séances planifiées.
   * Indépendant de l'ordre des propriétés dans les objets.
   */
  static calculateFingerprint(workouts: PlannedWorkout[]): string {
    if (!workouts || workouts.length === 0) return 'empty-plan-v1';
    
    // 1. Trier les séances par identifiant pour garantir l'ordre
    const sorted = [...workouts].sort((a, b) => a.id.localeCompare(b.id));
    
    // 2. Normalisation canonique des champs fondamentaux
    const canonicalList = sorted.map(w => ({
      date: w.date || '',
      durationMin: w.durationMin || 0,
      id: w.id,
      sport: w.sport || '',
      status: w.status || 'planned',
      targetDurationMin: w.targetDurationMin || 0,
      targetIntensity: w.targetIntensity ? `${w.targetIntensity.type || ''}:${w.targetIntensity.value || ''}` : '',
      targetTss: w.targetTss || 0,
      title: (w.title || '').trim(),
      type: w.type || ''
    }));

    const canonicalJson = JSON.stringify(canonicalList);

    // 3. Hash FNV-1a 32-bit déterministe
    let hash = 0x811c9dc5;
    for (let i = 0; i < canonicalJson.length; i++) {
      hash ^= canonicalJson.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }

    return `fp-${(hash >>> 0).toString(16)}-${workouts.length}`;
  }

  /**
   * Récupère le plan d'entraînement qui fait autorité côté serveur pour un athlète donné.
   */
  getAuthoritativePlan(athleteId: string): PlanningVersionedState | null {
    if (!athleteId || typeof athleteId !== 'string') return null;
    return getPersistenceStore().get<PlanningVersionedState>('authoritative_planning', athleteId.trim());
  }

  /**
   * Valide et committe atomiquement un nouvel état de planning avec contrôle de concurrence optimiste.
   */
  commitPlanning(params: {
    athleteId: string;
    plannedWorkouts: PlannedWorkout[];
    clientVersion?: number;
    clientFingerprint?: string;
    mutatedBy?: string;
    idempotencyKey?: string;
    requestPayload?: any;
  }): {
    success: boolean;
    conflict?: boolean;
    systemLocked?: boolean;
    replayed?: boolean;
    currentPlan?: PlanningVersionedState;
    newPlan?: PlanningVersionedState;
    error?: string;
  } {
    const { athleteId, plannedWorkouts, clientVersion, clientFingerprint, mutatedBy, idempotencyKey, requestPayload } = params;

    if (!athleteId || typeof athleteId !== 'string' || athleteId.trim().length === 0) {
      return { success: false, error: 'ATHLETE_REQUIRED: Identifiant athlète manquant.' };
    }

    const cleanAthleteId = athleteId.trim();
    const store = getPersistenceStore();

    // Vérifier si un verrou système (sauvegarde/restauration/maintenance) est actif
    if (store.isSystemLocked()) {
      return {
        success: false,
        systemLocked: true,
        error: 'MAINTENANCE_LOCKED: Le système est temporairement verrouillé pour maintenance ou sauvegarde.'
      };
    }

    // Gestion de l'idempotence si une clé est fournie
    if (idempotencyKey && typeof idempotencyKey === 'string' && idempotencyKey.trim().length > 0) {
      try {
        const payloadToHash = requestPayload !== undefined ? requestPayload : { athleteId: cleanAthleteId, plannedWorkouts };
        const idempRes = store.executeIdempotent(
          idempotencyKey.trim(),
          cleanAthleteId,
          () => this.commitPlanning({
            athleteId: cleanAthleteId,
            plannedWorkouts,
            clientVersion,
            clientFingerprint,
            mutatedBy
          }),
          86400000,
          payloadToHash
        );
        return {
          ...idempRes.result,
          replayed: idempRes.replayed
        };
      } catch (idempErr: any) {
        if (idempErr?.message?.includes('IDEMPOTENCY_PAYLOAD_MISMATCH')) {
          return {
            success: false,
            conflict: true,
            error: idempErr.message
          };
        }
        return {
          success: false,
          error: idempErr?.message || 'Erreur d\'idempotence'
        };
      }
    }

    // Verrou logique par athlète pour sérialiser les écritures concurrentes
    if (this.commitLocks.get(cleanAthleteId)) {
      return {
        success: false,
        conflict: true,
        error: 'CONCURRENT_COMMIT_IN_PROGRESS: Une mutation du planning est déjà en cours d\'application pour cet athlète.'
      };
    }

    this.commitLocks.set(cleanAthleteId, true);

    try {
      const currentPlan = this.getAuthoritativePlan(cleanAthleteId);
      const newFingerprint = PlanningPersistenceService.calculateFingerprint(plannedWorkouts);

      // Contrôle de concurrence optimiste si le client a fourni une version ou empreinte attendue
      if (currentPlan && currentPlan.version > 0) {
        const hasVersionMismatch = clientVersion !== undefined && clientVersion !== currentPlan.version;
        const hasFingerprintMismatch = clientFingerprint !== undefined && clientFingerprint !== currentPlan.planFingerprint;

        if (hasVersionMismatch || hasFingerprintMismatch) {
          // Enregistrer le conflit dans l'audit trail
          store.appendAudit({
            id: `audit-conflict-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
            athleteId: cleanAthleteId,
            timestamp: new Date().toISOString(),
            eventType: 'CONCURRENCY_CONFLICT',
            resourceType: 'planning',
            action: 'COMMIT_PLAN',
            status: 'WARNING',
            details: {
              clientFingerprint,
              serverFingerprint: currentPlan.planFingerprint,
              clientVersion,
              serverVersion: currentPlan.version
            },
            errorMessage: 'Conflit de version : le planning a été modifié sur un autre appareil.'
          });

          return {
            success: false,
            conflict: true,
            currentPlan,
            error: `CONCURRENCY_CONFLICT: Le planning serveur a été modifié (version ${currentPlan.version}, empreinte ${currentPlan.planFingerprint}). Votre version locale (version ${clientVersion ?? '?'}, empreinte ${clientFingerprint ?? '?'}) est obsolète.`
          };
        }
      }

      const nextVersion = (currentPlan?.version || 0) + 1;
      const now = new Date().toISOString();

      const newVersionedState: PlanningVersionedState & { workouts: PlannedWorkout[] } = {
        athleteId: cleanAthleteId,
        version: nextVersion,
        planFingerprint: newFingerprint,
        updatedAt: now,
        workoutsCount: plannedWorkouts.length,
        lastMutatedBy: mutatedBy || 'ATHLETE_SYNC',
        workouts: plannedWorkouts
      };

      // Écriture atomique dans le store durable
      store.set('authoritative_planning', cleanAthleteId, newVersionedState);

      // Enregistrement d'audit immuable
      store.appendAudit({
        id: `audit-plan-commit-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
        athleteId: cleanAthleteId,
        timestamp: now,
        eventType: 'PLAN_VERSION_MUTATED',
        resourceType: 'planning',
        action: 'COMMIT_PLAN_VERSION',
        status: 'SUCCESS',
        details: {
          version: nextVersion,
          fingerprint: newFingerprint,
          workoutsCount: plannedWorkouts.length,
          mutatedBy: mutatedBy || 'ATHLETE_SYNC'
        }
      });

      return {
        success: true,
        newPlan: newVersionedState
      };
    } finally {
      this.commitLocks.delete(cleanAthleteId);
    }
  }

  /**
   * Réconciliation déterministe entre l'état local et l'état serveur.
   */
  reconcile(athleteId: string, localWorkouts: PlannedWorkout[], localFingerprint?: string): {
    status: 'IN_SYNC' | 'SERVER_INITIALIZED' | 'SERVER_AHEAD' | 'LOCAL_AHEAD' | 'CONFLICT';
    authoritativeWorkouts?: PlannedWorkout[];
    version?: number;
    fingerprint?: string;
  } {
    const cleanAthleteId = athleteId ? athleteId.trim() : '';
    const serverPlan = this.getAuthoritativePlan(cleanAthleteId) as (PlanningVersionedState & { workouts?: PlannedWorkout[] }) | null;
    const computedLocalFp = localFingerprint || PlanningPersistenceService.calculateFingerprint(localWorkouts);

    if (!serverPlan) {
      // Le serveur n'a pas encore de planning pour cet athlète : initialisation à partir du local
      this.commitPlanning({
        athleteId: cleanAthleteId,
        plannedWorkouts: localWorkouts,
        mutatedBy: 'INITIAL_IMPORT'
      });
      const initialized = this.getAuthoritativePlan(cleanAthleteId);
      return {
        status: 'SERVER_INITIALIZED',
        authoritativeWorkouts: localWorkouts,
        version: initialized?.version || 1,
        fingerprint: computedLocalFp
      };
    }

    if (serverPlan.planFingerprint === computedLocalFp) {
      return {
        status: 'IN_SYNC',
        authoritativeWorkouts: serverPlan.workouts || localWorkouts,
        version: serverPlan.version,
        fingerprint: serverPlan.planFingerprint
      };
    }

    // Empreintes divergentes : le serveur est l'autorité centrale
    return {
      status: 'SERVER_AHEAD',
      authoritativeWorkouts: serverPlan.workouts || [],
      version: serverPlan.version,
      fingerprint: serverPlan.planFingerprint
    };
  }
}

export const planningPersistenceService = PlanningPersistenceService.getInstance();
