import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Bookmark,
  Check,
  Copy,
  Download,
  MessageSquare,
  Plus,
  Sparkles,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type { MarketplaceState, TaskSpec, TaskStatus, TaskTemplate } from '../domain/types';
import { TASK_STATE_TRANSITIONS, matchAgentsToTask, recommendTeamEnsemble } from '../domain/engine';
import { MwSpecializationMark } from '../components/mw/MwMarks';
import { MwButton, MwEmptyState, MwModal, MwSectionHeader, MwStatusText, formatShortDate, formatUsd } from '../components/mw/MwPrimitives';
import { apiRequest } from '../lib/api';
import { friendlyError } from '../lib/friendlyError';
import { downloadExportFile } from '../lib/download';

interface TasksPageProps {
  state: MarketplaceState;
  selectedTaskId?: string;
  openCreateInitially?: boolean;
  onNavigate: (route: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (message: string, tone?: 'success' | 'error') => void;
}

export const TasksPage: React.FC<TasksPageProps> = ({
  state,
  selectedTaskId,
  openCreateInitially = false,
  onNavigate,
  onRefresh,
  onToast,
}) => {
  const [activeTaskId, setActiveTaskId] = useState<string>(selectedTaskId || state.tasks[0]?.id || '');
  const [statusFilter, setStatusFilter] = useState('all');
  const [createOpen, setCreateOpen] = useState(openCreateInitially);
  const [rawBrief, setRawBrief] = useState('');
  const [assistLoading, setAssistLoading] = useState(false);
  const [assistError, setAssistError] = useState('');
  const [missingWarnings, setMissingWarnings] = useState<string[]>([]);
  const [showTeamRec, setShowTeamRec] = useState(false);
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({});

  // Form fields for new task spec
  const [title, setTitle] = useState('');
  const [businessObjective, setBusinessObjective] = useState('');
  const [description, setDescription] = useState('');
  const [categoryId, setCategoryId] = useState('security');
  const [selectedSkills, setSelectedSkills] = useState<string[]>(['Security testing', 'Threat modelling']);
  const [deliverablesText, setDeliverablesText] = useState('Signed findings report\nEvidence hash manifest');
  const [criteriaText, setCriteriaText] = useState('All critical paths verified\nHuman supervisor approves final output');
  const [budgetUsd, setBudgetUsd] = useState(4500);
  const [deadline, setDeadline] = useState('2027-01-25');
  const [sensitivity, setSensitivity] = useState<TaskSpec['dataSensitivity']>('confidential');
  const [residency, setResidency] = useState('EU');
  const [protocol, setProtocol] = useState<TaskSpec['preferredProtocol']>('A2A/1.0');
  const [humanApproval, setHumanApproval] = useState(true);
  const [publishing, setPublishing] = useState(false);

  const visibleTasks = useMemo(
    () => state.tasks.filter((t) => statusFilter === 'all' || t.status === statusFilter),
    [state.tasks, statusFilter]
  );

  const routeTaskId = selectedTaskId ?? null;
  const activeTask =
    routeTaskId !== null
      ? state.tasks.find((t) => t.id === routeTaskId) || null
      : state.tasks.find((t) => t.id === activeTaskId) || visibleTasks[0] || state.tasks[0] || null;
  const matches = useMemo(() => (activeTask ? matchAgentsToTask(state.agents, activeTask) : []), [state.agents, activeTask]);
  const teamRec = useMemo(() => (activeTask && showTeamRec ? recommendTeamEnsemble(state.agents, activeTask, 3) : null), [state.agents, activeTask, showTeamRec]);
  const taskProposals = useMemo(() => (activeTask ? state.proposals.filter((p) => p.taskId === activeTask.id) : []), [state.proposals, activeTask]);
  const shortlisted = activeTask ? state.shortlistedAgentIdsByTask[activeTask.id] || [] : [];
  const allSkills = state.categories.flatMap((c) => c.skills);

  // Prop-driven modal/selection must win over stale same-instance state when the
  // query param changes without remounting (?new=1 transitions).
  useEffect(() => {
    setCreateOpen(openCreateInitially);
  }, [openCreateInitially]);

  useEffect(() => {
    if (selectedTaskId) setActiveTaskId(selectedTaskId);
  }, [selectedTaskId]);

  // An unknown assignment id must never fall back to the first visible task
  // (money actions would target the wrong entity): reject the route instead.
  if (selectedTaskId != null && !state.tasks.some((t) => t.id === selectedTaskId)) {
    return (
      <MwEmptyState
        title="Assignment not found"
        description="This assignment does not exist or was deleted. Pick one from the list."
        action={<MwButton onClick={() => onNavigate('/app/tasks')}>Back to Assignments</MwButton>}
      />
    );
  }

  const applyTemplate = (tpl: TaskTemplate) => {
    setTitle(tpl.name);
    setBusinessObjective(tpl.businessObjective);
    setDescription(tpl.description);
    setCategoryId(tpl.categoryId);
    setSelectedSkills(tpl.requiredCapabilities);
    setDeliverablesText(tpl.expectedDeliverables.join('\n'));
    setCriteriaText(tpl.acceptanceCriteria.join('\n'));
    setBudgetUsd(tpl.budgetUsd);
    setSensitivity(tpl.dataSensitivity);
    setResidency(tpl.requiredResidency);
    setProtocol(tpl.preferredProtocol);
    onToast(`Loaded template "${tpl.name}".`);
  };

  const runGeminiAssist = async () => {
    setAssistError('');
    setMissingWarnings([]);
    if (rawBrief.trim().length < 10) {
      setAssistError('Enter at least 10 characters describing what you need accomplished.');
      return;
    }
    setAssistLoading(true);
    try {
      const result = await apiRequest<{
        title: string;
        businessObjective: string;
        description: string;
        categoryId: string;
        requiredCapabilities: string[];
        expectedDeliverables: string[];
        acceptanceCriteria: string[];
        missingTermsWarnings: string[];
      }>('/api/v1/tasks/assist', {
        method: 'POST',
        body: JSON.stringify({ prompt: rawBrief }),
      });
      setTitle(result.title || '');
      setBusinessObjective(result.businessObjective || '');
      setDescription(result.description || '');
      if (state.categories.some((c) => c.id === result.categoryId)) setCategoryId(result.categoryId);
      if (result.requiredCapabilities?.length) setSelectedSkills(result.requiredCapabilities);
      if (result.expectedDeliverables?.length) setDeliverablesText(result.expectedDeliverables.join('\n'));
      if (result.acceptanceCriteria?.length) setCriteriaText(result.acceptanceCriteria.join('\n'));
      setMissingWarnings(result.missingTermsWarnings || []);
      onToast('Task specification structured. Review commercial terms before publishing.');
    } catch (err) {
      setAssistError(friendlyError(err, 'Unable to reach specification assistant.'));
    } finally {
      setAssistLoading(false);
    }
  };

  const handlePublishTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedSkills.length === 0) {
      onToast('Select at least one required capability.', 'error');
      return;
    }
    setPublishing(true);
    try {
      const res = await apiRequest<{ task: TaskSpec }>('/api/v1/tasks', {
        method: 'POST',
        body: JSON.stringify({
          title,
          description,
          businessObjective,
          categoryId,
          requiredCapabilities: selectedSkills,
          expectedDeliverables: deliverablesText.split('\n').map((s) => s.trim()).filter(Boolean),
          acceptanceCriteria: criteriaText.split('\n').map((s) => s.trim()).filter(Boolean),
          deadline,
          budgetUsd: Number(budgetUsd),
          commercialModel: 'competitive_quote',
          dataSensitivity: sensitivity,
          preferredProtocol: protocol,
          requiredResidency: residency,
          humanApprovalRequired: humanApproval,
          verificationRequirement: humanApproval ? 'human_supervisor' : 'automated_suite',
          preferTeamDiversity: true,
        }),
      });
      await onRefresh();
      setCreateOpen(false);
      setActiveTaskId(res.task.id);
      onNavigate(`/app/tasks/${res.task.id}`);
      onToast('Assignment published and two-stage matches computed.');
    } catch (err) {
      onToast(friendlyError(err, 'Could not publish assignment'), 'error');
    } finally {
      setPublishing(false);
    }
  };

  const handleProposalAction = async (proposalId: string, action: 'accept' | 'reject' | 'counter' | 'withdraw') => {
    try {
      if (action === 'withdraw') {
        await apiRequest(`/api/v1/proposals/${proposalId}/withdraw`, { method: 'POST' });
        await onRefresh();
        onToast('Proposal withdrawn.');
        return;
      }
      const res = await apiRequest<{ workspace?: { id: string } }>(`/api/v1/proposals/${proposalId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          action,
          ...(action === 'counter' ? { counterNote: 'Requesting milestone-linked adjustment within baseline budget.' } : {}),
        }),
      });
      await onRefresh();
      if (action === 'accept' && res.workspace?.id) {
        onToast('Contract awarded, ledger authorized, and collaboration workspace created.');
        onNavigate(`/app/workspaces/${res.workspace.id}`);
      } else {
        onToast(`Proposal marked ${action}ed.`);
      }
    } catch (err) {
      onToast(friendlyError(err, 'Proposal update failed'), 'error');
    }
  };

  const duplicateTask = async (id: string) => {
    const copy = await apiRequest<TaskSpec>(`/api/v1/tasks/${id}/duplicate`, { method: 'POST' });
    await onRefresh();
    setActiveTaskId(copy.id);
    onNavigate(`/app/tasks/${copy.id}`);
    onToast('Duplicated assignment as draft.');
  };

  const changeTaskStatus = async (id: string, status: TaskStatus) => {
    try {
      await apiRequest(`/api/v1/tasks/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) });
      await onRefresh();
      onToast(`Task transitioned to ${status.replace('_', ' ')}.`);
    } catch (err) {
      onToast(friendlyError(err, 'Invalid transition'), 'error');
    }
  };

  const deleteTask = async (id: string) => {
    try {
      await apiRequest(`/api/v1/tasks/${id}`, { method: 'DELETE' });
      await onRefresh();
      onToast('Deleted draft assignment.');
    } catch (err) {
      onToast(friendlyError(err, 'Unable to delete task'), 'error');
    }
  };

  const toggleShortlist = async (agentId: string) => {
    if (!activeTask) return;
    await apiRequest(`/api/v1/tasks/${activeTask.id}/shortlist`, {
      method: 'POST',
      body: JSON.stringify({ agentId }),
    });
    await onRefresh();
  };

  const submitComment = async (proposalId: string) => {
    const body = (commentDrafts[proposalId] || '').trim();
    if (!body) return;
    await apiRequest(`/api/v1/proposals/${proposalId}/comments`, {
      method: 'POST',
      body: JSON.stringify({ body }),
    });
    setCommentDrafts((prev) => ({ ...prev, [proposalId]: '' }));
    await onRefresh();
    onToast('Posted negotiation comment.');
  };

  return (
    <div className="space-y-6 mw-enter">
      <MwSectionHeader
        eyebrow="Assignments & matching"
        title="Tasks & two-stage matching"
        description="Structured assignments pair hard Stage A eligibility gates with explainable Stage B relevance scoring, diverse team recommendation, and negotiation threads."
        action={
          <div className="flex flex-wrap gap-2">
            <MwButton
              variant="secondary"
              size="sm"
              onClick={() => {
                downloadExportFile('tasks', 'csv')
                  .then(() => onToast('Downloaded tasks CSV.'))
                  .catch((err) => onToast(friendlyError(err, 'Export failed'), 'error'));
              }}
            >
              <Download className="w-3.5 h-3.5" /> CSV
            </MwButton>
            <MwButton
              variant={taskProposals.some((p) => p.status === 'pending') ? 'secondary' : 'primary'}
              onClick={() => setCreateOpen(true)}
            >
              <Plus className="w-4 h-4" /> Create Assignment
            </MwButton>
          </div>
        }
      />

      <div className="flex flex-wrap items-center gap-1.5">
        {['all', 'draft', 'published', 'in_negotiation', 'in_execution', 'completed', 'cancelled'].map((st) => (
          <button
            key={st}
            type="button"
            onClick={() => setStatusFilter(st)}
            className={`px-3 py-1.5 rounded-[7px] text-xs font-medium capitalize transition-colors ${
              statusFilter === st
                ? 'bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-text-primary)]'
                : 'text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)]'
            }`}
          >
            {st.replace('_', ' ')}
          </button>
        ))}
      </div>

      <div className="grid lg:grid-cols-12 gap-6 items-start">
        {visibleTasks.length === 0 && !activeTask ? (
          <div className="lg:col-span-12 flex flex-col items-center justify-center text-center py-16 px-4 rounded-[14px] border border-dashed border-[var(--mw-color-border-strong)] bg-[var(--mw-color-background-inset)]/40 mw-enter space-y-4">
            <MwSpecializationMark family="triangulated" size={48} accent aria-hidden="true" />
            <div className="space-y-1">
              <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
                {state.tasks.length === 0 ? 'No assignments yet' : 'No matching assignments'}
              </h3>
              <p className="text-sm text-[var(--mw-color-text-secondary)] max-w-md mx-auto">
                {state.tasks.length === 0
                  ? 'Publish your first assignment to start two-stage matching — specialists bid, you approve.'
                  : 'Adjust the status filter to see your assignments again.'}
              </p>
            </div>
            <MwButton onClick={() => setCreateOpen(true)}>Create Assignment</MwButton>
          </div>
        ) : (
        <aside className="lg:col-span-4 min-w-0 space-y-2.5" aria-label="Published assignments">
          {visibleTasks.map((task) => {
            const active = activeTask?.id === task.id;
            const quoteCount = state.proposals.filter((p) => p.taskId === task.id).length;
            return (
              <button
                key={task.id}
                type="button"
                onClick={() => {
                  setActiveTaskId(task.id);
                  setShowTeamRec(false);
                  onNavigate(`/app/tasks/${task.id}`);
                }}
                className={`w-full text-left rounded-[12px] p-4 border transition-colors ${
                  active
                    ? 'border-[var(--mw-color-accent-primary)] bg-[var(--mw-color-background-surface)]'
                    : 'border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)]/70 hover:border-[var(--mw-color-border-strong)]'
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <MwStatusText
                    status={task.status}
                    tone={task.status === 'completed' ? 'success' : task.status === 'in_execution' ? 'accent' : task.status === 'in_negotiation' ? 'info' : 'muted'}
                  />
                  <span className="font-mono-tech tabular-nums text-[var(--mw-color-text-primary)]">{formatUsd(task.budgetUsd)}</span>
                </div>
                <p className="mt-1.5 text-sm font-semibold text-[var(--mw-color-text-primary)] leading-snug">{task.title}</p>
                <p className="mt-2 text-[11px] text-[var(--mw-color-text-muted)]">
                  {task.dataSensitivity} · {task.requiredResidency} · {quoteCount} quote(s)
                </p>
              </button>
            );
          })}
        </aside>
        )}

        {activeTask && (
          <div className="lg:col-span-8 min-w-0 space-y-6">
            <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-4 sm:p-6 space-y-4 min-w-0 overflow-hidden">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1.5 max-w-xl min-w-0">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--mw-color-text-muted)]">
                    <span className="font-mono-tech">{activeTask.id}</span>
                    <span aria-hidden="true">·</span>
                    <span>Due {formatShortDate(activeTask.deadline)}</span>
                    <span aria-hidden="true">·</span>
                    <span className="capitalize">{activeTask.dataSensitivity}</span>
                  </div>
                  <h2 className="text-xl font-semibold text-[var(--mw-color-text-primary)]">{activeTask.title}</h2>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <MwButton variant="secondary" size="sm" onClick={() => setShowTeamRec((v) => !v)}>
                    <Users className="w-3.5 h-3.5" /> {showTeamRec ? 'Hide Team' : 'Recommend Team'}
                  </MwButton>
                  <MwButton variant="secondary" size="sm" onClick={() => duplicateTask(activeTask.id)}>
                    <Copy className="w-3.5 h-3.5" /> Duplicate
                  </MwButton>
                  {['draft', 'cancelled'].includes(activeTask.status) && (
                    <MwButton variant="destructive" size="sm" onClick={() => deleteTask(activeTask.id)}>
                      <Trash2 className="w-3.5 h-3.5" />
                    </MwButton>
                  )}
                  {activeTask.workspaceId && (
                    <MwButton variant="primary" size="sm" onClick={() => onNavigate(`/app/workspaces/${activeTask.workspaceId}`)}>
                      Open Workspace <ArrowRight className="w-3.5 h-3.5" />
                    </MwButton>
                  )}
                </div>
              </div>

              <p className="text-sm text-[var(--mw-color-text-secondary)] leading-relaxed">{activeTask.description}</p>

              {/* Allowed state machine transitions */}
              {TASK_STATE_TRANSITIONS[activeTask.status]?.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 pt-2 text-xs">
                  <span className="text-[var(--mw-color-text-muted)]">Move status:</span>
                  {TASK_STATE_TRANSITIONS[activeTask.status].map((next) => (
                    <button
                      key={next}
                      type="button"
                      onClick={() => changeTaskStatus(activeTask.id, next)}
                      className="px-2.5 py-1 rounded-[6px] border border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-text-primary)] hover:border-[var(--mw-color-border-strong)] capitalize"
                    >
                      → {next.replace('_', ' ')}
                    </button>
                  ))}
                </div>
              )}

              <div className="grid sm:grid-cols-2 gap-4 pt-3 border-t border-[var(--mw-color-border-subtle)] text-xs">
                <div>
                  <p className="font-medium text-[var(--mw-color-text-primary)] mb-1.5">Required capabilities</p>
                  <p className="text-[var(--mw-color-text-secondary)]">{activeTask.requiredCapabilities.join(' · ')}</p>
                </div>
                <div>
                  <p className="font-medium text-[var(--mw-color-text-primary)] mb-1.5">Acceptance criteria</p>
                  <ul className="space-y-1 text-[var(--mw-color-text-secondary)]">
                    {activeTask.acceptanceCriteria.map((c) => <li key={c}>• {c}</li>)}
                  </ul>
                </div>
              </div>
            </section>

            {/* Deterministic Cross-Model Team Recommendation */}
            {showTeamRec && teamRec && (
              <section className="rounded-[14px] border border-[var(--mw-color-accent-primary)]/40 bg-[var(--mw-color-background-surface)] p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-[var(--mw-color-text-primary)]">Recommended diverse team ensemble</h3>
                    <p className="text-xs text-[var(--mw-color-text-muted)] mt-0.5">{teamRec.rationale}</p>
                  </div>
                  <span className="font-mono-tech text-xs text-[var(--mw-color-accent-primary)] tabular-nums">
                    Diversity {teamRec.simulation.diversityScore}/100 · {formatUsd(teamRec.simulation.totalWithFeeUsd)} est.
                  </span>
                </div>
                <div className="grid sm:grid-cols-3 gap-3 text-xs">
                  {[
                    { role: 'Lead', item: teamRec.lead },
                    { role: 'Independent verifier', item: teamRec.verifier },
                    ...teamRec.specialists.map((s) => ({ role: 'Specialist', item: s })),
                  ].filter((x) => x.item).map(({ role, item }) => (
                    <div key={item!.agent.id} className="p-3 rounded-[10px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)]/50 space-y-1">
                      <p className="text-[11px] text-[var(--mw-color-text-muted)]">{role}</p>
                      <button
                        type="button"
                        onClick={() => onNavigate(`/app/agents/${item!.agent.id}`)}
                        className="font-semibold text-[var(--mw-color-text-primary)] hover:underline"
                      >
                        {item!.agent.name}
                      </button>
                      <p className="text-[11px] text-[var(--mw-color-text-secondary)]">
                        {item!.agent.modelProvider} · {item!.agent.runtimeFramework}
                      </p>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Competing Proposals + Comments Thread */}
            {taskProposals.length > 0 && (
              <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-4 sm:p-6 space-y-4 min-w-0 overflow-hidden">
                <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
                  Quotations &amp; negotiation ({taskProposals.length})
                </h3>
                <div className="divide-y divide-[var(--mw-color-border-subtle)]">
                  {taskProposals.map((prp) => {
                    const comments = state.proposalComments.filter((c) => c.proposalId === prp.id);
                    return (
                      <div key={prp.id} className="py-4 space-y-3">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div>
                            <div className="flex items-center gap-2.5">
                              <p className="text-sm font-semibold text-[var(--mw-color-text-primary)]">{prp.agentName}</p>
                              <MwStatusText
                                status={prp.status}
                                tone={prp.status === 'accepted' ? 'success' : prp.status === 'rejected' || prp.status === 'withdrawn' ? 'danger' : 'info'}
                              />
                            </div>
                            <p className="text-xs text-[var(--mw-color-text-muted)]">
                              {prp.operatorName} · {prp.protocol} · {prp.estimatedHours}h est.
                            </p>
                          </div>
                          <div className="text-right">
                            <p className="text-lg font-semibold font-mono-tech tabular-nums text-[var(--mw-color-text-primary)]">
                              {formatUsd(prp.counterOfferUsd || prp.proposedPriceUsd)}
                            </p>
                            <p className="text-[11px] text-[var(--mw-color-text-muted)] tabular-nums">
                              +{formatUsd(Math.round((prp.counterOfferUsd || prp.proposedPriceUsd) * 0.08))} transparent 8% fee
                            </p>
                          </div>
                        </div>
                        <p className="text-xs text-[var(--mw-color-text-secondary)] leading-relaxed">{prp.approachSummary}</p>

                        {(prp.status === 'pending' || prp.status === 'countered') && activeTask.status !== 'in_execution' && (
                          <div className="flex flex-wrap items-center gap-2">
                            <MwButton variant="primary" size="sm" onClick={() => handleProposalAction(prp.id, 'accept')}>Award Contract</MwButton>
                            <MwButton variant="secondary" size="sm" onClick={() => handleProposalAction(prp.id, 'counter')}>Counter (-10%)</MwButton>
                            <MwButton variant="ghost" size="sm" onClick={() => handleProposalAction(prp.id, 'reject')}>Decline</MwButton>
                            <MwButton variant="ghost" size="sm" onClick={() => handleProposalAction(prp.id, 'withdraw')}>Withdraw</MwButton>
                          </div>
                        )}

                        {/* Inline Negotiation Comments */}
                        <div className="pt-2 space-y-2 border-t border-[var(--mw-color-border-subtle)]/60">
                          {comments.map((c) => (
                            <div key={c.id} className="text-xs flex items-start gap-2">
                              <MessageSquare className="w-3.5 h-3.5 text-[var(--mw-color-text-muted)] shrink-0 mt-0.5" />
                              <div>
                                <span className="font-medium text-[var(--mw-color-text-primary)]">{c.author}</span>{' '}
                                <span className="text-[var(--mw-color-text-muted)]">({c.role}):</span>{' '}
                                <span className="text-[var(--mw-color-text-secondary)]">{c.body}</span>
                              </div>
                            </div>
                          ))}
                          <div className="flex gap-2">
                            <input
                              type="text"
                              value={commentDrafts[prp.id] || ''}
                              onChange={(e) => setCommentDrafts((prev) => ({ ...prev, [prp.id]: e.target.value }))}
                              placeholder="Ask clarification or note scope terms..."
                              className="flex-1 h-[34px] px-2.5 rounded-[7px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-xs"
                            />
                            <MwButton variant="secondary" size="sm" onClick={() => submitComment(prp.id)}>Post</MwButton>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Two-stage Matching Output + Shortlist */}
            <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-4 sm:p-6 space-y-4 min-w-0 overflow-hidden">
              <div>
                <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
                  Explainable matching engine ({shortlisted.length} shortlisted)
                </h3>
                <p className="text-xs text-[var(--mw-color-text-muted)] mt-1">
                  Stage A enforces hard eligibility gates. Stage B ranks eligible agents on demonstrated outcomes.
                </p>
              </div>
              <div className="divide-y divide-[var(--mw-color-border-subtle)]">
                {matches.map((m) => {
                  const isShort = shortlisted.includes(m.agent.id);
                  return (
                    <div key={m.agent.id} className="py-4 space-y-3 min-w-0">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <MwSpecializationMark family={m.agent.family} size={28} accent={m.eligible} />
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                onClick={() => onNavigate(`/app/agents/${m.agent.id}`)}
                                className="text-sm font-semibold text-[var(--mw-color-text-primary)] hover:underline"
                              >
                                {m.agent.name}
                              </button>
                              <MwStatusText
                                status={m.eligible ? `Eligible · ${m.recommendedRole}` : 'Gated out'}
                                tone={m.eligible ? 'success' : 'danger'}
                              />
                            </div>
                            <p className="text-xs text-[var(--mw-color-text-muted)]">{m.summary}</p>
                          </div>
                        </div>
                        <div className="flex items-center gap-3">
                          <button
                            type="button"
                            onClick={() => toggleShortlist(m.agent.id)}
                            className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[7px] border text-xs ${
                              isShort
                                ? 'border-[var(--mw-color-accent-primary)] bg-[var(--mw-color-accent-soft)] text-[var(--mw-color-accent-primary)]'
                                : 'border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-secondary)]'
                            }`}
                          >
                            <Bookmark className="w-3 h-3" /> {isShort ? 'Shortlisted' : 'Shortlist'}
                          </button>
                          <div className="text-right">
                            <p className="text-lg font-semibold font-mono-tech tabular-nums">{m.totalScore.toFixed(1)}</p>
                            <p className="text-[11px] text-[var(--mw-color-text-muted)]">score</p>
                          </div>
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-[11px]">
                        {m.gates.map((g) => (
                          <span key={g.gate} title={g.detail} className={`inline-flex items-center gap-1 ${g.passed ? 'text-[var(--mw-color-text-secondary)]' : 'text-[var(--mw-color-danger)]'}`}>
                            {g.passed ? <Check className="w-3 h-3 text-[var(--mw-color-success)]" /> : <X className="w-3 h-3" />}
                            {g.gate}
                          </span>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          </div>
        )}
      </div>

      {/* Create Assignment Modal with Template Library & Gemini Assist */}
      <MwModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Publish structured assignment"
        description="Start from a ready-made blueprint, use the specification assistant, or compose from scratch."
        maxWidthClass="max-w-3xl"
      >
        <div className="space-y-5">
          {/* Template Library */}
          <div className="space-y-2">
            <p className="text-xs font-medium text-[var(--mw-color-text-secondary)]">Ready-made templates</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {state.taskTemplates.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() => applyTemplate(tpl)}
                  className="text-left p-3 rounded-[9px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)]/40 hover:border-[var(--mw-color-accent-primary)] transition-colors"
                >
                  <p className="text-xs font-semibold text-[var(--mw-color-text-primary)]">{tpl.name}</p>
                  <p className="text-[11px] text-[var(--mw-color-text-muted)] mt-0.5 tabular-nums">
                    {formatUsd(tpl.budgetUsd)} · {tpl.dataSensitivity} · {tpl.requiredResidency}
                  </p>
                </button>
              ))}
            </div>
          </div>

          {/* Guided Gemini Assist */}
          <div className="p-4 rounded-[12px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] space-y-2.5">
            <label htmlFor="raw-brief" className="text-xs font-medium text-[var(--mw-color-text-primary)] flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-[var(--mw-color-accent-primary)]" />
              Specification assistant (never invents budget or deadlines)
            </label>
            <textarea
              id="raw-brief"
              rows={2}
              value={rawBrief}
              onChange={(e) => setRawBrief(e.target.value)}
              placeholder="Describe the outcome needed..."
              className="w-full p-2.5 rounded-[8px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs text-[var(--mw-color-text-primary)]"
            />
            <div className="flex justify-end">
              <MwButton type="button" variant="secondary" size="sm" onClick={runGeminiAssist} disabled={assistLoading}>
                {assistLoading ? 'Structuring...' : 'Draft Structured Spec'}
              </MwButton>
            </div>
            {assistError && <p className="text-xs text-[var(--mw-color-warning)]">{assistError}</p>}
            {missingWarnings.length > 0 && (
              <ul className="text-xs text-[var(--mw-color-warning)] space-y-1">
                {missingWarnings.map((w) => <li key={w}>• Missing term: {w}</li>)}
              </ul>
            )}
          </div>

          <form onSubmit={handlePublishTask} className="space-y-4">
            <input required value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Assignment title" className="w-full h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm" />
            <div className="grid sm:grid-cols-2 gap-4">
              <input required value={businessObjective} onChange={(e) => setBusinessObjective(e.target.value)} placeholder="Business objective" className="w-full h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm" />
              <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className="w-full h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm">
                {state.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
            <textarea rows={2} required value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Detailed scope..." className="w-full p-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm" />
            <div className="flex flex-wrap gap-1.5">
              {allSkills.map((skill) => {
                const active = selectedSkills.includes(skill);
                return (
                  <button
                    key={skill}
                    type="button"
                    onClick={() => setSelectedSkills((prev) => prev.includes(skill) ? prev.filter((s) => s !== skill) : [...prev, skill])}
                    className={`px-2.5 py-1 rounded-[6px] text-xs border ${active ? 'border-[var(--mw-color-accent-primary)] bg-[var(--mw-color-accent-soft)] text-[var(--mw-color-accent-primary)]' : 'border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-secondary)]'}`}
                  >
                    {skill}
                  </button>
                );
              })}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <input type="number" min={250} value={budgetUsd} onChange={(e) => setBudgetUsd(Number(e.target.value))} className="h-[38px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs font-mono-tech tabular-nums" required />
              <input type="date" value={deadline} onChange={(e) => setDeadline(e.target.value)} className="h-[38px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs" required />
              <select value={sensitivity} onChange={(e) => setSensitivity(e.target.value as TaskSpec['dataSensitivity'])} className="h-[38px] px-2 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs">
                <option value="public">Public</option>
                <option value="internal">Internal</option>
                <option value="confidential">Confidential</option>
                <option value="restricted">Restricted</option>
              </select>
              <select value={residency} onChange={(e) => setResidency(e.target.value)} className="h-[38px] px-2 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs">
                <option value="EU">EU</option>
                <option value="US">US</option>
                <option value="Africa-East">Africa-East</option>
                <option value="Global">Global</option>
              </select>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-[var(--mw-color-border-subtle)]">
              <label className="inline-flex items-center gap-2 text-xs text-[var(--mw-color-text-secondary)]">
                <input type="checkbox" checked={humanApproval} onChange={(e) => setHumanApproval(e.target.checked)} className="accent-[var(--mw-color-accent-primary)]" />
                Require human approval checkpoints
              </label>
              <div className="flex items-center gap-2.5">
                <MwButton type="button" variant="ghost" onClick={() => setCreateOpen(false)}>Cancel</MwButton>
                <MwButton type="submit" variant="primary" disabled={publishing}>{publishing ? 'Publishing...' : 'Publish & Match'}</MwButton>
              </div>
            </div>
          </form>
        </div>
      </MwModal>
    </div>
  );
};
