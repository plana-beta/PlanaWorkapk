/**
 * Types pour la persistance durable, l'audit trail et la sécurité (Phase 39)
 */
import { PlannedWorkout } from './models';

export type AuthMethod = 'SESSION_TOKEN' | 'DEV_DECLARED' | 'ANONYMOUS';

export interface AuthContext {
  authenticated: boolean;
  athleteId?: string;
  authMethod: AuthMethod;
  tokenExpiresAt?: string;
  error?: string;
}

export type AuditEventType =
  | 'PROPOSAL_CREATED'
  | 'PROPOSAL_ACCEPTED'
  | 'PROPOSAL_REJECTED'
  | 'PROPOSAL_EXPIRED'
  | 'PROPOSAL_EXECUTED'
  | 'EXECUTION_FAILED'
  | 'CONCURRENCY_CONFLICT'
  | 'PLAN_VERSION_MUTATED'
  | 'AUTH_DENIED'
  | 'DATA_RECOVERY'
  | 'BACKUP_CREATED'
  | 'BACKUP_RESTORED'
  | 'SCHEMA_MIGRATION'
  | 'IDEMPOTENCY_REPLAY'
  | 'SYSTEM_LOCK_ACQUIRED'
  | 'SYSTEM_LOCK_RELEASED'
  | 'STALE_VERSION_REJECTED';

export interface AuditLogEntry {
  id: string;
  athleteId: string;
  timestamp: string;               // ISO
  eventType: AuditEventType;
  resourceType: 'proposal' | 'planning' | 'auth' | 'system';
  resourceId?: string;
  action: string;
  status: 'SUCCESS' | 'FAILURE' | 'WARNING';
  details?: Record<string, unknown>;
  previousState?: unknown;
  newState?: unknown;
  errorMessage?: string;
  clientIp?: string;
  userAgent?: string;
}

export interface PlanningVersionedState {
  athleteId: string;
  version: number;
  planFingerprint: string;
  updatedAt: string;               // ISO
  workoutsCount: number;
  lastMutatedBy?: string;
  workouts?: PlannedWorkout[];
}
