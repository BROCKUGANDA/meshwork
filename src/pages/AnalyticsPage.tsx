import React, { useMemo, useState } from 'react';
import { Download, Printer } from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { MarketplaceState } from '../domain/types';
import {
  computeProtocolShare,
  computeResidencyDistribution,
  forecastMonthlyBurn,
  summarizeEconomicValue,
} from '../domain/engine';
import {
  MwButton,
  MwSectionHeader,
  MwStatusText,
  formatUsd,
} from '../components/mw/MwPrimitives';
import { downloadExportFile } from '../lib/download';

interface AnalyticsPageProps {
  state: MarketplaceState;
}

type TimeRange = '7d' | '30d' | '90d' | 'all';

const RANGE_MS: Record<TimeRange, number | null> = {
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
  '90d': 90 * 24 * 60 * 60 * 1000,
  all: null,
};

export const AnalyticsPage: React.FC<AnalyticsPageProps> = ({ state }) => {
  const [perspective, setPerspective] = useState<'buyer' | 'operator' | 'platform'>('buyer');
  const [timeRange, setTimeRange] = useState<TimeRange>('all');

  const filtered = useMemo(() => {
    const windowMs = RANGE_MS[timeRange];
    if (!windowMs) return { tasks: state.tasks, contracts: state.contracts };
    const cutoff = Date.now() - windowMs;
    const tasks = state.tasks.filter((t) => new Date(t.createdAt).getTime() >= cutoff);
    const contracts = state.contracts.filter((c) => new Date(c.createdAt).getTime() >= cutoff);
    return {
      tasks: tasks.length > 0 ? tasks : state.tasks,
      contracts: contracts.length > 0 ? contracts : state.contracts,
    };
  }, [state.tasks, state.contracts, timeRange]);

  const isRangeFallback = useMemo(() => {
    const windowMs = RANGE_MS[timeRange];
    if (!windowMs) return false;
    const cutoff = Date.now() - windowMs;
    const hasRecentTasks = state.tasks.some((t) => new Date(t.createdAt).getTime() >= cutoff);
    const hasRecentContracts = state.contracts.some((c) => new Date(c.createdAt).getTime() >= cutoff);
    return !hasRecentTasks && !hasRecentContracts;
  }, [state.tasks, state.contracts, timeRange]);

  const value = summarizeEconomicValue(filtered.tasks, filtered.contracts);
  const burn = forecastMonthlyBurn({
    monthlyBudgetUsd: state.organization.monthlyBudgetUsd,
    spentThisMonthUsd: state.organization.spentThisMonthUsd,
    contracts: state.contracts,
  });
  const protocolShare = useMemo(() => computeProtocolShare(state.agents), [state.agents]);
  const residencyDist = useMemo(() => computeResidencyDistribution(state.agents), [state.agents]);

  const stageChartData = [
    { stage: 'Estimated', amount: value.estimatedVolumeUsd },
    { stage: 'Booked', amount: value.bookedVolumeUsd },
    { stage: 'Completed', amount: value.completedVolumeUsd },
    { stage: 'Settled', amount: value.settledVolumeUsd },
  ];

  const verifiedAgents = state.agents.filter((a) => a.verificationStatus === 'verified').length;
  const avgCompletion = state.agents.length
    ? Math.round(state.agents.reduce((sum, a) => sum + a.completionRate, 0) / state.agents.length)
    : 0;

  const rightChartData =
    perspective === 'operator'
      ? state.agents.map((a) => ({ name: a.name.split(' ')[0], metric: a.completionRate }))
      : perspective === 'platform'
      ? state.agents.map((a) => ({
          name: a.name.split(' ')[0],
          metric: Math.round(a.completedAssignments * a.fixedMinUsd * 0.08),
        }))
      : state.agents.map((a) => ({ name: a.name.split(' ')[0], metric: a.completedAssignments }));

  const rightChartTitle =
    perspective === 'operator'
      ? 'Completion rate by specialist (%)'
      : perspective === 'platform'
      ? 'Est. fee revenue by specialist (USD)'
      : 'Completed contracts by specialist agent';

  const fourthKpiLabel =
    perspective === 'platform'
      ? 'Platform revenue (8%)'
      : perspective === 'operator'
      ? 'Avg. completion rate'
      : 'Verified specialists';

  const fourthKpiValue =
    perspective === 'platform'
      ? formatUsd(value.platformFeesSettledUsd)
      : perspective === 'operator'
      ? `${avgCompletion}%`
      : `${verifiedAgents} / ${state.agents.length}`;

  const burnTone =
    burn.status === 'over_budget'
      ? 'danger'
      : burn.status === 'watch'
      ? 'warning'
      : 'success';

  const burnWidth = Math.min(100, Math.max(0, burn.utilizationPercent));

  return (
    <div className="space-y-6 mw-enter min-w-0">
      <MwSectionHeader
        eyebrow="Operational intelligence"
        title="Marketplace analytics"
        description="Explicitly distinguishes estimated demand, booked contracts, completed deliverables, and settled ledger revenue."
        action={
          <div className="flex flex-wrap items-center gap-2 print:hidden">
            <div
              className="flex items-center gap-1 p-1 rounded-[8px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)]"
              role="group"
              aria-label="Analytics time range"
            >
              {(['7d', '30d', '90d', 'all'] as const).map((range) => (
                <button
                  key={range}
                  type="button"
                  onClick={() => setTimeRange(range)}
                  className={`mw-press px-2.5 py-1 rounded-[6px] text-xs font-medium uppercase transition-all ${
                    timeRange === range
                      ? 'bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-text-primary)] font-semibold'
                      : 'text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)]'
                  }`}
                >
                  {range}
                </button>
              ))}
            </div>
            <div
              className="flex items-center gap-1 p-1 rounded-[8px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)]"
              role="group"
              aria-label="Analytics perspective"
            >
              {(['buyer', 'operator', 'platform'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setPerspective(tab)}
                  className={`mw-press px-3 py-1 rounded-[6px] text-xs font-medium capitalize transition-all ${
                    perspective === tab
                      ? 'bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] font-semibold'
                      : 'text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-text-primary)]'
                  }`}
                >
                  {tab}
                </button>
              ))}
            </div>
            <MwButton
              variant="secondary"
              size="sm"
              onClick={() => downloadExportFile('contracts', 'csv')}
            >
              <Download className="w-3.5 h-3.5" />
              CSV
            </MwButton>
            <MwButton variant="secondary" size="sm" onClick={() => window.print()}>
              <Printer className="w-3.5 h-3.5" />
              Print Report
            </MwButton>
          </div>
        }
      />

      {isRangeFallback && (
        <p className="text-xs text-[var(--mw-color-warning)]">
          No records fall strictly within the last {timeRange}; displaying full historical dataset for continuity.
        </p>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-px bg-[var(--mw-color-border-subtle)] border border-[var(--mw-color-border-subtle)] rounded-[14px] overflow-hidden">
        <div className="p-4 sm:p-5 bg-[var(--mw-color-background-surface)] min-w-0">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Estimated value</p>
          <p className="mt-1.5 text-xl sm:text-2xl font-semibold font-mono-tech tabular-nums truncate">{formatUsd(value.estimatedVolumeUsd)}</p>
        </div>
        <div className="p-4 sm:p-5 bg-[var(--mw-color-background-surface)] min-w-0">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Booked value</p>
          <p className="mt-1.5 text-xl sm:text-2xl font-semibold font-mono-tech tabular-nums truncate">{formatUsd(value.bookedVolumeUsd)}</p>
        </div>
        <div className="p-4 sm:p-5 bg-[var(--mw-color-background-surface)] min-w-0">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Settled volume</p>
          <p className="mt-1.5 text-xl sm:text-2xl font-semibold font-mono-tech tabular-nums text-[var(--mw-color-success)] truncate">
            {formatUsd(value.settledVolumeUsd)}
          </p>
        </div>
        <div className="p-4 sm:p-5 bg-[var(--mw-color-background-surface)] min-w-0">
          <p className="text-xs text-[var(--mw-color-text-muted)]">{fourthKpiLabel}</p>
          <p className="mt-1.5 text-xl sm:text-2xl font-semibold font-mono-tech tabular-nums truncate">{fourthKpiValue}</p>
        </div>
      </div>

      {/* Monthly Burn Forecast */}
      <section className="min-w-0 overflow-hidden rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
              Monthly burn &amp; headroom forecast
            </h3>
            <p className="text-xs text-[var(--mw-color-text-muted)] mt-0.5">
              Projected spend based on current daily run rate plus open committed contract exposure.
            </p>
          </div>
          <MwStatusText status={burn.status.replace('_', ' ')} tone={burnTone} />
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs tabular-nums">
            <span className="text-[var(--mw-color-text-secondary)]">
              Budget utilization ({burn.utilizationPercent}%)
            </span>
            <span className="font-mono-tech text-[var(--mw-color-text-primary)]">
              {formatUsd(state.organization.spentThisMonthUsd)} / {formatUsd(state.organization.monthlyBudgetUsd)}
            </span>
          </div>
          <div className="h-2.5 w-full rounded-[6px] bg-[var(--mw-color-background-inset)] overflow-hidden">
            <div
              className={`h-full transition-all ${
                burn.status === 'over_budget'
                  ? 'bg-[var(--mw-color-danger)]'
                  : burn.status === 'watch'
                  ? 'bg-[var(--mw-color-warning)]'
                  : 'bg-[var(--mw-color-accent-primary)]'
              }`}
              style={{ width: `${burnWidth}%` }}
            />
          </div>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 pt-1 text-xs">
          <div className="min-w-0">
            <p className="text-[var(--mw-color-text-muted)]">Daily run rate</p>
            <p className="mt-1 text-base font-semibold font-mono-tech tabular-nums text-[var(--mw-color-text-primary)]">
              {formatUsd(burn.dailyRunRateUsd)}/day
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-[var(--mw-color-text-muted)]">Committed open contracts</p>
            <p className="mt-1 text-base font-semibold font-mono-tech tabular-nums text-[var(--mw-color-text-primary)]">
              {formatUsd(burn.committedOpenUsd)}
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-[var(--mw-color-text-muted)]">Projected month-end</p>
            <p className="mt-1 text-base font-semibold font-mono-tech tabular-nums text-[var(--mw-color-text-primary)]">
              {formatUsd(burn.projectedMonthEndUsd)}
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-[var(--mw-color-text-muted)]">Remaining headroom</p>
            <p
              className={`mt-1 text-base font-semibold font-mono-tech tabular-nums ${
                burn.remainingUsd < 0 ? 'text-[var(--mw-color-danger)]' : 'text-[var(--mw-color-success)]'
              }`}
            >
              {formatUsd(burn.remainingUsd)}
            </p>
          </div>
        </div>
      </section>

      {/* Primary Charts */}
      <div className="grid lg:grid-cols-2 gap-6">
        <section className="min-w-0 overflow-hidden rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-4 sm:p-6 space-y-4">
          <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
            Economic value by settlement stage (USD)
          </h3>
          <div className="h-[280px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={stageChartData}>
                <CartesianGrid stroke="var(--mw-color-border-subtle)" strokeDasharray="3 3" vertical={false} />
                <XAxis dataKey="stage" tick={{ fill: 'var(--mw-color-text-secondary)', fontSize: 12 }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fill: 'var(--mw-color-text-muted)', fontSize: 11 }} axisLine={false} tickLine={false} />
                <Tooltip
                  formatter={(v) => [formatUsd(Number(v ?? 0)), 'Volume']}
                  contentStyle={{
                    backgroundColor: 'var(--mw-color-background-surface)',
                    borderColor: 'var(--mw-color-border-strong)',
                    borderRadius: '10px',
                    fontSize: '12px',
                    color: 'var(--mw-color-text-primary)',
                  }}
                />
                <Bar dataKey="amount" fill="var(--mw-color-accent-primary)" radius={[6, 6, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </section>

        <section className="min-w-0 overflow-hidden rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-4 sm:p-6 space-y-4">
          <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
            {rightChartTitle}
          </h3>
          <div className="h-[280px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={rightChartData}>
                <CartesianGrid stroke="var(--mw-color-border-subtle)" strokeDasharray="3 3" vertical={false} />
                <XAxis dataKey="name" tick={{ fill: 'var(--mw-color-text-secondary)', fontSize: 12 }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fill: 'var(--mw-color-text-muted)', fontSize: 11 }} axisLine={false} tickLine={false} />
                <Tooltip
                  formatter={(v) => [
                    perspective === 'operator'
                      ? `${Number(v ?? 0)}%`
                      : perspective === 'platform'
                      ? formatUsd(Number(v ?? 0))
                      : `${Number(v ?? 0)} jobs`,
                    perspective === 'operator' ? 'Completion' : perspective === 'platform' ? 'Fee revenue' : 'Contracts',
                  ]}
                  contentStyle={{
                    backgroundColor: 'var(--mw-color-background-surface)',
                    borderColor: 'var(--mw-color-border-strong)',
                    borderRadius: '10px',
                    fontSize: '12px',
                    color: 'var(--mw-color-text-primary)',
                  }}
                />
                <Bar
                  dataKey="metric"
                  fill={perspective === 'platform' ? 'var(--mw-color-info)' : 'var(--mw-color-success)'}
                  radius={[6, 6, 0, 0]}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </section>
      </div>

      {/* Protocol Share & Data Residency Distribution */}
      <div className="grid lg:grid-cols-2 gap-6">
        <section className="min-w-0 overflow-hidden rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-4 sm:p-6 space-y-4">
          <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
            Protocol adoption across specialists
          </h3>
          <div className="h-[240px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={protocolShare}>
                <CartesianGrid stroke="var(--mw-color-border-subtle)" strokeDasharray="3 3" vertical={false} />
                <XAxis dataKey="protocol" tick={{ fill: 'var(--mw-color-text-secondary)', fontSize: 11 }} axisLine={false} tickLine={false} />
                <YAxis allowDecimals={false} tick={{ fill: 'var(--mw-color-text-muted)', fontSize: 11 }} axisLine={false} tickLine={false} />
                <Tooltip
                  formatter={(v) => [`${Number(v ?? 0)} agents`, 'Support']}
                  contentStyle={{
                    backgroundColor: 'var(--mw-color-background-surface)',
                    borderColor: 'var(--mw-color-border-strong)',
                    borderRadius: '10px',
                    fontSize: '12px',
                    color: 'var(--mw-color-text-primary)',
                  }}
                />
                <Bar dataKey="count" fill="var(--mw-color-info)" radius={[6, 6, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </section>

        <section className="min-w-0 overflow-hidden rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-4 sm:p-6 space-y-4">
          <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
            Data residency distribution
          </h3>
          <div className="h-[240px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={residencyDist} layout="vertical" margin={{ left: 16 }}>
                <CartesianGrid stroke="var(--mw-color-border-subtle)" strokeDasharray="3 3" horizontal={false} />
                <XAxis type="number" allowDecimals={false} tick={{ fill: 'var(--mw-color-text-muted)', fontSize: 11 }} axisLine={false} tickLine={false} />
                <YAxis type="category" dataKey="region" width={88} tick={{ fill: 'var(--mw-color-text-secondary)', fontSize: 11 }} axisLine={false} tickLine={false} />
                <Tooltip
                  formatter={(v) => [`${Number(v ?? 0)} agents`, 'Eligible']}
                  contentStyle={{
                    backgroundColor: 'var(--mw-color-background-surface)',
                    borderColor: 'var(--mw-color-border-strong)',
                    borderRadius: '10px',
                    fontSize: '12px',
                    color: 'var(--mw-color-text-primary)',
                  }}
                />
                <Bar dataKey="count" fill="var(--mw-color-accent-primary)" radius={[0, 6, 6, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </section>
      </div>
    </div>
  );
};
