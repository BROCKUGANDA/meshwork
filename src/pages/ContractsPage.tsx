import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileText,
  GitCommitHorizontal,
  Plus,
  Printer,
  RotateCcw,
} from 'lucide-react';
import type { Contract, InvoiceRecord, MarketplaceState } from '../domain/types';
import { computeContractSlaMetrics } from '../domain/engine';
import { apiRequest } from '../lib/api';
import { downloadExportFile } from '../lib/download';
import {
  MwButton,
  MwEmptyState,
  MwModal,
  MwSectionHeader,
  MwStatusText,
  MwSurface,
  formatShortDate,
  formatUsd,
} from '../components/mw/MwPrimitives';

interface ContractsPageProps {
  state: MarketplaceState;
  onNavigate: (route: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: 'success' | 'error') => void;
}

const STATUS_FILTERS: Array<{ value: string; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'authorized', label: 'Authorized' },
  { value: 'pending_acceptance', label: 'Pending Acceptance' },
  { value: 'settled', label: 'Settled' },
  { value: 'disputed', label: 'Disputed' },
  { value: 'refunded', label: 'Refunded' },
];

export const ContractsPage: React.FC<ContractsPageProps> = ({
  state,
  onNavigate,
  onRefresh,
  onToast,
}) => {
  const [statusFilter, setStatusFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string>(state.contracts[0]?.id || '');

  const [amendOpen, setAmendOpen] = useState(false);
  const [amendDelta, setAmendDelta] = useState('500');
  const [amendSummary, setAmendSummary] = useState('');
  const [amendMilestone, setAmendMilestone] = useState('');

  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');

  const [invoiceModal, setInvoiceModal] = useState<InvoiceRecord | null>(null);
  const [invoiceTaxRate, setInvoiceTaxRate] = useState(0);
  const [busy, setBusy] = useState(false);

  const filteredContracts = useMemo(() => {
    const q = query.trim().toLowerCase();
    return state.contracts.filter((c) => {
      if (statusFilter !== 'all' && c.status !== statusFilter) return false;
      if (q) {
        return `${c.id} ${c.agentName} ${c.operatorName} ${c.scopeSnapshot}`.toLowerCase().includes(q);
      }
      return true;
    });
  }, [state.contracts, statusFilter, query]);

  // A stale or unknown id must never silently arm money actions on the first
  // list item: reject it (null detail) instead.
  const selectedContract = state.contracts.find((c) => c.id === selectedId) || null;
  const sla = selectedContract ? computeContractSlaMetrics(selectedContract) : null;
  const linkedWorkspace = selectedContract
    ? state.workspaces.find((w) => w.contractId === selectedContract.id)
    : undefined;

  const totals = useMemo(() => {
    const gross = state.contracts.reduce((s, c) => s + c.agreedAmountUsd, 0);
    const settled = state.contracts
      .filter((c) => c.status === 'settled')
      .reduce((s, c) => s + c.agreedAmountUsd, 0);
    const openEscrow = state.contracts
      .filter((c) => ['authorized', 'active', 'pending_acceptance'].includes(c.status))
      .reduce((s, c) => s + computeContractSlaMetrics(c).remainingEscrowUsd, 0);
    const amendments = state.contracts.reduce((s, c) => s + c.changeHistory.length, 0);
    return { gross, settled, openEscrow, amendments };
  }, [state.contracts]);

  const updateMilestone = async (contract: Contract, msId: string, status: 'in_progress' | 'verified' | 'paid') => {
    setBusy(true);
    try {
      const res = await apiRequest<{ ledgerResult: { inserted: number } }>(
        `/api/v1/contracts/${contract.id}/milestones/${msId}/status`,
        { method: 'POST', body: JSON.stringify({ status }) }
      );
      await onRefresh();
      onToast(
        status === 'paid'
          ? `Milestone paid — ${res.ledgerResult.inserted} idempotent ledger entries posted.`
          : `Milestone updated to ${status}.`
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Unable to update milestone', 'error');
    } finally {
      setBusy(false);
    }
  };

  const submitAmendment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedContract) return;
    setBusy(true);
    try {
      await apiRequest(`/api/v1/contracts/${selectedContract.id}/amend`, {
        method: 'POST',
        body: JSON.stringify({
          deltaAmountUsd: Number(amendDelta),
          summary: amendSummary,
          addMilestoneTitle: amendMilestone.trim() || undefined,
        }),
      });
      await onRefresh();
      setAmendOpen(false);
      setAmendSummary('');
      setAmendMilestone('');
      onToast('Contract change order recorded in immutable history.');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Amendment failed', 'error');
    } finally {
      setBusy(false);
    }
  };

  const submitCancel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedContract) return;
    setBusy(true);
    try {
      const res = await apiRequest<{ refundAmountUsd: number }>(
        `/api/v1/contracts/${selectedContract.id}/cancel`,
        { method: 'POST', body: JSON.stringify({ reason: cancelReason || 'Cancelled by buyer' }) }
      );
      await onRefresh();
      setCancelOpen(false);
      setCancelReason('');
      onToast(`Contract closed. Refunded ${formatUsd(res.refundAmountUsd)} to buyer ledger.`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Cancellation failed', 'error');
    } finally {
      setBusy(false);
    }
  };

  const openInvoice = async (contractId: string, taxRate = invoiceTaxRate) => {
    try {
      const inv = await apiRequest<InvoiceRecord>(
        `/api/v1/contracts/${contractId}/invoice?taxRate=${taxRate}`
      );
      setInvoiceModal(inv);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to load invoice', 'error');
    }
  };

  const handleExport = async (format: 'csv' | 'json') => {
    try {
      await downloadExportFile('contracts', format);
      onToast(`Downloaded contracts export (${format.toUpperCase()}).`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Export failed', 'error');
    }
  };

  return (
    <div className="space-y-8 mw-enter">
      <MwSectionHeader
        eyebrow="Commercial lifecycle"
        title="Contracts & Change Orders"
        description="Track milestones, issue partial idempotent settlements, amend scope, generate invoices, and review audit history."
        action={
          <div className="flex flex-wrap items-center gap-2">
            <MwButton variant="secondary" size="sm" onClick={() => handleExport('csv')}>
              <Download className="w-3.5 h-3.5" /> CSV
            </MwButton>
            <MwButton variant="secondary" size="sm" onClick={() => handleExport('json')}>
              <Download className="w-3.5 h-3.5" /> JSON
            </MwButton>
          </div>
        }
      />

      {/* Hairline 4-column KPI strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-px rounded-[14px] overflow-hidden border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-border-subtle)]">
        {[
          { label: 'Contracted gross', value: formatUsd(totals.gross) },
          { label: 'Remaining escrow', value: formatUsd(totals.openEscrow) },
          { label: 'Finalized settled', value: formatUsd(totals.settled) },
          { label: 'Logged change events', value: String(totals.amendments) },
        ].map((k) => (
          <div key={k.label} className="bg-[var(--mw-color-background-surface)] p-4 sm:p-5 min-w-0">
            <p className="text-xs text-[var(--mw-color-text-muted)] truncate">{k.label}</p>
            <p className="mt-1 text-xl sm:text-2xl font-semibold font-display tabular-nums text-[var(--mw-color-text-primary)] truncate">
              {k.value}
            </p>
          </div>
        ))}
      </div>

      {/* Filters */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 p-1 rounded-[10px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)]">
          {STATUS_FILTERS.map((f) => (
            <button
              key={f.value}
              type="button"
              onClick={() => setStatusFilter(f.value)}
              className={`px-3 py-1.5 rounded-[7px] text-xs font-medium whitespace-nowrap transition-colors ${
                statusFilter === f.value
                  ? 'bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-text-primary)]'
                  : 'text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)]'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search contract ID, agent, operator..."
          className="h-[38px] w-full md:w-[280px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] text-sm text-[var(--mw-color-text-primary)] placeholder:text-[var(--mw-color-text-muted)] focus:outline-none focus:border-[var(--mw-color-accent-primary)]"
        />
      </div>

      {filteredContracts.length === 0 ? (
        <MwEmptyState
          title="No matching contracts"
          description="Adjust your status filter or search query, or award a proposal in Tasks & Matching."
          action={<MwButton onClick={() => onNavigate('/app/tasks')}>Open Tasks & Matching</MwButton>}
        />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Contract List */}
          <div className="lg:col-span-5 space-y-2 min-w-0">
            {filteredContracts.map((c) => {
              const active = selectedContract?.id === c.id;
              const cSla = computeContractSlaMetrics(c);
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setSelectedId(c.id)}
                  className={`w-full text-left p-4 rounded-[12px] border transition-colors min-w-0 ${
                    active
                      ? 'border-[var(--mw-color-accent-primary)] bg-[var(--mw-color-background-elevated)]/60'
                      : 'border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] hover:border-[var(--mw-color-border-strong)]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-mono-tech text-xs text-[var(--mw-color-text-muted)]">{c.id}</p>
                      <p className="text-sm font-semibold text-[var(--mw-color-text-primary)] truncate mt-0.5">
                        {c.agentName}
                      </p>
                      <p className="text-xs text-[var(--mw-color-text-secondary)] truncate">
                        {c.operatorName} · {cSla.milestoneCompletionPct}% milestones verified
                      </p>
                    </div>
                    <div className="text-right shrink-0">
                      <p className="text-sm font-semibold tabular-nums text-[var(--mw-color-text-primary)]">
                        {formatUsd(c.agreedAmountUsd)}
                      </p>
                      <MwStatusText
                        tone={
                          c.status === 'settled'
                            ? 'success'
                            : c.status === 'disputed' || c.status === 'refunded'
                            ? 'danger'
                            : 'accent'
                        }
                        status={c.status}
                      />
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Contract Detail */}
          {!selectedContract && selectedId ? (
            <div className="lg:col-span-7 space-y-5 min-w-0">
              <MwEmptyState
                title="Contract not found"
                description="This contract no longer exists or is outside your scope. Pick one from the list."
              />
            </div>
          ) : null}
          {selectedContract && sla && (
            <div className="lg:col-span-7 space-y-5 min-w-0">
              <MwSurface className="p-5 sm:p-6 space-y-5">
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                  <div className="min-w-0">
                    <p className="font-mono-tech text-xs text-[var(--mw-color-text-muted)]">
                      {selectedContract.id} · Intent {selectedContract.paymentIntentId}
                    </p>
                    <h2 className="text-xl font-semibold font-display text-[var(--mw-color-text-primary)] mt-1">
                      {selectedContract.agentName}
                    </h2>
                    <p className="text-sm text-[var(--mw-color-text-secondary)] mt-1">
                      {selectedContract.scopeSnapshot}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2 shrink-0">
                    <MwButton variant="secondary" size="sm" onClick={() => openInvoice(selectedContract.id)}>
                      <FileText className="w-3.5 h-3.5" /> Invoice
                    </MwButton>
                    {!['settled', 'cancelled', 'refunded'].includes(selectedContract.status) && (
                      <MwButton variant="secondary" size="sm" onClick={() => setAmendOpen(true)}>
                        <Plus className="w-3.5 h-3.5" /> Amend
                      </MwButton>
                    )}
                  </div>
                </div>

                {/* Financial breakdown */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 pt-4 border-t border-[var(--mw-color-border-subtle)]">
                  <div>
                    <p className="text-[11px] text-[var(--mw-color-text-muted)]">Agreed gross</p>
                    <p className="text-sm font-semibold tabular-nums mt-0.5">{formatUsd(selectedContract.agreedAmountUsd)}</p>
                  </div>
                  <div>
                    <p className="text-[11px] text-[var(--mw-color-text-muted)]">Platform fee ({Math.round(selectedContract.platformFeeRate * 100)}%)</p>
                    <p className="text-sm font-semibold tabular-nums mt-0.5">{formatUsd(selectedContract.platformFeeUsd)}</p>
                  </div>
                  <div>
                    <p className="text-[11px] text-[var(--mw-color-text-muted)]">Operator payout</p>
                    <p className="text-sm font-semibold tabular-nums mt-0.5">{formatUsd(selectedContract.operatorPayoutUsd)}</p>
                  </div>
                  <div>
                    <p className="text-[11px] text-[var(--mw-color-text-muted)]">Escrow remaining</p>
                    <p className="text-sm font-semibold tabular-nums mt-0.5">{formatUsd(sla.remainingEscrowUsd)}</p>
                  </div>
                </div>

                {/* Milestones */}
                <div className="pt-4 border-t border-[var(--mw-color-border-subtle)] space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-[var(--mw-color-text-primary)]">
                      Milestones ({sla.paidMilestones}/{sla.totalMilestones} paid)
                    </h3>
                    <span className="text-xs font-mono-tech text-[var(--mw-color-text-muted)] tabular-nums">
                      {sla.milestoneCompletionPct}% verified
                    </span>
                  </div>
                  <div className="h-1.5 rounded-full bg-[var(--mw-color-background-inset)] overflow-hidden">
                    <div
                      className="h-full bg-[var(--mw-color-accent-primary)] transition-all duration-300"
                      style={{ width: `${sla.milestoneCompletionPct}%` }}
                    />
                  </div>
                  {selectedContract.milestones.length === 0 ? (
                    <p className="text-xs text-[var(--mw-color-text-muted)]">
                      Single-lump settlement contract. No milestone splits configured.
                    </p>
                  ) : (
                    <div className="divide-y divide-[var(--mw-color-border-subtle)]">
                      {selectedContract.milestones.map((m) => (
                        <div key={m.id} className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-[var(--mw-color-text-primary)] truncate">
                              {m.title}
                            </p>
                            <p className="text-xs text-[var(--mw-color-text-muted)] tabular-nums">
                              {formatUsd(m.amountUsd)} · Status: {m.status.replace('_', ' ')}
                            </p>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            {m.status === 'pending' && (
                              <MwButton
                                variant="secondary"
                                size="sm"
                                disabled={busy}
                                onClick={() => updateMilestone(selectedContract, m.id, 'in_progress')}
                              >
                                Start
                              </MwButton>
                            )}
                            {(m.status === 'pending' || m.status === 'in_progress') && (
                              <MwButton
                                variant="secondary"
                                size="sm"
                                disabled={busy}
                                onClick={() => updateMilestone(selectedContract, m.id, 'verified')}
                              >
                                <CheckCircle2 className="w-3.5 h-3.5" /> Verify
                              </MwButton>
                            )}
                            {m.status === 'verified' &&
                              !['cancelled', 'refunded', 'disputed'].includes(selectedContract.status) && (
                              <MwButton
                                variant="primary"
                                size="sm"
                                disabled={busy}
                                onClick={() => updateMilestone(selectedContract, m.id, 'paid')}
                              >
                                Pay {formatUsd(m.amountUsd)}
                              </MwButton>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Linked actions */}
                <div className="pt-4 border-t border-[var(--mw-color-border-subtle)] flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap gap-2">
                    {linkedWorkspace && (
                      <MwButton variant="secondary" size="sm" onClick={() => onNavigate(`/app/workspaces/${linkedWorkspace.id}`)}>
                        Open Workspace
                      </MwButton>
                    )}
                    <MwButton variant="secondary" size="sm" onClick={() => onNavigate(`/app/agents/${selectedContract.agentId}`)}>
                      View Agent
                    </MwButton>
                  </div>
                  {!['settled', 'cancelled', 'refunded'].includes(selectedContract.status) && (
                    <button
                      type="button"
                      onClick={() => setCancelOpen(true)}
                      className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--mw-color-danger)] hover:underline"
                    >
                      <RotateCcw className="w-3.5 h-3.5" /> Cancel & refund escrow
                    </button>
                  )}
                </div>
              </MwSurface>

              {/* Change History Timeline */}
              <MwSurface className="p-5 sm:p-6 space-y-4">
                <h3 className="text-sm font-semibold text-[var(--mw-color-text-primary)]">
                  Immutable change history
                </h3>
                {selectedContract.changeHistory.length === 0 ? (
                  <p className="text-xs text-[var(--mw-color-text-muted)]">No amendments recorded since contract authorization.</p>
                ) : (
                  <div className="space-y-3">
                    {[...selectedContract.changeHistory].reverse().map((ev) => (
                      <div key={ev.id} className="flex items-start gap-3 text-xs">
                        <GitCommitHorizontal className="w-4 h-4 text-[var(--mw-color-text-muted)] shrink-0 mt-0.5" />
                        <div className="min-w-0">
                          <p className="text-[var(--mw-color-text-primary)]">{ev.summary}</p>
                          <p className="text-[var(--mw-color-text-muted)] mt-0.5">
                            {ev.actor} · {formatShortDate(ev.timestamp)}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </MwSurface>
            </div>
          )}
        </div>
      )}

      {/* Amend Contract Modal */}
      <MwModal open={amendOpen} onClose={() => setAmendOpen(false)} title="Issue contract change order">
        <form onSubmit={submitAmendment} className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-[var(--mw-color-text-secondary)]">Budget delta (USD, negative to reduce)</label>
            <input
              type="number"
              required
              value={amendDelta}
              onChange={(e) => setAmendDelta(e.target.value)}
              className="w-full h-[40px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm tabular-nums"
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-[var(--mw-color-text-secondary)]">Amendment summary</label>
            <textarea
              required
              rows={3}
              value={amendSummary}
              onChange={(e) => setAmendSummary(e.target.value)}
              placeholder="Explain the scope or deliverable adjustment..."
              className="w-full p-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm"
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-[var(--mw-color-text-secondary)]">Add milestone title (optional, positive delta)</label>
            <input
              type="text"
              value={amendMilestone}
              onChange={(e) => setAmendMilestone(e.target.value)}
              placeholder="e.g. Extended penetration regression pass"
              className="w-full h-[40px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <MwButton variant="secondary" type="button" onClick={() => setAmendOpen(false)}>Cancel</MwButton>
            <MwButton type="submit" disabled={busy}>Record change order</MwButton>
          </div>
        </form>
      </MwModal>

      {/* Cancel & Refund Modal */}
      <MwModal open={cancelOpen} onClose={() => setCancelOpen(false)} title="Cancel contract & refund remaining escrow">
        <form onSubmit={submitCancel} className="space-y-4">
          <div className="p-3 rounded-[10px] border border-[var(--mw-color-danger)]/40 bg-[var(--mw-color-danger)]/5 flex items-start gap-2.5 text-xs text-[var(--mw-color-text-secondary)]">
            <AlertTriangle className="w-4 h-4 text-[var(--mw-color-danger)] shrink-0 mt-0.5" />
            <span>
              Unpaid escrow of <strong className="text-[var(--mw-color-text-primary)] tabular-nums">{sla ? formatUsd(sla.remainingEscrowUsd) : '$0'}</strong> will be refunded via an idempotent double-entry reversal posting.
            </span>
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-[var(--mw-color-text-secondary)]">Cancellation reason</label>
            <textarea
              required
              rows={3}
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="Document why the contract is being cancelled..."
              className="w-full p-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <MwButton variant="secondary" type="button" onClick={() => setCancelOpen(false)}>Keep contract</MwButton>
            <MwButton variant="destructive" type="submit" disabled={busy}>Confirm cancellation & refund</MwButton>
          </div>
        </form>
      </MwModal>

      {/* Invoice Preview Modal */}
      <MwModal open={Boolean(invoiceModal)} onClose={() => setInvoiceModal(null)} title={invoiceModal ? `Invoice ${invoiceModal.invoiceNumber}` : 'Invoice'} maxWidthClass="max-w-3xl">
        {invoiceModal && (
          <div className="space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 pb-4 border-b border-[var(--mw-color-border-subtle)]">
              <div className="space-y-1 text-xs">
                <p className="text-sm font-semibold text-[var(--mw-color-text-primary)]">{invoiceModal.buyerOrg}</p>
                <p className="text-[var(--mw-color-text-muted)]">Contract {invoiceModal.contractId} · Issued {formatShortDate(invoiceModal.issuedAt)}</p>
                <p className="text-[var(--mw-color-text-secondary)]">Operator: {invoiceModal.operatorName} ({invoiceModal.agentName})</p>
              </div>
              <div className="flex items-center gap-2">
                <label className="text-xs text-[var(--mw-color-text-muted)]">Est. VAT %</label>
                <input
                  type="number"
                  min={0}
                  max={35}
                  value={invoiceTaxRate}
                  onChange={(e) => {
                    const next = Math.max(0, Math.min(35, Number(e.target.value) || 0));
                    setInvoiceTaxRate(next);
                    openInvoice(invoiceModal.contractId, next);
                  }}
                  className="w-16 h-[32px] px-2 rounded-[6px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-xs tabular-nums"
                />
              </div>
            </div>

            <div className="divide-y divide-[var(--mw-color-border-subtle)] text-sm">
              {invoiceModal.lines.map((line, i) => (
                <div key={i} className="py-2.5 flex items-center justify-between gap-4">
                  <span className="text-[var(--mw-color-text-secondary)]">{line.label}</span>
                  <span className="font-mono-tech tabular-nums text-[var(--mw-color-text-primary)]">{formatUsd(line.amountUsd)}</span>
                </div>
              ))}
              <div className="py-3 flex items-center justify-between font-semibold text-base">
                <span>Total buyer obligation</span>
                <span className="font-mono-tech tabular-nums">{formatUsd(invoiceModal.totalBuyerUsd)}</span>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <MwButton variant="secondary" onClick={() => window.print()}>
                <Printer className="w-3.5 h-3.5" /> Print invoice
              </MwButton>
              <MwButton onClick={() => setInvoiceModal(null)}>Close</MwButton>
            </div>
          </div>
        )}
      </MwModal>
    </div>
  );
};
