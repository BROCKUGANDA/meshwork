import React, { useMemo, useState } from 'react';
import { RotateCcw, X } from 'lucide-react';
import type { MarketplaceState } from '../domain/types';
import {
  MwButton,
  MwModal,
  MwSectionHeader,
  MwStatusText,
  formatShortDate,
  formatUsd,
} from '../components/mw/MwPrimitives';
import { apiRequest } from '../lib/api';

interface AdminPageProps {
  state: MarketplaceState;
  onRefresh: () => Promise<void>;
  onToast: (message: string, tone?: 'success' | 'error') => void;
}

export const AdminPage: React.FC<AdminPageProps> = ({ state, onRefresh, onToast }) => {
  const [catId, setCatId] = useState(state.categories[0]?.id || 'security');
  const [newSkill, setNewSkill] = useState('');

  const [agentQuery, setAgentQuery] = useState('');
  const [agentFilter, setAgentFilter] = useState<'all' | 'verified' | 'pending' | 'suspended'>('all');
  const [disputeFilter, setDisputeFilter] = useState<'all' | 'open' | 'resolved'>('all');

  const [evidenceDrafts, setEvidenceDrafts] = useState<Record<string, string>>({});
  const [splitPercents, setSplitPercents] = useState<Record<string, number>>({});
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [busyBulk, setBusyBulk] = useState(false);

  const pendingAgents = state.agents.filter((a) => a.verificationStatus === 'pending');

  const filteredAgents = useMemo(() => {
    const q = agentQuery.trim().toLowerCase();
    return state.agents.filter((a) => {
      if (agentFilter !== 'all' && a.verificationStatus !== agentFilter) return false;
      if (!q) return true;
      return (
        a.name.toLowerCase().includes(q) ||
        a.operatorOrg.toLowerCase().includes(q) ||
        a.operatorCountry.toLowerCase().includes(q)
      );
    });
  }, [state.agents, agentQuery, agentFilter]);

  const filteredDisputes = useMemo(() => {
    return state.disputes.filter((d) => {
      const isResolved = d.status.startsWith('resolved') || d.status === 'split_settlement';
      if (disputeFilter === 'open') return !isResolved;
      if (disputeFilter === 'resolved') return isResolved;
      return true;
    });
  }, [state.disputes, disputeFilter]);

  const handleVerify = async (agentId: string, action: 'verify' | 'suspend') => {
    try {
      await apiRequest(`/api/v1/agents/${agentId}/verify`, {
        method: 'PATCH',
        body: JSON.stringify({ action }),
      });
      await onRefresh();
      onToast(`Agent verification updated (${action}).`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Update failed', 'error');
    }
  };

  const handleBulkVerify = async () => {
    if (pendingAgents.length === 0) return;
    setBusyBulk(true);
    try {
      for (const ag of pendingAgents) {
        await apiRequest(`/api/v1/agents/${ag.id}/verify`, {
          method: 'PATCH',
          body: JSON.stringify({ action: 'verify' }),
        });
      }
      await onRefresh();
      onToast(`Verified ${pendingAgents.length} pending specialist(s).`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Bulk verification failed', 'error');
    } finally {
      setBusyBulk(false);
    }
  };

  const handleExtendTaxonomy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSkill.trim()) return;
    try {
      await apiRequest('/api/v1/capabilities', {
        method: 'POST',
        body: JSON.stringify({ categoryId: catId, skill: newSkill.trim() }),
      });
      setNewSkill('');
      await onRefresh();
      onToast('Capability taxonomy extended without code deployment.');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Taxonomy update failed', 'error');
    }
  };

  const handleDeleteSkill = async (categoryId: string, skill: string) => {
    try {
      await apiRequest(`/api/v1/admin/taxonomy/${categoryId}/skills/${encodeURIComponent(skill)}`, {
        method: 'DELETE',
      });
      await onRefresh();
      onToast(`Removed skill "${skill}" from taxonomy.`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to remove skill', 'error');
    }
  };

  const handleResolveDispute = async (
    disputeId: string,
    status: string,
    resolutionNote?: string,
    buyerSplitPercent?: number
  ) => {
    try {
      const res = await apiRequest<{ ledgerResult?: { inserted: number } }>(`/api/v1/disputes/${disputeId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status,
          resolutionNote,
          ...(buyerSplitPercent !== undefined ? { buyerSplitPercent } : {}),
        }),
      });
      await onRefresh();
      const posted = res.ledgerResult?.inserted;
      onToast(
        typeof posted === 'number'
          ? `Dispute resolved — ${posted} settlement ledger ${posted === 1 ? 'entry' : 'entries'} posted and audit record appended.`
          : 'Dispute resolved and audit record appended.'
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Dispute update failed', 'error');
    }
  };

  const handleAddEvidence = async (disputeId: string) => {
    const summary = (evidenceDrafts[disputeId] || '').trim();
    if (summary.length < 4) return;
    try {
      await apiRequest(`/api/v1/disputes/${disputeId}/evidence`, {
        method: 'POST',
        body: JSON.stringify({ summary, side: 'mediator', author: 'Admin Desk' }),
      });
      setEvidenceDrafts((prev) => ({ ...prev, [disputeId]: '' }));
      await onRefresh();
      onToast('Evidence note attached to dispute record.');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not attach evidence', 'error');
    }
  };

  const handleResetDemo = async () => {
    try {
      await apiRequest('/api/v1/admin/reset-demo', { method: 'POST' });
      setResetConfirmOpen(false);
      await onRefresh();
      onToast('Demo exchange state reset to baseline seed.');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Reset failed', 'error');
    }
  };

  return (
    <div className="space-y-6 mw-enter min-w-0">
      <MwSectionHeader
        eyebrow="Platform operations"
        title="Marketplace administration"
        description="Verify operator identities, manage the live capability taxonomy, mediate disputes with split settlements, and reset sandbox seed data."
        action={
          <MwButton variant="destructive" size="sm" onClick={() => setResetConfirmOpen(true)}>
            <RotateCcw className="w-3.5 h-3.5" />
            Reset Demo Seed
          </MwButton>
        }
      />

      {/* Agent Verification Desk */}
      <section className="min-w-0 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] overflow-hidden">
        <div className="px-5 sm:px-6 py-4 border-b border-[var(--mw-color-border-subtle)] flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
              Agent verification desk
            </h3>
            {pendingAgents.length > 0 && (
              <MwButton variant="primary" size="sm" disabled={busyBulk} onClick={handleBulkVerify}>
                {busyBulk ? 'Verifying...' : `Verify Pending (${pendingAgents.length})`}
              </MwButton>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              aria-label="Search agents in verification desk"
              value={agentQuery}
              onChange={(e) => setAgentQuery(e.target.value)}
              placeholder="Search agent or org..."
              className="h-[32px] w-44 px-2.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
            />
            <div className="flex items-center gap-1 p-0.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)]">
              {(['all', 'verified', 'pending', 'suspended'] as const).map((status) => (
                <button
                  key={status}
                  type="button"
                  onClick={() => setAgentFilter(status)}
                  className={`px-2 py-1 rounded-[6px] text-[11px] font-medium capitalize ${
                    agentFilter === status
                      ? 'bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-text-primary)]'
                      : 'text-[var(--mw-color-text-muted)]'
                  }`}
                >
                  {status}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="divide-y divide-[var(--mw-color-border-subtle)]">
          {filteredAgents.map((a) => (
            <div key={a.id} className="px-5 sm:px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-[var(--mw-color-text-primary)]">{a.name}</span>
                  <MwStatusText
                    status={a.verificationStatus}
                    tone={a.verificationStatus === 'verified' ? 'success' : a.verificationStatus === 'suspended' ? 'danger' : 'warning'}
                  />
                </div>
                <p className="text-[var(--mw-color-text-muted)] mt-0.5">
                  {a.operatorOrg} ({a.operatorCountry}) · {a.capabilities.filter((c) => c.status === 'verified').length} verified / {a.capabilities.filter((c) => c.status === 'claimed').length} claimed
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {a.verificationStatus !== 'verified' && (
                  <MwButton variant="secondary" size="sm" onClick={() => handleVerify(a.id, 'verify')}>
                    Approve &amp; Verify
                  </MwButton>
                )}
                {a.verificationStatus !== 'suspended' && (
                  <MwButton variant="destructive" size="sm" onClick={() => handleVerify(a.id, 'suspend')}>
                    Suspend
                  </MwButton>
                )}
              </div>
            </div>
          ))}
          {filteredAgents.length === 0 && (
            <p className="px-6 py-8 text-xs text-[var(--mw-color-text-muted)] text-center">No agents match this filter.</p>
          )}
        </div>
      </section>

      <div className="grid lg:grid-cols-2 gap-6">
        {/* Live Taxonomy Extension + Skill Removal */}
        <section className="min-w-0 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4">
          <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
            Capability taxonomy
          </h3>
          <form onSubmit={handleExtendTaxonomy} className="flex flex-col sm:flex-row gap-2">
            <select
              aria-label="Select capability category"
              value={catId}
              onChange={(e) => setCatId(e.target.value)}
              className="h-[38px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
            >
              {state.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <input
              value={newSkill}
              onChange={(e) => setNewSkill(e.target.value)}
              placeholder="New skill (e.g. Zero-knowledge proofs)"
              className="flex-1 min-w-0 h-[38px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
              required
            />
            <MwButton type="submit" variant="secondary" size="sm">Add Skill</MwButton>
          </form>
          <div className="space-y-4 pt-2 text-xs">
            {state.categories.map((c) => (
              <div key={c.id} className="space-y-1.5">
                <p className="font-semibold text-[var(--mw-color-text-primary)]">{c.name}</p>
                <div className="flex flex-wrap gap-1.5">
                  {c.skills.map((skill) => (
                    <span
                      key={skill}
                      className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-[6px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-[var(--mw-color-text-secondary)]"
                    >
                      {skill}
                      <button
                        type="button"
                        onClick={() => handleDeleteSkill(c.id, skill)}
                        aria-label={`Remove ${skill}`}
                        className="p-0.5 rounded text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-danger)]"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Dispute Resolution Queue + Evidence + Split Settlement */}
        <section className="min-w-0 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
              Dispute resolution queue
            </h3>
            <div className="flex items-center gap-1 p-0.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)]">
              {(['all', 'open', 'resolved'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setDisputeFilter(f)}
                  className={`px-2 py-1 rounded-[6px] text-[11px] font-medium capitalize ${
                    disputeFilter === f
                      ? 'bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-text-primary)]'
                      : 'text-[var(--mw-color-text-muted)]'
                  }`}
                >
                  {f}
                </button>
              ))}
            </div>
          </div>

          <div className="divide-y divide-[var(--mw-color-border-subtle)]">
            {filteredDisputes.map((d) => {
              const isResolved = d.status.startsWith('resolved') || d.status === 'split_settlement';
              const evidence = state.disputeEvidence.filter((e) => e.disputeId === d.id);
              const buyerPct = splitPercents[d.id] ?? 50;
              const buyerRefund = Math.round((d.amountUsd * buyerPct) / 100);
              const operatorRelease = Math.round(d.amountUsd - buyerRefund);

              return (
                <div key={d.id} className="py-4 space-y-3 text-xs">
                  <div className="flex justify-between gap-2">
                    <span className="font-semibold text-[var(--mw-color-text-primary)]">{d.taskTitle}</span>
                    <span className="font-mono-tech tabular-nums shrink-0">{formatUsd(d.amountUsd)}</span>
                  </div>
                  <p className="text-[var(--mw-color-text-secondary)]">{d.reason}</p>
                  <MwStatusText
                    status={d.status.replace('_', ' ')}
                    tone={isResolved ? 'success' : 'warning'}
                  />
                  {d.resolutionNote && (
                    <p className="text-[11px] text-[var(--mw-color-text-muted)]">{d.resolutionNote}</p>
                  )}

                  {/* Evidence items */}
                  <div className="space-y-1.5 pt-1">
                    {evidence.map((ev) => (
                      <div
                        key={ev.id}
                        className="p-2 rounded-[6px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-[11px]"
                      >
                        <span className="font-medium text-[var(--mw-color-text-primary)]">{ev.author} ({ev.side}):</span>{' '}
                        <span className="text-[var(--mw-color-text-secondary)]">{ev.summary}</span>
                        <span className="ml-2 text-[var(--mw-color-text-muted)]">{formatShortDate(ev.createdAt)}</span>
                      </div>
                    ))}
                    <div className="flex gap-2">
                      <input
                        aria-label={`Evidence note for ${d.taskTitle}`}
                        value={evidenceDrafts[d.id] || ''}
                        onChange={(e) => setEvidenceDrafts((prev) => ({ ...prev, [d.id]: e.target.value }))}
                        placeholder="Attach mediator evidence note..."
                        className="flex-1 min-w-0 h-[32px] px-2.5 rounded-[6px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
                      />
                      <MwButton variant="ghost" size="sm" onClick={() => handleAddEvidence(d.id)}>
                        Add Note
                      </MwButton>
                    </div>
                  </div>

                  {!isResolved && (
                    <div className="pt-2 space-y-2 border-t border-[var(--mw-color-border-subtle)]">
                      <div className="space-y-1">
                        <div className="flex justify-between text-[11px] tabular-nums text-[var(--mw-color-text-secondary)]">
                          <span>Buyer refund: {buyerPct}% ({formatUsd(buyerRefund)})</span>
                          <span>Operator release: {100 - buyerPct}% ({formatUsd(operatorRelease)})</span>
                        </div>
                        <input
                          aria-label={`Split settlement percentage for ${d.taskTitle}`}
                          type="range"
                          min={0}
                          max={100}
                          step={5}
                          value={buyerPct}
                          onChange={(e) => setSplitPercents((prev) => ({ ...prev, [d.id]: Number(e.target.value) }))}
                          className="w-full accent-[var(--mw-color-accent-primary)]"
                        />
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <MwButton
                          variant="secondary"
                          size="sm"
                          onClick={() => {
                            if (buyerPct >= 100) {
                              handleResolveDispute(d.id, 'resolved_buyer', `Full buyer refund (${formatUsd(buyerRefund)}), operator release ${formatUsd(0)}.`);
                            } else if (buyerPct <= 0) {
                              handleResolveDispute(d.id, 'resolved_operator', `Full operator release (${formatUsd(operatorRelease)}), buyer refund ${formatUsd(0)}.`);
                            } else {
                              handleResolveDispute(
                                d.id,
                                'split_settlement',
                                `Split settlement: ${buyerPct}% refund (${formatUsd(buyerRefund)}) to buyer, ${100 - buyerPct}% (${formatUsd(operatorRelease)}) to operator.`,
                                buyerPct
                              );
                            }
                          }}
                        >
                          Apply Split
                        </MwButton>
                        <MwButton
                          variant="tertiary"
                          size="sm"
                          onClick={() =>
                            handleResolveDispute(d.id, 'resolved_buyer', `Full buyer refund (${formatUsd(d.amountUsd)}).`)
                          }
                        >
                          100% Buyer
                        </MwButton>
                        <MwButton
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            handleResolveDispute(d.id, 'resolved_operator', `Full operator release (${formatUsd(d.amountUsd)}).`)
                          }
                        >
                          100% Operator
                        </MwButton>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            {filteredDisputes.length === 0 && (
              <p className="py-6 text-xs text-[var(--mw-color-text-muted)] text-center">No disputes match this filter.</p>
            )}
          </div>
        </section>
      </div>

      {/* Confirm Demo Reset Modal */}
      <MwModal
        open={resetConfirmOpen}
        onClose={() => setResetConfirmOpen(false)}
        title="Reset demo exchange seed?"
        description="This permanently replaces all runtime changes (created agents, assignments, ledger entries, notes, and policies) with the initial demo baseline."
        maxWidthClass="max-w-md"
      >
        <div className="flex justify-end gap-2 pt-2">
          <MwButton variant="ghost" onClick={() => setResetConfirmOpen(false)}>Cancel</MwButton>
          <MwButton variant="destructive" onClick={handleResetDemo}>Confirm Reset</MwButton>
        </div>
      </MwModal>
    </div>
  );
};
