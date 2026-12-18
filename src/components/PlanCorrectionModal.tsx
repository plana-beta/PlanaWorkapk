import React, { useState } from 'react';
import { X, Check, ArrowRight, AlertTriangle, ShieldCheck, Clock, RefreshCw, AlertCircle } from 'lucide-react';
import { PlanCorrectionProposal } from '../domain/planIntegrityTypes';
import { TrainingPlanIntegrityService } from '../services/TrainingPlanIntegrityService';
import { useAppStore } from '../store';
import { cn } from '../utils';

interface PlanCorrectionModalProps {
  proposal: PlanCorrectionProposal | null;
  onClose: () => void;
  onExecuted?: () => void;
}

export const PlanCorrectionModal: React.FC<PlanCorrectionModalProps> = ({
  proposal,
  onClose,
  onExecuted
}) => {
  const athleteProfile = useAppStore(state => state.athleteProfile);
  const athleteId = athleteProfile?.id || 'unknown-athlete';

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [conflictWarning, setConflictWarning] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  if (!proposal) return null;

  const handleAcceptAndExecute = async () => {
    setIsSubmitting(true);
    setErrorMessage(null);
    setConflictWarning(null);

    try {
      // 1. Acceptation formelle
      const acceptRes = TrainingPlanIntegrityService.acceptProposal(proposal.id, athleteId, {
        userMessage: "Acceptation et exécution confirmée par l'athlète"
      });

      if (!acceptRes.success) {
        setErrorMessage(acceptRes.error || "Échec de l'acceptation de la proposition.");
        setIsSubmitting(false);
        return;
      }

      // 2. Exécution transactionnelle
      const execRes = TrainingPlanIntegrityService.executeProposal(proposal.id, athleteId);

      if (!execRes.success) {
        if (execRes.conflict) {
          setConflictWarning(execRes.error || "Conflit : le planning a été modifié depuis la formulation.");
        } else {
          setErrorMessage(execRes.error || "Échec lors de l'exécution de l'ajustement.");
        }
        setIsSubmitting(false);
        return;
      }

      setSuccessMessage("Ajustement du planning appliqué avec succès !");
      setTimeout(() => {
        onExecuted?.();
        onClose();
      }, 1200);
    } catch (err: any) {
      setErrorMessage(err?.message || "Erreur inattendue");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleReject = () => {
    TrainingPlanIntegrityService.rejectProposal(proposal.id, athleteId, "Refusé par l'athlète");
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto">
      <div className="bg-white rounded-3xl max-w-lg w-full p-6 shadow-2xl border border-gray-100 relative text-left my-8">
        {/* Bouton fermer */}
        <button
          type="button"
          onClick={onClose}
          className="absolute top-5 right-5 w-8 h-8 rounded-full bg-gray-100 hover:bg-gray-200 flex items-center justify-center text-slate-500 transition-colors cursor-pointer"
        >
          <X size={18} />
        </button>

        {/* En-tête */}
        <div className="pr-10">
          <div className="flex items-center gap-2">
            <span className="text-[10px] font-black uppercase tracking-wider px-2.5 py-0.5 rounded-full bg-orange-100 text-plana-orange">
              {proposal.type}
            </span>
            <span className="text-[10px] font-semibold text-slate-400">
              ID: {proposal.id.slice(0, 14)}...
            </span>
          </div>
          <h3 className="text-xl font-black text-plana-black mt-2">
            {proposal.title}
          </h3>
          <p className="text-xs text-slate-600 mt-1">
            {proposal.problemStatement}
          </p>
        </div>

        {/* Comparatif Avant / Après */}
        <div className="mt-5 space-y-3">
          <h4 className="text-xs font-black uppercase tracking-wider text-slate-400">
            Comparatif du planning
          </h4>

          {proposal.diffs.map((diff, idx) => (
            <div key={idx} className="bg-slate-50 rounded-2xl p-3.5 border border-slate-100 space-y-2">
              <div className="flex items-center justify-between text-xs font-bold text-slate-800">
                <span>Séance : {diff.before.title || diff.workoutId}</span>
                <span className={cn(
                  "text-[9px] font-bold px-2 py-0.5 rounded-full uppercase",
                  diff.modificationType === 'CANCEL' ? "bg-red-100 text-red-700" :
                  diff.modificationType === 'MOVE' ? "bg-blue-100 text-blue-700" :
                  "bg-amber-100 text-amber-800"
                )}>
                  {diff.modificationType === 'CANCEL' ? 'Suppression' :
                   diff.modificationType === 'MOVE' ? 'Déplacement' : 'Modification'}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2 text-[11px] pt-1">
                <div className="bg-white p-2.5 rounded-xl border border-gray-100">
                  <div className="font-bold text-slate-400 uppercase text-[9px]">Avant</div>
                  <div className="text-slate-800 font-medium mt-0.5">
                    Date : {diff.before.date || 'Non définie'}
                  </div>
                  <div className="text-slate-600">
                    Durée : {diff.before.targetDurationMin || diff.before.durationMin || 0} min | TSS : {diff.before.targetTss || 'N/A'}
                  </div>
                </div>

                <div className="bg-white p-2.5 rounded-xl border border-emerald-100 bg-emerald-50/30">
                  <div className="font-bold text-emerald-600 uppercase text-[9px]">Après</div>
                  {diff.after ? (
                    <>
                      <div className="text-slate-900 font-semibold mt-0.5">
                        Date : {diff.after.date || diff.before.date}
                      </div>
                      <div className="text-emerald-800 font-medium">
                        Durée : {diff.after.targetDurationMin || diff.after.durationMin || 0} min | TSS : {diff.after.targetTss || 'N/A'}
                      </div>
                    </>
                  ) : (
                    <div className="text-red-600 font-semibold mt-1">Séance retirée du planning</div>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>

        {/* Bénéfices attendus et compromis */}
        <div className="mt-4 grid grid-cols-2 gap-3">
          <div className="bg-emerald-50/50 border border-emerald-100 rounded-2xl p-3">
            <h5 className="text-[10px] font-bold text-emerald-900 uppercase tracking-wider">
              Bénéfices attendus
            </h5>
            <ul className="mt-1 space-y-1 text-[11px] text-emerald-800">
              {proposal.expectedBenefits.map((b, i) => (
                <li key={i}>• {b}</li>
              ))}
            </ul>
          </div>

          <div className="bg-amber-50/50 border border-amber-100 rounded-2xl p-3">
            <h5 className="text-[10px] font-bold text-amber-900 uppercase tracking-wider">
              Compromis & Risques
            </h5>
            <ul className="mt-1 space-y-1 text-[11px] text-amber-800">
              {proposal.risksAndTradeoffs.map((r, i) => (
                <li key={i}>• {r}</li>
              ))}
            </ul>
          </div>
        </div>

        {/* Messages d'erreur ou conflit */}
        {conflictWarning && (
          <div className="mt-4 p-3 bg-red-50 border border-red-200 rounded-2xl flex items-start gap-2 text-xs text-red-800">
            <AlertCircle size={16} className="text-red-600 shrink-0 mt-0.5" />
            <div>
              <span className="font-bold">Conflit de modification (HTTP 409) :</span> {conflictWarning}
            </div>
          </div>
        )}

        {errorMessage && (
          <div className="mt-4 p-3 bg-red-50 border border-red-200 rounded-2xl text-xs text-red-800 font-medium">
            {errorMessage}
          </div>
        )}

        {successMessage && (
          <div className="mt-4 p-3 bg-emerald-50 border border-emerald-200 rounded-2xl text-xs text-emerald-800 font-bold flex items-center gap-2">
            <ShieldCheck size={16} className="text-emerald-600" />
            <span>{successMessage}</span>
          </div>
        )}

        {/* Actions explicites de consentement */}
        <div className="mt-6 pt-4 border-t border-gray-100 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={handleReject}
            disabled={isSubmitting}
            className="px-4 py-2.5 rounded-xl border border-gray-200 text-xs font-bold text-slate-600 hover:bg-gray-50 transition-colors cursor-pointer"
          >
            Refuser la proposition
          </button>

          <button
            type="button"
            onClick={handleAcceptAndExecute}
            disabled={isSubmitting}
            className="px-5 py-2.5 rounded-xl bg-plana-orange text-white text-xs font-bold shadow-md hover:opacity-95 active:scale-95 transition-all flex items-center gap-2 cursor-pointer disabled:opacity-50"
          >
            {isSubmitting ? (
              <>
                <RefreshCw size={14} className="animate-spin" />
                <span>Application...</span>
              </>
            ) : (
              <>
                <Check size={15} />
                <span>Valider et appliquer l'ajustement</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
