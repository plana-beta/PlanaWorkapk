import React from 'react';
import { Calendar, Target, Flag, Clock, Zap, Info, ChevronRight } from 'lucide-react';
import { PeriodizationCycle, PeriodizationPhase } from '../domain/planIntegrityTypes';
import { cn } from '../utils';

interface PeriodizationTimelineProps {
  cycle?: PeriodizationCycle;
}

export const PeriodizationTimeline: React.FC<PeriodizationTimelineProps> = ({ cycle }) => {
  if (!cycle || !cycle.isComplete || cycle.phases.length === 0) {
    return (
      <div className="bg-slate-50 border border-slate-200/80 rounded-2xl p-5 text-left">
        <div className="flex items-start gap-3">
          <div className="w-8 h-8 rounded-full bg-slate-200 text-slate-700 flex items-center justify-center shrink-0">
            <Info size={16} />
          </div>
          <div>
            <h4 className="text-sm font-bold text-slate-900">Périodisation non configurée</h4>
            <p className="text-xs text-slate-600 mt-1 leading-relaxed">
              {cycle?.missingData?.[0] || "Aucun objectif avec une date d'échéance valide n'est configuré dans le profil athlète."}
            </p>
            <p className="text-[11px] text-slate-500 mt-2 font-medium">
              Définis un objectif (ex: triathlon, course cycliste) pour générer automatiquement les phases de préparation générale, spécifique et d'affûtage.
            </p>
          </div>
        </div>
      </div>
    );
  }

  const phaseColors: Record<string, { bg: string; border: string; text: string; badge: string }> = {
    GENERAL_PREPARATION: {
      bg: 'bg-blue-50/50',
      border: 'border-blue-200',
      text: 'text-blue-900',
      badge: 'bg-blue-100 text-blue-800'
    },
    SPECIFIC_DEVELOPMENT: {
      bg: 'bg-indigo-50/50',
      border: 'border-indigo-200',
      text: 'text-indigo-900',
      badge: 'bg-indigo-100 text-indigo-800'
    },
    COMPETITION_PEAK: {
      bg: 'bg-amber-50/50',
      border: 'border-amber-200',
      text: 'text-amber-900',
      badge: 'bg-amber-100 text-amber-800'
    },
    TAPER: {
      bg: 'bg-emerald-50/50',
      border: 'border-emerald-200',
      text: 'text-emerald-900',
      badge: 'bg-emerald-100 text-emerald-800'
    },
    TRANSITION_RECOVERY: {
      bg: 'bg-purple-50/50',
      border: 'border-purple-200',
      text: 'text-purple-900',
      badge: 'bg-purple-100 text-purple-800'
    }
  };

  return (
    <div className="space-y-4 text-left">
      {/* En-tête du macrocycle */}
      <div className="flex items-center justify-between border-b border-gray-100 pb-3">
        <div>
          <div className="flex items-center gap-2">
            <Target size={16} className="text-plana-orange" />
            <h4 className="text-sm font-bold text-plana-black">{cycle.goalTitle}</h4>
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            Échéance : <span className="font-semibold text-slate-700">{cycle.targetDate}</span> ({cycle.totalWeeks} semaines au total)
          </p>
        </div>
        <span className="text-[10px] font-bold px-2.5 py-1 bg-orange-100 text-plana-orange rounded-full uppercase tracking-wider">
          {cycle.sportFocus || 'Macrocycle'}
        </span>
      </div>

      {/* Frise chronologique des phases */}
      <div className="space-y-2.5">
        {cycle.phases.map((phase, idx) => {
          const style = phaseColors[phase.type] || phaseColors.GENERAL_PREPARATION;

          return (
            <div
              key={phase.id}
              className={cn(
                "p-3.5 rounded-2xl border transition-all relative overflow-hidden",
                style.bg,
                style.border,
                phase.isCurrent && "ring-2 ring-plana-orange/30 shadow-sm"
              )}
            >
              {phase.isCurrent && (
                <div className="absolute top-2 right-2">
                  <span className="text-[9px] font-black uppercase tracking-wider bg-plana-orange text-white px-2 py-0.5 rounded-full">
                    Phase actuelle
                  </span>
                </div>
              )}

              <div className="flex items-start justify-between gap-2 pr-16">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-black text-slate-900">
                      {idx + 1}. {phase.name}
                    </span>
                    <span className={cn("text-[9px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wider", style.badge)}>
                      {phase.durationWeeks} sem.
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-600 mt-1 leading-relaxed">
                    {phase.focusDescription}
                  </p>
                </div>
              </div>

              {/* Métadonnées de phase */}
              <div className="mt-3 pt-2.5 border-t border-black/5 flex items-center gap-4 text-[11px] text-slate-600 flex-wrap">
                <div className="flex items-center gap-1.5 font-medium">
                  <Calendar size={13} className="text-slate-400" />
                  <span>{phase.startDate} au {phase.endDate}</span>
                </div>
                {phase.targetVolumeHoursRange && (
                  <div className="flex items-center gap-1.5 font-medium">
                    <Clock size={13} className="text-slate-400" />
                    <span>Cible : {phase.targetVolumeHoursRange[0]}-{phase.targetVolumeHoursRange[1]} h/sem</span>
                  </div>
                )}
                {phase.keySessionsCount > 0 && (
                  <div className="flex items-center gap-1.5 font-semibold text-plana-black">
                    <Zap size={13} className="text-amber-500" />
                    <span>{phase.keySessionsCount} séance(s) clé(s)</span>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
