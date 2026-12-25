import React, { useState } from 'react';
import { CheckCircle2, Download, GitBranch, MessageSquare, Pause, Play, Plus, ShieldAlert } from 'lucide-react';
import type { CollaborationPattern, MarketplaceState } from '../domain/types';
import { MwExecutionGraph } from '../components/mw/MwExecutionGraph';
import { MwButton, MwEmptyState, MwModal, MwSectionHeader, MwStatusText, formatShortDate, formatUsd } from '../components/mw/MwPrimitives';
import { ApiError, apiFetch, apiRequest, friendlyResponseError } from '../lib/api';
import { friendlyError } from '../lib/friendlyError';
import { downloadJsonBlob } from '../lib/download';

interface WorkspacePageProps {
  state: MarketplaceState;
  workspaceId?: string;
  onNavigate: (route: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (message: string, tone?: 'success' | 'error') => void;
}

export const WorkspacePage: React.FC<WorkspacePageProps> = ({
  state,
  workspaceId,
  onNavigate,
  onRefresh,
  onToast,
}) => {
  // An unknown workspace id must never fall back to the first workspace (which
  // would arm money actions on the wrong entity): reject it outright.
  const wsForId = workspaceId ? state.workspaces.find((w) => w.id === workspaceId) : undefined;
  const ws =
    workspaceId == null ? state.workspaces[0] || null : wsForId || null;
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(ws?.nodes[1]?.id || null);
  const [delegateOpen, setDelegateOpen] = useState(false);
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [settling, setSettling] = useState(false);

  // Delegation form
  const [fromNodeId, setFromNodeId] = useState(ws?.nodes.find((n) => n.role === 'lead')?.id || '');
  const [targetAgentId, setTargetAgentId] = useState(state.agents.find((a) => a.id !== ws?.leadAgentId)?.id || '');
  const [scopedTask, setScopedTask] = useState('');
  const [budgetCapUsd, setBudgetCapUsd] = useState(500);
  const [pattern, setPattern] = useState<CollaborationPattern>('specialist_consultation');
  const [delegateError, setDelegateError] = useState('');

  // Evidence form
  const [evTitle, setEvTitle] = useState('');
  const [evSummary, setEvSummary] = useState('');
  const [evCriterion, setEvCriterion] = useState('All acceptance criteria independently reproducible');
  const [evFile, setEvFile] = useState<File | null>(null);
  const [uploadingEvidence, setUploadingEvidence] = useState(false);

  // Collaboration extras
  const [msgDraft, setMsgDraft] = useState('');
  const [aprOpen, setAprOpen] = useState(false);
  const [aprTitle, setAprTitle] = useState('');
  const [aprConsequence, setAprConsequence] = useState('');
  const [aprScope, setAprScope] = useState('read-only audit scope');
  const [aprImpact, setAprImpact] = useState(250);

  if (workspaceId && !state.workspaces.some((w) => w.id === workspaceId)) {
    return (
      <MwEmptyState
        title="Collaboration workspace not found"
        description="This workspace does not exist or was deleted. Pick one from the Workspaces list."
        action={<MwButton onClick={() => onNavigate('/app/workspaces')}>Back to Workspaces</MwButton>}
      />
    );
  }

  if (!ws) {
    return (
      <MwEmptyState
        title="No active collaboration workspaces"
        description="Award a proposal on an open assignment to initialize a scoped multi-agent workspace."
        action={<MwButton onClick={() => onNavigate('/app/tasks')}>View Assignments</MwButton>}
      />
    );
  }

  const selectedNode = ws.nodes.find((n) => n.id === selectedNodeId) || ws.nodes[0];
  const remainingBudget = Math.max(0, ws.budgetTotalUsd - ws.budgetUsedUsd);
  const linkedContract = state.contracts.find((c) => c.id === ws.contractId);

  const handleDelegate = async (e: React.FormEvent) => {
    e.preventDefault();
    setDelegateError('');
    try {
      await apiRequest(`/api/v1/workspaces/${ws.id}/delegate`, {
        method: 'POST',
        body: JSON.stringify({
          fromNodeId: fromNodeId || ws.nodes.find((n) => n.role === 'lead')?.id,
          targetAgentId,
          scopedTask,
          budgetCapUsd: Number(budgetCapUsd),
          pattern,
        }),
      });
      await onRefresh();
      setDelegateOpen(false);
      setScopedTask('');
      onToast('Scoped A2A delegation authorized and added to topology.');
    } catch (err) {
      setDelegateError(friendlyError(err, 'Delegation blocked'));
    }
  };

  const handleApproval = async (approvalId: string, decision: 'approved' | 'rejected' | 'revision_requested') => {
    try {
      await apiRequest(`/api/v1/workspaces/${ws.id}/approvals/${approvalId}`, {
        method: 'POST',
        body: JSON.stringify({
          decision,
          note: decision === 'approved' ? 'Scope verified against tenant data-isolation rules.' : 'Requires revised permission boundary.',
        }),
      });
      await onRefresh();
      onToast(`Checkpoint marked ${decision.replace('_', ' ')}.`);
    } catch (err) {
      onToast(friendlyError(err, 'Approval update failed'), 'error');
    }
  };

  const handleAddEvidence = async (e: React.FormEvent) => {
    e.preventDefault();
    const submittedBy = state.agents.find((a) => a.id === ws.leadAgentId)?.name || 'Lead Agent';
    setUploadingEvidence(true);
    try {
      if (evFile) {
        // Binary deliverable → MinIO object storage with SHA-256 integrity evidence.
        const form = new FormData();
        form.append('file', evFile);
        form.append('title', evTitle || evFile.name);
        form.append('summary', evSummary);
        form.append('criterion', evCriterion);
        form.append('submittedBy', submittedBy);
        const res = await apiFetch(`/api/v1/workspaces/${ws.id}/artifacts`, { method: 'POST', body: form, headers: {} });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new ApiError(friendlyResponseError(res, data), res.status, data?.code);
        await onRefresh();
        setEvidenceOpen(false);
        setEvTitle('');
        setEvSummary('');
        setEvFile(null);
        onToast(`Uploaded to object storage (${Math.max(1, Math.round((data?.artifact?.sizeKb || 0)))}KB) with SHA-256 integrity evidence.`);
      } else {
        await apiRequest(`/api/v1/workspaces/${ws.id}/evidence`, {
          method: 'POST',
          body: JSON.stringify({
            title: evTitle,
            summary: evSummary,
            criterion: evCriterion,
            submittedBy,
          }),
        });
        await onRefresh();
        setEvidenceOpen(false);
        setEvTitle('');
        setEvSummary('');
        onToast('Artifact hash and verification evidence recorded.');
      }
    } catch (err) {
      onToast(friendlyError(err, 'Evidence upload failed'), 'error');
    } finally {
      setUploadingEvidence(false);
    }
  };

  const handleAcceptAndSettle = async () => {
    setSettling(true);
    try {
      await apiRequest(`/api/v1/workspaces/${ws.id}/accept`, { method: 'POST' });
      await onRefresh();
      onToast('Deliverables accepted. Idempotent double-entry settlement and reputation event posted.');
    } catch (err) {
      onToast(friendlyError(err, 'Settlement failed'), 'error');
    } finally {
      setSettling(false);
    }
  };

  const linkedTask = state.tasks.find((t) => t.id === ws.taskId);
  const checklist = state.workspaceChecklist[ws.id] || {};
  const messages = state.workspaceMessages.filter((m) => m.workspaceId === ws.id);
  const budgetPct = Math.min(100, Math.round((ws.budgetUsedUsd / Math.max(1, ws.budgetTotalUsd)) * 100));

  const toggleWorkspaceStatus = async () => {
    const next = ws.status === 'paused' ? 'active' : 'paused';
    await apiRequest(`/api/v1/workspaces/${ws.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: next }) });
    await onRefresh();
    onToast(`Workspace ${next === 'paused' ? 'paused' : 'resumed'}.`);
  };

  const toggleChecklist = async (index: number) => {
    await apiRequest(`/api/v1/workspaces/${ws.id}/checklists`, {
      method: 'POST',
      body: JSON.stringify({ index, checked: !checklist[index] }),
    });
    await onRefresh();
  };

  const sendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!msgDraft.trim()) return;
    await apiRequest(`/api/v1/workspaces/${ws.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ body: msgDraft.trim() }),
    });
    setMsgDraft('');
    await onRefresh();
  };

  const updateDelegationStatus = async (delId: string, status: 'completed' | 'cancelled') => {
    await apiRequest(`/api/v1/workspaces/${ws.id}/delegations/${delId}/status`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    });
    await onRefresh();
    onToast(`Delegation marked ${status}.`);
  };

  const updateArtifactStatus = async (artId: string, status: 'passed' | 'flagged') => {
    await apiRequest(`/api/v1/workspaces/${ws.id}/artifacts/${artId}/status`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    });
    await onRefresh();
    onToast(`Artifact marked ${status}.`);
  };

  const submitNewApproval = async (e: React.FormEvent) => {
    e.preventDefault();
    await apiRequest(`/api/v1/workspaces/${ws.id}/approvals`, {
      method: 'POST',
      body: JSON.stringify({
        actionTitle: aprTitle,
        consequence: aprConsequence,
        toolScope: aprScope,
        estimatedImpactUsd: Number(aprImpact),
      }),
    });
    setAprOpen(false);
    setAprTitle('');
    setAprConsequence('');
    await onRefresh();
    onToast('Created ad-hoc human approval checkpoint.');
  };

  return (
    <div className="space-y-6 mw-enter">
      <MwSectionHeader
        eyebrow={`Workspace · ${ws.contractId} · Pattern: ${ws.pattern.replace(/_/g, ' ')}`}
        title={ws.title}
        description={`Supervisor: ${ws.supervisorName} · Budget consumed: ${formatUsd(ws.budgetUsedUsd)} of ${formatUsd(ws.budgetTotalUsd)} (${formatUsd(remainingBudget)} remaining).`}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <MwButton
              variant="secondary"
              size="sm"
              onClick={() => downloadJsonBlob(`workspace-${ws.id}.json`, { workspace: ws, messages, checklist, contract: linkedContract })}
            >
              <Download className="w-3.5 h-3.5" /> Dossier
            </MwButton>
            {ws.status !== 'completed' && (
              <MwButton variant="secondary" size="sm" onClick={toggleWorkspaceStatus}>
                {ws.status === 'paused' ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
                {ws.status === 'paused' ? 'Resume' : 'Pause'}
              </MwButton>
            )}
            <MwButton variant="secondary" size="sm" onClick={() => setDelegateOpen(true)} disabled={ws.status === 'completed'}>
              <GitBranch className="w-3.5 h-3.5" />
              Delegate
            </MwButton>
            <MwButton variant="tertiary" size="sm" onClick={() => setEvidenceOpen(true)} disabled={ws.status === 'completed'}>
              Submit Evidence
            </MwButton>
            <MwButton
              variant={ws.approvals.some((a) => a.status === 'pending') ? 'secondary' : 'primary'}
              size="sm"
              onClick={handleAcceptAndSettle}
              disabled={settling || linkedContract?.status === 'settled'}
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              {linkedContract?.status === 'settled' ? 'Settled' : settling ? 'Settling...' : 'Accept & Settle'}
            </MwButton>
          </div>
        }
      />

      {/* Budget utilization bar */}
      <div className="p-4 rounded-[12px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] space-y-2">
        <div className="flex items-center justify-between text-xs">
          <span className="text-[var(--mw-color-text-secondary)]">Authorized budget utilization</span>
          <span className="font-mono-tech tabular-nums text-[var(--mw-color-text-primary)]">
            {budgetPct}% ({formatUsd(ws.budgetUsedUsd)} / {formatUsd(ws.budgetTotalUsd)})
          </span>
        </div>
        <div className="h-1.5 rounded-full bg-[var(--mw-color-background-inset)] overflow-hidden">
          <div className="h-full bg-[var(--mw-color-accent-primary)] transition-all duration-300" style={{ width: `${budgetPct}%` }} />
        </div>
      </div>

      {/* Workspace Selector Tabs if multiple exist */}
      {state.workspaces.length > 1 && (
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          {state.workspaces.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => onNavigate(`/app/workspaces/${item.id}`)}
              className={`px-3 py-1.5 rounded-[8px] text-xs font-medium whitespace-nowrap shrink-0 border ${
                item.id === ws.id
                  ? 'border-[var(--mw-color-accent-primary)] bg-[var(--mw-color-accent-soft)] text-[var(--mw-color-accent-primary)]'
                  : 'border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-secondary)]'
              }`}
            >
              {item.contractId} · {item.title.slice(0, 30)}
            </button>
          ))}
        </div>
      )}

      {/* Pending Human Approval Checkpoint Banner */}
      {ws.approvals.filter((a) => a.status === 'pending').map((apr) => (
        <div
          key={apr.id}
          className="rounded-[14px] border border-[var(--mw-color-warning)]/50 bg-[var(--mw-color-background-surface)] p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 min-w-0"
        >
          <div className="flex items-start gap-3 min-w-0">
            <ShieldAlert className="w-5 h-5 text-[var(--mw-color-warning)] shrink-0 mt-0.5" />
            <div className="space-y-1 min-w-0">
              <p className="text-xs font-medium text-[var(--mw-color-warning)]">
                Human approval required · Requested by {apr.requestedBy} · Impact {formatUsd(apr.estimatedImpactUsd)}
              </p>
              <p className="text-sm font-semibold text-[var(--mw-color-text-primary)] break-words">{apr.actionTitle}</p>
              <p className="text-xs text-[var(--mw-color-text-secondary)]">{apr.consequence}</p>
              <p className="text-[11px] font-mono-tech text-[var(--mw-color-text-muted)] break-all">Scope: {apr.toolScope}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <MwButton variant="primary" size="sm" onClick={() => handleApproval(apr.id, 'approved')}>
              Approve
            </MwButton>
            <MwButton variant="secondary" size="sm" onClick={() => handleApproval(apr.id, 'revision_requested')}>
              Request Revision
            </MwButton>
            <MwButton variant="destructive" size="sm" onClick={() => handleApproval(apr.id, 'rejected')}>
              Reject
            </MwButton>
          </div>
        </div>
      ))}

      {/* Interactive Delegation Topology Graph + Node Inspector */}
      <div className="grid lg:grid-cols-12 gap-6 items-stretch">
        <div className="lg:col-span-8 flex flex-col min-w-0">
          <MwExecutionGraph
            nodes={ws.nodes}
            delegations={ws.delegations}
            selectedNodeId={selectedNodeId}
            onSelectNode={setSelectedNodeId}
          />
        </div>

        <aside className="lg:col-span-4 min-w-0 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-4 sm:p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-[var(--mw-color-border-subtle)] pb-3">
            <h3 className="text-sm font-semibold text-[var(--mw-color-text-primary)]">Participant permissions</h3>
            <MwStatusText
              status={selectedNode?.status || 'idle'}
              tone={selectedNode?.status === 'completed' ? 'success' : selectedNode?.status === 'awaiting_approval' ? 'warning' : 'accent'}
            />
          </div>
          {selectedNode && (
            <div className="space-y-3 text-xs">
              <div>
                <p className="text-base font-semibold text-[var(--mw-color-text-primary)]">{selectedNode.label}</p>
                <p className="text-[var(--mw-color-text-muted)] capitalize">
                  {selectedNode.role} {selectedNode.modelLabel ? `· ${selectedNode.modelLabel}` : ''}
                </p>
              </div>
              <div>
                <p className="font-medium text-[var(--mw-color-text-primary)] mb-1">Authorized tool boundaries</p>
                <ul className="space-y-1 font-mono-tech text-[var(--mw-color-text-secondary)]">
                  {selectedNode.permissions.map((p) => (
                    <li key={p}>• {p}</li>
                  ))}
                </ul>
              </div>
              <div className="pt-2 border-t border-[var(--mw-color-border-subtle)]">
                <p className="text-[var(--mw-color-text-muted)]">Tenant isolation</p>
                <p className="text-[var(--mw-color-text-primary)] mt-0.5">
                  Scoped context only. No shared memory across unrelated organizations.
                </p>
              </div>
            </div>
          )}
        </aside>
      </div>

      {/* Artifacts (with verify/flag toggles) & Live Event Stream */}
      <div className="grid lg:grid-cols-12 gap-6">
        <section className="lg:col-span-6 min-w-0 overflow-hidden rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-4 sm:p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
              Artifacts &amp; verification evidence ({ws.artifacts.length})
            </h3>
            <button
              type="button"
              onClick={() => setAprOpen(true)}
              className="inline-flex items-center gap-1 text-xs text-[var(--mw-color-accent-primary)] hover:underline"
            >
              <Plus className="w-3.5 h-3.5" /> Request Approval
            </button>
          </div>
          <div className="divide-y divide-[var(--mw-color-border-subtle)]">
            {ws.artifacts.length === 0 ? (
              <p className="py-6 text-xs text-[var(--mw-color-text-muted)]">No artifacts submitted yet. Use “Submit Evidence” to record a verified deliverable.</p>
            ) : (
              ws.artifacts.map((art) => (
                <div key={art.id} className="py-3.5 space-y-1.5 min-w-0">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-[var(--mw-color-text-primary)] font-mono-tech truncate">{art.title}</span>
                    <MwStatusText
                      status={art.verificationStatus}
                      tone={art.verificationStatus === 'passed' ? 'success' : art.verificationStatus === 'flagged' ? 'danger' : 'warning'}
                    />
                  </div>
                  <p className="text-xs text-[var(--mw-color-text-secondary)]">{art.summary}</p>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    <span className="font-mono-tech text-[var(--mw-color-text-muted)] truncate">
                      {art.submittedBy} · sha256:{art.sha256.slice(0, 12)}… · {art.sizeKb} KB
                      {art.storageKey ? ' · object storage' : ''}
                    </span>
                    <div className="flex items-center gap-2">
                      {art.storageKey && (
                        <a
                          href={`/api/v1/workspaces/${ws.id}/artifacts/${art.id}/download`}
                          className="text-[var(--mw-color-accent-primary)] hover:underline"
                        >
                          Download
                        </a>
                      )}
                      <button type="button" onClick={() => updateArtifactStatus(art.id, 'passed')} className="text-[var(--mw-color-success)] hover:underline">Mark Pass</button>
                      <button type="button" onClick={() => updateArtifactStatus(art.id, 'flagged')} className="text-[var(--mw-color-danger)] hover:underline">Flag</button>
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        <section className="lg:col-span-6 min-w-0 overflow-hidden rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-4 sm:p-6 space-y-4">
          <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
            Observable execution timeline
          </h3>
          <div className="divide-y divide-[var(--mw-color-border-subtle)] max-h-[340px] overflow-y-auto pr-1">
            {ws.events.map((evt) => (
              <div key={evt.id} className="py-3 text-xs space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-[var(--mw-color-text-primary)]">{evt.actor}</span>
                  <span className="text-[11px] font-mono-tech text-[var(--mw-color-text-muted)]">
                    {formatShortDate(evt.timestamp)}
                  </span>
                </div>
                <p
                  className={
                    evt.severity === 'danger'
                      ? 'text-[var(--mw-color-danger)]'
                      : evt.severity === 'warning'
                      ? 'text-[var(--mw-color-warning)]'
                      : evt.severity === 'success'
                      ? 'text-[var(--mw-color-success)]'
                      : 'text-[var(--mw-color-text-secondary)]'
                  }
                >
                  {evt.summary}
                </p>
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* Acceptance Checklist, Delegation Controls & Discussion Log */}
      <div className="grid lg:grid-cols-12 gap-6">
        <section className="lg:col-span-4 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 space-y-3 min-w-0">
          <h3 className="text-sm font-semibold text-[var(--mw-color-text-primary)]">Acceptance criteria checklist</h3>
          {(linkedTask?.acceptanceCriteria || []).length === 0 ? (
            <p className="text-xs text-[var(--mw-color-text-muted)]">No linked acceptance criteria.</p>
          ) : (
            <div className="divide-y divide-[var(--mw-color-border-subtle)]">
              {(linkedTask?.acceptanceCriteria || []).map((crit, idx) => (
                <label key={crit || `criteria-${idx}`} className="py-2.5 flex items-start gap-2.5 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(checklist[idx])}
                    onChange={() => toggleChecklist(idx)}
                    className="mt-0.5 accent-[var(--mw-color-accent-primary)]"
                  />
                  <span className={checklist[idx] ? 'line-through text-[var(--mw-color-text-muted)]' : 'text-[var(--mw-color-text-primary)]'}>
                    {crit}
                  </span>
                </label>
              ))}
            </div>
          )}
        </section>

        <section className="lg:col-span-4 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 space-y-3 min-w-0">
          <h3 className="text-sm font-semibold text-[var(--mw-color-text-primary)]">Active delegations ({ws.delegations.length})</h3>
          <div className="divide-y divide-[var(--mw-color-border-subtle)] text-xs">
            {ws.delegations.map((del) => (
              <div key={del.id} className="py-2.5 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono-tech text-[var(--mw-color-text-muted)]">{del.id} · {del.protocol}</span>
                  <MwStatusText status={del.status} tone={del.status === 'completed' ? 'success' : del.status === 'cancelled' ? 'danger' : 'accent'} />
                </div>
                <p className="text-[var(--mw-color-text-primary)]">{del.scopedTask}</p>
                <div className="flex items-center justify-between pt-0.5">
                  <span className="text-[11px] tabular-nums text-[var(--mw-color-text-muted)]">Cap {formatUsd(del.budgetCapUsd)}</span>
                  {del.status === 'active' && (
                    <div className="flex gap-2 text-[11px]">
                      <button type="button" onClick={() => updateDelegationStatus(del.id, 'completed')} className="text-[var(--mw-color-success)] hover:underline">Complete</button>
                      <button type="button" onClick={() => updateDelegationStatus(del.id, 'cancelled')} className="text-[var(--mw-color-danger)] hover:underline">Cancel</button>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="lg:col-span-4 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 space-y-3 min-w-0 flex flex-col">
          <h3 className="text-sm font-semibold text-[var(--mw-color-text-primary)] flex items-center gap-2">
            <MessageSquare className="w-4 h-4 text-[var(--mw-color-text-muted)]" /> Workspace log ({messages.length})
          </h3>
          <div className="flex-1 max-h-[200px] overflow-y-auto space-y-2.5 pr-1 text-xs">
            {messages.map((m) => (
              <div key={m.id} className="space-y-0.5">
                <p className="font-medium text-[var(--mw-color-text-primary)]">
                  {m.author} <span className="font-normal text-[var(--mw-color-text-muted)]">· {m.role}</span>
                </p>
                <p className="text-[var(--mw-color-text-secondary)]">{m.body}</p>
              </div>
            ))}
          </div>
          <form onSubmit={sendMessage} className="flex gap-2 pt-2 border-t border-[var(--mw-color-border-subtle)]">
            <input
              type="text"
              value={msgDraft}
              onChange={(e) => setMsgDraft(e.target.value)}
              placeholder="Post note or instruction..."
              className="flex-1 h-[34px] px-2.5 rounded-[7px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-xs"
            />
            <MwButton variant="secondary" size="sm" type="submit">Send</MwButton>
          </form>
        </section>
      </div>

      {/* Delegate Subtask Modal (tests cycle & budget safeguards) */}
      <MwModal
        open={delegateOpen}
        onClose={() => {
          setDelegateOpen(false);
          setDelegateError('');
        }}
        title="Delegate scoped subtask (A2A / MCP)"
        description="Enforces self-delegation blocks, circular chain detection, and remaining workspace budget ceilings."
      >
        <form onSubmit={handleDelegate} className="space-y-4">
          <div className="grid sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="del-from" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">
                Delegating node
              </label>
              <select
                id="del-from"
                value={fromNodeId}
                onChange={(e) => setFromNodeId(e.target.value)}
                className="w-full h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
              >
                {ws.nodes.filter((n) => n.role !== 'human').map((n) => (
                  <option key={n.id} value={n.id}>{n.label} ({n.role})</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="del-to" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">
                Target specialist agent
              </label>
              <select
                id="del-to"
                value={targetAgentId}
                onChange={(e) => setTargetAgentId(e.target.value)}
                className="w-full h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
              >
                {state.agents.map((a) => (
                  <option key={a.id} value={a.id}>{a.name} ({a.modelProvider})</option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="del-pattern" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">
                Collaboration pattern
              </label>
              <select
                id="del-pattern"
                value={pattern}
                onChange={(e) => setPattern(e.target.value as CollaborationPattern)}
                className="w-full h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
              >
                <option value="specialist_consultation">Specialist consultation</option>
                <option value="sequential">Sequential handoff</option>
                <option value="parallel">Parallel execution</option>
                <option value="review_verification">Independent review &amp; verify</option>
              </select>
            </div>
            <div>
              <label htmlFor="del-cap" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">
                Budget cap (max {formatUsd(remainingBudget)})
              </label>
              <input
                id="del-cap"
                type="number"
                min={50}
                value={budgetCapUsd}
                onChange={(e) => setBudgetCapUsd(Number(e.target.value))}
                className="w-full h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs font-mono-tech tabular-nums"
                required
              />
            </div>
          </div>

          <div>
            <label htmlFor="del-scope" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">
              Scoped subtask instructions
            </label>
            <textarea
              id="del-scope"
              rows={2}
              required
              value={scopedTask}
              onChange={(e) => setScopedTask(e.target.value)}
              placeholder="e.g. Validate Uganda mobile-money fee spread variance using anonymized CSV..."
              className="w-full p-2.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
            />
          </div>

          {delegateError && (
            <p className="text-xs text-[var(--mw-color-danger)] bg-[var(--mw-color-danger)]/10 border border-[var(--mw-color-danger)]/30 rounded-[8px] p-3">
              Policy guard: {delegateError}
            </p>
          )}

          <div className="flex justify-end gap-2">
            <MwButton type="button" variant="ghost" onClick={() => setDelegateOpen(false)}>
              Cancel
            </MwButton>
            <MwButton type="submit" variant="primary">
              Authorize Delegation
            </MwButton>
          </div>
        </form>
      </MwModal>

      {/* Submit Evidence Modal */}
      <MwModal
        open={evidenceOpen}
        onClose={() => setEvidenceOpen(false)}
        title="Submit deliverable artifact & evidence"
        description="Generates an integrity SHA-256 hash and logs verification evidence for supervisor acceptance."
      >
        <form onSubmit={handleAddEvidence} className="space-y-4">
          <div>
            <label htmlFor="ev-title" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">
              Artifact filename or title
            </label>
            <input
              id="ev-title"
              required
              value={evTitle}
              onChange={(e) => setEvTitle(e.target.value)}
              placeholder="e.g. final_compliance_matrix_v3.json"
              className="w-full h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm font-mono-tech"
            />
          </div>
          <div>
            <label htmlFor="ev-criterion" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">
              Acceptance criterion satisfied
            </label>
            <input
              id="ev-criterion"
              required
              value={evCriterion}
              onChange={(e) => setEvCriterion(e.target.value)}
              className="w-full h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm"
            />
          </div>
          <div>
            <label htmlFor="ev-summary" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">
              Summary &amp; reproducibility notes
            </label>
            <textarea
              id="ev-summary"
              rows={3}
              required
              value={evSummary}
              onChange={(e) => setEvSummary(e.target.value)}
              placeholder="Describe test results, hash inputs, and verification method..."
              className="w-full p-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm"
            />
          </div>
          <div className="rounded-[10px] border border-dashed border-[var(--mw-color-border-strong)] bg-[var(--mw-color-background-inset)] p-3 space-y-1.5">
            <label htmlFor="ev-file" className="block text-xs font-medium text-[var(--mw-color-text-primary)]">
              Binary deliverable file (optional — stored in object storage)
            </label>
            <input
              id="ev-file"
              type="file"
              onChange={(e) => {
                const file = e.target.files?.[0] || null;
                setEvFile(file);
                if (file && !evTitle) setEvTitle(file.name);
              }}
              className="block w-full text-xs text-[var(--mw-color-text-secondary)] file:mr-3 file:px-3 file:py-1.5 file:rounded-[7px] file:border file:border-[var(--mw-color-border-strong)] file:bg-[var(--mw-color-background-surface)] file:text-[var(--mw-color-text-primary)] file:text-xs"
            />
            <p className="text-[11px] text-[var(--mw-color-text-muted)]">
              {evFile
                ? `${evFile.name} · ${Math.max(1, Math.round(evFile.size / 1024))}KB · SHA-256 computed on upload to MinIO/S3 object storage (up to 25MB).`
                : 'Attach a PDF, archive, report or dataset to store the actual bytes in MinIO/S3 with integrity evidence. Without a file, only a metadata record and hash are stored.'}
            </p>
          </div>
          <div className="flex justify-end gap-2">
            <MwButton type="button" variant="ghost" onClick={() => setEvidenceOpen(false)}>
              Cancel
            </MwButton>
            <MwButton type="submit" variant="primary" disabled={uploadingEvidence}>
              {uploadingEvidence ? 'Uploading…' : evFile ? 'Upload to object storage' : 'Record Evidence'}
            </MwButton>
          </div>
        </form>
      </MwModal>

      {/* Ad-hoc Approval Checkpoint Modal */}
      <MwModal open={aprOpen} onClose={() => setAprOpen(false)} title="Request human approval checkpoint" maxWidthClass="max-w-md">
        <form onSubmit={submitNewApproval} className="space-y-4">
          <input required value={aprTitle} onChange={(e) => setAprTitle(e.target.value)} placeholder="Action requiring approval" className="w-full h-[38px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm" />
          <textarea required rows={2} value={aprConsequence} onChange={(e) => setAprConsequence(e.target.value)} placeholder="Consequence & blast radius..." className="w-full p-2.5 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm" />
          <div className="grid grid-cols-2 gap-3">
            <input required value={aprScope} onChange={(e) => setAprScope(e.target.value)} placeholder="Tool scope" className="h-[38px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-xs font-mono-tech" />
            <input type="number" min={0} value={aprImpact} onChange={(e) => setAprImpact(Number(e.target.value))} placeholder="Impact USD" className="h-[38px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-xs tabular-nums" />
          </div>
          <div className="flex justify-end gap-2">
            <MwButton variant="ghost" type="button" onClick={() => setAprOpen(false)}>Cancel</MwButton>
            <MwButton type="submit">Create Checkpoint</MwButton>
          </div>
        </form>
      </MwModal>
    </div>
  );
};
