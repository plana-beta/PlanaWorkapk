import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  X,
  ShieldCheck,
  HardDrive,
  RefreshCw,
  Clock,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  FileText,
  Key,
  Layers,
  Fingerprint
} from 'lucide-react';
import { AuditLogEntry } from '../domain/persistenceTypes';
import { persistenceApiClient } from '../services/api/persistenceApiClient';
import { useAppStore } from '../store';

interface PersistenceAuditModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const PersistenceAuditModal: React.FC<PersistenceAuditModalProps> = ({
  isOpen,
  onClose
}) => {
  const store = useAppStore();
  const athleteId = store.athleteProfile?.id || 'ath-default';

  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [persistenceStatus, setPersistenceStatus] = useState<{
    isNodeRuntime: boolean;
    hasDiskPersistence: boolean;
    namespacesCount: number;
    namespaces: Record<string, number>;
  } | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [selectedFilter, setSelectedFilter] = useState<string>('ALL');
  const [syncMessage, setSyncMessage] = useState<string | null>(null);

  const loadData = async () => {
    setIsLoading(true);
    try {
      const [status, logs] = await Promise.all([
        persistenceApiClient.fetchPersistenceStatus(),
        persistenceApiClient.fetchAuditTrail(athleteId, 60)
      ]);
      setPersistenceStatus(status);
      setAuditLogs(logs);
    } catch (e) {
      console.warn('[PersistenceAuditModal] Erreur chargement audit:', e);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      loadData();
    }
  }, [isOpen, athleteId]);

  const handleSyncNow = async () => {
    setIsLoading(true);
    setSyncMessage(null);
    try {
      const res = await persistenceApiClient.commitPlan({
        athleteId,
        plannedWorkouts: store.plannedWorkouts,
        mutatedBy: 'MANUAL_USER_SYNC'
      });
      if (res.success) {
        setSyncMessage(`Planning synchronisé avec succès (Version ${res.newPlan?.version || 1})`);
        store.setLastSyncedAt(new Date().toISOString());
        store.setSyncStatus('success');
      } else if (res.conflict) {
        setSyncMessage(`Conflit détecté : ${res.error}`);
        store.setSyncStatus('error');
      } else {
        setSyncMessage(`Échec : ${res.error}`);
      }
      await loadData();
    } catch (err: any) {
      setSyncMessage(`Erreur: ${err?.message || 'Impossible de synchroniser'}`);
    } finally {
      setIsLoading(false);
    }
  };

  if (!isOpen) return null;

  const sessionToken = persistenceApiClient.getSessionToken();
  const maskedToken = sessionToken
    ? `${sessionToken.substring(0, 16)}...${sessionToken.substring(sessionToken.length - 8)}`
    : 'Aucun (Authentification par en-tête déclaratif)';

  const filteredLogs = selectedFilter === 'ALL'
    ? auditLogs
    : auditLogs.filter(l => l.eventType === selectedFilter);

  const getStatusIcon = (status: string) => {
    switch (status) {
      case 'SUCCESS':
        return <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />;
      case 'WARNING':
        return <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />;
      case 'FAILURE':
      default:
        return <XCircle className="w-4 h-4 text-rose-500 shrink-0" />;
    }
  };

  return (
    <div
      id="persistence-audit-modal-backdrop"
      className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.95 }}
        id="persistence-audit-modal-content"
        className="bg-white dark:bg-slate-900 rounded-3xl max-w-xl w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden border border-slate-100 dark:border-slate-800"
      >
        {/* Header */}
        <div className="p-6 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center space-x-3">
            <div className="p-2.5 bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 rounded-2xl">
              <ShieldCheck className="w-6 h-6" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-slate-900 dark:text-white">
                Intégrité, Persistance & Audit Trail
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Garanties de persistance durable et journal d'audit immuable (Phase 39)
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {/* Status Cards */}
          <div className="grid grid-cols-2 gap-3">
            <div className="p-4 bg-slate-50 dark:bg-slate-800/50 rounded-2xl border border-slate-100 dark:border-slate-800">
              <div className="flex items-center space-x-2 text-slate-500 text-xs mb-1">
                <HardDrive className="w-4 h-4 text-emerald-500" />
                <span className="font-semibold uppercase tracking-wider">Persistance Disque</span>
              </div>
              <div className="text-sm font-bold text-slate-800 dark:text-slate-100">
                {persistenceStatus?.hasDiskPersistence ? (
                  <span className="text-emerald-600 dark:text-emerald-400">Durable (.data/ atomique)</span>
                ) : (
                  <span className="text-amber-600 dark:text-amber-400">Cache mémoire / Navigateur</span>
                )}
              </div>
              <p className="text-[10px] text-slate-400 mt-0.5">
                Survit au redémarrage serveur
              </p>
            </div>

            <div className="p-4 bg-slate-50 dark:bg-slate-800/50 rounded-2xl border border-slate-100 dark:border-slate-800">
              <div className="flex items-center space-x-2 text-slate-500 text-xs mb-1">
                <Key className="w-4 h-4 text-indigo-500" />
                <span className="font-semibold uppercase tracking-wider">Jeton de Session</span>
              </div>
              <div className="text-xs font-mono text-slate-700 dark:text-slate-300 truncate" title={maskedToken}>
                {maskedToken}
              </div>
              <p className="text-[10px] text-slate-400 mt-0.5">
                Signature HMAC-SHA256
              </p>
            </div>
          </div>

          {/* Sync status & Manual Sync */}
          <div className="p-4 bg-indigo-50/50 dark:bg-indigo-950/30 rounded-2xl border border-indigo-100/60 dark:border-indigo-900/40 flex items-center justify-between">
            <div className="space-y-0.5">
              <div className="flex items-center space-x-1.5 text-xs font-bold text-indigo-900 dark:text-indigo-200">
                <Layers className="w-3.5 h-3.5 text-indigo-600" />
                <span>Séances planifiées : {store.plannedWorkouts.length}</span>
              </div>
              <div className="text-[11px] text-indigo-700 dark:text-indigo-300">
                Dernière synchro : {store.lastSyncedAt ? new Date(store.lastSyncedAt).toLocaleTimeString('fr-FR') : 'En attente'}
              </div>
              {syncMessage && (
                <div className="text-xs font-medium text-emerald-600 dark:text-emerald-400 mt-1">
                  {syncMessage}
                </div>
              )}
            </div>
            <button
              onClick={handleSyncNow}
              disabled={isLoading}
              className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 active:scale-95 disabled:opacity-50 text-white rounded-xl text-xs font-semibold flex items-center space-x-1.5 shadow-sm transition"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              <span>Synchroniser</span>
            </button>
          </div>

          {/* Filter Bar */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center space-x-1.5">
                <FileText className="w-3.5 h-3.5" />
                <span>Journal d'Audit Immuable ({filteredLogs.length})</span>
              </h3>
              <div className="flex items-center space-x-1 text-xs">
                {['ALL', 'PROPOSAL_EXECUTED', 'CONCURRENCY_CONFLICT', 'PLAN_VERSION_MUTATED'].map((f) => (
                  <button
                    key={f}
                    onClick={() => setSelectedFilter(f)}
                    className={`px-2 py-0.5 rounded-lg text-[10px] font-semibold transition ${
                      selectedFilter === f
                        ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                        : 'text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    {f === 'ALL' ? 'Tous' : f.replace('_', ' ')}
                  </button>
                ))}
              </div>
            </div>

            {/* Audit List */}
            <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
              {filteredLogs.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-400 border border-dashed border-slate-200 dark:border-slate-800 rounded-2xl">
                  Aucun événement d'audit enregistré pour cet athlète.
                </div>
              ) : (
                filteredLogs.map((entry) => (
                  <div
                    key={entry.id}
                    className="p-3 bg-slate-50 dark:bg-slate-800/40 rounded-xl border border-slate-100 dark:border-slate-800 space-y-1"
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center space-x-2">
                        {getStatusIcon(entry.status)}
                        <span className="text-xs font-bold text-slate-800 dark:text-slate-200">
                          {entry.action}
                        </span>
                        <span className="text-[10px] px-1.5 py-0.5 bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300 rounded font-mono">
                          {entry.eventType}
                        </span>
                      </div>
                      <span className="text-[10px] text-slate-400 flex items-center space-x-1">
                        <Clock className="w-2.5 h-2.5" />
                        <span>{new Date(entry.timestamp).toLocaleTimeString('fr-FR')}</span>
                      </span>
                    </div>

                    {entry.details && (
                      <div className="text-[11px] text-slate-600 dark:text-slate-300 pl-6 font-sans">
                        {entry.details.userMessage ? `Message : "${entry.details.userMessage}"` : ''}
                        {entry.details.reason ? `Motif : ${entry.details.reason}` : ''}
                        {entry.details.affectedWorkoutsCount !== undefined ? `${entry.details.affectedWorkoutsCount} séance(s) affectée(s)` : ''}
                        {entry.details.version !== undefined ? `Version ${entry.details.version}` : ''}
                        {entry.details.fingerprint ? ` [${entry.details.fingerprint}]` : ''}
                      </div>
                    )}

                    {entry.errorMessage && (
                      <div className="text-[10px] text-rose-600 dark:text-rose-400 pl-6">
                        Erreur : {entry.errorMessage}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="p-4 border-t border-slate-100 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900 flex justify-between items-center text-xs text-slate-400">
          <span>Namespace audit : audit_trail</span>
          <button
            onClick={onClose}
            className="px-4 py-2 bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-semibold rounded-xl transition"
          >
            Fermer
          </button>
        </div>
      </motion.div>
    </div>
  );
};
