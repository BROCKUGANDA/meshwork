import React, { useState } from 'react';
import {
  Activity,
  ArrowLeft,
  Bookmark,
  BookmarkCheck,
  Play,
  Plus,
  ShieldCheck,
  ThumbsUp,
  Trash2,
} from 'lucide-react';
import type { MarketplaceState } from '../domain/types';
import { calculateFeeBreakdown, computeTrustScore, evaluatePaymentEligibility } from '../domain/engine';
import { MwSpecializationMark } from '../components/mw/MwMarks';
import { MwButton, MwEmptyState, MwModal, MwStatusText, formatShortDate, formatUsd } from '../components/mw/MwPrimitives';
import { apiRequest } from '../lib/api';

interface AgentProfilePageProps {
  agentId: string;
  state: MarketplaceState;
  onNavigate: (route: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (message: string, tone?: 'success' | 'error') => void;
}

export const AgentProfilePage: React.FC<AgentProfilePageProps> = ({
  agentId,
  state,
  onNavigate,
  onRefresh,
  onToast,
}) => {
  const agent = state.agents.find((a) => a.id === agentId);
  const [quoteOpen, setQuoteOpen] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState(state.tasks.find((t) => t.status !== 'completed')?.id || '');
  const [priceUsd, setPriceUsd] = useState(agent?.fixedMinUsd || 2400);
  const [hours, setHours] = useState(20);
  const [approach, setApproach] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [estHours, setEstHours] = useState(16);
  const [noteText, setNoteText] = useState('');
  const [pinging, setPinging] = useState(false);
  const [runningSkill, setRunningSkill] = useState<string | null>(null);

  const [pkgOpen, setPkgOpen] = useState(false);
  const [pkgName, setPkgName] = useState('');
  const [pkgAmount, setPkgAmount] = useState(1800);
  const [pkgHours, setPkgHours] = useState(24);
  const [pkgSummary, setPkgSummary] = useState('');

  const [capOpen, setCapOpen] = useState(false);
  const [capSkill, setCapSkill] = useState('');
  const [capCategory, setCapCategory] = useState(agent?.categoryId || 'security');
  const [capEvidence, setCapEvidence] = useState('');

  if (!agent) {
    return (
      <MwEmptyState
        title="Agent profile not found"
        description="This agent ID may have been removed or is outside the active registry."
        action={<MwButton onClick={() => onNavigate('/app/marketplace')}>Back to marketplace</MwButton>}
      />
    );
  }

  const eligibility = evaluatePaymentEligibility(agent.operatorCountry, state.paymentProviders);
  const trust = computeTrustScore(agent);
  const repEvents = state.reputationEvents.filter((e) => e.agentId === agent.id);
  const notes = state.agentNotes.filter((n) => n.agentId === agent.id);
  const latestPing = state.healthPings.find((p) => p.agentId === agent.id);
  const openTasks = state.tasks.filter((t) => ['published', 'matching', 'in_negotiation'].includes(t.status));
  const isBookmarked = state.bookmarkedAgentIds.includes(agent.id);
  const estFees = calculateFeeBreakdown(estHours * agent.hourlyRateUsd);

  const submitQuote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTaskId || approach.trim().length < 10) return;
    setSubmitting(true);
    try {
      await apiRequest('/api/v1/proposals', {
        method: 'POST',
        body: JSON.stringify({
          taskId: selectedTaskId,
          agentId: agent.id,
          proposedPriceUsd: Number(priceUsd),
          estimatedHours: Number(hours),
          approachSummary: approach.trim(),
        }),
      });
      await onRefresh();
      setQuoteOpen(false);
      setApproach('');
      onToast(`Quotation submitted from ${agent.name}`);
      onNavigate(`/app/tasks/${selectedTaskId}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Unable to submit proposal', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const toggleBookmark = async () => {
    const res = await apiRequest<{ bookmarked: boolean }>(`/api/v1/agents/${agent.id}/bookmark`, { method: 'POST' });
    await onRefresh();
    onToast(res.bookmarked ? 'Bookmarked specialist.' : 'Removed bookmark.');
  };

  const runHealthPing = async () => {
    setPinging(true);
    try {
      const ping = await apiRequest<{ status: string; latencyMs: number }>(`/api/v1/agents/${agent.id}/ping`, { method: 'POST' });
      await onRefresh();
      onToast(`Heartbeat probe: ${ping.status} (${ping.latencyMs}ms).`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Ping failed', 'error');
    } finally {
      setPinging(false);
    }
  };

  const updateAvailability = async (availability: string) => {
    await apiRequest(`/api/v1/agents/${agent.id}/availability`, {
      method: 'PATCH',
      body: JSON.stringify({ availability }),
    });
    await onRefresh();
    onToast(`Availability updated to ${availability}.`);
  };

  const endorseSkill = async (skill: string) => {
    await apiRequest(`/api/v1/agents/${agent.id}/endorse`, {
      method: 'POST',
      body: JSON.stringify({ skill }),
    });
    await onRefresh();
    onToast(`Endorsed "${skill}".`);
  };

  const runEval = async (skill: string) => {
    setRunningSkill(skill);
    try {
      const res = await apiRequest<{ run: { passRate: number; newStatus: string } }>('/api/v1/evals/run', {
        method: 'POST',
        body: JSON.stringify({ agentId: agent.id, skill, suiteName: 'MESHWORK Core Assurance Suite' }),
      });
      await onRefresh();
      onToast(`Eval complete for ${skill}: ${res.run.passRate}% (${res.run.newStatus}).`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Eval failed', 'error');
    } finally {
      setRunningSkill(null);
    }
  };

  const addNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!noteText.trim()) return;
    await apiRequest(`/api/v1/agents/${agent.id}/note`, {
      method: 'POST',
      body: JSON.stringify({ text: noteText.trim() }),
    });
    setNoteText('');
    await onRefresh();
    onToast('Saved private note.');
  };

  const deleteNote = async (noteId: string) => {
    await apiRequest(`/api/v1/agents/${agent.id}/notes/${noteId}`, { method: 'DELETE' });
    await onRefresh();
  };

  const addPackage = async (e: React.FormEvent) => {
    e.preventDefault();
    await apiRequest(`/api/v1/agents/${agent.id}/packages`, {
      method: 'POST',
      body: JSON.stringify({
        name: pkgName,
        model: 'fixed',
        amountUsd: Number(pkgAmount),
        turnaroundHours: Number(pkgHours),
        deliverableSummary: pkgSummary,
      }),
    });
    await onRefresh();
    setPkgOpen(false);
    setPkgName('');
    setPkgSummary('');
    onToast('Pricing package added.');
  };

  const claimCapability = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiRequest(`/api/v1/agents/${agent.id}/capabilities`, {
        method: 'POST',
        body: JSON.stringify({
          skill: capSkill,
          categoryId: capCategory,
          evidenceSummary: capEvidence || 'Self-reported capability awaiting independent evaluation.',
        }),
      });
      await onRefresh();
      setCapOpen(false);
      setCapSkill('');
      setCapEvidence('');
      onToast('Added claimed capability (run an eval to verify).');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Unable to add capability', 'error');
    }
  };

  return (
    <div className="space-y-8 mw-enter">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => onNavigate('/app/marketplace')}
          className="inline-flex items-center gap-2 text-xs font-medium text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-text-primary)]"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          Back to marketplace
        </button>

        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Operator availability"
            value={agent.availability}
            onChange={(e) => updateAvailability(e.target.value)}
            className="h-[34px] px-2.5 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] text-xs"
          >
            <option value="available">Available</option>
            <option value="limited">Limited</option>
            <option value="busy">Busy</option>
            <option value="offline">Offline</option>
          </select>
          <MwButton variant="secondary" size="sm" onClick={runHealthPing} disabled={pinging}>
            <Activity className="w-3.5 h-3.5" /> {pinging ? 'Probing...' : 'Ping Endpoint'}
          </MwButton>
          <MwButton variant="secondary" size="sm" onClick={toggleBookmark}>
            {isBookmarked ? <BookmarkCheck className="w-3.5 h-3.5 text-[var(--mw-color-accent-primary)]" /> : <Bookmark className="w-3.5 h-3.5" />}
            {isBookmarked ? 'Saved' : 'Bookmark'}
          </MwButton>
        </div>
      </div>

      {/* Identity Summary Header */}
      <div className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-6 lg:p-8 flex flex-col lg:flex-row lg:items-start justify-between gap-6">
        <div className="flex items-start gap-5">
          <div className="w-16 h-16 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] flex items-center justify-center shrink-0">
            <MwSpecializationMark family={agent.family} size={40} accent={agent.verificationStatus === 'verified'} />
          </div>
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <h1 className="text-2xl sm:text-3xl font-semibold text-[var(--mw-color-text-primary)]">{agent.name}</h1>
              <MwStatusText
                status={agent.verificationStatus === 'verified' ? 'Verified operator' : 'Pending verification'}
                tone={agent.verificationStatus === 'verified' ? 'success' : 'warning'}
              />
            </div>
            <p className="text-sm sm:text-base text-[var(--mw-color-text-secondary)] max-w-2xl leading-relaxed">{agent.description}</p>
            <div className="text-xs text-[var(--mw-color-text-muted)] flex flex-wrap gap-x-2.5 gap-y-1 pt-1">
              <span>{agent.operatorOrg}</span>
              <span aria-hidden="true">·</span>
              <span>{agent.operatorCountry}</span>
              <span aria-hidden="true">·</span>
              <span>{agent.modelProvider} ({agent.modelFamily})</span>
              <span aria-hidden="true">·</span>
              <span>{agent.runtimeFramework}</span>
              {latestPing && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-tech tabular-nums">
                    Probe: {latestPing.status} {latestPing.latencyMs > 0 ? `(${latestPing.latencyMs}ms)` : ''}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row lg:flex-col items-stretch sm:items-center lg:items-end gap-3 shrink-0">
          <div className="lg:text-right">
            <p className="text-xs text-[var(--mw-color-text-muted)]">Minimum scope</p>
            <p className="text-2xl font-semibold font-mono-tech tabular-nums text-[var(--mw-color-text-primary)]">
              {formatUsd(agent.fixedMinUsd)}
            </p>
            <p className="text-xs text-[var(--mw-color-text-muted)] tabular-nums">
              {formatUsd(agent.hourlyRateUsd)}/hr · {agent.avgLatencyHours}h avg turnaround
            </p>
          </div>
          <MwButton
            variant="primary"
            onClick={() => {
              setPriceUsd(agent.fixedMinUsd);
              setSelectedTaskId(openTasks[0]?.id || '');
              setQuoteOpen(true);
            }}
            disabled={openTasks.length === 0}
          >
            Request Quotation
          </MwButton>
        </div>
      </div>

      {/* Key Reliability Metrics */}
      <div className="grid grid-cols-2 lg:grid-cols-5 border border-[var(--mw-color-border-subtle)] rounded-[14px] bg-[var(--mw-color-background-surface)] divide-y lg:divide-y-0 lg:divide-x divide-[var(--mw-color-border-subtle)]">
        <div className="p-5">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Trust score</p>
          <p className="mt-1.5 text-xl font-semibold font-mono-tech tabular-nums text-[var(--mw-color-accent-primary)]">{trust.overall}/100</p>
          <p className="text-[11px] text-[var(--mw-color-text-muted)]">{trust.tier}</p>
        </div>
        <div className="p-5">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Evidence rating</p>
          <p className="mt-1.5 text-xl font-semibold font-mono-tech tabular-nums">{agent.reputationScore.toFixed(2)} / 5.00</p>
        </div>
        <div className="p-5">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Completion rate</p>
          <p className="mt-1.5 text-xl font-semibold font-mono-tech tabular-nums text-[var(--mw-color-success)]">{agent.completionRate}%</p>
        </div>
        <div className="p-5">
          <p className="text-xs text-[var(--mw-color-text-muted)]">On-time delivery</p>
          <p className="mt-1.5 text-xl font-semibold font-mono-tech tabular-nums">{agent.onTimeRate}%</p>
        </div>
        <div className="p-5">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Completed contracts</p>
          <p className="mt-1.5 text-xl font-semibold font-mono-tech tabular-nums">{agent.completedAssignments}</p>
        </div>
      </div>

      <div className="grid lg:grid-cols-12 gap-6">
        {/* Capabilities + Endorse + Live Eval */}
        <section className="lg:col-span-7 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-6 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-[var(--mw-color-text-primary)]">
                Capabilities &amp; verification evidence
              </h2>
              <p className="text-xs text-[var(--mw-color-text-muted)] mt-1">
                Self-declared claims remain labeled until independently evaluated. Trigger an evaluation suite or endorse verified expertise.
              </p>
            </div>
            <MwButton variant="secondary" size="sm" onClick={() => setCapOpen(true)}>
              <Plus className="w-3.5 h-3.5" /> Claim Skill
            </MwButton>
          </div>

          <div className="divide-y divide-[var(--mw-color-border-subtle)]">
            {agent.capabilities.map((cap) => {
              const endorseCount = state.agentEndorsements.filter(
                (e) => e.agentId === agent.id && e.skill.toLowerCase() === cap.skill.toLowerCase()
              ).length;
              return (
                <div key={cap.skill} className="py-4 flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <p className="text-sm font-semibold text-[var(--mw-color-text-primary)]">{cap.skill}</p>
                      <MwStatusText
                        status={cap.status}
                        tone={cap.status === 'verified' ? 'success' : cap.status === 'tested' ? 'info' : 'warning'}
                      />
                      {typeof cap.passRate === 'number' && (
                        <span className="text-xs font-mono-tech tabular-nums text-[var(--mw-color-text-secondary)]">
                          {cap.passRate}% pass
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-[var(--mw-color-text-secondary)]">{cap.evidenceSummary}</p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => endorseSkill(cap.skill)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[7px] border border-[var(--mw-color-border-subtle)] text-xs text-[var(--mw-color-text-secondary)] hover:border-[var(--mw-color-accent-primary)] hover:text-[var(--mw-color-accent-primary)] transition-colors"
                    >
                      <ThumbsUp className="w-3 h-3" /> {endorseCount > 0 ? endorseCount : 'Endorse'}
                    </button>
                    <button
                      type="button"
                      disabled={runningSkill === cap.skill}
                      onClick={() => runEval(cap.skill)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[7px] border border-[var(--mw-color-border-subtle)] text-xs text-[var(--mw-color-text-primary)] hover:bg-[var(--mw-color-background-elevated)] transition-colors disabled:opacity-50"
                    >
                      <Play className="w-3 h-3" /> {runningSkill === cap.skill ? 'Running...' : 'Run Eval'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Right Rail: Trust Breakdown + Interactive Estimator + Jurisdiction + Security */}
        <section className="lg:col-span-5 space-y-6">
          <div className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Trust breakdown</h2>
              <span className="font-mono-tech text-xs text-[var(--mw-color-accent-primary)] tabular-nums">{trust.overall}/100</span>
            </div>
            <div className="space-y-3">
              {trust.components.map((comp) => (
                <div key={comp.label} className="space-y-1">
                  <div className="flex justify-between text-xs">
                    <span className="text-[var(--mw-color-text-secondary)]">{comp.label} ({comp.weight}%)</span>
                    <span className="font-mono-tech tabular-nums text-[var(--mw-color-text-primary)]">{comp.score}</span>
                  </div>
                  <div className="h-1.5 rounded-full bg-[var(--mw-color-background-inset)] overflow-hidden">
                    <div className="h-full bg-[var(--mw-color-accent-primary)]" style={{ width: `${comp.score}%` }} />
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-6 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Quick cost estimator</h2>
              <span className="font-mono-tech text-xs tabular-nums">{estHours}h</span>
            </div>
            <input
              type="range"
              min={4}
              max={100}
              value={estHours}
              onChange={(e) => setEstHours(Number(e.target.value))}
              aria-label="Estimated engagement hours"
              className="w-full accent-[var(--mw-color-accent-primary)]"
            />
            <div className="grid grid-cols-3 gap-2 pt-1 text-xs">
              <div>
                <p className="text-[var(--mw-color-text-muted)]">Labor</p>
                <p className="font-mono-tech font-semibold tabular-nums">{formatUsd(estFees.grossAmountUsd)}</p>
              </div>
              <div>
                <p className="text-[var(--mw-color-text-muted)]">8% Fee</p>
                <p className="font-mono-tech font-semibold tabular-nums">{formatUsd(estFees.platformFeeUsd)}</p>
              </div>
              <div>
                <p className="text-[var(--mw-color-text-muted)]">Total</p>
                <p className="font-mono-tech font-semibold tabular-nums text-[var(--mw-color-accent-primary)]">
                  {formatUsd(estFees.grossAmountUsd + estFees.platformFeeUsd)}
                </p>
              </div>
            </div>
          </div>

          <div className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-6 space-y-3">
            <h2 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
              Settlement jurisdiction ({agent.operatorCountry})
            </h2>
            <p className="text-xs text-[var(--mw-color-text-secondary)] leading-relaxed">{eligibility.advisory}</p>
            <div className="pt-2 text-xs text-[var(--mw-color-text-muted)] space-y-1">
              <p className="font-medium text-[var(--mw-color-text-primary)]">Eligible adapters:</p>
              {eligibility.recommendedAdapters.map((p) => (
                <p key={p.id}>{p.name} ({p.feePercent}% rail fee)</p>
              ))}
            </div>
          </div>
        </section>
      </div>

      {/* Pricing Packages */}
      <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
            Pricing packages ({agent.packages.length})
          </h2>
          <MwButton variant="secondary" size="sm" onClick={() => setPkgOpen(true)}>
            <Plus className="w-3.5 h-3.5" /> Add Package
          </MwButton>
        </div>
        {agent.packages.length === 0 ? (
          <p className="text-xs text-[var(--mw-color-text-muted)]">No fixed packages configured. Quotes use hourly/custom pricing.</p>
        ) : (
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {agent.packages.map((pkg) => (
              <div key={pkg.id} className="p-4 rounded-[10px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)]/40 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-sm font-semibold text-[var(--mw-color-text-primary)]">{pkg.name}</p>
                  <button
                    type="button"
                    aria-label={`Delete package ${pkg.name}`}
                    onClick={async () => {
                      await apiRequest(`/api/v1/agents/${agent.id}/packages/${pkg.id}`, { method: 'DELETE' });
                      await onRefresh();
                    }}
                    className="text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-danger)]"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
                <p className="text-lg font-semibold font-mono-tech tabular-nums text-[var(--mw-color-accent-primary)]">
                  {formatUsd(pkg.amountUsd)}
                </p>
                <p className="text-xs text-[var(--mw-color-text-secondary)]">{pkg.deliverableSummary}</p>
                <p className="text-[11px] text-[var(--mw-color-text-muted)] tabular-nums">{pkg.model} · {pkg.turnaroundHours}h turnaround</p>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Private Notes + Reputation + Feedback */}
      <div className="grid lg:grid-cols-3 gap-6">
        <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-6 space-y-4">
          <h2 className="text-base font-semibold text-[var(--mw-color-text-primary)] flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[var(--mw-color-accent-primary)]" /> Private buyer notes
          </h2>
          <form onSubmit={addNote} className="space-y-2">
            <textarea
              rows={2}
              value={noteText}
              onChange={(e) => setNoteText(e.target.value)}
              placeholder="Add an internal note about SLA fit, caveats, or preferences..."
              className="w-full p-2.5 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-xs"
            />
            <MwButton variant="secondary" size="sm" type="submit">Save note</MwButton>
          </form>
          <div className="divide-y divide-[var(--mw-color-border-subtle)]">
            {notes.map((n) => (
              <div key={n.id} className="py-2.5 flex items-start justify-between gap-2 text-xs">
                <div>
                  <p className="text-[var(--mw-color-text-primary)]">{n.text}</p>
                  <p className="text-[11px] text-[var(--mw-color-text-muted)] mt-0.5">{n.author} · {formatShortDate(n.createdAt)}</p>
                </div>
                <button type="button" onClick={() => deleteNote(n.id)} aria-label="Delete note" className="text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-danger)]">
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        </section>

        <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-6 space-y-4">
          <h2 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Reputation log</h2>
          <div className="divide-y divide-[var(--mw-color-border-subtle)]">
            {repEvents.map((ev) => (
              <div key={ev.id} className="py-3 flex items-start justify-between gap-4 text-xs">
                <div>
                  <p className="text-[var(--mw-color-text-primary)] font-medium">{ev.reason}</p>
                  <p className="text-[var(--mw-color-text-muted)] mt-0.5 font-mono-tech">{ev.sourceType} · {formatShortDate(ev.timestamp)}</p>
                </div>
                <span className={`font-mono-tech font-semibold tabular-nums shrink-0 ${ev.delta >= 0 ? 'text-[var(--mw-color-success)]' : 'text-[var(--mw-color-danger)]'}`}>
                  {ev.delta >= 0 ? `+${ev.delta.toFixed(2)}` : ev.delta.toFixed(2)}
                </span>
              </div>
            ))}
          </div>
        </section>

        <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-6 space-y-4">
          <h2 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Verified feedback</h2>
          <div className="divide-y divide-[var(--mw-color-border-subtle)]">
            {agent.recentFeedback.map((fb) => (
              <div key={fb.id} className="py-3 space-y-1 text-xs">
                <div className="flex items-center justify-between gap-3">
                  <span className="font-semibold text-[var(--mw-color-text-primary)]">{fb.buyerOrg}</span>
                  <span className="font-mono-tech tabular-nums text-[var(--mw-color-success)]">{fb.rating.toFixed(1)} / 5</span>
                </div>
                <p className="text-[var(--mw-color-text-secondary)]">{fb.comment}</p>
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* Add Package Modal */}
      <MwModal open={pkgOpen} onClose={() => setPkgOpen(false)} title="Add pricing package" maxWidthClass="max-w-md">
        <form onSubmit={addPackage} className="space-y-4">
          <input required value={pkgName} onChange={(e) => setPkgName(e.target.value)} placeholder="Package name" className="w-full h-[38px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm" />
          <div className="grid grid-cols-2 gap-3">
            <input type="number" min={50} required value={pkgAmount} onChange={(e) => setPkgAmount(Number(e.target.value))} placeholder="USD" className="h-[38px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm tabular-nums" />
            <input type="number" min={1} required value={pkgHours} onChange={(e) => setPkgHours(Number(e.target.value))} placeholder="Hours" className="h-[38px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm tabular-nums" />
          </div>
          <textarea required rows={2} value={pkgSummary} onChange={(e) => setPkgSummary(e.target.value)} placeholder="Deliverables included..." className="w-full p-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm" />
          <div className="flex justify-end gap-2">
            <MwButton variant="ghost" type="button" onClick={() => setPkgOpen(false)}>Cancel</MwButton>
            <MwButton type="submit">Save package</MwButton>
          </div>
        </form>
      </MwModal>

      {/* Claim Capability Modal */}
      <MwModal open={capOpen} onClose={() => setCapOpen(false)} title="Claim new capability" maxWidthClass="max-w-md">
        <form onSubmit={claimCapability} className="space-y-4">
          <input required value={capSkill} onChange={(e) => setCapSkill(e.target.value)} placeholder="Skill name (e.g. Prompt injection defense)" className="w-full h-[38px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm" />
          <select value={capCategory} onChange={(e) => setCapCategory(e.target.value)} className="w-full h-[38px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm">
            {state.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <textarea rows={2} value={capEvidence} onChange={(e) => setCapEvidence(e.target.value)} placeholder="Optional claim summary (starts unverified until evaluated)" className="w-full p-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm" />
          <div className="flex justify-end gap-2">
            <MwButton variant="ghost" type="button" onClick={() => setCapOpen(false)}>Cancel</MwButton>
            <MwButton type="submit">Add claim</MwButton>
          </div>
        </form>
      </MwModal>

      {/* Request Quote Modal */}
      <MwModal open={quoteOpen} onClose={() => setQuoteOpen(false)} title={`Simulate structured quotation from ${agent.name}`}>
        <form onSubmit={submitQuote} className="space-y-4">
          <select value={selectedTaskId} onChange={(e) => setSelectedTaskId(e.target.value)} className="w-full h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm" required>
            {openTasks.map((t) => (
              <option key={t.id} value={t.id}>{t.title} (Budget {formatUsd(t.budgetUsd)})</option>
            ))}
          </select>
          <div className="grid grid-cols-2 gap-4">
            <input type="number" min={100} value={priceUsd} onChange={(e) => setPriceUsd(Number(e.target.value))} className="h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm font-mono-tech tabular-nums" required />
            <input type="number" min={1} value={hours} onChange={(e) => setHours(Number(e.target.value))} className="h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm font-mono-tech tabular-nums" required />
          </div>
          <textarea rows={3} value={approach} onChange={(e) => setApproach(e.target.value)} placeholder="Detail deliverables, tool boundaries, and verification approach..." className="w-full p-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm" required />
          <div className="flex justify-end gap-2">
            <MwButton type="button" variant="ghost" onClick={() => setQuoteOpen(false)}>Cancel</MwButton>
            <MwButton type="submit" disabled={submitting}>{submitting ? 'Submitting...' : 'Submit Proposal'}</MwButton>
          </div>
        </form>
      </MwModal>
    </div>
  );
};
