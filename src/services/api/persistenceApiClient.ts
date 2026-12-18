import { PlannedWorkout } from '../../domain/models';
import { PlanningVersionedState, AuditLogEntry } from '../../domain/persistenceTypes';

class PersistenceApiClient {
  private static instance: PersistenceApiClient;
  private sessionToken: string | null = null;

  private constructor() {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        this.sessionToken = window.localStorage.getItem('plana_auth_session_token');
      } catch {
        // ignore
      }
    }
  }

  static getInstance(): PersistenceApiClient {
    if (!PersistenceApiClient.instance) {
      PersistenceApiClient.instance = new PersistenceApiClient();
    }
    return PersistenceApiClient.instance;
  }

  getSessionToken(): string | null {
    return this.sessionToken;
  }

  setSessionToken(token: string | null): void {
    this.sessionToken = token;
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        if (token) {
          window.localStorage.setItem('plana_auth_session_token', token);
        } else {
          window.localStorage.removeItem('plana_auth_session_token');
        }
      } catch {
        // ignore
      }
    }
  }

  getAthleteKey(athleteId: string): string | null {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        return window.localStorage.getItem(`plana_athlete_key_${athleteId}`);
      } catch {
        return null;
      }
    }
    return null;
  }

  setAthleteKey(athleteId: string, key: string | null): void {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        if (key) {
          window.localStorage.setItem(`plana_athlete_key_${athleteId}`, key);
        } else {
          window.localStorage.removeItem(`plana_athlete_key_${athleteId}`);
        }
      } catch {
        // ignore
      }
    }
  }

  private getAuthHeaders(athleteId?: string): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json'
    };
    if (this.sessionToken) {
      headers['Authorization'] = `Bearer ${this.sessionToken}`;
      headers['x-session-token'] = this.sessionToken;
    }
    if (athleteId) {
      headers['x-athlete-id'] = athleteId;
    }
    return headers;
  }

  /**
   * S'assure qu'un jeton cryptographique valide existe pour l'athlète
   */
  async ensureSession(athleteId: string): Promise<string | null> {
    if (!athleteId) return null;

    // Si on a déjà un jeton, vérifier sa validité
    if (this.sessionToken) {
      try {
        const verifyRes = await fetch('/api/auth/verify', {
          headers: this.getAuthHeaders(athleteId)
        });
        if (verifyRes.ok) {
          const data = await verifyRes.json();
          if (data.athleteId === athleteId) {
            return this.sessionToken;
          }
        }
      } catch {
        // En cas d'erreur réseau, conserver le jeton existant
        return this.sessionToken;
      }
    }

    // Demander un nouveau jeton cryptographique
    try {
      const storedKey = this.getAthleteKey(athleteId);
      const res = await fetch('/api/auth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ athleteId, athleteKey: storedKey || undefined })
      });
      if (res.ok) {
        const data = await res.json();
        if (data.athleteKey) {
          this.setAthleteKey(athleteId, data.athleteKey);
        }
        if (data.token) {
          this.setSessionToken(data.token);
          return data.token;
        }
      }
    } catch (e) {
      console.warn('[PersistenceApiClient] Impossible de joindre le serveur pour le jeton:', e);
    }
    return null;
  }

  /**
   * Récupère le plan d'entraînement qui fait autorité côté serveur
   */
  async fetchAuthoritativePlan(athleteId: string): Promise<PlanningVersionedState | null> {
    try {
      await this.ensureSession(athleteId);
      const res = await fetch('/api/planning/authoritative', {
        headers: this.getAuthHeaders(athleteId)
      });
      if (res.ok) {
        const data = await res.json();
        return data.plan || null;
      }
    } catch (e) {
      console.warn('[PersistenceApiClient] Erreur récupération plan serveur:', e);
    }
    return null;
  }

  /**
   * Committe un état de planning avec contrôle de concurrence optimiste
   */
  async commitPlan(params: {
    athleteId: string;
    plannedWorkouts: PlannedWorkout[];
    clientVersion?: number;
    clientFingerprint?: string;
    mutatedBy?: string;
  }): Promise<{
    success: boolean;
    conflict?: boolean;
    newPlan?: PlanningVersionedState;
    currentPlan?: PlanningVersionedState;
    error?: string;
  }> {
    try {
      await this.ensureSession(params.athleteId);
      const res = await fetch('/api/planning/commit', {
        method: 'POST',
        headers: this.getAuthHeaders(params.athleteId),
        body: JSON.stringify(params)
      });
      const data = await res.json();
      return data;
    } catch (err: any) {
      return {
        success: false,
        error: `Réseau indisponible: ${err?.message || 'Échec requête'}`
      };
    }
  }

  /**
   * Récupère les traces d'audit persistantes pour l'athlète
   */
  async fetchAuditTrail(athleteId: string, limit = 50): Promise<AuditLogEntry[]> {
    try {
      await this.ensureSession(athleteId);
      const res = await fetch(`/api/audit/trail?limit=${limit}`, {
        headers: this.getAuthHeaders(athleteId)
      });
      if (res.ok) {
        const data = await res.json();
        return data.auditTrail || [];
      }
    } catch (e) {
      console.warn('[PersistenceApiClient] Erreur chargement audit trail:', e);
    }
    return [];
  }

  /**
   * Diagnostic de persistance du serveur
   */
  async fetchPersistenceStatus(): Promise<{
    isNodeRuntime: boolean;
    hasDiskPersistence: boolean;
    namespacesCount: number;
    namespaces: Record<string, number>;
  } | null> {
    try {
      const res = await fetch('/api/system/persistence-status');
      if (res.ok) {
        const data = await res.json();
        return data.diagnostics || null;
      }
    } catch {
      // ignore
    }
    return null;
  }
}

export const persistenceApiClient = PersistenceApiClient.getInstance();
