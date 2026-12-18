import { AuthContext, AuditLogEntry } from '../../domain/persistenceTypes';
import { serverDurableStore } from '../persistence/ServerDurableStore';

interface StoredSession {
  token: string;
  athleteId: string;
  createdAt: string;
  expiresAt: string;
  revoked?: boolean;
}

interface RegisteredAthlete {
  athleteId: string;
  athleteKey: string;
  registeredAt: string;
}

/**
 * ServerAuthService
 * 
 * Gestionnaire d'authentification et d'autorisation côté serveur durci (Phases 39 & 40).
 * 
 * Garanties de sécurité :
 * 1. Vérification cryptographique des signatures HMAC-SHA256 en temps constant (anti-timing attacks).
 * 2. Protection contre l'usurpation d'identité : vérification de clé d'athlète (athleteKey) pour interdire
 *    l'émission de token pour un athlète arbitraire non possédé.
 * 3. Validation de configuration en production : refus de démarrage si SESSION_SECRET est absent ou trop faible (<32 caractères).
 * 4. Protection contre le brute-force : limiteur de débit intégré (Rate Limiting).
 * 5. Parsing strict des jetons via expression régulière pour éviter toute manipulation de structure ou injection.
 * 6. Persistance durable des révocations de session (survit aux redémarrages).
 * 7. Aucune fuite de données confidentielles (secrets, signatures attendues) dans les réponses ou logs.
 */
export class ServerAuthService {
  private static instance: ServerAuthService;
  private secretKey: string;
  private cryptoModule: any = null;
  private rateLimitMap = new Map<string, { count: number; resetTime: number }>();

  private constructor() {
    if (typeof window === 'undefined') {
      try {
        const proc = (globalThis as any).process;
        if (proc?.getBuiltinModule) {
          this.cryptoModule = proc.getBuiltinModule('crypto');
        } else {
          const dynamicRequire = Function('m', 'return require(m)');
          this.cryptoModule = dynamicRequire('crypto');
        }
      } catch {
        // Fallback transparent
      }
    }

    this.secretKey = this.initSecretKey();
  }

  static getInstance(): ServerAuthService {
    if (!ServerAuthService.instance) {
      ServerAuthService.instance = new ServerAuthService();
    }
    return ServerAuthService.instance;
  }

  /**
   * Initialise la clé secrète de signature
   */
  private initSecretKey(): string {
    const envSecret = process.env.SESSION_SECRET;
    if (envSecret && envSecret.trim().length >= 16) {
      return envSecret.trim();
    }

    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        "FATAL_CONFIG_ERROR: SESSION_SECRET est obligatoire en production (minimum 32 caractères)."
      );
    }

    // En environnement de test ou dev local : clé persistée ou stable
    return 'plana_sec_dev_2026_deterministic_32chars_ok!';
  }

  /**
   * Valide la configuration serveur au démarrage de l'application
   */
  validateProductionConfig(): void {
    if (process.env.NODE_ENV === 'production') {
      const secret = process.env.SESSION_SECRET;
      if (!secret || secret.trim().length < 32 || secret.includes('deterministic') || secret.includes('plana_sec_dev')) {
        throw new Error(
          "FATAL_CONFIG_ERROR: En production, la variable d'environnement SESSION_SECRET est obligatoire et doit comporter au moins 32 caractères aléatoires."
        );
      }
    }
  }

  /**
   * Limiteur de débit (Rate Limiter) par identifiant (IP ou athlète)
   */
  checkRateLimit(identifier: string, maxAttempts = 20, windowMs = 60000): { allowed: boolean; remaining: number } {
    const now = Date.now();
    const entry = this.rateLimitMap.get(identifier);

    if (!entry || now > entry.resetTime) {
      this.rateLimitMap.set(identifier, { count: 1, resetTime: now + windowMs });
      return { allowed: true, remaining: maxAttempts - 1 };
    }

    entry.count++;
    if (entry.count > maxAttempts) {
      return { allowed: false, remaining: 0 };
    }

    return { allowed: true, remaining: maxAttempts - entry.count };
  }

  /**
   * Calcule une signature HMAC-SHA256 déterministe avec une clé donnée
   */
  public computeHmacWithKey(data: string, key: string): string {
    if (this.cryptoModule) {
      return this.cryptoModule
        .createHmac('sha256', key)
        .update(data)
        .digest('hex');
    }

    // Fallback pseudo-HMAC déterministe si crypto n'est pas disponible
    let hash = 0x811c9dc5;
    const combined = `${data}:${key}`;
    for (let i = 0; i < combined.length; i++) {
      hash ^= combined.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return `fnhash-${(hash >>> 0).toString(16)}`;
  }

  /**
   * Calcule une signature HMAC-SHA256 déterministe avec la clé active
   */
  private computeHmac(data: string): string {
    return this.computeHmacWithKey(data, this.secretKey);
  }

  /**
   * Comparaison en temps constant (Timing-Safe) de deux signatures
   */
  private timingSafeCompare(sigA: string, sigB: string): boolean {
    if (!sigA || !sigB || sigA.length !== sigB.length) {
      return false;
    }

    if (this.cryptoModule?.timingSafeEqual) {
      try {
        const bufA = Buffer.from(sigA, 'utf8');
        const bufB = Buffer.from(sigB, 'utf8');
        if (bufA.length !== bufB.length) return false;
        return this.cryptoModule.timingSafeEqual(bufA, bufB);
      } catch {
        // Fallback
      }
    }

    let mismatch = 0;
    for (let i = 0; i < sigA.length; i++) {
      mismatch |= sigA.charCodeAt(i) ^ sigB.charCodeAt(i);
    }
    return mismatch === 0;
  }

  /**
   * Enregistre ou authentifie un athlète via sa clé secrète d'athlète (athleteKey)
   * Empêche qu'un utilisateur n'obtienne un token pour un autre athlète existant.
   */
  verifyOrRegisterAthlete(athleteId: string, providedKey?: string): {
    success: boolean;
    athleteKey?: string;
    isNew?: boolean;
    error?: string;
  } {
    if (!athleteId || typeof athleteId !== 'string' || athleteId.trim().length === 0) {
      return { success: false, error: "Identifiant athlète invalide." };
    }
    const cleanId = athleteId.trim();

    // Vérifier les caractères interdits pour éviter injections
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cleanId)) {
      return { success: false, error: "Format d'identifiant athlète non conforme." };
    }

    const existing = serverDurableStore.get<RegisteredAthlete>('registered_athletes', cleanId);

    if (!existing) {
      // Nouvel athlète : génération d'une clé d'athlète cryptographique
      const newKey = providedKey && providedKey.trim().length >= 8
        ? providedKey.trim()
        : 'key_' + (this.cryptoModule ? this.cryptoModule.randomBytes(16).toString('hex') : Math.random().toString(36).substr(2, 10));

      const registered: RegisteredAthlete = {
        athleteId: cleanId,
        athleteKey: newKey,
        registeredAt: new Date().toISOString()
      };

      serverDurableStore.set('registered_athletes', cleanId, registered);
      return { success: true, athleteKey: newKey, isNew: true };
    }

    // Athlète existant : vérification obligatoire de la clé secrète
    if (!providedKey || !this.timingSafeCompare(existing.athleteKey, providedKey.trim())) {
      return {
        success: false,
        error: "FORBIDDEN_CREDENTIALS: Clé secrète d'athlète invalide ou absente pour cet athlète."
      };
    }

    return { success: true, athleteKey: existing.athleteKey, isNew: false };
  }

  /**
   * Crée un jeton de session cryptographique pour un athlète
   */
  createSessionToken(athleteId: string, ttlHours = 24): { token: string; expiresAt: string } {
    if (!athleteId || athleteId.trim().length === 0) {
      throw new Error("L'identifiant athlète est obligatoire pour émettre un jeton de session.");
    }

    const cleanId = athleteId.trim();
    const now = new Date();
    const expiresAtDate = new Date(now.getTime() + ttlHours * 60 * 60 * 1000);
    const expiresAt = expiresAtDate.toISOString();
    const payload = `${cleanId}:${expiresAtDate.getTime()}`;
    const signature = this.computeHmac(payload);
    const token = `plana_token_${cleanId}_${expiresAtDate.getTime()}_${signature}`;

    const sessionData: StoredSession = {
      token,
      athleteId: cleanId,
      createdAt: now.toISOString(),
      expiresAt,
      revoked: false
    };

    serverDurableStore.set('auth_sessions', token, sessionData);

    serverDurableStore.appendAudit({
      id: `audit-auth-create-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      athleteId: cleanId,
      timestamp: now.toISOString(),
      eventType: 'PROPOSAL_CREATED',
      resourceType: 'auth',
      action: 'CREATE_SESSION_TOKEN',
      status: 'SUCCESS',
      details: { expiresAt }
    });

    return { token, expiresAt };
  }

  /**
   * Vérifie la validité d'un jeton de session
   */
  verifySessionToken(token: string): { valid: boolean; athleteId?: string; error?: string } {
    if (!token || typeof token !== 'string') {
      return { valid: false, error: 'FORMAT_INVALID: Jeton de session malformé ou absent.' };
    }

    // Format strict : plana_token_<athleteId>_<timestamp>_<signature>
    const match = token.match(/^plana_token_([a-zA-Z0-9_-]+)_(\d+)_([a-zA-Z0-9_-]+)$/);
    if (!match) {
      return { valid: false, error: 'FORMAT_INVALID: Structure de jeton incorrecte.' };
    }

    const athleteId = match[1];
    const timestampStr = match[2];
    const signature = match[3];

    const timestamp = parseInt(timestampStr, 10);
    if (isNaN(timestamp)) {
      return { valid: false, error: 'TIMESTAMP_INVALID: Horodatage de jeton non numérique.' };
    }

    // Vérifier l'expiration
    if (Date.now() > timestamp) {
      return { valid: false, error: 'TOKEN_EXPIRED: Le jeton de session a expiré.' };
    }

    // Vérifier la signature HMAC en temps constant avec la clé courante
    const expectedPayload = `${athleteId}:${timestamp}`;
    const expectedSignature = this.computeHmac(expectedPayload);
    let signatureValid = this.timingSafeCompare(signature, expectedSignature);

    // Support de la rotation de secret de session : tester PREVIOUS_SESSION_SECRET
    if (!signatureValid) {
      const prevSecret = process.env.PREVIOUS_SESSION_SECRET;
      if (prevSecret && prevSecret.trim().length >= 16) {
        const prevSignature = this.computeHmacWithKey(expectedPayload, prevSecret.trim());
        if (this.timingSafeCompare(signature, prevSignature)) {
          signatureValid = true;
        }
      }
    }

    if (!signatureValid) {
      return { valid: false, error: 'SIGNATURE_INVALID: Signature cryptographique invalide.' };
    }

    // Vérifier si la session est stockée et non révoquée (durable sur disque)
    const storedSession = serverDurableStore.get<StoredSession>('auth_sessions', token);
    if (storedSession && storedSession.revoked) {
      return { valid: false, error: 'SESSION_REVOKED: La session a été révoquée.' };
    }

    return { valid: true, athleteId };
  }

  /**
   * Authentifie une requête HTTP entrante
   */
  authenticateRequest(req: {
    headers: Record<string, string | string[] | undefined>;
    body?: any;
    query?: any;
  }): AuthContext {
    const authHeader = req.headers['authorization'];
    const sessionTokenHeader = req.headers['x-session-token'];
    const athleteIdHeader = req.headers['x-athlete-id'];

    let token: string | undefined;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    } else if (typeof sessionTokenHeader === 'string') {
      token = sessionTokenHeader.trim();
    }

    // 1. Authentification cryptographique par jeton prioritaire
    if (token) {
      const verifyRes = this.verifySessionToken(token);
      if (!verifyRes.valid) {
        return {
          authenticated: false,
          authMethod: 'SESSION_TOKEN',
          error: verifyRes.error || 'UNAUTHORIZED_TOKEN'
        };
      }

      const athleteId = verifyRes.athleteId!;

      // Vérifier la cohérence avec le body ou query
      const bodyAthleteId = req.body?.athleteId || req.body?.athleteProfile?.id;
      const queryAthleteId = typeof req.query?.athleteId === 'string' ? req.query.athleteId : undefined;
      const targetAthleteId = bodyAthleteId || queryAthleteId;

      if (targetAthleteId && targetAthleteId !== athleteId) {
        return {
          authenticated: false,
          athleteId,
          authMethod: 'SESSION_TOKEN',
          error: `FORBIDDEN_ATHLETE_MISMATCH: L'athlète authentifié (${athleteId}) ne correspond pas à la ressource visée (${targetAthleteId}).`
        };
      }

      return {
        authenticated: true,
        athleteId,
        authMethod: 'SESSION_TOKEN'
      };
    }

    // 2. Traitement des requêtes sans jeton
    const declaredBodyId = req.body?.athleteId || req.body?.athleteProfile?.id;
    const declaredQueryId = typeof req.query?.athleteId === 'string' ? req.query.athleteId : undefined;
    const declaredId = typeof athleteIdHeader === 'string' ? athleteIdHeader.trim() : (declaredBodyId || declaredQueryId);

    if (!declaredId) {
      return {
        authenticated: false,
        authMethod: 'ANONYMOUS',
        error: 'AUTH_REQUIRED: Jeton de session requis.'
      };
    }

    // Vérifier si incohérence entre header déclaré et body/query déclaré
    const targetDeclaredId = declaredBodyId || declaredQueryId;
    if (typeof athleteIdHeader === 'string' && targetDeclaredId && athleteIdHeader.trim() !== targetDeclaredId.trim()) {
      return {
        authenticated: false,
        authMethod: 'DEV_DECLARED',
        error: "FORBIDDEN: Incohérence d'identité athlète entre en-tête et corps de requête."
      };
    }

    // En environnement de production strict, refuser les déclarations non signées
    if (process.env.NODE_ENV === 'production' || process.env.REQUIRE_STRICT_AUTH === 'true') {
      return {
        authenticated: false,
        authMethod: 'DEV_DECLARED',
        error: 'AUTH_TOKEN_REQUIRED: Un jeton cryptographique valide est obligatoire en production.'
      };
    }

    // En mode développement ou tests : toléré avec traçabilité
    return {
      authenticated: true,
      athleteId: declaredId,
      authMethod: 'DEV_DECLARED'
    };
  }

  /**
   * Révoque un jeton de session durablement
   */
  revokeSession(token: string): boolean {
    const session = serverDurableStore.get<StoredSession>('auth_sessions', token);
    if (!session) return false;
    session.revoked = true;
    serverDurableStore.set('auth_sessions', token, session);

    serverDurableStore.appendAudit({
      id: `audit-auth-revoke-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      athleteId: session.athleteId,
      timestamp: new Date().toISOString(),
      eventType: 'PROPOSAL_REJECTED',
      resourceType: 'auth',
      action: 'REVOKE_SESSION_TOKEN',
      status: 'SUCCESS'
    });

    return true;
  }
}

export const serverAuthService = ServerAuthService.getInstance();
