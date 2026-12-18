import React, { useState, useMemo } from 'react';
import {
  ShieldCheck,
  AlertTriangle,
  AlertOctagon,
  Calendar,
  Layers,
  Activity,
  Flame,
  Info,
  ChevronDown,
  ChevronUp,
  Sparkles
} from 'lucide-react';
import { PlanIntegrityReport, PlanCorrectionProposal } from '../domain/planIntegrityTypes';
import { ScheduleConflictList } from './ScheduleConflictList';
import { PeriodizationTimeline } from './PeriodizationTimeline';
import { PlanCorrectionModal } from './PlanCorrectionModal';
import { cn } from '../utils';

interface TrainingPlanIntegrityPanelProps {
  report: PlanIntegrityReport;
  onRefresh?: () => void;
}

export const TrainingPlanIntegrityPanel: React.FC<TrainingPlanIntegrityPanelProps> = ({
  report,
  onRefresh
}) => {
  const [selectedProposal, setSelectedProposal] = useState<PlanCorrectionProposal | null>(null);
  const [activeSubTab, setActiveSubTab] = useState<'issues' | 'periodization' | 'load'>('issues');

  const isConflict = report.status === 'CONFLICTS';
  const isWarning = report.status === 'WARNINGS';
  const isValid = report.status === 'VALID';
  const isInsufficient = report.status === 'INSUFFICIENT_DATA';

  const statusBadge = useMemo(() => {
    if (isConflict) {
      return {
        label: 'Conflits critiques',
        bg: 'bg-red-100',
        text: 'text-red-700',
        border: 'border-red-200',
        icon: <AlertOctagon size={16} className="text-red-600" />
      };
    }
    if (isWarning) {
      return {
        label: 'Avertissements',
        bg: 'bg-amber-100',
        text: 'text-amber-800',
        border: 'border-amber-200',
        icon: <AlertTriangle size={16} className="text-amber-600" />
      };
    }
    if (isInsufficient) {
      return {
        label: 'Données insuffisantes',
        bg: 'bg-slate-100',
        text: 'text-slate-700',
        border: 'border-slate-200',
        icon: <Info size={16} className="text-slate-500" />
      };
    }
    return {
      label: 'Planning intègre',
      bg: 'bg-emerald-100',
      text: 'text-emerald-800',
      border: 'border-emerald-200',
      icon: <ShieldCheck size={16} className="text-emerald-600" />
    };
  }, [isConflict, isWarning, isInsufficient]);

  return (
    <div className="bg-white rounded-3xl p-5 shadow-sm border border-gray-100 space-y-5 text-left">
      {/* En-tête de cohérence */}
      <div className="flex items-center justify-between">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-base font-black text-plana-black tracking-wide">
              Intégrité & Périodisation
            </h3>
            <span className="text-[10px] font-bold text-slate-400 uppercase">
              Phase 38
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            {report.summary}
          </p>
        </div>

        <div className={cn(
          "flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-xs font-bold",
          statusBadge.bg,
          statusBadge.text,
          statusBadge.border
        )}>
          {statusBadge.icon}
          <span>{statusBadge.label}</span>
        </div>
      </div>

      {/* Cartes de métriques de contrôle */}
      <div className="grid grid-cols-3 gap-2.5">
        <div className="bg-slate-50 rounded-2xl p-3 border border-slate-100 text-center">
          <div className="text-lg font-black text-plana-black">
            {report.passedRulesCount} / {report.evaluations.length}
          </div>
          <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mt-0.5">
            Règles validées
          </div>
        </div>

        <div className="bg-slate-50 rounded-2xl p-3 border border-slate-100 text-center">
          <div className={cn(
            "text-lg font-black",
            report.issues.length > 0 ? "text-amber-600" : "text-emerald-600"
          )}>
            {report.issues.length}
          </div>
          <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mt-0.5">
            Anomalies
          </div>
        </div>

        <div className="bg-slate-50 rounded-2xl p-3 border border-slate-100 text-center">
          <div className="text-lg font-black text-plana-orange">
            {report.periodizationCycle?.totalWeeks || 0} sem.
          </div>
          <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mt-0.5">
            Macrocycle
          </div>
        </div>
      </div>

      {/* Onglets de sous-navigation */}
      <div className="flex bg-slate-100/80 p-1 rounded-2xl">
        <button
          type="button"
          onClick={() => setActiveSubTab('issues')}
          className={cn(
            "flex-1 py-1.5 text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center justify-center gap-1.5",
            activeSubTab === 'issues'
              ? "bg-white text-plana-black shadow-sm"
              : "text-slate-500 hover:text-slate-800"
          )}
        >
          <span>Conflits & Règles</span>
          {report.issues.length > 0 && (
            <span className="w-4 h-4 rounded-full bg-amber-500 text-white text-[10px] flex items-center justify-center font-black">
              {report.issues.length}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setActiveSubTab('periodization')}
          className={cn(
            "flex-1 py-1.5 text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center justify-center gap-1.5",
            activeSubTab === 'periodization'
              ? "bg-white text-plana-black shadow-sm"
              : "text-slate-500 hover:text-slate-800"
          )}
        >
          <Layers size={13} />
          <span>Périodisation</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveSubTab('load')}
          className={cn(
            "flex-1 py-1.5 text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center justify-center gap-1.5",
            activeSubTab === 'load'
              ? "bg-white text-plana-black shadow-sm"
              : "text-slate-500 hover:text-slate-800"
          )}
        >
          <Activity size={13} />
          <span>Charge & Repos</span>
        </button>
      </div>

      {/* Contenu selon sous-onglet */}
      {activeSubTab === 'issues' && (
        <ScheduleConflictList
          issues={report.issues}
          proposals={report.proposals}
          onOpenProposal={(proposal) => setSelectedProposal(proposal)}
        />
      )}

      {activeSubTab === 'periodization' && (
        <PeriodizationTimeline cycle={report.periodizationCycle} />
      )}

      {activeSubTab === 'load' && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div className="bg-slate-50 p-3.5 rounded-2xl border border-slate-100">
              <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                Charge semaine prévue
              </span>
              <div className="text-xl font-black text-plana-black mt-1">
                {report.loadAndRecovery.currentWeeklyLoad} <span className="text-xs font-normal text-slate-500">TSS</span>
              </div>
              <p className="text-[11px] text-slate-500 mt-1">
                Moyenne récente : {report.loadAndRecovery.recentActualWeeklyAverage} TSS/sem
              </p>
            </div>

            <div className="bg-slate-50 p-3.5 rounded-2xl border border-slate-100">
              <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                Saut de charge
              </span>
              <div className={cn(
                "text-xl font-black mt-1",
                report.loadAndRecovery.isLoadJumpExcessive ? "text-red-500" : "text-emerald-600"
              )}>
                {report.loadAndRecovery.loadJumpPercentage !== null
                  ? `${report.loadAndRecovery.loadJumpPercentage > 0 ? '+' : ''}${report.loadAndRecovery.loadJumpPercentage}%`
                  : 'N/A'}
              </div>
              <p className="text-[11px] text-slate-500 mt-1">
                {report.loadAndRecovery.isLoadJumpExcessive ? 'Dépasse le seuil conseillé (+20%)' : 'Progression régulière'}
              </p>
            </div>
          </div>

          <div className="bg-slate-50/70 p-3.5 rounded-2xl border border-slate-100 text-xs text-slate-600 space-y-1">
            <div className="flex items-center justify-between font-semibold">
              <span>Jours de récupération planifiés cette semaine :</span>
              <span className="font-bold text-plana-black">{report.loadAndRecovery.recoveryDaysPlannedInWeek} jour(s)</span>
            </div>
            <div className="flex items-center justify-between font-semibold">
              <span>Niveau de fatigue déclaré :</span>
              <span className="font-bold text-plana-black uppercase text-[11px]">{report.loadAndRecovery.reportedFatigueLevel}</span>
            </div>
          </div>
        </div>
      )}

      {/* Modal d'application de proposition */}
      <PlanCorrectionModal
        proposal={selectedProposal}
        onClose={() => setSelectedProposal(null)}
        onExecuted={() => {
          setSelectedProposal(null);
          onRefresh?.();
        }}
      />
    </div>
  );
};
