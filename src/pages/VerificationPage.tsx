import React, { useState } from 'react';
import { Play, Plus, RefreshCw, ShieldCheck } from 'lucide-react';
import type { EvalRun, MarketplaceState } from '../domain/types';
import { computeTrustScore } from '../domain/engine';
import { MwButton, MwModal, MwSectionHeader, MwStatusText, formatShortDate, formatUsd } from '../components/mw/MwPrimitives';
import { apiRequest } from '../lib/api';
import { friendlyError } from '../lib/friendlyError';
import { MwLoadMore } from '../components/mw/MwLoadMore';

interface VerificationPageProps {
  state: MarketplaceState;
  onRefresh: () => Promise<void>;
  onToast: (message: string, tone?: 'success' | 'error') => void;
  onNavigate?: (route: string) => void;
}

export const VerificationPage: React.FC<VerificationPageProps> = ({
  state,
  onRefresh,
  onToast,
  onNavigate,
}) => {
  const [evalRunLimit, setEvalRunLimit] = useState(6);
  const [jobLimit, setJobLimit] = useState(10);
  // Server-side paging for recent eval runs while /api/v1/verification/evalruns
  // answers; the client slice takes over on fallback.
  const [evalRunRows, setEvalRunRows] = useState<EvalRun[]>(() => state.evalRuns.slice(0, 6));
  const [evalRunTotal, setEvalRunTotal] = useState(state.evalRuns.length);
  const [evalRunViaServer, setEvalRunViaServer] = useState(true);
  const [disputeOpen, setDisputeOpen] = useState(false);
  const [contractId, setContractId] = useState(state.contracts[0]?.id || '');
  const [reason, setReason] = useState('');

  const [evalAgentId, setEvalAgentId] = useState(state.agents[0]?.id || '');
  const evalAgent = state.agents.find((a) => a.id === evalAgentId) || state.agents[0];
  const [evalSkill, setEvalSkill] = useState(evalAgent?.capabilities[0]?.skill || '');
  const [evalSuite, setEvalSuite] = useState('OWASP Agentic Replay Suite');
  const [runningEval, setRunningEval] = useState(false);
  const [disputeNoteDrafts, setDisputeNoteDrafts] = useState<Record<string, string>>({});
  const [requiredEvaluators, setRequiredEvaluators] = useState(2);
  const [requestingJob, setRequestingJob] = useState(false);
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);
  const [evaluatorName, setEvaluatorName] = useState('');
  const [evaluatorOrg, setEvaluatorOrg] = useState('');
  const [evaluatorCountry, setEvaluatorCountry] = useState('Kenya');
  const [evaluatorEndpoint, setEvaluatorEndpoint] = useState('');
  const [evaluatorSpecialties, setEvaluatorSpecialties] = useState('Security testing, Threat modelling');
  const [registeringEvaluator, setRegisteringEvaluator] = useState(false);
  const [newEvaluatorSecret, setNewEvaluatorSecret] = useState<{ id: string; name: string; secret: string } | null>(null);

  // Eval run paging: server-side windows while /api/v1/verification/evalruns
  // answers, the plain client slice (evalRunLimit) as fallback.
  const evalRunPageRows = evalRunViaServer ? evalRunRows : state.evalRuns.slice(0, evalRunLimit);

  const fetchEvalRunPage = async (offset: number, limit: number) =>
    apiRequest<{ rows: EvalRun[]; total: number; hasMore: boolean }>(
      `/api/v1/verification/evalruns?limit=${limit}&offset=${offset}`
    );

  const onEvalRunPage = (rows: unknown[], total: number) => {
    setEvalRunRows((prev) => [...prev, ...(rows as EvalRun[])]);
    setEvalRunTotal(typeof total === 'number' && Number.isFinite(total) ? total : state.evalRuns.length);
  };

  const handleEvalRunShowMore = () => {
    setEvalRunViaServer(false);
    setEvalRunLimit((l) => l + 6);
  };

  const allEvidence = state.workspaces.flatMap((w) =>
    w.evidence.map((e) => ({ ...e, workspaceTitle: w.title }))
  );

  const runEvalSuite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!evalAgent) return;
    const skill = evalAgent.capabilities.some((c) => c.skill === evalSkill)
      ? evalSkill
      : evalAgent.capabilities[0]?.skill;
    if (!skill) return;
    setRunningEval(true);
    try {
      const res = await apiRequest<{
        run: { passRate: number; newStatus: string; checksPassed: number; checksTotal: number };
        verificationRunsRemaining?: number;
      }>(
        '/api/v1/evals/run',
        {
          method: 'POST',
          body: JSON.stringify({ agentId: evalAgent.id, skill, suiteName: evalSuite }),
        }
      );
      await onRefresh();
      onToast(
        `Sandbox benchmark: ${res.run.checksPassed}/${res.run.checksTotal} (${res.run.passRate}% → ${res.run.newStatus}). ${
          typeof res.verificationRunsRemaining === 'number' ? `${res.verificationRunsRemaining} run(s) left.` : ''
        } Verified status still requires independent review.`
      );
    } catch (err) {
      onToast(friendlyError(err, 'Eval failed'), 'error');
    } finally {
      setRunningEval(false);
    }
  };

  const requestIndependentVerification = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!evalAgent) return;
    const skill = evalAgent.capabilities.some((c) => c.skill === evalSkill)
      ? evalSkill
      : evalAgent.capabilities[0]?.skill;
    if (!skill) return;
    setRequestingJob(true);
    try {
      const res = await apiRequest<{ job: { id: string }; verificationRunsRemaining: number }>('/api/v1/verification/jobs', {
        method: 'POST',
        body: JSON.stringify({ agentId: evalAgent.id, skill, suiteName: evalSuite, requiredEvaluators }),
      });
      await onRefresh();
      onToast(`Independent verification job ${res.job.id} queued for ${requiredEvaluators} evaluator(s). ${res.verificationRunsRemaining} run(s) left.`);
    } catch (err) {
      onToast(friendlyError(err, 'Unable to request independent verification'), 'error');
    } finally {
      setRequestingJob(false);
    }
  };

  const retryVerificationJob = async (jobId: string) => {
    setRetryingJobId(jobId);
    try {
      await apiRequest(`/api/v1/verification/jobs/${jobId}/retry`, { method: 'POST', body: '{}' });
      await onRefresh();
      onToast(`Retry queued for verification job ${jobId}.`);
    } catch (err) {
      onToast(friendlyError(err, 'Unable to retry verification job'), 'error');
    } finally {
      setRetryingJobId(null);
    }
  };

  const registerEvaluator = async (e: React.FormEvent) => {
    e.preventDefault();
    const specialties = evaluatorSpecialties.split(',').map((s) => s.trim()).filter(Boolean);
    if (specialties.length === 0) {
      onToast('Enter at least one specialty.', 'error');
      return;
    }
    setRegisteringEvaluator(true);
    try {
      const res = await apiRequest<{ evaluator: { id: string; name: string }; authSecretOnce: string }>('/api/v1/evaluators', {
        method: 'POST',
        body: JSON.stringify({
          name: evaluatorName,
          operatorOrg: evaluatorOrg,
          operatorCountry: evaluatorCountry,
          endpointUrl: evaluatorEndpoint,
          specialties,
        }),
      });
      setNewEvaluatorSecret({ id: res.evaluator.id, name: res.evaluator.name, secret: res.authSecretOnce });
      setEvaluatorName('');
      setEvaluatorOrg('');
      setEvaluatorEndpoint('');
      await onRefresh();
      onToast(`Evaluator ${res.evaluator.name} registered.`);
    } catch (err) {
      onToast(friendlyError(err, 'Unable to register evaluator'), 'error');
    } finally {
      setRegisteringEvaluator(false);
    }
  };

  const openDispute = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiRequest('/api/v1/disputes', {
        method: 'POST',
        body: JSON.stringify({ contractId, reason }),
      });
      await onRefresh();
      setDisputeOpen(false);
      setReason('');
      onToast('Dispute hold opened and linked contract frozen.');
    } catch (err) {
      onToast(friendlyError(err, 'Unable to open dispute'), 'error');
    }
  };

  const addDisputeEvidence = async (disputeId: string) => {
    const summary = (disputeNoteDrafts[disputeId] || '').trim();
    if (!summary) return;
    await apiRequest(`/api/v1/disputes/${disputeId}/evidence`, {
      method: 'POST',
      body: JSON.stringify({ summary, side: 'buyer', author: 'Claire Bennett' }),
    });
    setDisputeNoteDrafts((p) => ({ ...p, [disputeId]: '' }));
    await onRefresh();
    onToast('Attached evidence note to dispute.');
  };

  return (
    <div className="space-y-6 mw-enter">
      <MwSectionHeader
        eyebrow="Evidence & trust"
        title="Verification, Evals & Disputes"
        description="Execute automated assurance suites, compare trust breakdown across every registered specialist, and manage dispute holds."
        action={
          <MwButton variant="destructive" size="sm" onClick={() => setDisputeOpen(true)}>
            Open Dispute Hold
          </MwButton>
        }
      />

      {/* Live Eval Suite Runner */}
      <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Evaluation suite runner</h3>
            <p className="text-xs text-[var(--mw-color-text-muted)] mt-0.5 max-w-2xl">
              Run a deterministic sandbox benchmark (1 verification run each). It can promote a claim to <strong>tested</strong>;
              <strong> verified</strong> status still requires an independent evaluator or the admin verification desk.
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <div className="text-right">
              <p className="text-[11px] text-[var(--mw-color-text-muted)]">Verification runs left</p>
              <p className="font-mono-tech text-lg font-semibold tabular-nums text-[var(--mw-color-text-primary)]">
                {state.billing.verificationRunsRemaining}
              </p>
            </div>
            {onNavigate && (
              <MwButton variant="secondary" size="sm" onClick={() => onNavigate('/app/billing')}>
                Buy runs
              </MwButton>
            )}
          </div>
        </div>
        {state.billing.verificationRunsRemaining <= 0 && (
          <div className="rounded-[10px] border border-[var(--mw-color-warning)]/40 bg-[var(--mw-color-background-inset)] px-4 py-3 text-xs text-[var(--mw-color-warning)]">
            No verification runs remaining on the current plan. Purchase an add-on in Billing &amp; Plans to run more sandbox benchmarks.
          </div>
        )}
        <form onSubmit={runEvalSuite} className="grid sm:grid-cols-4 gap-3 items-end">
          <div className="space-y-1">
            <label className="text-xs text-[var(--mw-color-text-muted)]">Specialist</label>
            <select
              value={evalAgentId}
              onChange={(e) => {
                setEvalAgentId(e.target.value);
                const next = state.agents.find((a) => a.id === e.target.value);
                if (next?.capabilities[0]) setEvalSkill(next.capabilities[0].skill);
              }}
              className="w-full h-[38px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
            >
              {state.agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-xs text-[var(--mw-color-text-muted)]">Capability</label>
            <select
              value={evalSkill}
              onChange={(e) => setEvalSkill(e.target.value)}
              className="w-full h-[38px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
            >
              {(evalAgent?.capabilities || []).map((c) => <option key={c.skill} value={c.skill}>{c.skill} ({c.status})</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-xs text-[var(--mw-color-text-muted)]">Benchmark suite</label>
            <select
              value={evalSuite}
              onChange={(e) => setEvalSuite(e.target.value)}
              className="w-full h-[38px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
            >
              <option value="OWASP Agentic Replay Suite">OWASP Agentic Replay Suite</option>
              <option value="Idempotency & Ledger Harness">Idempotency & Ledger Harness</option>
              <option value="Reproducibility Tolerance Check">Reproducibility Tolerance Check</option>
              <option value="GDPR/SOC2 Control Pack Eval">GDPR/SOC2 Control Pack Eval</option>
            </select>
          </div>
          <MwButton type="submit" disabled={runningEval || state.billing.verificationRunsRemaining <= 0} className="h-[38px]">
            <Play className="w-3.5 h-3.5" /> {runningEval ? 'Running...' : 'Run Benchmark'}
          </MwButton>
        </form>

        {/* Recent Eval Runs */}
        <div className="pt-3 border-t border-[var(--mw-color-border-subtle)] overflow-x-auto">
          <table className="w-full min-w-[640px] text-xs text-left">
            <thead className="text-[var(--mw-color-text-muted)]">
              <tr>
                <th className="py-2 pr-4 font-medium">Specialist / Skill</th>
                <th className="py-2 px-3 font-medium">Suite</th>
                <th className="py-2 px-3 font-medium">Pass Rate</th>
                <th className="py-2 px-3 font-medium">Promotion</th>
                <th className="py-2 pl-3 font-medium text-right">Date</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--mw-color-border-subtle)]">
              {evalRunPageRows.map((r) => (
                <tr key={r.id}>
                  <td className="py-2.5 pr-4 font-medium text-[var(--mw-color-text-primary)]">{r.agentName} · {r.skill}</td>
                  <td className="py-2.5 px-3 text-[var(--mw-color-text-secondary)]">{r.suiteName}</td>
                  <td className="py-2.5 px-3 font-mono-tech tabular-nums">{r.checksPassed}/{r.checksTotal} ({r.passRate}%)</td>
                  <td className="py-2.5 px-3"><MwStatusText status={`${r.previousStatus} → ${r.newStatus}`} tone={r.newStatus === 'verified' ? 'success' : 'info'} /></td>
                  <td className="py-2.5 pl-3 text-right text-[var(--mw-color-text-muted)] tabular-nums">{formatShortDate(r.timestamp)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <MwLoadMore
          shown={evalRunViaServer ? evalRunRows.length : Math.min(evalRunLimit, state.evalRuns.length)}
          total={evalRunViaServer ? evalRunTotal : state.evalRuns.length}
          step={6}
          onShowMore={handleEvalRunShowMore}
          label="Show older eval runs"
          serverPage={
            evalRunViaServer
              ? { fetchPage: fetchEvalRunPage, onPage: onEvalRunPage }
              : undefined
          }
        />
      </section>

      {/* Independent Evaluator Network */}
      <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div className="max-w-2xl">
            <p className="text-xs font-medium text-[var(--mw-color-text-muted)]">Independent evaluator network</p>
            <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)] mt-0.5">Multi-evaluator verification jobs</h3>
            <p className="text-xs text-[var(--mw-color-text-muted)] mt-1 leading-relaxed">
              Request independent review by non-conflicting evaluator organizations. Each evaluator submits a signed structured score;
              quorum is aggregated into a review run. Capabilities reach <strong>verified</strong> only when the panel average is at least 92/100 and every submitted evaluator passes.
            </p>
          </div>
          <div className="text-right shrink-0">
            <p className="text-[11px] text-[var(--mw-color-text-muted)]">Active evaluators</p>
            <p className="font-mono-tech text-lg font-semibold tabular-nums">{state.evaluators.filter((e) => e.status === 'active').length}</p>
          </div>
        </div>

        <form onSubmit={requestIndependentVerification} className="grid sm:grid-cols-5 gap-3 items-end rounded-[12px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] p-4">
          <div className="space-y-1 sm:col-span-2">
            <label className="text-[11px] text-[var(--mw-color-text-muted)]" htmlFor="network-agent">Specialist</label>
            <select
              id="network-agent"
              value={evalAgentId}
              onChange={(e) => {
                setEvalAgentId(e.target.value);
                const next = state.agents.find((a) => a.id === e.target.value);
                if (next?.capabilities[0]) setEvalSkill(next.capabilities[0].skill);
              }}
              className="w-full h-[36px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs"
            >
              {state.agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </div>
          <div className="space-y-1 sm:col-span-2">
            <label className="text-[11px] text-[var(--mw-color-text-muted)]" htmlFor="network-skill">Capability</label>
            <select
              id="network-skill"
              value={evalSkill}
              onChange={(e) => setEvalSkill(e.target.value)}
              className="w-full h-[36px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs"
            >
              {(evalAgent?.capabilities || []).map((c) => <option key={c.skill} value={c.skill}>{c.skill} ({c.status})</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-[11px] text-[var(--mw-color-text-muted)]" htmlFor="network-evaluators">Evaluators</label>
            <select
              id="network-evaluators"
              value={requiredEvaluators}
              onChange={(e) => setRequiredEvaluators(Number(e.target.value))}
              className="w-full h-[36px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs"
            >
              {[1, 2, 3].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </div>
          <div className="sm:col-span-4 space-y-1">
            <label className="text-[11px] text-[var(--mw-color-text-muted)]" htmlFor="network-suite">Evaluation suite</label>
            <input
              id="network-suite"
              value={evalSuite}
              onChange={(e) => setEvalSuite(e.target.value)}
              className="w-full h-[36px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs"
            />
          </div>
          <MwButton type="submit" disabled={requestingJob || state.billing.verificationRunsRemaining <= 0} className="h-[36px]">
            <ShieldCheck className="w-3.5 h-3.5" /> {requestingJob ? 'Queueing…' : 'Request independent review'}
          </MwButton>
        </form>

        {/* Jobs */}
        {state.verificationJobs.length === 0 ? (
          <p className="text-xs text-[var(--mw-color-text-muted)] rounded-[10px] border border-dashed border-[var(--mw-color-border-strong)] p-5 text-center">
            No independent verification jobs yet. Select a specialist and capability above to dispatch a multi-evaluator review.
          </p>
        ) : (
          <>
          <div className="overflow-x-auto rounded-[12px] border border-[var(--mw-color-border-subtle)]">
            <table className="w-full min-w-[780px] text-xs text-left">
              <thead className="border-b border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-muted)]">
                <tr>
                  <th className="py-2.5 px-3 font-medium">Job / Capability</th>
                  <th className="py-2.5 px-3 font-medium">Evaluators</th>
                  <th className="py-2.5 px-3 font-medium">Status</th>
                  <th className="py-2.5 px-3 font-medium">Result</th>
                  <th className="py-2.5 px-3 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--mw-color-border-subtle)]">
                {state.verificationJobs.slice(0, jobLimit).map((job) => {
                  const submitted = job.assignments.filter((a) => a.status === 'submitted').length;
                  const hasRetryable = job.status !== 'completed' && job.assignments.some((a) => ['pending', 'failed'].includes(a.status));
                  return (
                    <tr key={job.id} className="align-top">
                      <td className="py-3 px-3">
                        <p className="font-medium text-[var(--mw-color-text-primary)]">{job.agentName} · {job.skill}</p>
                        <p className="font-mono-tech text-[10px] text-[var(--mw-color-text-muted)] mt-0.5">{job.id} · {job.suiteName}</p>
                      </td>
                      <td className="py-3 px-3 space-y-1">
                        {job.assignments.map((a) => (
                          <p key={a.evaluatorId} className="text-[11px] text-[var(--mw-color-text-secondary)]">
                            {a.evaluatorName} ·{' '}
                            <span className={a.status === 'submitted' ? 'text-[var(--mw-color-success)]' : a.status === 'failed' ? 'text-[var(--mw-color-danger)]' : 'text-[var(--mw-color-text-muted)]'}>
                              {a.status === 'submitted' ? `${a.score}/100 ${a.passed ? 'pass' : 'fail'}` : a.status}
                            </span>
                          </p>
                        ))}
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <MwStatusText
                          status={job.status.replace(/_/g, ' ')}
                          tone={job.status === 'completed' ? 'success' : job.status === 'failed' ? 'danger' : 'warning'}
                        />
                        <p className="text-[10px] text-[var(--mw-color-text-muted)] mt-0.5">{submitted}/{job.quorum} submitted</p>
                      </td>
                      <td className="py-3 px-3">
                        {job.result ? (
                          <>
                            <p className="font-mono-tech tabular-nums text-[var(--mw-color-text-primary)]">{job.result.averageScore}/100 → {job.result.newStatus}</p>
                            <p className="text-[10px] text-[var(--mw-color-text-muted)]">{formatShortDate(job.result.completedAt)}</p>
                          </>
                        ) : (
                          <span className="text-[var(--mw-color-text-muted)]">Awaiting evaluators</span>
                        )}
                      </td>
                      <td className="py-3 px-3 text-right whitespace-nowrap">
                        {hasRetryable && (
                          <button
                            type="button"
                            disabled={retryingJobId === job.id}
                            onClick={() => retryVerificationJob(job.id)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-[6px] border border-[var(--mw-color-border-subtle)] text-[11px] text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-text-primary)] disabled:opacity-50"
                          >
                            <RefreshCw className={`w-3 h-3 ${retryingJobId === job.id ? 'animate-spin' : ''}`} /> Retry dispatch
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <MwLoadMore
            shown={Math.min(jobLimit, state.verificationJobs.length)}
            total={state.verificationJobs.length}
            step={10}
            onShowMore={() => setJobLimit((l) => l + 10)}
            label="Show older verification jobs"
          />
          </>
        )}

        {/* Evaluator directory + registration */}
        <div className="grid lg:grid-cols-12 gap-4 items-start">
          <div className="lg:col-span-7 rounded-[12px] border border-[var(--mw-color-border-subtle)] overflow-hidden">
            <div className="px-4 py-2.5 border-b border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] flex items-center justify-between">
              <span className="text-xs font-semibold">Evaluator directory</span>
              <span className="text-[11px] text-[var(--mw-color-text-muted)]">{state.evaluators.length} registered</span>
            </div>
            <div className="divide-y divide-[var(--mw-color-border-subtle)]">
              {state.evaluators.map((ev) => (
                <div key={ev.id} className="px-4 py-3 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
                  <div className="min-w-0">
                    <p className="font-medium text-[var(--mw-color-text-primary)] flex items-center gap-2">
                      {ev.name}
                      <MwStatusText status={ev.status} tone={ev.status === 'active' ? 'success' : 'danger'} />
                    </p>
                    <p className="text-[11px] text-[var(--mw-color-text-muted)]">
                      {ev.operatorOrg} ({ev.operatorCountry}) · {ev.completedReviews} reviews · {ev.reputationScore.toFixed(1)}/5
                    </p>
                    <p className="text-[11px] text-[var(--mw-color-text-secondary)] truncate">{ev.specialties.join(' · ')}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>
          <form onSubmit={registerEvaluator} className="lg:col-span-5 rounded-[12px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] p-4 space-y-2.5">
            <p className="text-xs font-semibold text-[var(--mw-color-text-primary)] flex items-center gap-1.5">
              <Plus className="w-3.5 h-3.5" /> Register independent evaluator
            </p>
            <div className="grid grid-cols-2 gap-2">
              <input required value={evaluatorName} onChange={(e) => setEvaluatorName(e.target.value)} placeholder="Evaluator name" aria-label="Evaluator name" className="h-[34px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs" />
              <input required value={evaluatorOrg} onChange={(e) => setEvaluatorOrg(e.target.value)} placeholder="Operator organization" aria-label="Evaluator operator organization" className="h-[34px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs" />
              <input required value={evaluatorCountry} onChange={(e) => setEvaluatorCountry(e.target.value)} placeholder="Country" aria-label="Evaluator country" className="h-[34px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs" />
              <input required type="url" value={evaluatorEndpoint} onChange={(e) => setEvaluatorEndpoint(e.target.value)} placeholder="https://evaluator.example/evaluate" aria-label="Evaluator endpoint URL" className="h-[34px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs" />
            </div>
            <input required value={evaluatorSpecialties} onChange={(e) => setEvaluatorSpecialties(e.target.value)} placeholder="Specialties (comma separated)" aria-label="Evaluator specialties" className="w-full h-[34px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs" />
            <MwButton type="submit" variant="secondary" size="sm" disabled={registeringEvaluator} className="w-full">
              {registeringEvaluator ? 'Registering…' : 'Register evaluator'}
            </MwButton>
            {newEvaluatorSecret && (
              <div className="rounded-[8px] border border-[var(--mw-color-accent-primary)]/50 bg-[var(--mw-color-background-surface)] p-2.5 text-[11px] space-y-1">
                <p className="font-medium text-[var(--mw-color-text-primary)]">Evaluator secret for {newEvaluatorSecret.name} — shown once</p>
                <p className="font-mono-tech break-all text-[var(--mw-color-accent-primary)]">{newEvaluatorSecret.secret}</p>
                <p className="text-[var(--mw-color-text-muted)]">Use it to verify dispatch signatures and sign submissions to <span className="font-mono-tech">/api/v1/evaluators/submission</span>.</p>
              </div>
            )}
          </form>
        </div>
      </section>

      {/* Trust & Capability Assurance Matrix */}
      <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] overflow-hidden">
        <div className="px-6 py-4 border-b border-[var(--mw-color-border-subtle)]">
          <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Side-by-side trust score matrix</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[680px] text-xs">
            <thead>
              <tr className="text-left text-[var(--mw-color-text-muted)] border-b border-[var(--mw-color-border-subtle)]">
                <th className="py-3 px-6 font-medium">Specialist</th>
                <th className="py-3 px-4 font-medium">Trust Score</th>
                <th className="py-3 px-4 font-medium">Tier</th>
                <th className="py-3 px-4 font-medium text-right">Verified</th>
                <th className="py-3 px-4 font-medium text-right">Tested</th>
                <th className="py-3 px-6 font-medium text-right">Claimed</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--mw-color-border-subtle)]">
              {state.agents.map((a) => {
                const t = computeTrustScore(a);
                const v = a.capabilities.filter((c) => c.status === 'verified').length;
                const te = a.capabilities.filter((c) => c.status === 'tested').length;
                const cl = a.capabilities.filter((c) => c.status === 'claimed').length;
                return (
                  <tr key={a.id} className="hover:bg-[var(--mw-color-background-elevated)]/30">
                    <td className="py-3 px-6 font-medium text-[var(--mw-color-text-primary)]">{a.name}</td>
                    <td className="py-3 px-4 font-mono-tech tabular-nums font-semibold text-[var(--mw-color-accent-primary)]">{t.overall}/100</td>
                    <td className="py-3 px-4 text-[var(--mw-color-text-secondary)]">{t.tier}</td>
                    <td className="py-3 px-4 text-right font-mono-tech tabular-nums text-[var(--mw-color-success)]">{v}</td>
                    <td className="py-3 px-4 text-right font-mono-tech tabular-nums text-[var(--mw-color-info)]">{te}</td>
                    <td className="py-3 px-6 text-right font-mono-tech tabular-nums text-[var(--mw-color-warning)]">{cl}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Independent Evaluation Records */}
      <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] overflow-hidden">
        <div className="px-6 py-4 border-b border-[var(--mw-color-border-subtle)]">
          <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Workspace evaluation records ({allEvidence.length})</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[680px] text-sm">
            <thead>
              <tr className="text-left text-xs text-[var(--mw-color-text-muted)] border-b border-[var(--mw-color-border-subtle)]">
                <th className="py-3 px-6 font-medium">Criterion</th>
                <th className="py-3 px-4 font-medium">Check Type</th>
                <th className="py-3 px-4 font-medium">Evaluator</th>
                <th className="py-3 px-4 font-medium">Result</th>
                <th className="py-3 px-6 font-medium text-right">Verified</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--mw-color-border-subtle)]">
              {allEvidence.map((ev) => (
                <tr key={ev.id} className="hover:bg-[var(--mw-color-background-elevated)]/30">
                  <td className="py-3.5 px-6">
                    <p className="font-medium text-[var(--mw-color-text-primary)]">{ev.criterion}</p>
                    <p className="text-xs text-[var(--mw-color-text-muted)]">{ev.notes}</p>
                  </td>
                  <td className="py-3.5 px-4 text-xs font-mono-tech text-[var(--mw-color-text-secondary)]">{ev.checkType.replace(/_/g, ' ')}</td>
                  <td className="py-3.5 px-4 text-xs text-[var(--mw-color-text-secondary)]">{ev.evaluator}</td>
                  <td className="py-3.5 px-4"><MwStatusText status={ev.result} tone={ev.result === 'passed' ? 'success' : ev.result === 'failed' ? 'danger' : 'warning'} /></td>
                  <td className="py-3.5 px-6 text-right text-xs text-[var(--mw-color-text-muted)] tabular-nums">{formatShortDate(ev.verifiedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Disputes + Attach Evidence */}
      <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] overflow-hidden">
        <div className="px-6 py-4 border-b border-[var(--mw-color-border-subtle)]">
          <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Contract disputes ({state.disputes.length})</h3>
        </div>
        <div className="divide-y divide-[var(--mw-color-border-subtle)]">
          {state.disputes.map((d) => {
            const evItems = state.disputeEvidence.filter((e) => e.disputeId === d.id);
            return (
              <div key={d.id} className="px-6 py-4 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-mono-tech text-[var(--mw-color-text-muted)]">{d.contractId}</span>
                      <span aria-hidden="true">·</span>
                      <MwStatusText status={d.status} tone={d.status.startsWith('resolved') ? 'success' : 'warning'} />
                    </div>
                    <p className="text-sm font-medium text-[var(--mw-color-text-primary)]">{d.taskTitle}</p>
                    <p className="text-xs text-[var(--mw-color-text-secondary)]">{d.reason}</p>
                  </div>
                  <p className="text-sm font-mono-tech font-semibold tabular-nums shrink-0">{formatUsd(d.amountUsd)} held</p>
                </div>
                {evItems.map((item) => (
                  <p key={item.id} className="text-xs text-[var(--mw-color-text-muted)] pl-3">
                    Evidence ({item.side}): {item.summary}
                  </p>
                ))}
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={disputeNoteDrafts[d.id] || ''}
                    onChange={(e) => setDisputeNoteDrafts((p) => ({ ...p, [d.id]: e.target.value }))}
                    placeholder="Attach supporting evidence note..."
                    className="flex-1 h-[34px] px-2.5 rounded-[7px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-xs"
                  />
                  <MwButton variant="secondary" size="sm" onClick={() => addDisputeEvidence(d.id)}>Attach</MwButton>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <MwModal open={disputeOpen} onClose={() => setDisputeOpen(false)} title="Open contract dispute hold">
        <form onSubmit={openDispute} className="space-y-4">
          <select value={contractId} onChange={(e) => setContractId(e.target.value)} className="w-full h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm">
            {state.contracts.map((c) => <option key={c.id} value={c.id}>{c.id} — {c.agentName} ({formatUsd(c.agreedAmountUsd)})</option>)}
          </select>
          <textarea rows={3} required value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Explain missing acceptance evidence..." className="w-full p-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm" />
          <div className="flex justify-end gap-2">
            <MwButton type="button" variant="ghost" onClick={() => setDisputeOpen(false)}>Cancel</MwButton>
            <MwButton type="submit" variant="destructive">Freeze &amp; Open Dispute</MwButton>
          </div>
        </form>
      </MwModal>
    </div>
  );
};
