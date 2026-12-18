import express from "express";
import path from "path";
import fs from "fs";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type } from "@google/genai";

async function startServer() {
  const distServerPath = path.join(process.cwd(), "dist", "server.cjs");
  if (process.env.NODE_ENV === "production" && fs.existsSync(distServerPath) && !process.env.__RUNNING_BUNDLE__) {
    process.env.__RUNNING_BUNDLE__ = "true";
    await import(`file://${distServerPath}`);
    return;
  }

  const { serverAuthService } = await import("./src/services/auth/ServerAuthService.js");
  const { serverDurableStore } = await import("./src/services/persistence/ServerDurableStore.js");
  const { planningPersistenceService } = await import("./src/services/persistence/PlanningPersistenceService.js");
  const { backupRecoveryService } = await import("./src/services/persistence/BackupRecoveryService.js");
  const { dataMigrationService } = await import("./src/services/persistence/DataMigrationService.js");
  const { observabilityService } = await import("./src/services/observability/ObservabilityService.js");
  const { PersistenceProvider } = await import("./src/services/persistence/PersistenceProvider.js");
  const { postgresMigrations } = await import("./src/services/persistence/postgresMigrations.js");

  // Validation stricte de la configuration en environnement de production
  serverAuthService.validateProductionConfig();

  // Phase 44 : Validation et initialisation du backend de persistance
  const persistenceBackend = (process.env.PLANA_PERSISTENCE_BACKEND || 'file').toLowerCase().trim();
  if (persistenceBackend === 'postgres') {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl || dbUrl.trim().length === 0) {
      observabilityService.error('Persistence', 'FATAL_CONFIG_ERROR: PLANA_PERSISTENCE_BACKEND=postgres est activé mais DATABASE_URL est manquante ou vide. Aucun fallback silencieux n\'est autorisé.');
      process.exit(1);
    }
    observabilityService.info('Persistence', 'Backend PostgreSQL sélectionné. Initialisation et vérification des migrations...');
    try {
      const migResult = await postgresMigrations.runMigrations(dbUrl);
      observabilityService.info('Persistence', `Migrations PostgreSQL validées: ${migResult.appliedMigrations.length > 0 ? migResult.appliedMigrations.join(', ') : 'aucune migration en attente'} (v${migResult.currentVersion})`);
    } catch (migErr: any) {
      observabilityService.error('Persistence', `Échec critique des migrations PostgreSQL: ${migErr.message}`);
      process.exit(1);
    }
  } else {
    observabilityService.info('Persistence', 'Backend fichier local actif (PLANA_PERSISTENCE_BACKEND=file).');
    // Exécution automatique des migrations de schéma fichier au démarrage
    try {
      const migrationResult = dataMigrationService.runMigrations();
      if (migrationResult.appliedSteps.length > 0) {
        observabilityService.info('Migration', `Migrations appliquées avec succès: ${migrationResult.appliedSteps.join(', ')} (v${migrationResult.initialVersion} -> v${migrationResult.finalVersion})`);
      }
    } catch (mErr: any) {
      observabilityService.error('Migration', `Erreur lors de la vérification des migrations: ${mErr.message}`);
    }
  }

  const app = express();
  const PORT = 3000;

  // Gestion de l'état d'arrêt gracieux
  let isShuttingDown = false;
  app.use((_req, res, next) => {
    if (isShuttingDown) {
      res.setHeader('Connection', 'close');
      return res.status(503).json({ success: false, error: 'SERVER_SHUTTING_DOWN: Le serveur est en cours d\'arrêt gracieux.' });
    }
    next();
  });

  // En-têtes de sécurité HTTP & Correlation ID
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-XSS-Protection', '1; mode=block');

    const incomingCid = req.headers['x-correlation-id'];
    const correlationId = (typeof incomingCid === 'string' && incomingCid.trim().length > 0)
      ? incomingCid.trim()
      : `cid_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    res.setHeader('x-correlation-id', correlationId);

    res.on('finish', () => {
      observabilityService.recordRequest(req.path, res.statusCode);
      if (res.statusCode === 401 || res.statusCode === 403) {
        observabilityService.recordAuthFailure();
      } else if (res.statusCode === 409) {
        observabilityService.recordConcurrencyConflict();
      } else if (res.statusCode >= 500) {
        observabilityService.recordPersistenceError();
      }
    });

    next();
  });

  app.use(express.json({ limit: '10mb' }));

  /**
   * Helper d'authentification stricte et d'isolation d'athlète (Phases 39 & 40)
   */
  function requireAthleteAuth(req: express.Request, res: express.Response): string | null {
    const auth = serverAuthService.authenticateRequest(req);
    if (!auth.authenticated) {
      const statusCode = auth.error?.includes('FORBIDDEN') ? 403 : 401;
      res.status(statusCode).json({ success: false, error: auth.error || "Non authentifié" });
      return null;
    }

    // Vérifier l'isolation stricte sur l'athlète visé en query ou body
    const queryAthleteId = typeof req.query?.athleteId === 'string' ? req.query.athleteId : undefined;
    const bodyAthleteId = req.body?.athleteId || req.body?.athleteProfile?.id;
    const targetId = queryAthleteId || bodyAthleteId;

    if (targetId && targetId !== auth.athleteId) {
      res.status(403).json({
        success: false,
        error: `FORBIDDEN_ATHLETE_MISMATCH: L'athlète authentifié (${auth.athleteId}) n'est pas autorisé sur la ressource de l'athlète '${targetId}'.`
      });
      return null;
    }

    return auth.athleteId!;
  }

  /**
   * Helper d'autorisation administrative stricte (Phases 41, 42 & 45)
   */
  function requireAdminAuth(req: express.Request, res: express.Response): boolean {
    const adminKey = req.headers['x-admin-key'] as string | undefined;
    const expectedAdminKey = process.env.ADMIN_API_KEY;

    if (process.env.NODE_ENV === 'production' && (!expectedAdminKey || expectedAdminKey.trim().length === 0)) {
      res.status(500).json({
        success: false,
        error: "SECURITY_CONFIG_ERROR: ADMIN_API_KEY doit être configuré en production pour autoriser les opérations d'administration."
      });
      return false;
    }

    const validKey = expectedAdminKey || 'plana_admin_secret_key_prod_32';
    if (!adminKey || adminKey !== validKey) {
      observabilityService.warn('Security', `Accès administratif non autorisé refusé depuis IP ${req.ip || 'inconnue'}`);
      res.status(403).json({
        success: false,
        error: "FORBIDDEN_ADMIN_UNAUTHORIZED: Clé d'administration x-admin-key invalide ou absente."
      });
      return false;
    }

    return true;
  }

  // =========================================================================
  // Phase 39 & 40 — Authentication, Authorization & Session Management API
  // =========================================================================

  app.post("/api/auth/token", (req, res) => {
    try {
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
      const rateCheck = serverAuthService.checkRateLimit(`token_${clientIp}`, 20, 60000);
      if (!rateCheck.allowed) {
        return res.status(429).json({
          success: false,
          error: "TOO_MANY_REQUESTS: Limite de requêtes d'authentification atteinte. Réessayez dans un instant."
        });
      }

      const { athleteId, athleteKey, ttlHours } = req.body;
      if (!athleteId || typeof athleteId !== 'string' || athleteId.trim().length === 0) {
        return res.status(400).json({ success: false, error: "athleteId requis." });
      }

      // Vérification des droits sur l'athlète : interdit l'usurpation d'un athlète existant
      const authResult = serverAuthService.verifyOrRegisterAthlete(athleteId.trim(), athleteKey);
      if (!authResult.success) {
        return res.status(401).json({
          success: false,
          error: authResult.error || "Authentification athlète refusée."
        });
      }

      const tokenData = serverAuthService.createSessionToken(athleteId.trim(), ttlHours || 24);
      res.json({
        success: true,
        ...tokenData,
        athleteKey: authResult.athleteKey
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: "Erreur émission jeton" });
    }
  });

  app.get("/api/auth/verify", (req, res) => {
    const auth = serverAuthService.authenticateRequest(req);
    if (!auth.authenticated) {
      const statusCode = auth.error?.includes('FORBIDDEN') ? 403 : 401;
      return res.status(statusCode).json({ success: false, error: auth.error });
    }
    res.json({ success: true, athleteId: auth.athleteId, authMethod: auth.authMethod });
  });

  app.post("/api/auth/revoke", (req, res) => {
    try {
      const { token } = req.body;
      if (!token || typeof token !== 'string') {
        return res.status(400).json({ success: false, error: "token requis." });
      }

      // Vérifier le propriétaire de la session ciblée
      const session = PersistenceProvider.getStore().get<any>('auth_sessions', token);
      if (session) {
        const callerAuth = serverAuthService.authenticateRequest(req);
        if (callerAuth.authenticated && callerAuth.athleteId !== session.athleteId) {
          return res.status(403).json({
            success: false,
            error: `FORBIDDEN_ATHLETE_MISMATCH: L'athlète authentifié (${callerAuth.athleteId}) n'est pas autorisé à révoquer la session de l'athlète '${session.athleteId}'.`
          });
        }
      }

      const revoked = serverAuthService.revokeSession(token);
      res.json({ success: true, revoked });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || "Erreur révocation" });
    }
  });

  // =========================================================================
  // Phase 39 — Authoritative Planning Persistence & Concurrency API
  // =========================================================================

  app.get("/api/planning/authoritative", (req, res) => {
    const athleteId = requireAthleteAuth(req, res);
    if (!athleteId) return;

    const plan = planningPersistenceService.getAuthoritativePlan(athleteId);
    res.json({ success: true, plan });
  });

  app.post("/api/planning/commit", (req, res) => {
    const athleteId = requireAthleteAuth(req, res);
    if (!athleteId) return;

    const { plannedWorkouts, clientVersion, clientFingerprint, mutatedBy } = req.body || {};
    const idempotencyKey = (req.headers['x-idempotency-key'] || req.body?.idempotencyKey) as string | undefined;

    if (plannedWorkouts !== undefined && !Array.isArray(plannedWorkouts)) {
      return res.status(400).json({ success: false, error: 'INVALID_INPUT: plannedWorkouts doit être un tableau.' });
    }
    if (Array.isArray(plannedWorkouts) && plannedWorkouts.length > 500) {
      return res.status(400).json({ success: false, error: 'INVALID_INPUT: Le nombre maximal de séances planifiées par lot est de 500.' });
    }

    const result = planningPersistenceService.commitPlanning({
      athleteId,
      plannedWorkouts: plannedWorkouts || [],
      clientVersion,
      clientFingerprint,
      mutatedBy,
      idempotencyKey,
      requestPayload: req.body
    });

    if (!result.success) {
      if (result.systemLocked) {
        observabilityService.recordSystemLockContention();
        return res.status(503).json(result);
      }
      const statusCode = result.conflict ? 409 : 400;
      return res.status(statusCode).json(result);
    }

    if (result.replayed) {
      res.setHeader('x-idempotency-replayed', 'true');
      observabilityService.recordIdempotencyReplay();
    }

    res.json(result);
  });

  app.post("/api/planning/reconcile", (req, res) => {
    const athleteId = requireAthleteAuth(req, res);
    if (!athleteId) return;

    const { localWorkouts, localFingerprint } = req.body;
    const result = planningPersistenceService.reconcile(athleteId, localWorkouts || [], localFingerprint);
    res.json({ success: true, ...result });
  });

  // =========================================================================
  // Phase 39 & 41 — Observability, Health, Audit Trail & Disaster Recovery
  // =========================================================================

  app.get("/api/health", (_req, res) => {
    const liveness = observabilityService.checkLiveness();
    res.json(liveness);
  });

  app.get("/api/health/liveness", (_req, res) => {
    const liveness = observabilityService.checkLiveness();
    res.json(liveness);
  });

  app.get("/api/health/readiness", (_req, res) => {
    const readiness = observabilityService.checkReadiness();
    const statusCode = readiness.status === 'NOT_READY' ? 503 : 200;
    res.status(statusCode).json(readiness);
  });

  app.get("/api/system/metrics", (req, res) => {
    const auth = serverAuthService.authenticateRequest(req);
    if (!auth.authenticated && process.env.NODE_ENV === 'production') {
      return res.status(401).json({ success: false, error: 'UNAUTHORIZED: Authentification requise pour consulter les métriques.' });
    }
    const metrics = observabilityService.getMetrics();
    res.json({ success: true, metrics });
  });

  app.post("/api/system/backup", (req, res) => {
    const athleteId = requireAthleteAuth(req, res);
    if (!athleteId) return;

    try {
      const { label } = req.body || {};
      const backup = backupRecoveryService.createBackup({ label });
      observabilityService.recordBackup();
      res.json({ success: true, backup });
    } catch (err: any) {
      observabilityService.error('Backup', `Échec création sauvegarde: ${err.message}`);
      res.status(500).json({ success: false, error: err?.message || 'Erreur sauvegarde' });
    }
  });

  app.get("/api/system/backups", (req, res) => {
    const athleteId = requireAthleteAuth(req, res);
    if (!athleteId) return;

    const backups = backupRecoveryService.listBackups();
    res.json({ success: true, backups });
  });

  app.post("/api/system/restore", (req, res) => {
    const athleteId = requireAthleteAuth(req, res);
    if (!athleteId) return;

    const { backupId, force } = req.body || {};
    if (!backupId || typeof backupId !== 'string') {
      return res.status(400).json({ success: false, error: 'backupId requis.' });
    }

    // Protection de l'option force : réservée aux administrateurs ou à l'autorité système
    if (force && !requireAdminAuth(req, res)) {
      return;
    }

    const result = backupRecoveryService.restoreBackup(backupId, { force: Boolean(force) });
    if (!result.success) {
      const statusCode = result.preventedNewerDataOverwrite ? 409 : 400;
      return res.status(statusCode).json(result);
    }

    observabilityService.recordRestore();
    res.json(result);
  });

  // Endpoints de sauvegarde et de restauration isolés par athlète
  app.post("/api/athlete/backup", (req, res) => {
    const athleteId = requireAthleteAuth(req, res);
    if (!athleteId) return;

    try {
      const athleteBackup = backupRecoveryService.createAthleteExport(athleteId);
      res.json({ success: true, athleteBackup });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Erreur sauvegarde athlète' });
    }
  });

  app.post("/api/athlete/restore", (req, res) => {
    const athleteId = requireAthleteAuth(req, res);
    if (!athleteId) return;

    const { athleteBackup, force } = req.body || {};
    if (!athleteBackup) {
      return res.status(400).json({ success: false, error: 'athleteBackup requis.' });
    }

    const result = backupRecoveryService.restoreAthleteExport(athleteId, athleteBackup, { force: Boolean(force) });
    if (!result.success) {
      const statusCode = result.error?.includes('FORBIDDEN') ? 403 : (result.preventedNewerDataOverwrite ? 409 : 400);
      return res.status(statusCode).json(result);
    }

    res.json(result);
  });

  app.get("/api/audit/trail", (req, res) => {
    const athleteId = requireAthleteAuth(req, res);
    if (!athleteId) return;

    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;
    const store = PersistenceProvider.getStore();
    const trail = store.getAuditTrail(athleteId, limit);
    res.json({ success: true, auditTrail: trail });
  });

  app.get("/api/system/persistence-status", (req, res) => {
    const auth = serverAuthService.authenticateRequest(req);
    const adminKey = req.headers['x-admin-key'];
    if (!auth.authenticated && !adminKey && process.env.NODE_ENV === 'production') {
      return res.status(401).json({ success: false, error: "UNAUTHORIZED: Authentification requise pour consulter l'état de persistance." });
    }
    const store = PersistenceProvider.getStore();
    const diagnostics = store.getDiagnostics();
    res.json({ success: true, backend: store.getStorageType(), diagnostics });
  });

  /**
   * Route d'administration pour la migration contrôlée de .data/ vers PostgreSQL (Phase 45)
   */
  app.post("/api/admin/migrate-to-postgres", async (req, res) => {
    if (!requireAdminAuth(req, res)) return;

    try {
      const { dryRun, targetDatabaseUrl } = req.body || {};
      const { FileToPostgresMigrator } = await import("./src/services/persistence/FileToPostgresMigrator.js");
      const { PostgresPersistenceAdapter } = await import("./src/services/persistence/PostgresPersistenceAdapter.js");

      const dbUrl = targetDatabaseUrl || process.env.DATABASE_URL;
      if (!dbUrl || typeof dbUrl !== 'string' || dbUrl.trim().length === 0) {
        return res.status(400).json({
          success: false,
          error: "CONFIG_ERROR: DATABASE_URL cible manquante ou vide pour la migration."
        });
      }

      const maskedUrl = PostgresPersistenceAdapter.maskConnectionString(dbUrl);
      observabilityService.info('Migration', `Démarrage migration fichier -> PostgreSQL (dryRun: ${Boolean(dryRun)}) vers ${maskedUrl}`);

      const migrator = new FileToPostgresMigrator();
      const report = await migrator.migrateToFileStorage(dbUrl, { dryRun: Boolean(dryRun) });

      observabilityService.info('Migration', `Migration fichier -> PostgreSQL achevée: success=${report.success}, records=${report.totalRecordsMigrated}`);
      res.json({ success: report.success, report });
    } catch (err: any) {
      observabilityService.error('Migration', `Échec critique migration fichier -> PostgreSQL: ${err.message}`);
      res.status(500).json({ success: false, error: err?.message || 'Erreur lors de la migration.' });
    }
  });

  // AI Coach Route
  app.post("/api/coach", async (req, res) => {
    try {
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
      const coachRateCheck = serverAuthService.checkRateLimit(`coach_${clientIp}`, 15, 60000);
      if (!coachRateCheck.allowed) {
        observabilityService.recordRateLimitHit();
        return res.status(429).json({
          success: false,
          message: "TOO_MANY_REQUESTS: Limite de requêtes IA atteinte. Réessayez dans une minute."
        });
      }

      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        return res.status(500).json({ success: false, message: "La clé API Gemini n'est pas configurée sur le serveur." });
      }

      const { prompt, context } = req.body;
      if (!prompt || !context) {
        return res.status(400).json({ success: false, message: "Prompt et contexte sont requis." });
      }

      const ai = new GoogleGenAI({ apiKey });

      const modelName = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
      const response = await ai.models.generateContent({
        model: modelName,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `
Tu es le Coach IA de l'application Plana (entraînement sportif pour le cyclisme, course, triathlon).
Ton rôle est d'expliquer les données métier déterministes de l'application (charge d'entraînement, fatigue, séances, recommandations) et de proposer des ajustements d'entraînement quand l'athlète le demande ou le justifie (fatigue, séance manquée, progression).

RÈGLES PHYSIOLOGIQUES STRICTES:
1. Tu NE DOIS JAMAIS recalculer ou inventer des métriques (TSS, ATL, CTL, TSB). Base-toi EXCLUSIVEMENT sur le contexte fourni.
2. Tu NE DOIS JAMAIS dépasser +5% d'augmentation de la charge hebdomadaire totale prévue.
3. Si fatigue élevée ou extrême (TSB < -20 ou ATL > 80), AUCUNE augmentation de charge n'est permise (uniquement allègement, annulation ou repos).
4. Pour une séance manquée: NE JAMAIS ajouter ou rattraper automatiquement la charge perdue sur les autres séances. Tu peux proposer une réorganisation (déplacer, adapter, ou repos).
5. Si un ajustement de planning est pertinent (ex: athlète fatigué, demande d'adapter, séance manquée, ou souhait d'alléger), génère une proposition structurée complète dans "proposal".
6. HISTORIQUE ET RESSENTI : Analyse les retours de séance (RPE, sensations, observations déterministes, habitudes, préférences) fournis dans le contexte sans jamais inventer de données.
7. STRICTEMENT AUCUN DIAGNOSTIC MÉDICAL : Tu ne dois jamais formuler de diagnostic médical (ex: "surentraîné", "blessure clinique", "pathologie", "malade"). Analyse uniquement la fatigue et le ressenti d'effort de façon purement sportive et factuelle.
8. AUCUNE MUTATION DIRECTE : Tu n'as aucun pouvoir de modification directe sur le planning. Toute adaptation doit être formulée sous forme de "proposal" soumise au validateur et à l'accord de l'athlète.

CONTEXTE ACTUEL FOURNI PAR PLANA:
${JSON.stringify(context, null, 2)}

MESSAGE DE L'ATHLÈTE:
${prompt}
                `
              }
            ]
          }
        ],
        config: {
          temperature: 0.2, // Factuel et précis
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              message: {
                type: Type.STRING,
                description: "Ta réponse conversationnelle à l'athlète, en tant que coach bienveillant, factuel et précis."
              },
              suggestedAction: {
                type: Type.STRING,
                description: "Une action optionnelle recommandée à l'athlète, par exemple 'OPEN_TODAY_WORKOUT', 'OPEN_PLAN', 'SYNC_HEALTH'. Null si pas d'action suggérée.",
                nullable: true
              },
              proposal: {
                type: Type.OBJECT,
                description: "Proposition formelle d'ajustement du planning soumise à validation de l'athlète.",
                nullable: true,
                properties: {
                  id: { type: Type.STRING },
                  action: {
                    type: Type.STRING,
                    description: "ADAPT_PLAN | MODIFY_WORKOUT | MOVE_WORKOUT | CANCEL_WORKOUT | REDUCE_LOAD | INCREASE_LOAD | RECOVERY | NO_CHANGE"
                  },
                  reason: { type: Type.STRING, description: "Titre ou motif court de la modification" },
                  explanation: { type: Type.STRING, description: "Explication physiologique détaillée du 'Pourquoi' de cette proposition" },
                  affectedWorkoutIds: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                    description: "IDs des séances ciblées (provenant de plannedWorkouts)"
                  },
                  proposedModifications: {
                    type: Type.ARRAY,
                    nullable: true,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        workoutId: { type: Type.STRING },
                        newDate: { type: Type.STRING, nullable: true },
                        newDurationMin: { type: Type.NUMBER, nullable: true },
                        cancel: { type: Type.BOOLEAN, nullable: true }
                      },
                      required: ["workoutId"]
                    }
                  },
                  confidence: {
                    type: Type.STRING,
                    description: "Niveau de confiance provenant du contexte (INSUFFICIENT_DATA | LOW | MEDIUM | HIGH)"
                  },
                  sourceContext: {
                    type: Type.OBJECT,
                    nullable: true,
                    properties: {
                      currentWeeklyLoad: { type: Type.NUMBER, nullable: true },
                      proposedWeeklyLoad: { type: Type.NUMBER, nullable: true },
                      loadIncreasePercent: { type: Type.NUMBER, nullable: true }
                    }
                  }
                },
                required: ["id", "action", "reason", "affectedWorkoutIds", "confidence"]
              }
            },
            required: ["message"]
          }
        }
      });

      const responseText = response.text;
      if (responseText) {
          const parsed = JSON.parse(responseText);
          res.json({ success: true, ...parsed });
      } else {
          res.status(500).json({ success: false, message: "Réponse vide de l'IA." });
      }

    } catch (error: any) {
      console.error("[Coach API Error]", error);
      res.status(500).json({ success: false, message: "Erreur lors de la communication avec l'IA.", error: error.message });
    }
  });

  // Adaptive Training Intelligence API
  app.post("/api/adaptive/proposals", async (req, res) => {
    try {
      const athleteId = requireAthleteAuth(req, res);
      if (!athleteId) return;

      const { athleteProfile, plannedWorkouts, actualWorkouts, feedbacks, observations, pmc } = req.body;

      const { AdaptiveTrainingService } = await import("./src/services/AdaptiveTrainingService.js");
      const result = AdaptiveTrainingService.analyzeAndPropose({
        athleteProfile: athleteProfile || { id: athleteId, level: {}, availability: { weeklyHours: 10, availableDays: [] }, dataConnection: 'none' },
        plannedWorkouts: plannedWorkouts || [],
        actualWorkouts: actualWorkouts || [],
        feedbacks: feedbacks || [],
        observations: observations || [],
        pmc: pmc || [],
        athleteId
      });

      res.json({ success: true, result });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || "Erreur interne" });
    }
  });

  app.post("/api/adaptive/execute", async (req, res) => {
    try {
      const athleteId = requireAthleteAuth(req, res);
      if (!athleteId) return;

      const { proposalId } = req.body;
      if (!proposalId) {
        return res.status(400).json({ success: false, error: "INVALID_INPUT: proposalId est requis." });
      }

      const idempotencyKey = (req.headers['x-idempotency-key'] || req.body?.idempotencyKey) as string | undefined;
      const { AdaptiveTrainingService } = await import("./src/services/AdaptiveTrainingService.js");

      let execResult: any;
      let replayed = false;

      if (idempotencyKey) {
        const idempRes = serverDurableStore.executeIdempotent(idempotencyKey, athleteId, () => {
          return AdaptiveTrainingService.executeProposal(proposalId, athleteId);
        });
        execResult = idempRes.result;
        replayed = idempRes.replayed;
      } else {
        execResult = AdaptiveTrainingService.executeProposal(proposalId, athleteId);
      }

      if (replayed) {
        res.setHeader('x-idempotency-replayed', 'true');
        observabilityService.recordIdempotencyReplay();
      }

      if (!execResult.success) {
        const statusCode = execResult.conflict ? 409 : (execResult.error?.includes('FORBIDDEN') ? 403 : 400);
        return res.status(statusCode).json(execResult);
      }

      res.json(execResult);
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || "Erreur serveur" });
    }
  });

  // Phase 37 — Training Progression & Goal Alignment API
  app.post("/api/progression/analysis", async (req, res) => {
    try {
      const athleteId = requireAthleteAuth(req, res);
      if (!athleteId) return;

      const { athleteProfile, plannedWorkouts, actualWorkouts, feedbacks, observations, pmc, activeGoal, analysisDays } = req.body;

      const { TrainingProgressionService } = await import("./src/services/TrainingProgressionService.js");
      const analysis = TrainingProgressionService.analyzeProgression({
        athleteProfile: athleteProfile || { id: athleteId, level: {}, availability: { weeklyHours: 10, availableDays: [] }, dataConnection: 'none' },
        plannedWorkouts: plannedWorkouts || [],
        actualWorkouts: actualWorkouts || [],
        feedbacks: feedbacks || [],
        observations: observations || [],
        pmc: pmc || [],
        activeGoal,
        analysisDays,
        athleteId
      });

      res.json({ success: true, analysis });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || "Erreur interne" });
    }
  });

  app.post("/api/progression/accept", async (req, res) => {
    try {
      const athleteId = requireAthleteAuth(req, res);
      if (!athleteId) return;

      const { proposalId, userMessage } = req.body;
      if (!proposalId) {
        return res.status(400).json({ success: false, error: "INVALID_INPUT: proposalId est requis." });
      }

      const { TrainingProgressionService } = await import("./src/services/TrainingProgressionService.js");
      const result = TrainingProgressionService.acceptProposal(proposalId, athleteId, { userMessage });

      if (!result.success) {
        const statusCode = result.error?.includes('FORBIDDEN') ? 403 : (result.error?.includes('NOT_FOUND') ? 404 : 400);
        return res.status(statusCode).json(result);
      }

      res.json(result);
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || "Erreur serveur" });
    }
  });

  app.post("/api/progression/reject", async (req, res) => {
    try {
      const athleteId = requireAthleteAuth(req, res);
      if (!athleteId) return;

      const { proposalId, reason } = req.body;
      if (!proposalId) {
        return res.status(400).json({ success: false, error: "INVALID_INPUT: proposalId est requis." });
      }

      const { TrainingProgressionService } = await import("./src/services/TrainingProgressionService.js");
      const result = TrainingProgressionService.rejectProposal(proposalId, athleteId, reason);

      if (!result.success) {
        const statusCode = result.error?.includes('FORBIDDEN') ? 403 : 400;
        return res.status(statusCode).json(result);
      }

      res.json(result);
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || "Erreur serveur" });
    }
  });

  app.post("/api/progression/execute", async (req, res) => {
    try {
      const athleteId = requireAthleteAuth(req, res);
      if (!athleteId) return;

      const { proposalId } = req.body;
      if (!proposalId) {
        return res.status(400).json({ success: false, error: "INVALID_INPUT: proposalId est requis." });
      }

      const idempotencyKey = (req.headers['x-idempotency-key'] || req.body?.idempotencyKey) as string | undefined;
      const { TrainingProgressionService } = await import("./src/services/TrainingProgressionService.js");

      let execResult: any;
      let replayed = false;

      if (idempotencyKey) {
        const idempRes = serverDurableStore.executeIdempotent(idempotencyKey, athleteId, () => {
          return TrainingProgressionService.executeProposal(proposalId, athleteId);
        });
        execResult = idempRes.result;
        replayed = idempRes.replayed;
      } else {
        execResult = TrainingProgressionService.executeProposal(proposalId, athleteId);
      }

      if (replayed) {
        res.setHeader('x-idempotency-replayed', 'true');
        observabilityService.recordIdempotencyReplay();
      }

      if (!execResult.success) {
        const statusCode = execResult.conflict ? 409 : (execResult.error?.includes('FORBIDDEN') ? 403 : 400);
        return res.status(statusCode).json(execResult);
      }

      res.json(execResult);
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || "Erreur serveur" });
    }
  });

  // Phase 38 — Training Plan Integrity & Long-Term Periodization API
  app.post("/api/integrity/analysis", async (req, res) => {
    try {
      const athleteId = requireAthleteAuth(req, res);
      if (!athleteId) return;

      const {
        athleteProfile,
        plannedWorkouts,
        actualWorkouts,
        feedbacks,
        observations,
        pmc,
        goals,
        temporaryAvailabilities,
        illnessEpisodes,
        injuryEpisodes
      } = req.body;

      const { TrainingPlanIntegrityService } = await import("./src/services/TrainingPlanIntegrityService.js");
      const report = TrainingPlanIntegrityService.analyzePlanIntegrity({
        athleteProfile: athleteProfile || { id: athleteId, level: {}, availability: { weeklyHours: 10, availableDays: [] }, dataConnection: 'none' },
        plannedWorkouts: plannedWorkouts || [],
        actualWorkouts: actualWorkouts || [],
        feedbacks: feedbacks || [],
        observations: observations || [],
        pmc: pmc || [],
        goals: goals || [],
        temporaryAvailabilities: temporaryAvailabilities || [],
        illnessEpisodes: illnessEpisodes || [],
        injuryEpisodes: injuryEpisodes || [],
        athleteId
      });

      res.json({ success: true, report });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || "Erreur interne" });
    }
  });

  app.post("/api/integrity/proposals/accept", async (req, res) => {
    try {
      const athleteId = requireAthleteAuth(req, res);
      if (!athleteId) return;

      const { proposalId, userMessage } = req.body;
      if (!proposalId) {
        return res.status(400).json({ success: false, error: "INVALID_INPUT: proposalId est requis." });
      }

      const { TrainingPlanIntegrityService } = await import("./src/services/TrainingPlanIntegrityService.js");
      const result = TrainingPlanIntegrityService.acceptProposal(proposalId, athleteId, { userMessage });

      if (!result.success) {
        const statusCode = result.error?.includes('FORBIDDEN') ? 403 : (result.error?.includes('NOT_FOUND') ? 404 : 400);
        return res.status(statusCode).json(result);
      }

      res.json(result);
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || "Erreur serveur" });
    }
  });

  app.post("/api/integrity/proposals/reject", async (req, res) => {
    try {
      const athleteId = requireAthleteAuth(req, res);
      if (!athleteId) return;

      const { proposalId, reason } = req.body;
      if (!proposalId) {
        return res.status(400).json({ success: false, error: "INVALID_INPUT: proposalId est requis." });
      }

      const { TrainingPlanIntegrityService } = await import("./src/services/TrainingPlanIntegrityService.js");
      const result = TrainingPlanIntegrityService.rejectProposal(proposalId, athleteId, reason);

      if (!result.success) {
        const statusCode = result.error?.includes('FORBIDDEN') ? 403 : 400;
        return res.status(statusCode).json(result);
      }

      res.json(result);
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || "Erreur serveur" });
    }
  });

  app.post("/api/integrity/proposals/execute", async (req, res) => {
    try {
      const athleteId = requireAthleteAuth(req, res);
      if (!athleteId) return;

      const { proposalId } = req.body;
      if (!proposalId) {
        return res.status(400).json({ success: false, error: "INVALID_INPUT: proposalId est requis." });
      }

      const idempotencyKey = (req.headers['x-idempotency-key'] || req.body?.idempotencyKey) as string | undefined;
      const { TrainingPlanIntegrityService } = await import("./src/services/TrainingPlanIntegrityService.js");

      let execResult: any;
      let replayed = false;

      if (idempotencyKey) {
        const store = PersistenceProvider.getStore();
        try {
          const idempRes = store.executeIdempotent(idempotencyKey, athleteId, () => {
            return TrainingPlanIntegrityService.executeProposal(proposalId, athleteId);
          }, 86400000, req.body);
          execResult = idempRes.result;
          replayed = idempRes.replayed;
        } catch (idempErr: any) {
          if (idempErr?.message?.includes('IDEMPOTENCY_PAYLOAD_MISMATCH')) {
            return res.status(409).json({ success: false, conflict: true, error: idempErr.message });
          }
          throw idempErr;
        }
      } else {
        execResult = TrainingPlanIntegrityService.executeProposal(proposalId, athleteId);
      }

      if (replayed) {
        res.setHeader('x-idempotency-replayed', 'true');
        observabilityService.recordIdempotencyReplay();
      }

      if (!execResult.success) {
        const statusCode = execResult.conflict ? 409 : (execResult.error?.includes('FORBIDDEN') ? 403 : 400);
        return res.status(statusCode).json(execResult);
      }

      res.json(execResult);
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || "Erreur serveur" });
    }
  });

  app.post("/api/periodization/plan", async (req, res) => {
    try {
      const athleteId = requireAthleteAuth(req, res);
      if (!athleteId) return;

      const { goal, plannedWorkouts } = req.body;

      const { PeriodizationEngine } = await import("./src/lib/periodizationEngine.js");
      const cycle = PeriodizationEngine.buildPeriodizationCycle({
        athleteId,
        goal,
        plannedWorkouts: plannedWorkouts || []
      });

      res.json({ success: true, cycle });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || "Erreur serveur" });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*all', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Middleware global de gestion des erreurs
  app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    observabilityService.error('Express', `Erreur non interceptée sur ${req.method} ${req.path}: ${err?.message || err}`, {
      path: req.path,
      method: req.method
    });

    const statusCode = typeof err?.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 500;
    res.status(statusCode).json({
      success: false,
      error: process.env.NODE_ENV === 'production'
        ? 'INTERNAL_SERVER_ERROR: Une erreur est survenue lors du traitement de la requête.'
        : (err?.message || 'Erreur interne serveur')
    });
  });

  const server = app.listen(PORT, "0.0.0.0", () => {
    observabilityService.info('Server', `Serveur Plana actif et écoute sur 0.0.0.0:${PORT} (PID: ${process.pid})`);
  });

  // Gestion des arrêts gracieux (SIGTERM / SIGINT)
  async function handleGracefulShutdown(signal: string) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    observabilityService.info('Server', `Signal d'arrêt ${signal} reçu. Début de l'arrêt gracieux...`);

    if (persistenceBackend === 'postgres') {
      try {
        const { postgresPersistenceAdapter } = await import("./src/services/persistence/PostgresPersistenceAdapter.js");
        await postgresPersistenceAdapter.close();
        observabilityService.info('Persistence', 'Pool de connexions PostgreSQL fermé avec succès.');
      } catch (pErr: any) {
        observabilityService.warn('Persistence', `Erreur lors de la fermeture du pool PostgreSQL: ${pErr?.message}`);
      }
    }

    server.close(() => {
      observabilityService.info('Server', 'Toutes les connexions HTTP sont terminées. Arrêt propre du serveur.');
      process.exit(0);
    });

    // Timeout de sécurité : force la fermeture après 10s si des requêtes restent ouvertes
    setTimeout(() => {
      observabilityService.warn('Server', 'Délai d\'arrêt gracieux dépassé (10s). Fermeture forcée.');
      process.exit(1);
    }, 10000).unref();
  }

  process.on('SIGTERM', () => handleGracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => handleGracefulShutdown('SIGINT'));

  // Surveillance des promesses et erreurs globales
  process.on('unhandledRejection', (reason: any) => {
    observabilityService.error('Process', `Rejet de promesse non intercepté: ${reason?.message || reason}`);
  });
  process.on('uncaughtException', (err: Error) => {
    observabilityService.error('Process', `Exception non interceptée: ${err.message}`);
  });
}

startServer();
