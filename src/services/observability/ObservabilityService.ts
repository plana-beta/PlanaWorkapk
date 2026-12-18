import fs from 'fs';
import path from 'path';

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

export interface StructuredLog {
  timestamp: string;
  level: LogLevel;
  category: string;
  message: string;
  correlationId?: string;
  meta?: Record<string, any>;
}

export interface OperationalMetrics {
  uptimeSeconds: number;
  bootTimestamp: string;
  requestsTotal: number;
  requestsByEndpoint: Record<string, number>;
  statusCodes: Record<string, number>;
  authFailuresTotal: number;
  concurrencyConflictsTotal: number;
  persistenceErrorsTotal: number;
  backupsCreatedTotal: number;
  restoresExecutedTotal: number;
  rateLimitHitsTotal: number;
  idempotencyReplaysTotal: number;
  systemLockContentionsTotal: number;
}

export interface HealthCheckResult {
  status: 'UP' | 'DOWN';
  timestamp: string;
  uptimeSeconds: number;
  version: string;
}

export interface ReadinessCheckResult {
  status: 'READY' | 'DEGRADED' | 'NOT_READY';
  timestamp: string;
  checks: {
    storageWritable: boolean;
    storageReadable: boolean;
    configValid: boolean;
    sessionSecretConfigured: boolean;
  };
  metricsSummary: {
    concurrencyConflicts: number;
    persistenceErrors: number;
    authFailures: number;
  };
  details?: string;
}

/**
 * ObservabilityService
 * 
 * Gestionnaire d'observabilité, de logs structurés, de métriques opérationnelles
 * et de contrôles de santé (Liveness / Readiness) pour Plana (Phase 41).
 */
export class ObservabilityService {
  private static instance: ObservabilityService;
  private bootTimestamp = new Date().toISOString();
  private startTime = Date.now();

  private metrics: OperationalMetrics = {
    uptimeSeconds: 0,
    bootTimestamp: new Date().toISOString(),
    requestsTotal: 0,
    requestsByEndpoint: {},
    statusCodes: {},
    authFailuresTotal: 0,
    concurrencyConflictsTotal: 0,
    persistenceErrorsTotal: 0,
    backupsCreatedTotal: 0,
    restoresExecutedTotal: 0,
    rateLimitHitsTotal: 0,
    idempotencyReplaysTotal: 0,
    systemLockContentionsTotal: 0
  };

  private constructor() {
    this.bootTimestamp = new Date().toISOString();
    this.metrics.bootTimestamp = this.bootTimestamp;
  }

  static getInstance(): ObservabilityService {
    if (!ObservabilityService.instance) {
      ObservabilityService.instance = new ObservabilityService();
    }
    return ObservabilityService.instance;
  }

  /**
   * Assainit les métadonnées pour supprimer tout secret ou clé sensible des logs
   */
  private sanitizeMetadata(data: any): any {
    if (!data || typeof data !== 'object') return data;
    if (Array.isArray(data)) return data.map(item => this.sanitizeMetadata(item));

    const sanitized: Record<string, any> = {};
    const sensitiveKeys = ['secret', 'token', 'athletekey', 'password', 'key', 'signature', 'authorization', 'cookie'];

    for (const [k, v] of Object.entries(data)) {
      const lowerKey = k.toLowerCase();
      const isSensitive = sensitiveKeys.some(s => lowerKey.includes(s));

      if (isSensitive) {
        if (lowerKey.includes('password') || lowerKey.includes('secret') || lowerKey.includes('cookie') || lowerKey.includes('authorization')) {
          sanitized[k] = '[REDACTED]';
        } else if (typeof v === 'string') {
          sanitized[k] = v.length > 8 ? `${v.substring(0, 4)}...[REDACTED]` : '[REDACTED]';
        } else {
          sanitized[k] = '[REDACTED]';
        }
      } else if (typeof v === 'object' && v !== null) {
        sanitized[k] = this.sanitizeMetadata(v);
      } else {
        sanitized[k] = v;
      }
    }
    return sanitized;
  }

  /**
   * Enregistre un log structuré avec horodatage ISO et masquage strict des secrets
   */
  log(level: LogLevel, category: string, message: string, meta?: Record<string, any>, correlationId?: string): StructuredLog {
    const logEntry: StructuredLog = {
      timestamp: new Date().toISOString(),
      level,
      category,
      message,
      correlationId: correlationId || undefined,
      meta: meta ? this.sanitizeMetadata(meta) : undefined
    };

    const formatted = `[${logEntry.timestamp}] [${logEntry.level}] [${logEntry.category}]${logEntry.correlationId ? ` [cid:${logEntry.correlationId}]` : ''}: ${logEntry.message}`;

    if (level === 'ERROR') {
      console.error(formatted, logEntry.meta ? JSON.stringify(logEntry.meta) : '');
    } else if (level === 'WARN') {
      console.warn(formatted, logEntry.meta ? JSON.stringify(logEntry.meta) : '');
    } else {
      console.log(formatted, logEntry.meta ? JSON.stringify(logEntry.meta) : '');
    }

    return logEntry;
  }

  // Helpers de logs
  info(category: string, message: string, meta?: Record<string, any>, correlationId?: string) {
    return this.log('INFO', category, message, meta, correlationId);
  }

  warn(category: string, message: string, meta?: Record<string, any>, correlationId?: string) {
    return this.log('WARN', category, message, meta, correlationId);
  }

  error(category: string, message: string, meta?: Record<string, any>, correlationId?: string) {
    return this.log('ERROR', category, message, meta, correlationId);
  }

  // Enregistrement des métriques
  recordRequest(endpoint: string, statusCode: number): void {
    this.metrics.requestsTotal++;
    this.metrics.requestsByEndpoint[endpoint] = (this.metrics.requestsByEndpoint[endpoint] || 0) + 1;
    const codeGroup = `${Math.floor(statusCode / 100)}xx`;
    this.metrics.statusCodes[codeGroup] = (this.metrics.statusCodes[codeGroup] || 0) + 1;
    this.metrics.statusCodes[statusCode.toString()] = (this.metrics.statusCodes[statusCode.toString()] || 0) + 1;
  }

  recordAuthFailure(): void {
    this.metrics.authFailuresTotal++;
  }

  recordConcurrencyConflict(): void {
    this.metrics.concurrencyConflictsTotal++;
  }

  recordPersistenceError(): void {
    this.metrics.persistenceErrorsTotal++;
  }

  recordBackup(): void {
    this.metrics.backupsCreatedTotal++;
  }

  recordRestore(): void {
    this.metrics.restoresExecutedTotal++;
  }

  recordRateLimitHit(): void {
    this.metrics.rateLimitHitsTotal++;
  }

  recordIdempotencyReplay(): void {
    this.metrics.idempotencyReplaysTotal++;
  }

  recordSystemLockContention(): void {
    this.metrics.systemLockContentionsTotal++;
  }

  getMetrics(): OperationalMetrics {
    return {
      ...this.metrics,
      uptimeSeconds: Math.floor((Date.now() - this.startTime) / 1000)
    };
  }

  /**
   * Liveness Check : indique si le processus Node.js est actif et en vie.
   */
  checkLiveness(): HealthCheckResult {
    return {
      status: 'UP',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor((Date.now() - this.startTime) / 1000),
      version: '1.0.0'
    };
  }

  /**
   * Readiness Check : indique si le serveur est prêt à traiter les requêtes métier
   * sans altérer aucune donnée réelle (test d'écriture/lecture sur un probe temporaire).
   */
  checkReadiness(dataDir = '.data'): ReadinessCheckResult {
    let storageWritable = false;
    let storageReadable = false;
    let details: string | undefined;

    const backend = (process.env.PLANA_PERSISTENCE_BACKEND || 'file').toLowerCase().trim();
    if (backend === 'postgres') {
      const dbUrl = process.env.DATABASE_URL;
      if (!dbUrl || dbUrl.trim().length === 0) {
        storageWritable = false;
        storageReadable = false;
        details = 'CONFIG_ERROR: DATABASE_URL absente pour le backend PostgreSQL';
      } else {
        // Validation syntaxique de la configuration
        storageWritable = true;
        storageReadable = true;
      }
    } else {
      // Test non destructif du stockage fichier
      const probeFile = path.join(dataDir, `.health_probe_${Date.now()}`);
      try {
        if (!fs.existsSync(dataDir)) {
          fs.mkdirSync(dataDir, { recursive: true });
        }

        fs.writeFileSync(probeFile, 'readiness_check_ok', 'utf8');
        storageWritable = true;

        const readBack = fs.readFileSync(probeFile, 'utf8');
        if (readBack === 'readiness_check_ok') {
          storageReadable = true;
        }
        fs.unlinkSync(probeFile);
      } catch (e: any) {
        details = `Échec probe stockage: ${e.message}`;
        try {
          if (fs.existsSync(probeFile)) fs.unlinkSync(probeFile);
        } catch {}
      }
    }

    const sessionSecretConfigured = Boolean(
      process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 32
    );

    const isProduction = process.env.NODE_ENV === 'production';
    const configValid = !isProduction || sessionSecretConfigured;

    let status: 'READY' | 'DEGRADED' | 'NOT_READY' = 'READY';
    if (!storageWritable || !storageReadable) {
      status = 'NOT_READY';
    } else if (isProduction && !sessionSecretConfigured) {
      status = 'DEGRADED';
    }

    return {
      status,
      timestamp: new Date().toISOString(),
      checks: {
        storageWritable,
        storageReadable,
        configValid,
        sessionSecretConfigured
      },
      metricsSummary: {
        concurrencyConflicts: this.metrics.concurrencyConflictsTotal,
        persistenceErrors: this.metrics.persistenceErrorsTotal,
        authFailures: this.metrics.authFailuresTotal
      },
      details
    };
  }
}

export const observabilityService = ObservabilityService.getInstance();
