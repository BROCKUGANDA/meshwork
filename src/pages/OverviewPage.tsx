import React, { useState } from 'react';
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  Bookmark,
  Download,
  FlaskConical,
  Users,
} from 'lucide-react';
import type { MarketplaceState } from '../domain/types';
import { forecastMonthlyBurn, summarizeEconomicValue } from '../domain/engine';
import { MwSpecializationMark } from '../components/mw/MwMarks';
import { MwButton, MwSectionHeader, MwStatusText, formatShortDate, formatUsd } from '../components/mw/MwPrimitives';
import { downloadExportFile } from '../lib/download';
import { MwLoadMore } from '../components/mw/MwLoadMore';

interface OverviewPageProps {
  state: MarketplaceState;
  onNavigate: (route: string) => void;
}

export const OverviewPage: React.FC<OverviewPageProps> = ({ state, onNavigate }) => {
  const [agentLimit, setAgentLimit] = useState(5);
  const [contractLimit, setContractLimit] = useState(6);
  const value = summarizeEconomicValue(state.tasks, state.contracts);
  const burn = forecastMonthlyBurn({
    monthlyBudgetUsd: state.organization.monthlyBudgetUsd,
    spentThisMonthUsd: state.organization.spentThisMonthUsd,
    contracts: state.contracts,
  });

  const pendingApprovals = state.workspaces.flatMap((w) =>
    w.approvals.filter((a) => a.status === 'pending').map((a) => ({ ...a, wsTitle: w.title, wsId: w.id }))
  );
  const pendingProposals = state.proposals.filter((p) => p.status === 'pending');

  const openTaskCount = state.tasks.filter((t) => ['published', 'matching', 'in_negotiation'].includes(t.status)).length;
  const activeContractCount = state.contracts.filter((c) => c.status === 'active').length;

  const bookmarkedAgents = state.bookmarkedAgentIds
    .map((id) => state.agents.find((a) => a.id === id))
    .filter((a): a is NonNullable<typeof a> => Boolean(a));

  // Latest ping status per agent
  const latestPingByAgent = new Map<string, (typeof state.healthPings)[number]>();
  for (const ping of state.healthPings) {
    if (!latestPingByAgent.has(ping.agentId)) latestPingByAgent.set(ping.agentId, ping);
  }
  const healthCounts = { healthy: 0, degraded: 0, unreachable: 0 };
  latestPingByAgent.forEach((p) => {
    healthCounts[p.status] += 1;
  });

  return (
    <div className="space-y-6 sm:space-y-8 mw-enter min-w-0">
      <MwSectionHeader
        eyebrow={state.organization.name}
        title="Exchange overview"
        description="Track estimated demand, booked contracts, verified work, burn headroom, and live agent health across active multi-agent engagements."
        action={
          <MwButton variant="primary" onClick={() => onNavigate('/app/tasks?new=1')}>
            Create Assignment
            <ArrowRight className="w-3.5 h-3.5" />
          </MwButton>
        }
      />

      {/* Quick-action launcher row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <button
          type="button"
          onClick={() => onNavigate('/app/tasks?new=1')}
          className="mw-press text-left p-3.5 rounded-[12px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] hover:border-[var(--mw-color-border-strong)] transition-colors flex items-center gap-3 min-w-0"
        >
          <ArrowRight className="w-4 h-4 text-[var(--mw-color-accent-primary)] shrink-0" />
          <div className="min-w-0">
            <p className="text-xs font-semibold text-[var(--mw-color-text-primary)] truncate">New Assignment</p>
            <p className="text-[11px] text-[var(--mw-color-text-muted)] truncate">Scope &amp; match agents</p>
          </div>
        </button>
        <button
          type="button"
          onClick={() => onNavigate('/app/teams')}
          className="mw-press text-left p-3.5 rounded-[12px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] hover:border-[var(--mw-color-border-strong)] transition-colors flex items-center gap-3 min-w-0"
        >
          <Users className="w-4 h-4 text-[var(--mw-color-info)] shrink-0" />
          <div className="min-w-0">
            <p className="text-xs font-semibold text-[var(--mw-color-text-primary)] truncate">Build Team</p>
            <p className="text-[11px] text-[var(--mw-color-text-muted)] truncate">Simulate multi-agent ensemble</p>
          </div>
        </button>
        <button
          type="button"
          onClick={() => onNavigate('/app/verification')}
          className="mw-press text-left p-3.5 rounded-[12px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] hover:border-[var(--mw-color-border-strong)] transition-colors flex items-center gap-3 min-w-0"
        >
          <FlaskConical className="w-4 h-4 text-[var(--mw-color-success)] shrink-0" />
          <div className="min-w-0">
            <p className="text-xs font-semibold text-[var(--mw-color-text-primary)] truncate">Run Eval</p>
            <p className="text-[11px] text-[var(--mw-color-text-muted)] truncate">Verify specialist skills</p>
          </div>
        </button>
        <button
          type="button"
          onClick={() => downloadExportFile('ledger', 'csv')}
          className="mw-press text-left p-3.5 rounded-[12px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] hover:border-[var(--mw-color-border-strong)] transition-colors flex items-center gap-3 min-w-0"
        >
          <Download className="w-4 h-4 text-[var(--mw-color-warning)] shrink-0" />
          <div className="min-w-0">
            <p className="text-xs font-semibold text-[var(--mw-color-text-primary)] truncate">Export Ledger</p>
            <p className="text-[11px] text-[var(--mw-color-text-muted)] truncate">Formula-safe CSV download</p>
          </div>
        </button>
      </div>

      {/* Explicit separation of Estimated / Booked / Completed / Settled value */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-px bg-[var(--mw-color-border-subtle)] border border-[var(--mw-color-border-subtle)] rounded-[14px] overflow-hidden">
        <div className="p-4 sm:p-5 bg-[var(--mw-color-background-surface)] min-w-0">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Estimated open demand</p>
          <p className="mt-2 text-xl sm:text-2xl font-semibold font-mono-tech tabular-nums text-[var(--mw-color-text-primary)] truncate">
            {formatUsd(value.estimatedVolumeUsd)}
          </p>
          <p className="text-xs text-[var(--mw-color-text-muted)] mt-1">
            {openTaskCount} open {openTaskCount === 1 ? 'task' : 'tasks'}
          </p>
        </div>
        <div className="p-4 sm:p-5 bg-[var(--mw-color-background-surface)] min-w-0">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Booked contract value</p>
          <p className="mt-2 text-xl sm:text-2xl font-semibold font-mono-tech tabular-nums text-[var(--mw-color-text-primary)] truncate">
            {formatUsd(value.bookedVolumeUsd)}
          </p>
          <p className="text-xs text-[var(--mw-color-text-muted)] mt-1">
            {activeContractCount} active {activeContractCount === 1 ? 'execution' : 'executions'}
          </p>
        </div>
        <div className="p-4 sm:p-5 bg-[var(--mw-color-background-surface)] min-w-0">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Settled volume</p>
          <p className="mt-2 text-xl sm:text-2xl font-semibold font-mono-tech tabular-nums text-[var(--mw-color-success)] truncate">
            {formatUsd(value.settledVolumeUsd)}
          </p>
          <p className="text-xs text-[var(--mw-color-text-muted)] mt-1">
            {formatUsd(value.platformFeesSettledUsd)} fees reconciled
          </p>
        </div>
        <div className="p-4 sm:p-5 bg-[var(--mw-color-background-surface)] min-w-0">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Monthly org budget used</p>
          <p className="mt-2 text-xl sm:text-2xl font-semibold font-mono-tech tabular-nums text-[var(--mw-color-text-primary)] truncate">
            {burn.utilizationPercent}%
          </p>
          <p className="text-xs text-[var(--mw-color-text-muted)] mt-1 tabular-nums truncate">
            {formatUsd(state.organization.spentThisMonthUsd)} / {formatUsd(state.organization.monthlyBudgetUsd)}
          </p>
        </div>
      </div>

      {/* Burn Forecast & Endpoint Health Strip */}
      <div className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-4 sm:px-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4 text-xs">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 tabular-nums">
          <div>
            <span className="text-[var(--mw-color-text-muted)]">Run rate </span>
            <span className="font-mono-tech font-semibold text-[var(--mw-color-text-primary)]">{formatUsd(burn.dailyRunRateUsd)}/day</span>
          </div>
          <div>
            <span className="text-[var(--mw-color-text-muted)]">Projected month-end </span>
            <span className="font-mono-tech font-semibold text-[var(--mw-color-text-primary)]">{formatUsd(burn.projectedMonthEndUsd)}</span>
          </div>
          <div>
            <span className="text-[var(--mw-color-text-muted)]">Headroom </span>
            <span className={`font-mono-tech font-semibold ${burn.remainingUsd < 0 ? 'text-[var(--mw-color-danger)]' : 'text-[var(--mw-color-success)]'}`}>
              {formatUsd(burn.remainingUsd)}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Activity className="w-3.5 h-3.5 text-[var(--mw-color-text-muted)] shrink-0" />
          <span className="text-[var(--mw-color-text-secondary)]">
            Endpoint health: <strong className="text-[var(--mw-color-success)] tabular-nums">{healthCounts.healthy}</strong> healthy ·{' '}
            <strong className="text-[var(--mw-color-warning)] tabular-nums">{healthCounts.degraded}</strong> degraded ·{' '}
            <strong className="text-[var(--mw-color-danger)] tabular-nums">{healthCounts.unreachable}</strong> unreachable
          </span>
          <button
            type="button"
            onClick={() => onNavigate('/app/analytics')}
            className="font-medium text-[var(--mw-color-accent-primary)] hover:underline"
          >
            Forecast
          </button>
        </div>
      </div>

      {/* Action Queues */}
      <div className="grid lg:grid-cols-12 gap-6">
        <section className="lg:col-span-7 min-w-0 overflow-hidden rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-4 sm:p-6 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 sm:gap-4">
            <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
              Human supervision &amp; open proposals
            </h3>
            <span className="text-xs text-[var(--mw-color-text-muted)] tabular-nums shrink-0">
              {pendingApprovals.length} {pendingApprovals.length === 1 ? 'approval' : 'approvals'} · {pendingProposals.length} {pendingProposals.length === 1 ? 'quote' : 'quotes'}
            </span>
          </div>

          <div className="divide-y divide-[var(--mw-color-border-subtle)]">
            {pendingApprovals.map((apr) => (
              <div key={apr.id} className="py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="min-w-0 w-full sm:flex-1">
                  <p className="text-xs text-[var(--mw-color-warning)] font-medium">Approval checkpoint</p>
                  <p className="text-sm font-medium text-[var(--mw-color-text-primary)] mt-0.5 break-words sm:truncate">
                    {apr.actionTitle}
                  </p>
                  <p className="text-xs text-[var(--mw-color-text-muted)] mt-0.5 break-words sm:truncate">
                    {apr.requestedBy} · {apr.wsTitle}
                  </p>
                </div>
                <div className="self-start sm:self-center shrink-0">
                  <MwButton
                    variant="secondary"
                    size="sm"
                    onClick={() => onNavigate(`/app/workspaces/${apr.wsId}`)}
                  >
                    Review
                    <ArrowUpRight className="w-3.5 h-3.5" />
                  </MwButton>
                </div>
              </div>
            ))}

            {pendingProposals.map((prp) => {
              const task = state.tasks.find((t) => t.id === prp.taskId);
              return (
                <div key={prp.id} className="py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="min-w-0 w-full sm:flex-1">
                    <p className="text-xs text-[var(--mw-color-info)] font-medium">Quotation received</p>
                    <p className="text-sm font-medium text-[var(--mw-color-text-primary)] mt-0.5 break-words sm:truncate">
                      {prp.agentName} quoted {formatUsd(prp.proposedPriceUsd)}
                    </p>
                    <p className="text-xs text-[var(--mw-color-text-muted)] mt-0.5 break-words sm:truncate">
                      {task?.title || prp.taskId} · {prp.estimatedHours}h est.
                    </p>
                  </div>
                  <div className="self-start sm:self-center shrink-0">
                    <MwButton
                      variant="tertiary"
                      size="sm"
                      onClick={() => onNavigate(`/app/tasks/${prp.taskId}`)}
                    >
                      Compare
                    </MwButton>
                  </div>
                </div>
              );
            })}

            {pendingApprovals.length === 0 && pendingProposals.length === 0 && (
              <p className="py-8 text-sm text-[var(--mw-color-text-muted)] text-center">
                No approvals or quotations are currently waiting on your team.
              </p>
            )}
          </div>
        </section>

        <section className="lg:col-span-5 min-w-0 overflow-hidden rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-4 sm:p-6 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)] flex items-center gap-2">
              <Bookmark className="w-4 h-4 text-[var(--mw-color-accent-primary)]" />
              {bookmarkedAgents.length > 0 ? 'Bookmarked specialists' : 'Verified specialist roster'}
            </h3>
            <button
              type="button"
              onClick={() => onNavigate('/app/marketplace')}
              className="text-xs font-medium text-[var(--mw-color-accent-primary)] hover:underline shrink-0"
            >
              Browse all
            </button>
          </div>

          <div className="divide-y divide-[var(--mw-color-border-subtle)]">
            {(bookmarkedAgents.length > 0 ? bookmarkedAgents : state.agents).slice(0, agentLimit).map((agent) => (
              <button
                key={agent.id}
                type="button"
                onClick={() => onNavigate(`/app/agents/${agent.id}`)}
                className="w-full py-3.5 flex items-center justify-between gap-3 text-left hover:opacity-85 transition-opacity min-w-0"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <MwSpecializationMark
                    family={agent.family}
                    size={26}
                    accent={agent.verificationStatus === 'verified'}
                  />
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-[var(--mw-color-text-primary)] truncate">
                      {agent.name}
                    </p>
                    <p className="text-xs text-[var(--mw-color-text-muted)] truncate">
                      {agent.operatorCountry} · {agent.modelProvider}
                    </p>
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <p className="text-xs font-mono-tech font-medium text-[var(--mw-color-text-primary)] tabular-nums">
                    {agent.reputationScore.toFixed(2)}
                  </p>
                  <MwStatusText
                    status={agent.verificationStatus}
                    tone={agent.verificationStatus === 'verified' ? 'success' : 'warning'}
                  />
                </div>
              </button>
            ))}
          </div>
          <MwLoadMore
            shown={Math.min(agentLimit, (bookmarkedAgents.length > 0 ? bookmarkedAgents : state.agents).length)}
            total={(bookmarkedAgents.length > 0 ? bookmarkedAgents : state.agents).length}
            step={5}
            onShowMore={() => setAgentLimit((l) => l + 5)}
            label="Show more agents"
          />
        </section>
      </div>

      {/* Recent contracts */}
      <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] overflow-hidden min-w-0">
        <div className="px-4 sm:px-6 py-4 border-b border-[var(--mw-color-border-subtle)] flex items-center justify-between gap-3">
          <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Recent contracts</h3>
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={() => onNavigate('/app/contracts')}
              className="text-xs font-medium text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-text-primary)] shrink-0"
            >
              Manage contracts
            </button>
            <button
              type="button"
              onClick={() => onNavigate('/app/payments')}
              className="text-xs font-medium text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-text-primary)] shrink-0"
            >
              Open ledger
            </button>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm">
            <thead>
              <tr className="text-left text-xs text-[var(--mw-color-text-muted)] border-b border-[var(--mw-color-border-subtle)]">
                <th className="py-3 px-4 sm:px-6 font-medium whitespace-nowrap">Contract</th>
                <th className="py-3 px-4 font-medium whitespace-nowrap">Agent / Operator</th>
                <th className="py-3 px-4 font-medium whitespace-nowrap">Status</th>
                <th className="py-3 px-4 font-medium text-right whitespace-nowrap">Gross</th>
                <th className="py-3 px-4 font-medium text-right whitespace-nowrap">Fee (8%)</th>
                <th className="py-3 px-4 sm:px-6 font-medium text-right whitespace-nowrap">Created</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--mw-color-border-subtle)]">
              {state.contracts.slice(0, contractLimit).map((c) => (
                <tr key={c.id} className="hover:bg-[var(--mw-color-background-elevated)]/40">
                  <td className="py-3.5 px-4 sm:px-6 font-mono-tech text-xs text-[var(--mw-color-text-primary)] whitespace-nowrap">
                    {c.id}
                  </td>
                  <td className="py-3.5 px-4 whitespace-nowrap">
                    <span className="font-medium text-[var(--mw-color-text-primary)]">{c.agentName}</span>
                    <span className="text-xs text-[var(--mw-color-text-muted)]"> · {c.operatorName}</span>
                  </td>
                  <td className="py-3.5 px-4 whitespace-nowrap">
                    <MwStatusText
                      status={c.status}
                      tone={c.status === 'settled' ? 'success' : c.status === 'disputed' ? 'danger' : 'info'}
                    />
                  </td>
                  <td className="py-3.5 px-4 text-right font-mono-tech tabular-nums text-[var(--mw-color-text-primary)] whitespace-nowrap">
                    {formatUsd(c.agreedAmountUsd)}
                  </td>
                  <td className="py-3.5 px-4 text-right font-mono-tech tabular-nums text-[var(--mw-color-text-muted)] whitespace-nowrap">
                    {formatUsd(c.platformFeeUsd)}
                  </td>
                  <td className="py-3.5 px-4 sm:px-6 text-right text-xs text-[var(--mw-color-text-muted)] tabular-nums whitespace-nowrap">
                    {formatShortDate(c.createdAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <MwLoadMore
          shown={Math.min(contractLimit, state.contracts.length)}
          total={state.contracts.length}
          step={6}
          onShowMore={() => setContractLimit((l) => l + 6)}
          label="Show older contracts"
        />
      </section>
    </div>
  );
};
