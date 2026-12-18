import React from 'react';
import { AlertTriangle, AlertOctagon, Info, ArrowRight, ShieldCheck, CheckCircle2 } from 'lucide-react';
import { IntegrityRuleEvaluation, PlanCorrectionProposal } from '../domain/planIntegrityTypes';
import { cn } from '../utils';

interface ScheduleConflictListProps {
  issues: IntegrityRuleEvaluation[];
  proposals: PlanCorrectionProposal[];
  onOpenProposal: (proposal: PlanCorrectionProposal) => void;
}

export const ScheduleConflictList: React.FC<ScheduleConflictListProps> = ({
  issues,
  proposals,
  onOpenProposal
}) => {
  if (!issues || issues.length === 0) {
    return (
      <div className="bg-emerald-50/60 border border-emerald-100 rounded-2xl p-4 flex items-center gap-3">
        <div className="w-8 h-8 rounded-full bg-emerald-500 text-white flex items-center justify-center shrink-0">
          <ShieldCheck size={18} />
        </div>
        <div>
          <h4 className="text-sm font-bold text-emerald-950">Cohérence globale validée</h4>
          <p className="text-xs text-emerald-800 mt-0.5">
            Aucun conflit horaire, doublon ou séquence de surmenage détecté sur les règles vérifiables.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {issues.map((issue) => {
        const isCritical = issue.severity === 'CRITICAL';
        const isWarning = issue.severity === 'WARNING';

        // Trouver si une proposition correspond à ce problème
        const matchingProposal = proposals.find(p =>
          p.evidence.affectedWorkoutIds.some(id => issue.affectedWorkoutIds.includes(id)) ||
          p.evidence.observedIssues.some(reason => reason.includes(issue.reason))
        );

        return (
          <div
            key={issue.ruleId + issue.reason}
            className={cn(
              "rounded-2xl p-4 border transition-all text-left",
              isCritical
                ? "bg-red-50/70 border-red-200"
                : isWarning
                ? "bg-amber-50/70 border-amber-200"
                : "bg-blue-50/70 border-blue-200"
            )}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <div
                  className={cn(
                    "w-7 h-7 rounded-lg flex items-center justify-center shrink-0 mt-0.5",
                    isCritical
                      ? "bg-red-500 text-white"
                      : isWarning
                      ? "bg-amber-500 text-white"
                      : "bg-blue-500 text-white"
                  )}
                >
                  {isCritical ? (
                    <AlertOctagon size={16} />
                  ) : isWarning ? (
                    <AlertTriangle size={16} />
                  ) : (
                    <Info size={16} />
                  )}
                </div>

                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-black uppercase tracking-wider text-plana-black">
                      {issue.ruleName}
                    </span>
                    <span
                      className={cn(
                        "text-[9px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wider",
                        issue.certainty === 'CONTRADICTION_CERTAINE'
                          ? "bg-red-100 text-red-700"
                          : issue.certainty === 'RISQUE_POTENTIEL'
                          ? "bg-amber-100 text-amber-800"
                          : issue.certainty === 'DONNEE_MANQUANTE'
                          ? "bg-slate-200 text-slate-700"
                          : "bg-blue-100 text-blue-700"
                      )}
                    >
                      {issue.certainty === 'CONTRADICTION_CERTAINE'
                        ? 'Contradiction certaine'
                        : issue.certainty === 'RISQUE_POTENTIEL'
                        ? 'Risque potentiel'
                        : issue.certainty === 'DONNEE_MANQUANTE'
                        ? 'Donnée manquante'
                        : 'Préférence'}
                    </span>
                  </div>

                  <p className="text-xs font-semibold text-slate-800 mt-1">
                    {issue.reason}
                  </p>

                  <p className="text-[11px] text-slate-600 mt-1 leading-relaxed">
                    {issue.explanation}
                  </p>

                  {issue.possibleCorrections && issue.possibleCorrections.length > 0 && (
                    <div className="mt-2.5 text-[11px] font-medium text-slate-700 bg-white/70 p-2.5 rounded-xl border border-black/5">
                      <span className="font-bold text-plana-black">Ajustement recommandé : </span>
                      {issue.possibleCorrections[0]}
                    </div>
                  )}
                </div>
              </div>

              {matchingProposal && matchingProposal.status === 'PENDING' && (
                <button
                  type="button"
                  onClick={() => onOpenProposal(matchingProposal)}
                  className="shrink-0 px-3 py-1.5 bg-plana-orange text-white text-[11px] font-bold rounded-xl shadow-sm hover:opacity-95 active:scale-95 transition-all flex items-center gap-1.5 cursor-pointer"
                >
                  <span>Résoudre</span>
                  <ArrowRight size={13} />
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
};
