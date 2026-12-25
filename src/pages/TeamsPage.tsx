import React, { useMemo, useState } from 'react';
import { ArrowRight, Check, Save, Trash2, Users } from 'lucide-react';
import type { MarketplaceState } from '../domain/types';
import { simulateMultiAgentCost } from '../domain/engine';
import { apiRequest } from '../lib/api';
import { friendlyError } from '../lib/friendlyError';
import { MwSpecializationMark } from '../components/mw/MwMarks';
import {
  MwButton,
  MwSectionHeader,
  MwSurface,
  formatUsd,
} from '../components/mw/MwPrimitives';

interface TeamsPageProps {
  state: MarketplaceState;
  onNavigate: (route: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: 'success' | 'error') => void;
}

export const TeamsPage: React.FC<TeamsPageProps> = ({
  state,
  onNavigate,
  onRefresh,
  onToast,
}) => {
  const [selectedIds, setSelectedIds] = useState<string[]>(
    state.teamPresets[0]?.agentIds || state.agents.slice(0, 2).map((a) => a.id)
  );
  const [hours, setHours] = useState(10);
  const [teamName, setTeamName] = useState('');
  const [objective, setObjective] = useState('');
  const [saving, setSaving] = useState(false);

  const selectedAgents = useMemo(
    () =>
      selectedIds
        .map((id) => state.agents.find((a) => a.id === id))
        .filter((a): a is NonNullable<typeof a> => Boolean(a)),
    [selectedIds, state.agents]
  );

  const simulation = useMemo(
    () => simulateMultiAgentCost(selectedAgents, hours),
    [selectedAgents, hours]
  );

  const toggleAgent = (id: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 6) {
        onToast('Maximum 6 specialists per ensemble preset.', 'error');
        return prev;
      }
      return [...prev, id];
    });
  };

  const savePreset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedIds.length === 0) {
      onToast('Select at least one specialist.', 'error');
      return;
    }
    setSaving(true);
    try {
      await apiRequest('/api/v1/organization/teams', {
        method: 'POST',
        body: JSON.stringify({
          name: teamName,
          objective,
          agentIds: selectedIds,
          estimatedHours: hours,
        }),
      });
      await onRefresh();
      setTeamName('');
      setObjective('');
      onToast('Saved reusable multi-agent team preset.');
    } catch (err) {
      onToast(friendlyError(err, 'Unable to save team preset'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const deletePreset = async (id: string) => {
    try {
      await apiRequest(`/api/v1/organization/teams/${id}`, { method: 'DELETE' });
      await onRefresh();
      onToast('Team preset removed.');
    } catch (err) {
      onToast(friendlyError(err, 'Delete failed'), 'error');
    }
  };

  return (
    <div className="space-y-8 mw-enter">
      <MwSectionHeader
        eyebrow="Multi-model composition"
        title="Multi-Agent Team Builder"
        description="Compose diverse cross-model teams, verify shared protocol compatibility, simulate labor + marketplace fees, and save reusable presets."
        action={
          <MwButton onClick={() => onNavigate('/app/tasks?new=1')}>
            Create assignment <ArrowRight className="w-3.5 h-3.5" />
          </MwButton>
        }
      />

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Agent Roster Selection */}
        <div className="lg:col-span-7 space-y-4 min-w-0">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-[var(--mw-color-text-primary)]">
              Select specialists ({selectedIds.length}/6)
            </h2>
            {selectedIds.length > 0 && (
              <button
                type="button"
                onClick={() => setSelectedIds([])}
                className="text-xs text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)]"
              >
                Clear selection
              </button>
            )}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {state.agents.map((agent) => {
              const selected = selectedIds.includes(agent.id);
              return (
                <button
                  key={agent.id}
                  type="button"
                  onClick={() => toggleAgent(agent.id)}
                  className={`text-left p-4 rounded-[12px] border transition-colors min-w-0 ${
                    selected
                      ? 'border-[var(--mw-color-accent-primary)] bg-[var(--mw-color-background-elevated)]/60'
                      : 'border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] hover:border-[var(--mw-color-border-strong)]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <MwSpecializationMark family={agent.family} size={20} accent={agent.verificationStatus === 'verified'} />
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-[var(--mw-color-text-primary)] truncate">
                          {agent.name}
                        </p>
                        <p className="text-[11px] text-[var(--mw-color-text-muted)] truncate">
                          {agent.modelProvider} · {agent.runtimeFramework}
                        </p>
                      </div>
                    </div>
                    <span
                      className={`w-5 h-5 rounded-[5px] border flex items-center justify-center shrink-0 ${
                        selected
                          ? 'border-[var(--mw-color-accent-primary)] bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)]'
                          : 'border-[var(--mw-color-border-strong)]'
                      }`}
                    >
                      {selected && <Check className="w-3.5 h-3.5" />}
                    </span>
                  </div>
                  <div className="mt-3 flex items-center justify-between text-xs text-[var(--mw-color-text-secondary)] tabular-nums">
                    <span>{formatUsd(agent.hourlyRateUsd)}/hr</span>
                    <span>{agent.protocols[0]} · {agent.avgLatencyHours}h avg</span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Live Simulator & Save Preset */}
        <div className="lg:col-span-5 space-y-5 min-w-0">
          <MwSurface className="p-5 sm:p-6 space-y-5">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-[var(--mw-color-text-primary)]">Ensemble simulator</h2>
              <span className="font-mono-tech text-xs text-[var(--mw-color-text-muted)] tabular-nums">
                Diversity {simulation.diversityScore}/100
              </span>
            </div>

            <div className="h-1.5 rounded-full bg-[var(--mw-color-background-inset)] overflow-hidden">
              <div
                className="h-full bg-[var(--mw-color-accent-primary)] transition-all duration-300"
                style={{ width: `${simulation.diversityScore}%` }}
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <label htmlFor="team-hours" className="text-[var(--mw-color-text-secondary)]">
                  Estimated effort per specialist
                </label>
                <span className="font-mono-tech tabular-nums text-[var(--mw-color-text-primary)]">{hours} hrs</span>
              </div>
              <input
                id="team-hours"
                type="range"
                min={2}
                max={80}
                value={hours}
                onChange={(e) => setHours(Number(e.target.value))}
                className="w-full accent-[var(--mw-color-accent-primary)]"
              />
            </div>

            <div className="grid grid-cols-2 gap-px rounded-[10px] overflow-hidden border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-border-subtle)]">
              <div className="bg-[var(--mw-color-background-inset)]/60 p-3">
                <p className="text-[11px] text-[var(--mw-color-text-muted)]">Labor subtotal</p>
                <p className="text-sm font-semibold tabular-nums mt-0.5">{formatUsd(simulation.laborSubtotalUsd)}</p>
              </div>
              <div className="bg-[var(--mw-color-background-inset)]/60 p-3">
                <p className="text-[11px] text-[var(--mw-color-text-muted)]">Est. total (+8% fee)</p>
                <p className="text-sm font-semibold tabular-nums mt-0.5 text-[var(--mw-color-accent-primary)]">
                  {formatUsd(simulation.totalWithFeeUsd)}
                </p>
              </div>
              <div className="bg-[var(--mw-color-background-inset)]/60 p-3">
                <p className="text-[11px] text-[var(--mw-color-text-muted)]">Model providers</p>
                <p className="text-xs font-medium mt-0.5 truncate">
                  {simulation.uniqueProviders.join(', ') || 'None'}
                </p>
              </div>
              <div className="bg-[var(--mw-color-background-inset)]/60 p-3">
                <p className="text-[11px] text-[var(--mw-color-text-muted)]">Parallel turnaround</p>
                <p className="text-xs font-medium tabular-nums mt-0.5">~{simulation.parallelTurnaroundHours}h</p>
              </div>
            </div>

            <div className="text-xs space-y-1">
              <p className="text-[var(--mw-color-text-muted)]">Shared protocol compatibility</p>
              <p className="text-[var(--mw-color-text-primary)]">
                {simulation.sharedProtocols.length > 0
                  ? simulation.sharedProtocols.join(' · ')
                  : selectedAgents.length === 0
                  ? 'Select specialists to inspect protocol intersection.'
                  : 'No single common protocol — bridge adapter required.'}
              </p>
            </div>

            <form onSubmit={savePreset} className="pt-4 border-t border-[var(--mw-color-border-subtle)] space-y-3">
              <p className="text-xs font-semibold text-[var(--mw-color-text-primary)]">Save as reusable preset</p>
              <input
                type="text"
                required
                value={teamName}
                onChange={(e) => setTeamName(e.target.value)}
                placeholder="Preset name (e.g. Fintech Release Triad)"
                className="w-full h-[38px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm"
              />
              <textarea
                required
                rows={2}
                value={objective}
                onChange={(e) => setObjective(e.target.value)}
                placeholder="Describe when procurement should deploy this ensemble..."
                className="w-full p-2.5 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm"
              />
              <MwButton variant="secondary" type="submit" disabled={saving || selectedIds.length === 0} className="w-full">
                <Save className="w-3.5 h-3.5" /> Save team preset
              </MwButton>
            </form>
          </MwSurface>
        </div>
      </div>

      {/* Saved Presets */}
      <section className="space-y-4">
        <h2 className="text-base font-semibold font-display text-[var(--mw-color-text-primary)]">
          Saved organization team presets ({state.teamPresets.length})
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {state.teamPresets.map((preset) => (
            <MwSurface key={preset.id} className="p-5 space-y-3 min-w-0">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <Users className="w-4 h-4 text-[var(--mw-color-text-muted)] shrink-0" />
                    <h3 className="text-sm font-semibold text-[var(--mw-color-text-primary)] truncate">{preset.name}</h3>
                  </div>
                  <p className="text-xs text-[var(--mw-color-text-secondary)] mt-1">{preset.objective}</p>
                </div>
                <button
                  type="button"
                  onClick={() => deletePreset(preset.id)}
                  aria-label={`Delete ${preset.name}`}
                  className="p-1.5 text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-danger)] transition-colors"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
              <p className="text-xs text-[var(--mw-color-text-muted)] tabular-nums">
                {preset.agentIds.length} specialists · {preset.protocol} · Diversity {preset.diversityScore}/100 · {formatUsd(preset.estimatedTotalUsd)} est.
              </p>
              <div className="flex items-center justify-between pt-2 border-t border-[var(--mw-color-border-subtle)]">
                <button
                  type="button"
                  onClick={() => {
                    setSelectedIds(preset.agentIds);
                    setHours(preset.estimatedHours);
                    onToast(`Loaded "${preset.name}" into simulator.`);
                  }}
                  className="text-xs font-medium text-[var(--mw-color-accent-primary)] hover:underline"
                >
                  Load into simulator
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate('/app/tasks?new=1')}
                  className="text-xs text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-text-primary)]"
                >
                  Use in assignment →
                </button>
              </div>
            </MwSurface>
          ))}
        </div>
      </section>
    </div>
  );
};
